/**
 * The pairing window (spec 2026-11-26 connect-redesign, contract C1): a phone can pair only while it is open. It opens
 * on the owner's say-so (terminal, menu bar, onboarding), lasts ten minutes, and closes when a phone pairs, when it
 * runs out, or on request. Every change is a `window` event for whoever watches `GET /local/pair/events`.
 */
import { randomBytes } from "node:crypto"
import type { PairEvents } from "./pair-events"

export const PAIR_WINDOW_MS = 600_000

export type PairOpener = "terminal" | "menubar" | "onboarding"
export type PairWindowState = { open: boolean; expiresAt: number | null; opener: PairOpener | null }
/** `renewed`: a fresh opening replaced the open window (`open(…, { fresh: true })`); it never reaches the event history. */
export type PairWindowCloseReason = "paired" | "expired" | "manual" | "attempts" | "renewed"

export function isPairOpener(value: unknown): value is PairOpener {
  return value === "terminal" || value === "menubar" || value === "onboarding"
}

type Schedule = (fn: () => void, ms: number) => () => void

const defaultSchedule: Schedule = (fn, ms) => {
  const timer = setTimeout(fn, ms)
  timer.unref()
  return () => clearTimeout(timer)
}

export class PairWindow {
  private current: PairWindowState = { open: false, expiresAt: null, opener: null }
  private id: string | null = null
  private gen = 0
  private cancel: (() => void) | null = null
  private listeners = new Set<(state: PairWindowState) => void>()
  private closing = new Set<(reason: PairWindowCloseReason) => void>()
  private readonly events: PairEvents
  private readonly now: () => number
  private readonly schedule: Schedule

  constructor(deps: { events: PairEvents; now?: () => number; schedule?: Schedule }) {
    this.events = deps.events
    this.now = deps.now ?? Date.now
    this.schedule = deps.schedule ?? defaultSchedule
  }

  state(): PairWindowState {
    return { ...this.current }
  }

  /** The random id the Bonjour record carries while the window is open; null when closed. */
  get txtId(): string | null {
    return this.id
  }

  /** Counts openings: a code or advertisement made for one opening must not outlive it. */
  get generation(): number {
    return this.gen
  }

  /**
   * `fresh`: the owner asked for a new code (`rudder pair`). An open window is then replaced by a new one, with a new
   * TXT id and generation, so phones that already offered or tried the old one offer it again and its attempt is void.
   */
  open(opener: PairOpener, options: { fresh?: boolean } = {}): PairWindowState {
    const wasOpen = this.current.open
    const renew = wasOpen && options.fresh === true
    if (renew) for (const listener of [...this.closing]) listener("renewed")
    if (!wasOpen || renew) {
      this.id = randomBytes(4).toString("hex")
      this.gen += 1
    }
    this.cancel?.()
    const expiresAt = this.now() + PAIR_WINDOW_MS
    // The first opener keeps the window; a later open only extends it.
    this.current = { open: true, expiresAt, opener: renew ? opener : (this.current.opener ?? opener) }
    this.cancel = this.schedule(() => this.close("expired"), PAIR_WINDOW_MS)
    this.changed()
    return this.state()
  }

  close(reason: PairWindowCloseReason): void {
    if (!this.current.open) return
    // Before the window says it closed, so what it ends is reported first.
    for (const listener of [...this.closing]) listener(reason)
    this.cancel?.()
    this.cancel = null
    this.id = null
    this.current = { open: false, expiresAt: null, opener: null }
    this.changed(reason)
  }

  onChange(listener: (state: PairWindowState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Called while the window is still open, just before it closes for `reason`. */
  onClosing(listener: (reason: PairWindowCloseReason) => void): () => void {
    this.closing.add(listener)
    return () => this.closing.delete(listener)
  }

  private changed(reason?: PairWindowCloseReason) {
    this.events.emit({
      kind: "window",
      open: this.current.open,
      expiresAt: this.current.expiresAt,
      ...(reason ? { reason } : {}),
    })
    for (const listener of [...this.listeners]) listener(this.state())
  }
}
