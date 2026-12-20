import { randomBytes, timingSafeEqual } from "node:crypto"
import { calculateGenerator, cpaceRespond, decodeShare, generateCode, type Point } from "./lan-cpace"
import { cleanDeviceIdentity } from "./pair"
import { type PairEvents, printableName } from "./pair-events"
import type { PairWindow } from "./pair-window"

/** A code lives 120 seconds from `start` (contract C3). */
export const CODE_TTL_MS = 120_000
/** CPace exchanges one attempt allows; each is one online guess at the code. */
export const CODE_TRIES = 3
/** Requests with an invalid `Ya` one attempt answers; the next exchange ends it. A real phone never sends one. */
export const INVALID_POINTS = 3
/** Attempts one opening of the pairing window allows; the eleventh `start` closes it. */
export const WINDOW_ATTEMPTS = 10

export type CodeError = "window_closed" | "busy" | "tls_required" | "exchange_limit" | "invalid_point" | "code_expired" | "not_found" | "code_wrong" | "body"
/** Why a `codeDone` event says the code did not pair. */
export type CodeDoneReason = "code_wrong" | "used_up" | "code_expired" | "failed" | "cancelled"
export type CodeFailure = { error: CodeError; status: number; attemptsLeft?: number }

type Schedule = (fn: () => void, ms: number) => () => void

const defaultSchedule: Schedule = (fn, ms) => {
  const timer = setTimeout(fn, ms)
  timer.unref()
  return () => clearTimeout(timer)
}

type Attempt = {
  id: string
  sid: Buffer
  /** CPace's generator for this attempt's code `K`, derived once at `start`; `K` itself is kept only in the shown event. */
  g: Point
  /** The `code` event that shows `K`; its digits are dropped when the attempt ends. */
  codeSeq: number
  /** Stops the timer that drops the digits at expiry. */
  unschedule: () => void
  device: string
  expiresAt: number
  generation: number
  exchanges: number
  invalidPoints: number
  /** The phone's tag the latest exchange expects; null before an exchange and once a `finish` used it. */
  tagP: Buffer | null
}

const BYTES32 = /^[A-Za-z0-9_-]{43}$/
const ATTEMPT = /^[0-9a-f]{32}$/

/** 32 bytes from canonical base64url without padding (`Ya`, `tagP`); any other text form of them is refused. */
function bytes32(text: unknown): Buffer | null {
  if (typeof text !== "string" || !BYTES32.test(text)) return null
  const bytes = Buffer.from(text, "base64url")
  return bytes.byteLength === 32 && bytes.toString("base64url") === text ? bytes : null
}

export function isCodeFailure(value: unknown): value is CodeFailure {
  return typeof value === "object" && value !== null && "error" in value
}

const fail = (error: CodeError, status: number): CodeFailure => ({ error, status })

function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

/**
 * The daemon half of six-digit code pairing (contract C3 v2). `start` draws a random code `K` and shows it on this
 * computer; the phone proves it typed `K` through CPace (`lan-cpace.ts`) bound to this computer's certificate. Each
 * `exchange` is one online guess, three per attempt and ten attempts per window; nothing here trusts the phone's own
 * check of `tagC`.
 */
export class CodePairing {
  private current: Attempt | null = null
  private used = { generation: -1, count: 0 }
  private readonly fingerprint: Buffer | null
  private readonly window: PairWindow
  private readonly events: PairEvents
  private readonly now: () => number
  private readonly random: (n: number) => Uint8Array
  private readonly generator: typeof calculateGenerator
  private readonly schedule: Schedule

  constructor(deps: {
    fingerprint: string | null
    window: PairWindow
    events: PairEvents
    now?: () => number
    random?: (n: number) => Uint8Array
    generator?: typeof calculateGenerator
    schedule?: Schedule
  }) {
    this.fingerprint = deps.fingerprint ? Buffer.from(deps.fingerprint, "hex") : null
    this.window = deps.window
    this.events = deps.events
    this.now = deps.now ?? Date.now
    this.random = deps.random ?? ((n) => randomBytes(n))
    this.generator = deps.generator ?? calculateGenerator
    this.schedule = deps.schedule ?? defaultSchedule
    // Refusing on the computer (`POST /local/pair/window {open:false}`) ends the attempt with it; other closes void it
    // (the next request answers `window_closed`), and either way its code is no longer worth keeping.
    this.window.onClosing((reason) => {
      const attempt = this.current
      if (!attempt) return
      if (reason === "manual" && this.live(attempt)) this.done(attempt, false, "cancelled")
      else this.forget(attempt)
    })
  }

  start(body: { deviceName: unknown }): { attempt: string; sid: string; expiresAt: number } | CodeFailure {
    if (!this.fingerprint) return fail("tls_required", 409)
    if (!this.window.state().open) return fail("window_closed", 409)
    if (body.deviceName !== undefined && typeof body.deviceName !== "string") return fail("body", 400)
    const held = this.current
    if (held && this.live(held)) {
      // Its code is still on the terminal: say it expired before a new one takes its place.
      if (this.now() >= held.expiresAt) this.done(held, false, "code_expired")
      // An exchanged attempt holds the computer for its lifetime; one nobody exchanged on gives way to the new start.
      else if (held.exchanges > 0) return fail("busy", 409)
    }
    const generation = this.window.generation
    if (this.used.generation !== generation) this.used = { generation, count: 0 }
    if (this.used.count >= WINDOW_ATTEMPTS) {
      this.replace(null)
      this.window.close("attempts")
      return fail("window_closed", 409)
    }
    this.used.count += 1
    const id = Buffer.from(this.random(16)).toString("hex")
    const sid = Buffer.from(this.random(16))
    const code = generateCode(this.random)
    const device = printableName(body.deviceName, "iPhone")
    const expiresAt = this.now() + CODE_TTL_MS
    const shown = this.events.emit({ kind: "code", digits: code, expiresAt, device })
    const attempt: Attempt = {
      id,
      sid,
      g: this.generator(Buffer.from(code, "utf8"), this.fingerprint, sid),
      codeSeq: shown.seq,
      unschedule: () => {},
      device,
      expiresAt,
      generation,
      exchanges: 0,
      invalidPoints: 0,
      tagP: null,
    }
    attempt.unschedule = this.schedule(() => this.forget(attempt), CODE_TTL_MS)
    this.replace(attempt)
    return { attempt: attempt.id, sid: attempt.sid.toString("base64url"), expiresAt: attempt.expiresAt }
  }

  /** One CPace round: the phone's `Ya` in, a fresh `Yb` and the computer's `tagC` out. */
  exchange(body: { attempt: unknown; Ya: unknown }): { Yb: string; tagC: string } | CodeFailure {
    const attempt = this.open(body.attempt)
    if (isCodeFailure(attempt)) return attempt
    if (typeof body.Ya !== "string") return fail("body", 400)
    if (attempt.exchanges >= CODE_TRIES || attempt.invalidPoints >= INVALID_POINTS) {
      this.done(attempt, false, "used_up", 0)
      return fail("exchange_limit", 429)
    }
    // `Ya` is checked before any work on this attempt's secret; a refused one still counts.
    const Ya = bytes32(body.Ya)
    const point = Ya && decodeShare(Ya)
    const answer = Ya && point ? cpaceRespond(attempt.g, attempt.sid, Ya, point, this.random) : null
    if (!answer) {
      attempt.invalidPoints += 1
      return fail("invalid_point", 400)
    }
    // A phone exchanges again only when our tag did not match what it typed: the code before was wrong.
    if (attempt.tagP !== null) this.report(attempt, false, "code_wrong", CODE_TRIES - attempt.exchanges)
    attempt.exchanges += 1
    attempt.tagP = answer.tagP
    return { Yb: Buffer.from(answer.Yb).toString("base64url"), tagC: answer.tagC.toString("base64url") }
  }

  /**
   * `pair` runs once the tag is right, before the attempt is spent or anyone hears `codeDone`; if it throws, the
   * attempt is spent anyway (the code was shown and used) and the terminal hears `codeDone` with `reason: "failed"`.
   * The phone's `deviceIdentity` comes only here, after the phone has checked `tagC`: an impostor computer that never
   * knew the code never gets it.
   */
  finish(body: { attempt: unknown; tagP: unknown; deviceIdentity?: unknown }, pair?: (deviceName: string, deviceIdentity: string | null) => void): { deviceName: string } | CodeFailure {
    const attempt = this.open(body.attempt)
    if (isCodeFailure(attempt)) return attempt
    const expected = attempt.tagP
    if (expected === null) return fail("not_found", 404)
    const tagP = bytes32(body.tagP)
    if (!tagP) return fail("body", 400)
    // Right or wrong, this exchange's tag is used.
    attempt.tagP = null
    if (!sameBytes(tagP, expected)) {
      const attemptsLeft = CODE_TRIES - attempt.exchanges
      if (attemptsLeft === 0) this.done(attempt, false, "used_up", attemptsLeft)
      else this.report(attempt, false, "code_wrong", attemptsLeft)
      return { error: "code_wrong", status: 401, attemptsLeft }
    }
    try {
      pair?.(attempt.device, cleanDeviceIdentity(body.deviceIdentity))
    } catch (error) {
      this.done(attempt, false, "failed")
      throw error
    }
    this.done(attempt, true)
    return { deviceName: attempt.device }
  }

  cancel(body: { attempt: unknown }): true | CodeFailure {
    const attempt = this.find(body.attempt)
    if (!attempt) return fail("not_found", 404)
    this.done(attempt, false, "cancelled")
    return true
  }

  /** The attempt in progress when `id` names it. */
  private find(id: unknown): Attempt | null {
    const attempt = this.current
    if (!attempt || typeof id !== "string" || !ATTEMPT.test(id)) return null
    return sameBytes(Buffer.from(id, "utf8"), Buffer.from(attempt.id, "utf8")) ? attempt : null
  }

  /** The attempt `id` names while its window and its two minutes last; otherwise why not (expiry ends it). */
  private open(id: unknown): Attempt | CodeFailure {
    const attempt = this.find(id)
    if (!attempt) return fail("not_found", 404)
    if (!this.live(attempt)) {
      this.replace(null)
      return fail("window_closed", 409)
    }
    if (this.now() >= attempt.expiresAt) {
      this.done(attempt, false, "code_expired")
      return fail("code_expired", 410)
    }
    return attempt
  }

  /** The window it was started in is still the open one. */
  private live(attempt: Attempt): boolean {
    return this.window.state().open && this.window.generation === attempt.generation
  }

  private done(attempt: Attempt, ok: boolean, reason?: CodeDoneReason, attemptsLeft?: number) {
    if (this.current === attempt) this.replace(null)
    this.forget(attempt)
    this.report(attempt, ok, reason, attemptsLeft)
  }

  /** The attempt in progress from now on; the one it takes over from has ended, so its code is dropped. */
  private replace(next: Attempt | null) {
    const previous = this.current
    if (previous && previous !== next) this.forget(previous)
    this.current = next
  }

  /** Drops an ended attempt's digits from the event history; the terminal already showed them live. */
  private forget(attempt: Attempt) {
    attempt.unschedule()
    this.events.redactCode(attempt.codeSeq)
  }

  private report(attempt: Attempt, ok: boolean, reason?: CodeDoneReason, attemptsLeft?: number) {
    this.events.emit({ kind: "codeDone", ok, ...(reason ? { reason } : {}), ...(attemptsLeft !== undefined ? { attemptsLeft } : {}), device: attempt.device })
  }
}
