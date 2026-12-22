import { ATTACHMENT_LIMIT_BYTES, tooLarge } from "./attachments"
import { attachBinaryPayload } from "./binary-frame"
import { isWorkerPoolEnabled, sharedCpuPool } from "./worker-pool"

/** Largest raw piece the daemon accepts or a phone may ask for. Base64 stays under the 16 MB relay frame. 1.0 apps send 6 MB. */
export const RELAY_ATTACHMENT_CHUNK_BYTES = 6 * 1024 * 1024

/**
 * Raw bytes per piece the daemon sends back (`attachment.get`, `turn.preview`), whatever `length` the phone asks for.
 * The phone awaits each reply before the next, so a small window lets approvals and stops interleave between pieces.
 */
export const RELAY_ATTACHMENT_SEND_BYTES = 512 * 1024

/** How long a finished upload keeps its id, so a retried last chunk gets the same attachment back. */
const UPLOAD_TTL_MS = 10 * 60 * 1000
/** An unfinished upload with no new piece for this long is dropped. A 6 MB piece at ~50 KB/s still lands in time. */
const STALL_MS = 2 * 60 * 1000
/** Open uploads per device, so one phone cannot hold the slots every other phone needs. */
const MAX_OPEN_UPLOADS = 4
const MAX_TRACKED_UPLOADS = 1024
const BUFFER_BUDGET = 128 * 1024 * 1024
const MAX_CHUNK_TEXT = (RELAY_ATTACHMENT_CHUNK_BYTES / 3) * 4
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type SavedAttachment = { id: string; name: string; bytes: number }

type StagedUpload = {
  revoked?: boolean
  deviceKey: string
  sessionId: string
  name: string
  total: number
  /** Grows with what arrived (doubling, capped at `total`), never sized from `total` up front. */
  buf: Uint8Array
  received: number
  touched: number
  saved?: SavedAttachment
  /** One save for this upload. A retried last chunk awaits it instead of writing a second file. */
  save?: Promise<SavedAttachment>
}

/**
 * Holds an in-flight `attachment.put`. Keyed by device plus the phone's upload id, so one phone retrying a chunk
 * cannot append onto another phone's file. `save` runs once, when the last byte lands. A finished upload keeps only
 * its id until the TTL, and does not occupy one of its device's four open slots.
 */
export class RelayUploadBoard {
  private readonly uploads = new Map<string, StagedUpload>()
  private readonly stallMs: number
  private readonly bufferBudget: number
  private buffered = 0
  private expiryAt = Number.POSITIVE_INFINITY
  private expiryTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  constructor(private readonly now: () => number = Date.now, options: { stallMs?: number; bufferBudget?: number } = {}) {
    this.stallMs = options.stallMs ?? STALL_MS
    this.bufferBudget = options.bufferBudget ?? BUFFER_BUDGET
  }

  /** Capacity of all retained upload buffers. */
  heldBytes(): number { return this.buffered }

  close() {
    this.closed = true
    if (this.expiryTimer) clearTimeout(this.expiryTimer)
    this.expiryTimer = null
    this.expiryAt = Number.POSITIVE_INFINITY
    this.uploads.clear()
    this.buffered = 0
  }

  revoke(deviceKey: string) {
    for (const [key, state] of this.uploads) {
      if (state.deviceKey !== deviceKey) continue
      if (state.save && !state.saved) state.revoked = true
      else this.discard(key, state)
    }
  }

  private discard(key: string, state: StagedUpload) {
    this.uploads.delete(key)
    this.buffered -= state.buf.byteLength
  }

  async accept(
    deviceKey: string,
    params: Record<string, unknown>,
    save: (name: string, bytes: Uint8Array) => Promise<SavedAttachment>,
    binaryPayload?: Uint8Array,
  ): Promise<{ received: number; attachment?: SavedAttachment }> {
    if (this.closed) throw fail("upload service is stopping", "busy")
    if (this.expiryAt <= this.now()) this.sweep()
    const uploadId = stringField(params.uploadId, "uploadId")
    if (!UUID.test(uploadId)) throw fail("uploadId must be a UUID", "invalid")
    const sessionId = stringField(params.sessionId, "sessionId")
    const name = stringField(params.name, "name")
    if (name.length > 1024) throw fail("upload name exceeds 1024 characters", "invalid")
    const total = declaredTotal(params.total)
    const offset = integer(params.offset, 0, total, "offset")
    const chunk = binaryPayload !== undefined ? checkBinaryChunk(binaryPayload, total === 0) : await decodeChunkAsync(params.data, total === 0)
    if (offset + chunk.byteLength > total) throw fail("chunk passes the end of the file", "invalid")
    if (chunk.byteLength > RELAY_ATTACHMENT_CHUNK_BYTES) throw fail("chunk exceeds 6 MB", "invalid")
    const key = `${deviceKey}\n${uploadId}`
    let state = this.uploads.get(key)
    const isNew = !state
    if (!state) {
      if (offset !== 0) throw fail("upload must start at offset 0", "invalid")
      if (this.openUploads(deviceKey) >= MAX_OPEN_UPLOADS) throw fail("too many uploads in flight", "invalid")
      if (this.uploads.size >= MAX_TRACKED_UPLOADS) throw fail("upload board is full; retry after an upload expires", "busy")
      state = { deviceKey, sessionId, name, total, buf: new Uint8Array(0), received: 0, touched: this.now() }
    } else if (state.sessionId !== sessionId || state.name !== name || state.total !== total) {
      throw fail("uploadId already used with different content", "conflict")
    }
    const current = state
    if (current.revoked) throw fail("device revoked", "unauthorized")
    if (current.saved) return { received: current.received, attachment: current.saved }
    // A retry of the chunk just written overlaps the end. Anything with a hole, or a different earlier slice, is refused.
    if (offset > current.received || (offset < current.received && offset + chunk.byteLength < current.received)) {
      throw fail("offset does not continue the upload", "invalid")
    }
    if (offset < current.received) {
      if (!sameBytes(current.buf.subarray(offset, offset + chunk.byteLength), chunk)) {
        throw fail("retried chunk does not match", "conflict")
      }
    } else {
      this.grow(current, offset + chunk.byteLength)
      current.buf.set(chunk, offset)
      current.received += chunk.byteLength
      current.touched = this.now()
    }
    if (isNew) this.uploads.set(key, current)
    this.armExpiry(current.touched + this.stallMs)
    if (current.received < current.total) return { received: current.received }
    if (!current.save) {
      const bytes = current.buf.subarray(0, current.total)
      const fileName = current.name
      current.save = Promise.resolve().then(() => save(fileName, bytes))
        .then((attachment) => {
          if (this.uploads.get(key) === current) {
            this.buffered -= current.buf.byteLength
            current.buf = new Uint8Array(0)
            current.saved = attachment
            current.touched = this.now()
            this.armExpiry(current.touched + UPLOAD_TTL_MS)
          }
          return attachment
        })
        .catch((error: unknown) => {
          current.save = undefined
          if (this.uploads.get(key) === current) {
            current.touched = this.now()
            this.armExpiry(current.touched + this.stallMs)
          }
          throw error
        })
        .finally(() => {
          if (current.revoked && this.uploads.get(key) === current) this.discard(key, current)
        })
    }
    const attachment = await current.save
    if (current.revoked) throw fail("device revoked", "unauthorized")
    return { received: current.received, attachment }
  }

  private openUploads(deviceKey: string): number {
    let count = 0
    for (const state of this.uploads.values()) if (!state.saved && state.deviceKey === deviceKey) count += 1
    return count
  }

  private grow(state: StagedUpload, needed: number) {
    const previous = state.buf
    if (needed <= previous.byteLength) return
    // While copying, the old buffer and its replacement both count against the limit.
    const available = this.bufferBudget - this.buffered
    if (needed > available) throw fail("upload memory is busy; retry this chunk later", "busy")
    const next = new Uint8Array(Math.min(state.total, Math.max(needed, previous.byteLength * 2), available))
    next.set(previous)
    state.buf = next
    this.buffered += next.byteLength - previous.byteLength
  }

  private armExpiry(expiresAt: number) {
    if (this.closed || expiresAt >= this.expiryAt) return
    if (this.expiryTimer) clearTimeout(this.expiryTimer)
    this.expiryAt = expiresAt
    this.expiryTimer = setTimeout(() => this.sweep(), Math.min(2_147_000_000, Math.max(1, expiresAt - this.now())))
    this.expiryTimer.unref?.()
  }

  private sweep() {
    if (this.expiryTimer) clearTimeout(this.expiryTimer)
    this.expiryTimer = null
    this.expiryAt = Number.POSITIVE_INFINITY
    const now = this.now()
    let next = Number.POSITIVE_INFINITY
    for (const [key, state] of this.uploads) {
      if (state.save && !state.saved) continue
      const expiresAt = state.touched + (state.saved ? UPLOAD_TTL_MS : this.stallMs)
      if (expiresAt <= now) {
        this.discard(key, state)
      } else next = Math.min(next, expiresAt)
    }
    this.armExpiry(next)
  }
}

/** One window of a file the phone asked to read back, at most `RELAY_ATTACHMENT_SEND_BYTES`. `bytes` is the whole file. */
export function sliceBase64(data: Uint8Array, offset: unknown, length: unknown): { bytes: number; offset: number; data: string } {
  const { start, end } = sliceWindow(data.byteLength, offset, length)
  return { bytes: data.byteLength, offset: start, data: Buffer.from(data.subarray(start, end)).toString("base64") }
}

/** Formats a sliced file window either as Base64 JSON or with raw bytes attached for `\0RB1` binary replies. */
export function formatSliceResult(
  window: { bytes: number; offset: number; data: Uint8Array; version: string },
  preferBinary = false,
): { bytes: number; offset: number; data?: string; binary?: boolean; version: string } {
  if (preferBinary) {
    return attachBinaryPayload(
      { bytes: window.bytes, offset: window.offset, binary: true, version: window.version },
      window.data,
    )
  }
  return {
    bytes: window.bytes,
    offset: window.offset,
    data: Buffer.from(window.data).toString("base64"),
    version: window.version,
  }
}

export function sliceBinaryOrBase64(
  data: Uint8Array,
  offset: unknown,
  length: unknown,
  version: string,
  preferBinary = false,
): { bytes: number; offset: number; data?: string; binary?: boolean; version: string } {
  const { start, end } = sliceWindow(data.byteLength, offset, length)
  return formatSliceResult(
    { bytes: data.byteLength, offset: start, data: data.subarray(start, end), version },
    preferBinary,
  )
}

function checkBinaryChunk(value: Uint8Array, emptyAllowed: boolean): Uint8Array {
  if (value.byteLength > RELAY_ATTACHMENT_CHUNK_BYTES) throw fail("chunk exceeds 6 MB", "invalid")
  if (value.byteLength === 0 && !emptyAllowed) throw fail("data must be non-empty", "invalid")
  return value
}

/** The byte range `sliceBase64` answers for a file of `bytes`, validated the same way. */
export function sliceWindow(bytes: number, offset: unknown, length: unknown): { start: number; end: number } {
  const start = integer(offset ?? 0, 0, bytes, "offset")
  const size = integer(length ?? RELAY_ATTACHMENT_CHUNK_BYTES, 1, RELAY_ATTACHMENT_CHUNK_BYTES, "length")
  return { start, end: Math.min(bytes, start + Math.min(size, RELAY_ATTACHMENT_SEND_BYTES)) }
}

function declaredTotal(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw fail("total out of range", "invalid")
  if (value > ATTACHMENT_LIMIT_BYTES) throw tooLarge()
  return value
}

function base64Sextet(code: number): number {
  if (code >= 65 && code <= 90) return code - 65
  if (code >= 97 && code <= 122) return code - 71
  if (code >= 48 && code <= 57) return code + 4
  return code === 43 ? 62 : 63
}

const WORKER_BASE64_THRESHOLD = 256 * 1024

function isBase64DataChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 43
    || code === 47
  )
}

export function isValidCanonicalBase64(value: string): boolean {
  const len = value.length
  if (len === 0) return true
  if (len % 4 !== 0) return false
  let pad = 0
  if (value.charCodeAt(len - 1) === 61) {
    pad = 1
    if (value.charCodeAt(len - 2) === 61) pad = 2
  }
  const bodyEnd = len - pad
  for (let i = 0; i < bodyEnd; i += 1) {
    if (!isBase64DataChar(value.charCodeAt(i))) return false
  }
  if (pad === 2) return (base64Sextet(value.charCodeAt(len - 3)) & 0x0f) === 0
  if (pad === 1) return (base64Sextet(value.charCodeAt(len - 2)) & 0x03) === 0
  return true
}

export function decodeBase64Strict(value: string, emptyAllowed: boolean): Uint8Array {
  if (value.length > MAX_CHUNK_TEXT) throw fail("chunk exceeds 6 MB", "invalid")
  if (value.length === 0) {
    if (!emptyAllowed) throw fail("data must be base64", "invalid")
    return new Uint8Array()
  }
  if (!isValidCanonicalBase64(value)) {
    throw fail("data must be base64", "invalid")
  }
  return Buffer.from(value, "base64")
}

async function decodeChunkAsync(value: unknown, emptyAllowed: boolean): Promise<Uint8Array> {
  if (typeof value !== "string") throw fail("data must be base64", "invalid")
  if (value.length > MAX_CHUNK_TEXT) throw fail("chunk exceeds 6 MB", "invalid")
  if (value.length > WORKER_BASE64_THRESHOLD && isWorkerPoolEnabled()) {
    return sharedCpuPool().decodeBase64Strict(value, emptyAllowed)
  }
  return decodeBase64Strict(value, emptyAllowed)
}

function stringField(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw fail(`${name} required`, "invalid")
  return value
}

function integer(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw fail(`${name} out of range`, "invalid")
  }
  return value
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let i = 0; i < left.byteLength; i++) if (left[i] !== right[i]) return false
  return true
}

function fail(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}
