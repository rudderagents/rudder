import type { PhoneCopy } from "./phone-copy"

export const PROTOCOL_VERSION = 1
/** Oldest frame `v` this daemon still accepts; advertised as `protocolMin` on /health and hello. */
export const PROTOCOL_MIN = 1

export type TurnLimitRecovery = {
  turnId: string
  resetsAt?: number
  action: "resend" | "continue"
  reservation: "none" | "armed" | "cancelled" | "dispatched"
}

export type FrameType = "invoke" | "result" | "error" | "event"

export type Frame = {
  v: number
  id: string
  type: FrameType
  method?: string
  params?: unknown
  result?: unknown
  /** `copy`: the message as phone copy (phone-copy.ts), when rudderd wrote it for the phone. Older apps read `message`. */
  error?: {
    code: string
    message: string
    winnerAgent?: string
    copy?: PhoneCopy
    version?: number
    protocol?: number
    protocolMin?: number
  }
  name?: string
  payload?: unknown
  /** Event frames only: position in the daemon's event log, for `hello {lastEventId}` replay. */
  eventId?: number
  /** message.* events: the previous event id of the same session (0 for its first since the daemon started). */
  prev?: number
  /** Global events naming a session: that session's last message.* event id when this one was published. */
  tip?: number
}

export class UnsupportedProtocolError extends Error {
  constructor(
    readonly version: unknown,
    readonly id: string | null,
  ) {
    super(`unsupported protocol v=${String(version)}`)
    this.name = "UnsupportedProtocolError"
  }
}

export function parseFrame(raw: string): Frame {
  const value = JSON.parse(raw) as Frame
  if (!Number.isSafeInteger(value.v) || value.v < PROTOCOL_MIN || value.v > PROTOCOL_VERSION) {
    const id = typeof value.id === "string" && value.id && value.id.length <= 1024 ? value.id : null
    throw new UnsupportedProtocolError(value.v, id)
  }
  if (typeof value.id !== "string" || !value.id || value.id.length > 1024 || !value.type) {
    throw new Error("frame requires a bounded id and a type")
  }
  return value
}

/** The update control plane stays reachable by any app version, before `hello` (frozen v0 contract, Task 10). */
export const UPDATE_CONTROL_METHODS = ["update.status", "update.apply", "update.check", "update.setAuto", "update.cancel"] as const
const CONTROL_METHODS: ReadonlySet<string> = new Set(UPDATE_CONTROL_METHODS)

/**
 * Parses only an invoke frame for one of `UPDATE_CONTROL_METHODS`, whatever its integer `v` (a phone on an older or newer
 * protocol must still be able to ask for the update). Anything else is null, so every other method keeps `parseFrame`'s version check.
 */
export function parseControlFrame(raw: string): Frame | null {
  if (!raw.includes('"update.')) return null
  let value: Frame
  try {
    value = JSON.parse(raw) as Frame
  } catch {
    return null
  }
  if (typeof value !== "object" || value === null) return null
  if (typeof value.v !== "number" || !Number.isSafeInteger(value.v)) return null
  if (typeof value.id !== "string" || !value.id || value.id.length > 1024) return null
  if (value.type !== "invoke" || typeof value.method !== "string" || !CONTROL_METHODS.has(value.method)) return null
  return value
}

export function invokeFrame(id: string, method: string, params?: unknown, version = PROTOCOL_VERSION): Frame {
  return { v: version, id, type: "invoke", method, params }
}

export function resultFrame(id: string, result: unknown, version = PROTOCOL_VERSION): Frame {
  return { v: version, id, type: "result", result }
}

export function errorFrame(
  id: string,
  code: string,
  message: string,
  copy?: PhoneCopy,
  winnerAgent?: string,
  version = PROTOCOL_VERSION,
  protocolMeta?: { version?: number; protocol?: number; protocolMin?: number },
): Frame {
  return {
    v: version,
    id,
    type: "error",
    error: {
      code,
      message,
      ...(copy ? { copy } : {}),
      ...(winnerAgent ? { winnerAgent } : {}),
      ...(protocolMeta ?? {}),
    },
  }
}

export function eventFrame(name: string, payload: unknown): Frame {
  return { v: PROTOCOL_VERSION, id: crypto.randomUUID(), type: "event", name, payload }
}
