import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto"
import { type AppLocale, appLocale } from "./app-locale"
import {
  clipPushText,
  fitPushPayload,
  PUSH_BODY_MAX_CHARS,
  type PushChanges,
  type PushOutcome,
  type PushPayload,
  type PushQuestion,
  type PushReason,
} from "./cards/projector"
import { SELF_DEVICE_KIND } from "./pair"
import { type DeviceRow, previewText, type Store } from "./store"
import { mapConcurrent } from "./worker-pool"

export { fitPushPayload, PUSH_BODY_MAX_CHARS }
export type { PushChanges, PushOutcome, PushPayload, PushQuestion, PushReason }

const PUSH_INFO = "rudder push v1"
const NONCE_BYTES = 12
const TAG_BYTES = 16
export const FIRST_PROMPT_CHARS = 60
export const FIRST_SENTENCE_CHARS = 90
export const MAX_BATCH_SESSIONS = 5
const TICKET_PATTERN = /^[A-Za-z0-9_-]{16,512}$/

const PUSH_KEY_CACHE_LIMIT = 64
const pushKeyCache = new Map<string, Buffer>()

/** Push key for one paired device: HKDF-SHA256 over its 32-byte session key. */
export function pushKey(sessionKeyHex: string): Buffer {
  if (sessionKeyHex.length === 64) {
    const cached = pushKeyCache.get(sessionKeyHex)
    if (cached) return cached
  }
  const ikm = Buffer.from(sessionKeyHex, "hex")
  if (ikm.byteLength !== 32) throw new Error(`session key must be 32 bytes of hex, got ${ikm.byteLength} bytes`)
  const derived = Buffer.from(hkdfSync("sha256", ikm, Buffer.alloc(0), PUSH_INFO, 32))
  if (sessionKeyHex.length === 64) {
    pushKeyCache.set(sessionKeyHex, derived)
    if (pushKeyCache.size > PUSH_KEY_CACHE_LIMIT) pushKeyCache.delete(pushKeyCache.keys().next().value as string)
  }
  return derived
}

/** base64(nonce ‖ AES-256-GCM ciphertext ‖ tag): the layout of CryptoKit's `AES.GCM.SealedBox.combined`. */
export function sealPush(sessionKeyHex: string, payload: PushPayload): string {
  return sealPushPlaintext(sessionKeyHex, fitPushPayload(payload))
}

/** Seals bytes already fitted by `fitted`, so one notice is clipped once however many devices get it. */
export function sealPushPlaintext(sessionKeyHex: string, plaintext: Buffer): string {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv("aes-256-gcm", pushKey(sessionKeyHex), nonce)
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("base64")
}

export function openPush(sessionKeyHex: string, ciphertext: string): PushPayload {
  return JSON.parse(openBytes(sessionKeyHex, ciphertext).toString("utf8")) as PushPayload
}

/** Same box as `sealPush`, but the plaintext is raw UTF-8. Live Activity fields seal through `sealLive`. */
export function sealBytes(sessionKeyHex: string, plaintext: Buffer, aad?: Buffer): string {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv("aes-256-gcm", pushKey(sessionKeyHex), nonce)
  if (aad) cipher.setAAD(aad)
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("base64")
}

export function openBytes(sessionKeyHex: string, ciphertext: string, aad?: Buffer): Buffer {
  const combined = Buffer.from(ciphertext, "base64")
  if (combined.byteLength < NONCE_BYTES + TAG_BYTES) throw new Error("sealed bytes are shorter than a nonce and a tag")
  const nonce = combined.subarray(0, NONCE_BYTES)
  const tag = combined.subarray(combined.byteLength - TAG_BYTES)
  const decipher = createDecipheriv("aes-256-gcm", pushKey(sessionKeyHex), nonce)
  if (aad) decipher.setAAD(aad)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(combined.subarray(NONCE_BYTES, combined.byteLength - TAG_BYTES)), decipher.final()])
}

/**
 * Where a Live Activity field sits: its name in the content-state (or attributes), the session it describes, and the
 * request it belongs to ("" when none). The ids travel in the clear beside the ciphertext, so the push gateway could
 * pair an old sealed `ls` with a current request's id; bound as AAD, such a pair does not open.
 */
export type LiveBinding = { field: LiveField; sessionId: string; requestId?: string }

export type LiveField =
  | "title"
  | "prompt"
  | "agent"
  | "step"
  | "result"
  | "resultCopy"
  | "reason"
  | "approval.tool"
  | "approval.summary"
  | "question.title"
  | "others.title"
  | "others.wait.title"
  | "machineName"
  // v103: line 2's project, and the task list item in progress.
  | "project"
  | "plan"

/** Bumped with any change to what the AAD covers; the phone opens only this version. */
export const LIVE_SEAL_VERSION = "rudder live v2"

/** Each part as a 4-byte big-endian length and its UTF-8 bytes, so no id can run into the next. */
export function liveAad(binding: LiveBinding): Buffer {
  const parts = [LIVE_SEAL_VERSION, binding.field, binding.sessionId, binding.requestId ?? ""].map((part) => Buffer.from(part, "utf8"))
  return Buffer.concat(
    parts.flatMap((part) => {
      const length = Buffer.alloc(4)
      length.writeUInt32BE(part.byteLength)
      return [length, part]
    }),
  )
}

export function sealLive(sessionKeyHex: string, text: string, binding: LiveBinding): string {
  return sealBytes(sessionKeyHex, Buffer.from(text, "utf8"), liveAad(binding))
}

export function openLive(sessionKeyHex: string, ciphertext: string, binding: LiveBinding): string {
  return openBytes(sessionKeyHex, ciphertext, liveAad(binding)).toString("utf8")
}

/**
 * The first sentence of a reply for its done notice: a leading heading gives way to the prose under it, Markdown is
 * stripped like the list preview, and the cut falls after the first 。！？!? or a period before a space.
 */
export function firstSentence(text: string, maxChars = FIRST_SENTENCE_CHARS): string {
  const lines = text.split("\n")
  const prose = lines.findIndex((line) => line.trim() !== "" && !/^\s{0,3}#{1,6}\s/.test(line) && !/^\s*(```|~~~)/.test(line))
  // v115: a line break ends the sentence; a dot ends it only before a blank or the end, so names and paths
  // (`next.js`, `src/auth/redirect.ts`) stay whole. Twin of `CardSentence.first` on the phone.
  const flat = previewText(prose >= 0 ? lines[prose]! : text).replace(/…$/, "")
  const end = flat.search(/[。！？]|[.!?](?=\s|$)/)
  return clipPushText(end >= 0 ? flat.slice(0, end + 1) : flat, maxChars)
}

/** The prompt's first line, for the title fallback. */
export function firstPromptLine(text: string): string | undefined {
  const line = text.split("\n").map((part) => part.trim()).find((part) => part !== "")
  return line ? clipPushText(line, FIRST_PROMPT_CHARS) : undefined
}

export function isPushTicket(value: string): boolean {
  return TICKET_PATTERN.test(value)
}

/** RUDDER_PUSH_GATEWAY: https, or plain http to this machine for the local gateway (`wrangler dev`). */
export function parseGateway(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`RUDDER_PUSH_GATEWAY is not a URL: ${raw}`)
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]"
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(`RUDDER_PUSH_GATEWAY must be https (plain http only to localhost): ${raw}`)
  }
  return url.origin + url.pathname.replace(/\/+$/, "")
}

// A gateway that accepts the connection and never answers would otherwise hold notify() forever.
export const GATEWAY_TIMEOUT_MS = 10_000

export type PushDispatch = {
  collapseId?: string
  includeDevice?: (deviceKey: string) => boolean
}

/**
 * Keeps at most one device row per non-null gateway `push_endpoint` (picking the most recently active row).
 * Rows whose `push_endpoint` is still null are preserved until reconciled or claimed.
 */
export function dedupDevicesByEndpoint<
  T extends Pick<DeviceRow, "id" | "created_at" | "last_seen_at" | "push_endpoint">,
>(devices: readonly T[]): T[] {
  const seenEndpoint = new Map<string, number>()
  const out: T[] = []
  for (const device of devices) {
    const endpoint = device.push_endpoint
    if (!endpoint) {
      out.push(device)
      continue
    }
    const existingIndex = seenEndpoint.get(endpoint)
    if (existingIndex === undefined) {
      seenEndpoint.set(endpoint, out.length)
      out.push(device)
      continue
    }
    const current = out[existingIndex]
    const devSeen = device.last_seen_at ?? device.created_at
    const curSeen = current.last_seen_at ?? current.created_at
    const newer =
      devSeen !== curSeen
        ? devSeen > curSeen
        : device.created_at !== current.created_at
          ? device.created_at > current.created_at
          : device.id > current.id
    if (newer) out[existingIndex] = device
  }
  return out
}

export type PushOptions = {
  gateway: string
  fetch?: typeof fetch
  retryDelayMs?: number
  requestTimeoutMs?: number
  log?: (line: string) => void
  /** How long an approval or question notice the gateway could not take waits before it is tried again. */
  laterDelayMs?: number
  /** How long failed non-approval durable pushes wait before the in-process outbox replay timer retries. */
  outboxDelayMs?: number
  /** Initial backoff before retrying startup endpoint reconciliation after transient failures. */
  reconcileRetryDelayMs?: number
}

/** An approval or question notice waits at most this many later tries (30 s apart by default: about 10 minutes). */
const LATER_TRIES = 20

/** A rate-limited (429) notice waits `laterDelayMs` doubled per try, up to this, or longer when `Retry-After` says so. */
const RATE_LIMITED_MAX_DELAY_MS = 5 * 60_000

/** No `Retry-After` can park a notice longer than this. */
export const RETRY_AFTER_MAX_MS = 4 * RATE_LIMITED_MAX_DELAY_MS

/** Bun treats a timer delay above 2^31 ms as 1 ms, which spins; stay under it. */
export const MAX_TIMER_MS = 2_147_000_000

const RECONCILE_MAX_RETRIES = 4

/** `Retry-After` in ms: delta-seconds or an HTTP date; undefined when absent or unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header?.trim()) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.min(seconds * 1000, RETRY_AFTER_MAX_MS) : undefined
  const at = Date.parse(header)
  return Number.isNaN(at) ? undefined : Math.min(Math.max(0, at - now), RETRY_AFTER_MAX_MS)
}

/** `device.registerPush`'s `platform`. The Mac app takes no pushes. */
export const PUSH_PLATFORMS: ReadonlySet<string> = new Set(["ios", "ipados", "android"])

export function isAndroidPushDevice(device: Pick<DeviceRow, "push_platform">): boolean {
  return device.push_platform === "android"
}

/**
 * Reasons on a gateway 410 that mean the ticket itself is wrong. APNs (push-gateway `GONE_400_REASONS`): the device
 * token belongs to another environment or app. FCM: the app was removed or its token replaced, or the token belongs to
 * another Firebase project. Any other 410 on a Live Activity push is that one card ending. A gateway older than r68
 * sends no reason.
 */
export const BAD_TICKET_REASONS: ReadonlySet<string> = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "UNREGISTERED", "SENDER_ID_MISMATCH"])

/** What a phone asked to be told (v67 A5); absent keys are on. */
export type PushPrefs = { done?: boolean; daemonUpdate?: boolean }

export function devicePushPrefs(device: Pick<DeviceRow, "push_prefs">): PushPrefs {
  if (!device.push_prefs) return {}
  try {
    const parsed = JSON.parse(device.push_prefs) as unknown
    if (typeof parsed !== "object" || parsed === null) return {}
    const { done, daemonUpdate } = parsed as { done?: unknown; daemonUpdate?: unknown }
    return {
      ...(typeof done === "boolean" ? { done } : {}),
      ...(typeof daemonUpdate === "boolean" ? { daemonUpdate } : {}),
    }
  } catch {
    return {}
  }
}

/** Push outbox feature flag (`RUDDER_PUSH_OUTBOX=off` disables durable enqueue/replay). */
export function isPushOutboxEnabled(): boolean {
  const raw = (process.env.RUDDER_PUSH_OUTBOX ?? "").trim().toLowerCase()
  return raw !== "off" && raw !== "false" && raw !== "0"
}

const DURABLE_PUSH_KINDS: ReadonlySet<PushPayload["kind"]> = new Set(["permission", "question", "done", "doneBatch", "resumed"])

export function outboxDeliveryId(deviceId: string, payload: PushPayload): string {
  if (payload.eventId) return `${deviceId}:ev:${payload.eventId}`
  const ref = payload.permissionId ?? payload.questionId ?? payload.sessionId
  return `${deviceId}:tx:${payload.kind}:${ref}:${crypto.randomUUID()}`
}

/** Hands sealed payloads to the push gateway for every device that registered a ticket. */
export class PushNotifier {
  private readonly fetch: typeof fetch
  private readonly retryDelayMs: number
  private readonly requestTimeoutMs: number
  private readonly log: (line: string) => void
  /** The gateway refused this device's ticket and it was cleared; the server tells that phone to register again. */
  onTicketDropped?: (device: DeviceRow, reason: string) => void
  /** Another pairing row lost its push state because its `push_endpoint` moved to a newer pairing on the same phone. */
  onEndpointClaimed?: (superseded: DeviceRow) => void
  /**
   * Whether an approval or question is still waiting for an answer. A notice for one the gateway could not take (it was
   * down) is sent again later while this says yes; without it nothing is sent again.
   */
  stillWaiting?: (payload: PushPayload) => boolean
  private readonly laterDelayMs: number
  private readonly outboxDelayMs: number
  private readonly reconcileRetryDelayMs: number
  private endpointRouteUnsupported = false
  private scopeRefused = false
  /** Per device and collapse id: the newest notice that failed for a gateway reason, and how often it was tried later. */
  private readonly later = new Map<string, { deviceId: string; payload: PushPayload; collapse: string | undefined; tries: number; due: number; outboxId?: string }>()
  private laterTimer: ReturnType<typeof setTimeout> | null = null
  private laterTimerAt = 0
  private outboxTimer: ReturnType<typeof setTimeout> | null = null
  private outboxTimerAt = 0
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null
  private reconcileAttempts = 0
  private readonly inflightOutbox = new Set<string>()
  private readonly shutdownAbort = new AbortController()
  private closed = false

  constructor(
    private readonly store: Store,
    private readonly options: PushOptions,
  ) {
    this.fetch = options.fetch ?? fetch
    this.retryDelayMs = options.retryDelayMs ?? 1000
    this.requestTimeoutMs = options.requestTimeoutMs ?? GATEWAY_TIMEOUT_MS
    this.log = options.log ?? ((line) => console.warn(`${new Date().toISOString()} ${line}`))
    this.laterDelayMs = options.laterDelayMs ?? 30_000
    this.outboxDelayMs = options.outboxDelayMs ?? Math.max(30_000, this.laterDelayMs)
    this.reconcileRetryDelayMs = options.reconcileRetryDelayMs ?? 30_000
  }

  private requestSignal(timeoutMs = this.requestTimeoutMs): AbortSignal {
    return AbortSignal.any([this.shutdownAbort.signal, AbortSignal.timeout(timeoutMs)])
  }

  close() {
    this.closed = true
    this.shutdownAbort.abort()
    if (this.laterTimer) clearTimeout(this.laterTimer)
    this.laterTimer = null
    this.laterTimerAt = 0
    this.later.clear()
    if (this.outboxTimer) clearTimeout(this.outboxTimer)
    this.outboxTimer = null
    this.outboxTimerAt = 0
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer)
    this.reconcileTimer = null
    this.inflightOutbox.clear()
  }

  private scheduleOutboxReplay() {
    if (this.closed || !isPushOutboxEnabled()) return
    const excludeIds: string[] = [...this.inflightOutbox]
    for (const entry of this.later.values()) {
      if (entry.outboxId) excludeIds.push(entry.outboxId)
    }
    const nextAt = this.store.outbox.nextDueAt(Date.now(), excludeIds)
    if (nextAt === null) {
      if (this.outboxTimer) {
        clearTimeout(this.outboxTimer)
        this.outboxTimer = null
        this.outboxTimerAt = 0
      }
      return
    }
    const now = Date.now()
    const due = Math.max(now + 1, nextAt)
    if (this.outboxTimer && this.outboxTimerAt <= due) return
    if (this.outboxTimer) clearTimeout(this.outboxTimer)
    this.outboxTimerAt = due
    this.outboxTimer = setTimeout(
      () => {
        this.outboxTimer = null
        this.outboxTimerAt = 0
        void this.replayPendingOutbox()
      },
      Math.min(Math.max(1, due - now), MAX_TIMER_MS),
    )
    this.outboxTimer.unref?.()
  }

  /**
   * The gateway was unreachable, failed (5xx) twice, or rate-limited the push (429): an answerable notice is kept to
   * send again after `delayMs`.
   */
  private keepForLater(
    device: DeviceRow,
    payload: PushPayload,
    collapse: string | undefined,
    tries: number,
    delayMs = this.laterDelayMs,
    outboxId?: string,
  ): boolean {
    if (this.closed) return false
    if ((payload.kind !== "permission" && payload.kind !== "question") || !this.stillWaiting || tries >= LATER_TRIES) return false
    const key = `${device.id}\0${collapse ?? payload.permissionId ?? payload.questionId ?? ""}`
    const due = Date.now() + delayMs
    this.later.set(key, { deviceId: device.id, payload, collapse, tries: tries + 1, due, outboxId })
    this.scheduleLater(due)
    return true
  }

  private scheduleLater(due: number) {
    if (this.closed) return
    if (this.laterTimer && this.laterTimerAt <= due) return
    if (this.laterTimer) clearTimeout(this.laterTimer)
    this.laterTimerAt = due
    this.laterTimer = setTimeout(() => void this.sendLater(), Math.min(Math.max(0, due - Date.now()), MAX_TIMER_MS))
    this.laterTimer.unref?.()
  }

  private async sendLater() {
    this.laterTimer = null
    if (this.closed) return
    const now = Date.now()
    const due = [...this.later.entries()].filter(([, entry]) => entry.due <= now)
    for (const [key] of due) this.later.delete(key)
    const next = Math.min(...[...this.later.values()].map((entry) => entry.due))
    if (Number.isFinite(next)) this.scheduleLater(next)
    if (due.length === 0) return
    const devices = new Map(this.store.listDevices().map((device) => [device.id, device]))
    await Promise.all(
      due.map(async ([, entry]) => {
        if (this.closed) return
        const device = devices.get(entry.deviceId)
        if (!device?.push_token || !this.stillWaiting?.(entry.payload)) {
          if (entry.outboxId) this.store.outbox.cancelById(entry.outboxId)
          return
        }
        await this.send(device, entry.payload, entry.collapse, entry.tries, undefined, entry.outboxId)
      }),
    )
  }

  /** Replays due durable notifications recorded in `push_outbox` (e.g. after daemon restart). */
  async replayPendingOutbox(options: { nowMs?: number; limit?: number; ignoreBackoff?: boolean } = {}): Promise<number> {
    if (this.closed || !isPushOutboxEnabled()) return 0
    const nowMs = options.nowMs ?? Date.now()
    const due = this.store.outbox.listDue(nowMs, options.limit ?? 50, { ignoreBackoff: options.ignoreBackoff })
    if (due.length === 0) {
      this.store.outbox.pruneOld(nowMs)
      this.scheduleOutboxReplay()
      return 0
    }
    const actionable = due.filter((row) => !this.inflightOutbox.has(row.delivery_id))
    if (actionable.length === 0) {
      this.scheduleOutboxReplay()
      return 0
    }
    const devices = new Map(
      this.store
        .listDevices()
        .filter((device) => device.push_token && device.kind !== SELF_DEVICE_KIND)
        .map((device) => [device.id, device]),
    )
    let attempted = 0
    let changed = false
    for (const row of actionable) {
      if (this.closed) break
      if (this.inflightOutbox.has(row.delivery_id)) continue
      const device = devices.get(row.device_id)
      if (!device?.push_token) {
        this.store.outbox.cancelById(row.delivery_id, nowMs)
        changed = true
        continue
      }
      let payload: PushPayload
      try {
        payload = JSON.parse(row.payload_json) as PushPayload
      } catch {
        this.store.outbox.markFailed(row.delivery_id, nowMs, "corrupt outbox payload", 1, nowMs)
        changed = true
        continue
      }
      if ((payload.kind === "permission" || payload.kind === "question") && this.stillWaiting && !this.stillWaiting(payload)) {
        this.store.outbox.cancelById(row.delivery_id, nowMs)
        changed = true
        continue
      }
      const finished = payload.kind === "done" || payload.kind === "doneBatch" || payload.kind === "resumed"
      if (finished && devicePushPrefs(device).done === false) {
        this.store.outbox.cancelById(row.delivery_id, nowMs)
        changed = true
        continue
      }
      attempted += 1
      await this.send(device, payload, row.collapse_id ?? undefined, row.attempts, undefined, row.delivery_id)
    }
    if (!this.closed) {
      if (attempted > 0 || changed) this.store.outbox.pruneOld(nowMs)
      this.scheduleOutboxReplay()
    }
    return attempted
  }

  get gateway(): string {
    return this.options.gateway
  }

  /**
   * Records a gateway-returned `push_endpoint` for `deviceId`/`ticket` and notifies `onEndpointClaimed` for every
   * superseded pairing row whose push state was cleared.
   */
  applyEndpoint(deviceId: string, ticket: string, endpoint: string, mode: "claim" | "backfill" = "claim"): DeviceRow[] {
    if (!endpoint) return []
    const superseded = this.store.setDevicePushEndpoint(deviceId, ticket, endpoint, mode)
    for (const old of superseded) this.onEndpointClaimed?.(old)
    return superseded
  }

  /**
   * Resolves a device's opaque gateway `push_endpoint` via `POST /v1/ticket-endpoint` and reconciles conflicts.
   * Safe to call on push registration and startup; automatically backs off if the gateway lacks this route (404).
   */
  async resolveEndpoint(device: DeviceRow, mode: "claim" | "backfill" = "claim"): Promise<string | null> {
    const outcome = await this.resolveEndpointOutcome(device, mode)
    return outcome.endpoint
  }

  private async resolveEndpointOutcome(device: DeviceRow, mode: "claim" | "backfill"): Promise<{ endpoint: string | null; retryable: boolean }> {
    const ticket = device.push_token
    if (this.closed || !ticket || this.endpointRouteUnsupported) return { endpoint: null, retryable: false }
    let response: Response
    try {
      response = await this.fetch(`${this.options.gateway}/v1/ticket-endpoint`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket, scope: this.store.pushScope() }),
        signal: this.requestSignal(),
      })
    } catch (error) {
      if (this.closed) return { endpoint: null, retryable: false }
      this.log(`push: device ${device.id} endpoint lookup failed: ${error instanceof Error ? error.message : String(error)}`)
      return { endpoint: null, retryable: true }
    }
    if (this.closed) {
      void response.body?.cancel().catch(() => undefined)
      return { endpoint: null, retryable: false }
    }
    if (response.status === 404) {
      this.endpointRouteUnsupported = true
      this.log("push: gateway does not support /v1/ticket-endpoint (404); endpoint backfill disabled")
      void response.body?.cancel().catch(() => undefined)
      return { endpoint: null, retryable: false }
    }
    const reply = (await response.json().catch(() => ({}))) as { endpoint?: string; error?: string; reason?: string; message?: string }
    if (this.closed) return { endpoint: null, retryable: false }
    if (response.status === 410 || (response.status === 400 && reply.error === "bad_ticket")) {
      const reason = reply.reason ?? reply.error ?? String(response.status)
      if (this.store.clearDevicePushToken(device.id, ticket)) this.onTicketDropped?.(device, reason)
      this.log(`push: device ${device.id} ticket dropped on endpoint lookup (${reason})`)
      return { endpoint: null, retryable: false }
    }
    if (!response.ok) {
      this.log(`push: device ${device.id} endpoint lookup failed with ${response.status} ${reply.error ?? ""} ${reply.message ?? ""}`.trimEnd())
      return { endpoint: null, retryable: response.status === 429 || response.status >= 500 }
    }
    if (typeof reply.endpoint !== "string" || !reply.endpoint) {
      this.log(`push: device ${device.id} endpoint lookup returned no endpoint`)
      return { endpoint: null, retryable: false }
    }
    this.applyEndpoint(device.id, ticket, reply.endpoint, mode)
    return { endpoint: reply.endpoint, retryable: false }
  }

  /** Backfills missing `push_endpoint` values at startup and cleans up pre-existing duplicate phone pairings. */
  async reconcileEndpoints(): Promise<void> {
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer)
      this.reconcileTimer = null
    }
    if (this.closed || this.endpointRouteUnsupported) return
    this.store.pushScope()
    const candidates = this.store
      .listDevices()
      .filter((device) => device.push_token && !device.push_endpoint && device.kind !== SELF_DEVICE_KIND)
    let retryableFailure = false
    if (candidates.length > 0 && !this.closed && !this.endpointRouteUnsupported) {
      // Probe one device first so gateways without /v1/ticket-endpoint (404) stop after a single request.
      const first = await this.resolveEndpointOutcome(candidates[0]!, "backfill")
      if (first.retryable) retryableFailure = true
    }
    if (candidates.length > 1 && !this.closed && !this.endpointRouteUnsupported) {
      await mapConcurrent(candidates.slice(1), 4, async (device) => {
        if (this.closed || this.endpointRouteUnsupported) return
        const outcome = await this.resolveEndpointOutcome(device, "backfill")
        if (outcome.retryable) retryableFailure = true
      })
    }
    if (this.closed || this.endpointRouteUnsupported) return
    if (retryableFailure && this.reconcileAttempts < RECONCILE_MAX_RETRIES) {
      const remaining = this.store
        .listDevices()
        .some((device) => device.push_token && !device.push_endpoint && device.kind !== SELF_DEVICE_KIND)
      if (remaining) {
        const delay = Math.min(this.reconcileRetryDelayMs * 2 ** this.reconcileAttempts, MAX_TIMER_MS)
        this.reconcileAttempts += 1
        this.reconcileTimer = setTimeout(() => {
          this.reconcileTimer = null
          void this.reconcileEndpoints()
        }, delay)
        this.reconcileTimer.unref?.()
      }
      return
    }
    if (!retryableFailure) this.reconcileAttempts = 0
  }

  /**
   * Never throws: a push that cannot be delivered is logged, the agent turn goes on. A phone that turned off
   * 「做完或失败」 (`push_prefs.done: false`) gets no done or doneBatch.
   */
  async notify(payload: PushPayload, options: PushDispatch = {}): Promise<void> {
    await this.notifyEach((device) => localizeFallbackPayload(payload, device), options)
  }

  /** `notify` with a payload made for each device (its own language, say); the same devices receive it. */
  async notifyEach(make: (device: DeviceRow) => PushPayload, options: PushDispatch = {}): Promise<void> {
    if (this.closed) return
    // The Mac app shows its own notifications; it never gets a lock-screen push even if it registered a ticket.
    const eligible = this.store
      .listDevices()
      .filter((device) => device.push_token && device.kind !== SELF_DEVICE_KIND && (options.includeDevice?.(device.session_key) ?? true))
    const devices = dedupDevicesByEndpoint(eligible)
    if (devices.length === 0) return
    const sentAt = Date.now()
    // Devices that get the same payload (most notices) share one fitted plaintext.
    const fittedFor = new Map<string, Buffer | null>()
    await Promise.all(
      devices.map((device) => {
        const payload = make(device)
        // A watch is not an account member: it is never told that another device signed in or that account security changed.
        if (device.kind === "watch" && (payload.kind === "deviceAdded" || payload.kind === "accountSecurity")) return undefined
        if (payload.kind === "daemonUpdate" && (device.kind === "watch" || devicePushPrefs(device).daemonUpdate === false)) return undefined
        const finished = payload.kind === "done" || payload.kind === "doneBatch" || payload.kind === "resumed"
        if (finished && devicePushPrefs(device).done === false) return undefined
        const stamped = { ...payload, sentAt: payload.sentAt ?? sentAt }
        const shape = JSON.stringify(stamped)
        let plaintext = fittedFor.get(shape)
        if (plaintext === undefined) {
          try {
            plaintext = fitPushPayload(stamped)
          } catch (error) {
            plaintext = null
            this.log(`push: ${stamped.kind} could not be fitted: ${error instanceof Error ? error.message : String(error)}`)
          }
          fittedFor.set(shape, plaintext)
        }
        if (plaintext === null) return undefined
        return this.send(device, stamped, options.collapseId, 0, plaintext)
      }),
    )
  }

  /**
   * A silent push to a watch row (watch tickets only; the gateway answers 400 for any other). `data` is already sealed
   * and rides beside the ticket, never as `ciphertext`. A 400 is logged and not tried again; nothing is kept for later.
   * Resolves true only once the gateway accepted the push.
   */
  async background(device: DeviceRow, data: string | undefined, collapseId?: string): Promise<boolean> {
    const ticket = device.push_token
    if (this.closed || !ticket) return false
    const body = JSON.stringify({ kind: "background", ticket, data, collapseId })
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (this.closed) return false
      const last = attempt === 2
      let response: Response
      try {
        response = await this.fetch(`${this.options.gateway}/v1/push`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: this.requestSignal(),
        })
      } catch (error) {
        if (this.closed) return false
        if (!last) {
          await Bun.sleep(this.retryDelayMs)
          if (this.closed) return false
          continue
        }
        this.log(`push: device ${device.id} background push, unreachable gateway ${this.options.gateway}: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
      if (this.closed) {
        void response.body?.cancel().catch(() => undefined)
        return false
      }
      if (response.ok) {
        void response.body?.cancel().catch(() => undefined)
        return true
      }
      const reply = (await response.json().catch(() => ({}))) as { error?: string; status?: number; reason?: string }
      if (this.closed) return false
      if (response.status === 410 || (response.status === 400 && reply.error === "bad_ticket")) {
        const reason = reply.reason ?? reply.error ?? String(response.status)
        if (this.store.clearDevicePushToken(device.id, ticket)) this.onTicketDropped?.(device, reason)
        this.log(`push: device ${device.id} ticket dropped (${reason}); the app is told to register again`)
        return false
      }
      if (response.status >= 500 && !last) {
        await Bun.sleep(this.retryDelayMs)
        if (this.closed) return false
        continue
      }
      this.log(`push: device ${device.id} background push failed with ${response.status} ${reply.error ?? ""} ${reply.reason ?? ""}`.trimEnd())
      return false
    }
    return false
  }

  /** `laterTries`: how many times this notice was already tried again after a gateway failure. */
  private async send(
    device: DeviceRow,
    payload: PushPayload,
    collapse: string | undefined,
    laterTries = 0,
    plaintext?: Buffer,
    existingOutboxId?: string,
  ) {
    if (this.closed) return
    const ticket = device.push_token as string
    // A session's turn-end notices replace each other: only the latest reply matters.
    const collapseId =
      collapse ?? payload.permissionId ?? payload.questionId ?? (payload.kind === "done" ? `done-${payload.sessionId}` : payload.kind === "deviceAdded" ? `device-${payload.memberId}` : undefined)
    const useOutbox = isPushOutboxEnabled() && (existingOutboxId !== undefined || DURABLE_PUSH_KINDS.has(payload.kind))
    const outboxId = useOutbox ? (existingOutboxId ?? outboxDeliveryId(device.id, payload)) : undefined
    if (outboxId) {
      if (this.inflightOutbox.has(outboxId)) return
      if (existingOutboxId !== undefined) {
        const row = this.store.outbox.get(outboxId)
        if (row?.status !== "pending") return
      } else {
        const inserted = this.store.outbox.enqueue({
          deliveryId: outboxId,
          deviceId: device.id,
          sessionId: payload.sessionId || null,
          kind: payload.kind,
          payloadJson: JSON.stringify(payload),
          collapseId: collapseId ?? null,
        })
        if (!inserted) {
          const row = this.store.outbox.get(outboxId)
          if (row?.status !== "pending") return
        }
      }
      this.inflightOutbox.add(outboxId)
    }
    try {
      let ciphertext: string
      try {
        ciphertext = sealPushPlaintext(device.session_key, plaintext ?? fitPushPayload(payload))
      } catch (error) {
        if (outboxId) this.store.outbox.markFailed(outboxId, Date.now(), error instanceof Error ? error.message : String(error), 1)
        return this.log(`push: device ${device.id} ${payload.kind} could not be sealed: ${error instanceof Error ? error.message : String(error)}`)
      }
      let droppedScope = false
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (this.closed) return
        const last = attempt === 2
        const scope = this.scopeRefused || droppedScope || device.push_endpoint ? undefined : this.store.pushScope()
        const body = JSON.stringify({ ticket, ciphertext, collapseId, ...(scope ? { scope } : {}) })
        let response: Response
        try {
          response = await this.fetch(`${this.options.gateway}/v1/push`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
            signal: this.requestSignal(),
          })
        } catch (error) {
          if (this.closed) return
          const reason = error instanceof Error ? error.message : String(error)
          if (!last) {
            await Bun.sleep(this.retryDelayMs)
            if (this.closed) return
            continue
          }
          const canKeep = (payload.kind === "permission" || payload.kind === "question") && Boolean(this.stillWaiting) && laterTries < LATER_TRIES
          const failWaitMs = canKeep ? this.laterDelayMs : this.outboxDelayMs
          const nextStatus = outboxId
            ? this.store.outbox.markFailed(outboxId, Date.now() + failWaitMs, reason, LATER_TRIES)
            : "pending"
          if (nextStatus === "pending") {
            this.keepForLater(device, payload, collapse, laterTries, failWaitMs, outboxId)
          }
          return this.log(`push: device ${device.id} unreachable gateway ${this.options.gateway}: ${reason}`)
        }
        if (this.closed) {
          void response.body?.cancel().catch(() => undefined)
          return
        }
        if (response.ok) {
          const okReply = (await response.json().catch(() => ({}))) as { endpoint?: string }
          if (this.closed) return
          if (outboxId) this.store.outbox.markDelivered(outboxId)
          if (typeof okReply.endpoint === "string" && okReply.endpoint) {
            this.applyEndpoint(device.id, ticket, okReply.endpoint, "backfill")
          }
          return
        }
        const reply = (await response.json().catch(() => ({}))) as { error?: string; status?: number; reason?: string; detail?: string; message?: string }
        if (this.closed) return
        if (response.status === 400 && scope && !droppedScope && `${reply.error ?? ""} ${reply.reason ?? ""} ${reply.detail ?? ""} ${reply.message ?? ""}`.includes("scope")) {
          if (!this.scopeRefused) {
            this.log(`push: gateway rejected scope (${reply.message ?? reply.error ?? "400"}); endpoint attachment disabled until restart`)
          }
          this.scopeRefused = true
          droppedScope = true
          attempt--
          continue
        }
        if (response.status === 410 || (response.status === 400 && reply.error === "bad_ticket")) {
          const reason = reply.reason ?? reply.error ?? String(response.status)
          if (outboxId) this.store.outbox.cancelById(outboxId)
          if (this.store.clearDevicePushToken(device.id, ticket)) this.onTicketDropped?.(device, reason)
          return this.log(`push: device ${device.id} ticket dropped (${reason}); the app is told to register again`)
        }
        if (response.status === 429) {
          // Backing off, not the immediate second try: that one would be rate-limited too.
          const canKeep = (payload.kind === "permission" || payload.kind === "question") && Boolean(this.stillWaiting) && laterTries < LATER_TRIES
          const baseDelay = canKeep ? this.laterDelayMs : this.outboxDelayMs
          const backoff = Math.min(baseDelay * 2 ** laterTries, RATE_LIMITED_MAX_DELAY_MS)
          const waitMs = Math.max(backoff, retryAfterMs(response.headers.get("retry-after")) ?? 0)
          const nextStatus = outboxId
            ? this.store.outbox.markFailed(outboxId, Date.now() + waitMs, `429 ${reply.error ?? ""}`.trim(), LATER_TRIES)
            : "pending"
          if (nextStatus === "pending") {
            this.keepForLater(device, payload, collapse, laterTries, waitMs, outboxId)
          }
        }
        if (response.status >= 500 && !last) {
          await Bun.sleep(this.retryDelayMs)
          if (this.closed) return
          continue
        }
        if (response.status >= 500) {
          const canKeep = (payload.kind === "permission" || payload.kind === "question") && Boolean(this.stillWaiting) && laterTries < LATER_TRIES
          const failWaitMs = canKeep ? this.laterDelayMs : this.outboxDelayMs
          const nextStatus = outboxId
            ? this.store.outbox.markFailed(outboxId, Date.now() + failWaitMs, `${response.status} ${reply.error ?? ""}`.trim(), LATER_TRIES)
            : "pending"
          if (nextStatus === "pending") {
            this.keepForLater(device, payload, collapse, laterTries, failWaitMs, outboxId)
          }
        } else if (response.status !== 429 && outboxId) {
          this.store.outbox.markFailed(outboxId, Date.now(), `${response.status} ${reply.error ?? ""}`.trim(), 1)
        }
        return this.log(
          `push: device ${device.id} failed with ${response.status} ${reply.error ?? ""} ${reply.status ?? ""} ${reply.reason ?? ""}`.trimEnd(),
        )
      }
    } finally {
      if (outboxId) {
        this.inflightOutbox.delete(outboxId)
        if (!this.closed) this.scheduleOutboxReplay()
      }
    }
  }
}

function deviceLocale(device: Pick<DeviceRow, "live_start" | "locale">): AppLocale {
  if (typeof device.locale === "string" && device.locale.trim()) return appLocale(device.locale)
  try {
    const start = device.live_start ? (JSON.parse(device.live_start) as { locale?: unknown }) : null
    return appLocale(start?.locale)
  } catch {
    return appLocale(undefined)
  }
}

function batchDoneTitle(count: number, locale: AppLocale): string {
  switch (locale) {
    case "zh-Hans": return `${count} 个会话已完成`
    case "zh-Hant": return `${count} 個對話已完成`
    case "en": return count === 1 ? "1 session finished" : `${count} sessions finished`
    case "de": return count === 1 ? "1 Sitzung abgeschlossen" : `${count} Sitzungen abgeschlossen`
    case "fr": return count === 1 ? "1 session terminée" : `${count} sessions terminées`
    case "ja": return `${count} 件のセッションが完了しました`
    case "ko": return `세션 ${count}개가 완료됐어요`
    case "es-419": return count === 1 ? "1 sesión terminada" : `${count} sesiones terminadas`
  }
}

function resumedLimitBody(sessionTitle: string, locale: AppLocale): string {
  const title = sessionTitle.trim()
  switch (locale) {
    case "zh-Hans": return title ? `额度已恢复，「${title}」已自动继续` : "额度已恢复，已自动继续"
    case "zh-Hant": return title ? `額度已恢復，「${title}」已自動繼續` : "額度已恢復，已自動繼續"
    case "en": return title ? `Usage limit reset — ${title} resumed automatically` : "Usage limit reset — resumed automatically"
    case "de": return title ? `Kontingent zurückgesetzt – ${title} läuft automatisch weiter` : "Kontingent zurückgesetzt – läuft automatisch weiter"
    case "fr": return title ? `Quota réinitialisé — ${title} a repris automatiquement` : "Quota réinitialisé — reprise automatique"
    case "ja": return title ? `上限がリセットされ、${title} を自動で再開しました` : "上限がリセットされ、自動で再開しました"
    case "ko": return title ? `한도가 초기화되어 ${title} 작업을 자동으로 이어서 진행해요` : "한도가 초기화되어 자동으로 이어서 진행해요"
    case "es-419": return title ? `Límite restablecido — ${title} se reanudó automáticamente` : "Límite restablecido — se reanudó automáticamente"
  }
}

export function localizeFallbackPayload(payload: PushPayload, device: Pick<DeviceRow, "live_start">): PushPayload {
  const locale = deviceLocale(device)
  if (payload.kind === "doneBatch" && payload.count !== undefined && payload.title === `${payload.count} 个会话已完成`) {
    return { ...payload, title: batchDoneTitle(payload.count, locale) }
  }
  if (payload.kind === "resumed" && payload.resume === "limit" && payload.body === "Usage limit reset; continuing where it left off.") {
    return { ...payload, body: resumedLimitBody(payload.title, locale) }
  }
  return payload
}
