import { firstSentence as cardSentence, BAD_TICKET_REASONS, GATEWAY_TIMEOUT_MS, isPushTicket, type PushChanges, type PushReason } from "./push"
import type { PhoneCopy } from "./phone-copy"
import type { DeviceRow, LiveActivityRow, Store } from "./store"

/** Unix seconds of 2001-01-01. `content-state` dates are unix seconds minus this; APNs header dates are not. */
export const SWIFT_REFERENCE_UNIX = 978_307_200
/** The longest result copy (JSON) a card carries; the content-state shares APNs' 4 KB with everything else. */
export const RESULT_COPY_CHARS = 600
const ACTIVITY_TOKEN = /^[0-9a-fA-F]{32,400}$/

export type LiveTurnEnd = {
  phase: "done" | "failed" | "interrupted"
  result?: string
  /** why the turn failed (r48) and what it changed (r47), for the per-computer card. */
  reason?: PushReason
  changes?: PushChanges
  /** The r66 guard stopped a silent agent: the card tells it as a failure, like the notification. */
  silent?: boolean
  /** A failed turn's `result` as phone copy, so the card words it in the phone's language like the notification. */
  copy?: PhoneCopy
  /** True when the caller provides an atomic fallback payload for the gateway to deliver if Live Activity fails. */
  atomicFallback?: boolean
}

export type LiveActivityOptions = {
  gateway: string | null
  fetch?: typeof fetch
  requestTimeoutMs?: number
  log?: (line: string) => void
  /** The gateway refused the device's ticket on a card push and it was cleared (same as `PushNotifier.onTicketDropped`). */
  onTicketDropped?: (device: DeviceRow, reason: string) => void
}

type RegisterInput = {
  sessionId: string
  activityId: string
  pushToken: string
  keepSeconds: number
  locale: string
  deviceKey: string | undefined
}

/**
 * Legacy per-session Live Activity scavenger (`RudderActivityAttributes`).
 * Kept for one transition release so any older client registering or retaining a per-session card is immediately
 * ended without persisting rows, arming timers, or creating zombie cards.
 */
export class LiveActivityNotifier {
  private readonly fetch: typeof fetch
  private readonly requestTimeoutMs: number
  private readonly log: (line: string) => void

  constructor(
    private readonly store: Store,
    private readonly options: LiveActivityOptions,
  ) {
    this.fetch = options.fetch ?? fetch
    this.requestTimeoutMs = options.requestTimeoutMs ?? GATEWAY_TIMEOUT_MS
    this.log = options.log ?? ((line) => console.warn(line))
  }

  register(input: RegisterInput): { ok: true; ended: true; legacyRetired: true } {
    if (!input.deviceKey) fail("device key required", "unauthorized")
    if (!ACTIVITY_TOKEN.test(input.pushToken)) fail("pushToken must be 32–400 hex characters", "invalid")
    if (!input.activityId) fail("activityId required", "invalid")
    this.store.deleteLiveActivityByKeys(input.sessionId, input.activityId)
    const row: LiveActivityRow = {
      session_id: input.sessionId,
      activity_id: input.activityId,
      push_token: input.pushToken,
      device_key: input.deviceKey,
      keep_seconds: 0,
      locale: input.locale,
      started_at: Date.now(),
    }
    void this.pushEnd(row)
    return { ok: true, ended: true, legacyRetired: true }
  }

  async end(activityId: string, deviceKey?: string): Promise<{ ok: true }> {
    const row = this.store.liveActivityByActivity(activityId)
    if (!row || (deviceKey !== undefined && row.device_key !== deviceKey)) return { ok: true }
    this.store.deleteLiveActivityByKeys(row.session_id, row.activity_id)
    await this.pushEnd(row)
    return { ok: true }
  }

  close() {}

  /** Startup cleanup: end any leftover per-session rows in APNs and clear `live_activities`. */
  async abandonAll() {
    const rows = this.store.listLiveActivities()
    if (rows.length === 0) return
    this.store.deleteAllLiveActivities()
    if (this.options.gateway) {
      await Promise.all(rows.map((row) => this.pushEnd(row)))
    }
  }

  private async pushEnd(row: LiveActivityRow) {
    if (!this.options.gateway) return
    const device = this.store.deviceByKey(row.device_key)
    const ticket = device?.push_token
    if (!device || !ticket || !isPushTicket(ticket)) return
    const nowSec = Math.floor(Date.now() / 1000)
    const swiftNow = Date.now() / 1000 - SWIFT_REFERENCE_UNIX
    const payload = JSON.stringify({
      ticket,
      kind: "liveactivity",
      token: row.push_token,
      priority: 10,
      event: "end",
      contentState: {
        phase: "interrupted",
        seq: 1_000_000,
        toolCount: 0,
        updatedAt: swiftNow,
        endedAt: swiftNow,
        dismissAt: nowSec - SWIFT_REFERENCE_UNIX,
      },
      staleDate: nowSec + 300,
      relevanceScore: 20,
      dismissalDate: nowSec,
    })
    for (let attempt = 1; attempt <= 2; attempt++) {
      let response: Response
      try {
        response = await this.fetch(`${this.options.gateway}/v1/push`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: payload,
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        })
      } catch (error) {
        if (attempt === 1) continue
        const reason = error instanceof Error ? error.message : String(error)
        this.log(`live-activity: legacy end gateway unreachable: ${reason}`)
        return
      }
      if (response.ok) {
        void response.body?.cancel().catch(() => undefined)
        return
      }
      if (response.status >= 500 && attempt === 1) {
        void response.body?.cancel().catch(() => undefined)
        continue
      }
      const reply = (await response.json().catch(() => ({}))) as { error?: string; reason?: string }
      if ((response.status === 410 && reply.reason && BAD_TICKET_REASONS.has(reply.reason)) || (response.status === 400 && reply.error === "bad_ticket")) {
        if (this.store.clearDevicePushToken(device.id, ticket)) {
          this.options.onTicketDropped?.(device, reply.reason ?? reply.error ?? "bad_ticket")
        }
      }
      return
    }
  }
}

/** The per-session island's result: the card's first sentence (push.ts), without its full stop. */
export function firstSentence(text: string): string {
  return cardSentence(text, Number.MAX_SAFE_INTEGER).replace(/[。.]$/, "").trim()
}

function fail(message: string, code: string): never {
  throw Object.assign(new Error(message), { code })
}
