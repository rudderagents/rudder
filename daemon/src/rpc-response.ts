import { errorFrame, PROTOCOL_VERSION, resultFrame, type Frame } from "./protocol"
import { MAX_FRAME_BYTES } from "./relay/frame"

export const LEGACY_RESULT_BYTES = 8 * 1024 * 1024

export type ResultBudget = { id: string; bytes: number }

export const wireBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

const serializedRowCache = new WeakMap<object, { json: string; bytes: number }>()
const PRE_SERIALIZED_RESULTS = new WeakMap<object, () => string>()
const PRE_SERIALIZED_FRAMES = new WeakMap<Frame, () => string>()

/** Serializes an immutable row/object at most once per instance and caches both JSON string and UTF-8 byte length. */
export function wireRowSerialized(row: unknown): { json: string; bytes: number } {
  if (row !== null && typeof row === "object") {
    const cached = serializedRowCache.get(row)
    if (cached) return cached
    const json = JSON.stringify(row)
    const entry = { json, bytes: Buffer.byteLength(json) }
    serializedRowCache.set(row, entry)
    return entry
  }
  const json = JSON.stringify(row)
  return { json, bytes: Buffer.byteLength(json) }
}

/** Returns UTF-8 JSON byte length of `row` while warming `wireRowSerialized`'s single-pass cache. */
export function wireRowBytes(row: unknown): number {
  return wireRowSerialized(row).bytes
}

export function attachPreSerializedResult(result: object, buildRawResult: () => string): void {
  PRE_SERIALIZED_RESULTS.set(result, buildRawResult)
}

export function setPreSerializedFrame(frame: Frame, buildRaw: () => string): void {
  PRE_SERIALIZED_FRAMES.set(frame, buildRaw)
}

export function serializeFrame(frame: Frame): string {
  const preFrame = PRE_SERIALIZED_FRAMES.get(frame)
  if (preFrame) return preFrame()
  if (frame.type === "result" && frame.result !== null && typeof frame.result === "object") {
    const preResult = PRE_SERIALIZED_RESULTS.get(frame.result)
    if (preResult) return `{"v":${PROTOCOL_VERSION},"id":${JSON.stringify(frame.id)},"type":"result","result":${preResult()}}`
  }
  return JSON.stringify(frame)
}

function oversized(): Error {
  return Object.assign(new Error("This response exceeds the transport limit. Open the original on the computer or request a smaller page."),
    { code: "response_too_large" })
}

/** A page never cuts a row or jumps its cursor across rows it omitted, returning cached JSON strings alongside rows. */
export function takeResultRowsWithJson<T>(
  budget: ResultBudget,
  emptyResultOrBytes: unknown | { baseBytes: number },
  rows: T[],
  newest = false,
): { rows: T[]; jsons: string[]; omitted: boolean } {
  let bytes =
    emptyResultOrBytes !== null &&
    typeof emptyResultOrBytes === "object" &&
    "baseBytes" in emptyResultOrBytes &&
    typeof (emptyResultOrBytes as { baseBytes?: unknown }).baseBytes === "number"
      ? (emptyResultOrBytes as { baseBytes: number }).baseBytes
      : wireBytes(resultFrame(budget.id, emptyResultOrBytes))
  if (bytes > budget.bytes) throw oversized()
  let count = 0
  const collected: string[] = []
  for (; count < rows.length; count += 1) {
    const index = newest ? rows.length - count - 1 : count
    const serialized = wireRowSerialized(rows[index])
    bytes += serialized.bytes + (count === 0 ? 0 : 1)
    if (bytes > budget.bytes) break
    collected.push(serialized.json)
  }
  if (count === 0 && rows.length > 0) throw oversized()
  const jsons = newest ? collected.reverse() : collected
  if (count === rows.length) return { rows, jsons, omitted: false }
  return { rows: newest ? rows.slice(-count) : rows.slice(0, count), jsons, omitted: true }
}

/** A page never cuts a row or jumps its cursor across rows it omitted. */
export function takeResultRows<T>(
  budget: ResultBudget,
  emptyResult: unknown,
  rows: T[],
  newest = false,
): { rows: T[]; omitted: boolean } {
  const { rows: kept, omitted } = takeResultRowsWithJson(budget, emptyResult, rows, newest)
  return { rows: kept, omitted }
}

/** Wraps an already-serialized `result` JSON string into a wire result frame without parsing or re-stringifying rows. */
export function encodeRawResultFrame(id: string, rawResultJson: string, bytes = MAX_FRAME_BYTES): { raw: string; oversized: boolean } {
  const raw = `{"v":${PROTOCOL_VERSION},"id":${JSON.stringify(id)},"type":"result","result":${rawResultJson}}`
  if (Buffer.byteLength(raw) <= bytes) return { raw, oversized: false }
  return { raw: JSON.stringify(errorFrame(id, "response_too_large", oversized().message)), oversized: true }
}

/** The final boundary applies to all methods, including those with no application-level paging. */
export function encodeRpcResponse(frame: Frame, bytes = MAX_FRAME_BYTES): string {
  const raw = serializeFrame(frame)
  if (Buffer.byteLength(raw) <= bytes) return raw
  return JSON.stringify(errorFrame(frame.id, "response_too_large", oversized().message))
}
