import type { Frame } from "../protocol"
import { parseReplyCardAnswer, type ReplyCardAnswer } from "../cards/reply-card"
import { WATCH_WAIT_MAX_S, type ChangeFeed } from "./changes"
import { parseThumbWidth, thumbResponse, type ThumbOutcome } from "./thumbs"
import { clipWatchText } from "./view"
import type { DeviceKind, DeviceRow, Store } from "../store"

/** The only methods a watch key may call over `POST /v1/watch/rpc`. */
export const WATCH_METHODS = ["watch.home", "watch.session", "message.send", "message.steer", "permission.respond", "question.respond", "device.registerPush"] as const
export type WatchMethod = (typeof WATCH_METHODS)[number]
export const WATCH_RPC_BODY_LIMIT = 16 * 1024

export type Actor = { deviceId: string; kind: DeviceKind | string; via?: string }
export type WatchReply = { status: number; json?: unknown; bytes?: Uint8Array; contentType?: string }

const fail = (code: string, message: string) => Object.assign(new Error(message), { code })
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

function text(params: Record<string, unknown>, key: string, max = 1_000_000): string {
  const value = params[key]
  if (typeof value !== "string" || !value || value.length > max) throw fail("invalid", `${key} must be a non-empty string`)
  return value
}

function refuse(params: Record<string, unknown>, keys: string[]) {
  for (const key of keys) if (key in params) throw fail("invalid", `${key} is not available on a watch`)
}

/** Copies only the fields a watch may send; throws `invalid` for anything that would widen the call. */
export function sanitizeWatchParams(method: WatchMethod, params: unknown): Record<string, unknown> {
  if (params !== undefined && !isRecord(params)) throw fail("invalid", "params must be an object")
  const input = params ?? {}
  switch (method) {
    case "watch.home":
      return {}
    case "watch.session":
      return { sessionId: text(input, "sessionId"), ...(input.receiptId === undefined ? {} : { receiptId: text(input, "receiptId", 128) }) }
    case "message.send": {
      refuse(input, ["attachments", "fireAt", "answer"])
      let replyCardAnswer: ReplyCardAnswer | undefined
      if (input.replyCardAnswer !== undefined) {
        replyCardAnswer = parseReplyCardAnswer(input.replyCardAnswer)
        if (!replyCardAnswer) throw fail("invalid", "replyCardAnswer is invalid")
      }
      return {
        sessionId: text(input, "sessionId"),
        text: text(input, "text"),
        clientMessageId: text(input, "clientMessageId", 128),
        ...(replyCardAnswer ? { replyCardAnswer } : {}),
      }
    }
    case "message.steer": {
      refuse(input, ["text"])
      const action = input.action === undefined ? "cancel" : input.action
      if (action !== "cancel") throw fail("invalid", "watch may only cancel a turn")
      return {
        sessionId: text(input, "sessionId"),
        action: "cancel",
        ...(input.expectedTurnId === undefined ? {} : { expectedTurnId: text(input, "expectedTurnId", 128) }),
      }
    }
    case "permission.respond":
      // The legacy `allow` could pick an `*_always` option; a watch names its option.
      refuse(input, ["allow"])
      return { id: text(input, "id"), optionId: text(input, "optionId") }
    case "question.respond": {
      const id = text(input, "id")
      const sessionId = typeof input.sessionId === "string" ? { sessionId: input.sessionId } : {}
      const hasSpec = "answerSpecVersion" in input || "specSelections" in input
      if (hasSpec) {
        if ("selections" in input) throw fail("invalid", "selections and specSelections cannot be combined")
        if (typeof input.answerSpecVersion !== "number" || !Number.isSafeInteger(input.answerSpecVersion) || input.answerSpecVersion < 1) {
          throw fail("invalid", "answerSpecVersion must be a positive integer")
        }
        if (!isRecord(input.specSelections)) throw fail("invalid", "specSelections must be an object")
        return { id, ...sessionId, answerSpecVersion: input.answerSpecVersion, specSelections: input.specSelections }
      }
      if (!isRecord(input.selections) && !Array.isArray(input.selections)) throw fail("invalid", "selections must be an object or array")
      return { id, ...sessionId, selections: input.selections }
    }
    case "device.registerPush":
      if ("liveStart" in input) throw fail("unsupported", "a watch does not take live activities")
      return { ticket: text(input, "ticket"), ...(input.prefs !== undefined ? { prefs: input.prefs } : {}) }
  }
}

/**
 * The watch row a phone may act for, or throws: `forbidden` (caller not a phone, method not allowlisted, watch not this
 * phone's), `watch_removed` (no such watch). `target` is the `onBehalfOf` value, a watch's device id.
 */
export function resolveOnBehalf(store: Store, caller: DeviceRow, method: string, target: unknown): DeviceRow {
  if (caller.kind !== "phone") throw fail("forbidden", "only a phone may act for a watch")
  if (!(WATCH_METHODS as readonly string[]).includes(method)) throw fail("forbidden", `${method} is not available on a watch`)
  const watch = typeof target === "string" && target ? store.deviceById(target) : null
  if (!watch || watch.kind !== "watch") throw fail("watch_removed", "that watch is no longer paired")
  const linked = watch.invited_by === caller.id || (watch.account_member_id != null && caller.account_member_id != null)
  if (!linked) throw fail("forbidden", "that watch does not belong to this phone")
  return watch
}

export function statusForCode(code: string): number {
  switch (code) {
    case "invalid": return 400
    case "unauthorized": return 401
    case "forbidden": return 403
    case "not_found":
    case "unknown_method": return 404
    case "conflict":
    case "busy": return 409
    case "unsupported": return 501
    default: return 500
  }
}

export function toResponse(reply: WatchReply): Response {
  if (reply.bytes) return new Response(reply.bytes, { status: reply.status, headers: { "content-type": reply.contentType ?? "application/octet-stream" } })
  return Response.json(reply.json ?? {}, { status: reply.status })
}

const errorReply = (code: string, message: string): WatchReply => ({ status: statusForCode(code), json: { error: { code, message } } })

function sanitizeWatchResult(method: WatchMethod, result: unknown): unknown {
  if (method !== "question.respond" || !isRecord(result)) return result
  const clip = (value: string) => clipWatchText(value).text
  const out: Record<string, unknown> = { ...result }
  if (typeof out.answer === "string") out.answer = clip(out.answer)
  if (isRecord(out.answers)) {
    out.answers = Object.fromEntries(
      Object.entries(out.answers).map(([key, value]) => [
        clip(key),
        Array.isArray(value)
          ? value.map((entry) => (typeof entry === "string" ? clip(entry) : entry))
          : typeof value === "string"
            ? clip(value)
            : value,
      ]),
    )
  }
  return out
}

export type WatchApiDeps = {
  store: Store
  invoke: (method: string, params: Record<string, unknown>, id: string, context: { deviceKey: string; actor: Actor }) => Promise<Frame>
  /** Throttled `store.touchDevice`: at most once per 30 s per device. */
  touch: (device: DeviceRow) => void
  feed: ChangeFeed
  /** A cached JPEG thumbnail of an attachment of that session at that width (JPEG quality 70 unless given). */
  thumbnail: (sessionId: string, attachmentId: string, width: number, quality?: number) => Promise<ThumbOutcome>
}

export class WatchApi {
  constructor(private readonly deps: WatchApiDeps) {}

  /** Bearer → watch row, or the refusal: no or unknown key 401, a non-watch key 403. */
  authorize(key: string | null): DeviceRow | WatchReply {
    const device = key ? this.deps.store.deviceByKey(key) : null
    if (!device) return errorReply("unauthorized", "unknown or revoked device key")
    if (device.kind !== "watch") return errorReply("forbidden", "only a watch may use /v1/watch")
    return device
  }

  /** Marks a watch as seen (throttled by the server), for calls the phone carries for it. */
  touch(device: DeviceRow) {
    this.deps.touch(device)
  }

  async rpc(device: DeviceRow, body: unknown): Promise<WatchReply> {
    if (!isRecord(body) || typeof body.method !== "string") return errorReply("invalid", "body must be {method, params}")
    const method = body.method
    if (!(WATCH_METHODS as readonly string[]).includes(method)) return errorReply("unknown_method", `${method} is not available on a watch`)
    try {
      const params = sanitizeWatchParams(method as WatchMethod, body.params)
      this.deps.touch(device)
      const frame = await this.deps.invoke(method, params, crypto.randomUUID(), {
        deviceKey: device.session_key,
        actor: { deviceId: device.id, kind: "watch" },
      })
      if (frame.type === "error") return errorReply(frame.error?.code ?? "failed", frame.error?.message ?? "failed")
      return { status: 200, json: { result: sanitizeWatchResult(method as WatchMethod, frame.result) } }
    } catch (error) {
      const code = (error as { code?: string }).code ?? "failed"
      return errorReply(code, error instanceof Error ? error.message : "failed")
    }
  }

  /**
   * Long poll on the persisted session.list version. A watch refetches `watch.home` whenever the returned
   * `version !== since` (a reset included, where the version jumps).
   */
  async changes(device: DeviceRow, query: URLSearchParams | Record<string, string>, signal: AbortSignal, arm: (seconds: number) => void = () => {}): Promise<WatchReply> {
    const get = (key: string) => (query instanceof URLSearchParams ? query.get(key) : (query[key] ?? null))
    const sinceText = get("since")
    const since = sinceText !== null && /^\d+$/.test(sinceText) ? Number(sinceText) : Number.NaN
    if (!Number.isSafeInteger(since)) return errorReply("invalid", "since must be a non-negative integer")
    const waitText = get("wait")
    let wait = WATCH_WAIT_MAX_S
    if (waitText !== null) {
      if (!/^\d+$/.test(waitText)) return errorReply("invalid", "wait must be a whole number of seconds")
      wait = Math.min(Number(waitText), WATCH_WAIT_MAX_S)
    }
    if (signal.aborted) return { status: 499 }
    arm(wait + 5)
    await this.deps.feed.wait(since, wait * 1000, signal, device.session_key)
    if (signal.aborted) return { status: 499 }
    // A key revoked while the poll was parked no longer reads anything.
    if (!this.deps.store.deviceByKey(device.session_key)) return errorReply("unauthorized", "unknown or revoked device key")
    const changes = this.deps.store.sessionChanges(since, true)
    if (changes.reset) return { status: 200, json: { version: changes.version, sessionIds: [] } }
    return { status: 200, json: { version: changes.version, sessionIds: [...changes.sessions.map((row) => row.id), ...changes.deleted] } }
  }

  /** `GET …/attachments/:id?w=` for a watch key: 400 on a bad `w`, else the thumbnail answer. */
  async thumbnailRoute(device: DeviceRow, sessionId: string, attachmentId: string, query: URLSearchParams, signal: AbortSignal, quality?: number): Promise<Response> {
    const width = parseThumbWidth(query.get("w"))
    if (width === null || width === "invalid") return Response.json({ error: { code: "invalid", message: "w must be an integer of at least 16" } }, { status: 400 })
    this.deps.touch(device)
    const outcome = await this.deps.thumbnail(sessionId, attachmentId, width, quality)
    if (!this.deps.store.deviceByKey(device.session_key)) return toResponse(errorReply("unauthorized", "unknown or revoked device key"))
    if (signal.aborted) return new Response(null, { status: 499 })
    return thumbResponse(outcome)
  }
}
