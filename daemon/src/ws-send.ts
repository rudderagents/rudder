import { promisify } from "node:util"
import { deflateRaw, deflateRawSync } from "node:zlib"
import { isRustWireEnabled, rustDeflateRaw } from "./native/rust-bridge"
import type { Frame } from "./protocol"
import { CHUNK_BYTES, chunkFrame, DEFLATE, MAX_FRAME_BYTES } from "./relay/frame"
import type { Lane } from "./relay/priority-queue"

const deflateRawAsync = promisify(deflateRaw)
const DEFLATE_LEVEL = 1

/** Close code for a phone socket that cannot keep up: the phone reconnects and catches up by replay. */
export const BACKPRESSURE_CLOSE = 1013
/** A socket whose unsent bytes pass this is closed instead of being fed more. */
export const MAX_BUFFERED_BYTES = 8 * 1024 * 1024
/** A frame this size or smaller is never deflated: the saving would not pay for the work. */
export const COMPRESS_MIN_BYTES = 1024
/** Maximum payload size deflated synchronously on the event loop; larger frames offload to libuv. */
export const SYNC_COMPRESS_MAX_BYTES = 128 * 1024
/**
 * A frame over this size is sent plain (chunked as before), never deflated: deflating several MB on the event loop
 * would stall every other socket for hundreds of milliseconds.
 */
export const COMPRESS_MAX_BYTES = 4 * 1024 * 1024

/**
 * Sensitive RPC prefixes and methods never deflated (defense against BREACH/CRIME ciphertext-length leaks on tokens,
 * secrets, keys, pairing codes, user files, or tiny control frames). Error frames never compress either.
 */
export const NEVER_COMPRESS_RESULT_PREFIXES = [
  "auth.",
  "pair.",
  "relay.",
  "account.",
  "device.",
  "liveActivity.",
  "machine.",
  "file.",
  "attachment.",
  "config.",
  "usage.",
  "watch.",
  "perf.",
  "computer.",
  "dictation.",
  "preview.",
] as const

export const NEVER_COMPRESS_RESULT_METHODS: ReadonlySet<string> = new Set([
  "hello",
  "events.replay",
  "session.watch",
  "interest.set",
  "turn.preview",
  "permission.respond",
  "question.respond",
  "message.send",
  "message.steer",
  "turn.continue",
])

/** Events that may be deflated: transcript and listing traffic only (§8). */
export function compressibleEvent(name: string): boolean {
  return name.startsWith("message.") || name === "session.upsert" || name === "session.tail"
}

/** A `method` answer that may be deflated: default-on for non-sensitive results, never an error frame. */
export function compressibleResult(method: string, frame: Frame): boolean {
  if (frame.type !== "result" || !method) return false
  if (NEVER_COMPRESS_RESULT_METHODS.has(method)) return false
  return !NEVER_COMPRESS_RESULT_PREFIXES.some((prefix) => method.startsWith(prefix))
}

/**
 * Raw DEFLATE of one frame's UTF-8, a fresh context per frame (no dictionary shared across frames, §8). Null when the
 * frame is 1 KB or less, over `maxBytes`, or does not get smaller. The last frame's answer is kept, so one
 * publish to several sockets deflates once (they all pass the same string).
 */
export function deflateFrame(raw: string, maxBytes = COMPRESS_MAX_BYTES): Buffer | null {
  // UTF-8 takes at least one byte per UTF-16 unit and at most three. Checked before the cache so it never holds a
  // string too large to deflate.
  if (raw.length * 3 <= COMPRESS_MIN_BYTES || raw.length > maxBytes) return null
  if (raw === lastRaw) return lastDeflated
  const deflated = deflateFresh(raw, maxBytes)
  lastRaw = raw
  lastDeflated = deflated
  if (raw.length > 32 * 1024 && !clearScheduled) {
    clearScheduled = true
    queueMicrotask(() => {
      clearScheduled = false
      if (lastRaw && lastRaw.length > 32 * 1024) {
        lastRaw = undefined
        lastDeflated = null
      }
    })
  }
  return deflated
}

let lastRaw: string | undefined
let lastDeflated: Buffer | null = null
let clearScheduled = false

function deflateFresh(raw: string, maxBytes = COMPRESS_MAX_BYTES): Buffer | null {
  const bytes = Buffer.from(raw, "utf8")
  if (bytes.byteLength <= COMPRESS_MIN_BYTES || bytes.byteLength > maxBytes) return null
  // hotpath-lint: allow(no-sync-fs-hotpath) bounded fast-path fallback when Rust FFI is absent; >128 KiB hot sends offload to deflateFrameAsync
  const deflated = isRustWireEnabled() ? rustDeflateRaw(bytes) : deflateRawSync(bytes, { level: DEFLATE_LEVEL })
  return deflated.byteLength < bytes.byteLength ? deflated : null
}

/** Whether compressing this frame exceeds the synchronous cap and should offload to libuv (`deflateFrameAsync`). */
export function shouldDeflateAsync(socket: GuardedSocket, raw: string): boolean {
  if (!socket.data?.deflate) return false
  if (socket.sendDeflated === undefined && !(socket.data.chunked && socket.sendBinary)) return false
  if (raw.length * 3 <= SYNC_COMPRESS_MAX_BYTES || raw.length > COMPRESS_MAX_BYTES) return false
  const byteLength = Buffer.byteLength(raw, "utf8")
  return byteLength > SYNC_COMPRESS_MAX_BYTES && byteLength <= COMPRESS_MAX_BYTES
}

/** Offloads > 128 KiB frame deflation to libuv's threadpool (fast level-1) so the event loop stays responsive. */
export async function deflateFrameAsync(raw: string): Promise<Buffer | null> {
  if (raw.length * 3 <= COMPRESS_MIN_BYTES || raw.length > COMPRESS_MAX_BYTES) return null
  if (raw === lastRaw) return lastDeflated
  const bytes = Buffer.from(raw, "utf8")
  if (bytes.byteLength <= COMPRESS_MIN_BYTES || bytes.byteLength > COMPRESS_MAX_BYTES) return null
  if (bytes.byteLength <= SYNC_COMPRESS_MAX_BYTES) return deflateFrame(raw, SYNC_COMPRESS_MAX_BYTES)
  const deflated = await deflateRawAsync(bytes, { level: DEFLATE_LEVEL })
  return deflated.byteLength < bytes.byteLength ? deflated : null
}

/** Bun's `ServerWebSocket` (and the relay's per-phone connection) as far as sending goes. */
export type GuardedSocket = {
  send(raw: string): unknown
  /** Bun's `ServerWebSocket`; a relayed connection has none (Noise already chunks its frames). */
  sendBinary?(data: Uint8Array): unknown
  /** A relayed connection: seals already-deflated bytes with the DEFLATE flag. */
  sendDeflated?(bytes: Buffer): unknown
  /** A relayed connection: seals a complete `\0RB1` binary attachment frame with flag 0. */
  sendBinaryFrame?(bytes: Buffer): unknown
  /** A relayed connection with `muxLanes`: enqueues plaintext bytes onto a priority lane. */
  sendMux?(bytes: Buffer, flags: number, lane: Lane): boolean
  close?(code?: number, reason?: string): void
  getBufferedAmount?(): number
  /**
   * Optional per-socket replay drain high-water mark (bytes). Direct sockets omit this and keep `MAX_BUFFERED_BYTES`
   * (8 MiB); relayed sockets derive it from `RelayLink`'s backpressure caps so replay drains before `4013`.
   */
  readonly replayHighWaterBytes?: number
  /** Optional per-socket replay drain-resume threshold (bytes); defaults to half of `replayHighWaterBytes`. */
  readonly replayResumeBytes?: number
  /** Bun's `ServerWebSocket`: 1 is open. A relayed connection has none. */
  readonly readyState?: number
  /**
   * `chunked`: the phone sent `X-Rudder-Chunks: 1` when it opened the socket. `deflate`: its hello negotiated
   * `deflate`, so it inflates frames flagged DEFLATE.
   */
  readonly data?: { readonly chunked?: boolean; readonly deflate?: boolean; readonly binaryFrames?: boolean; readonly muxLanes?: boolean }
}

const backlogged = new WeakMap<object, number>()
const closing = new WeakSet<object>()

/**
 * Sends one frame to a phone and checks Bun's answer: 0 means the frame was dropped, so the socket is closed and the
 * phone reconnects and replays from its last event; -1 means it was queued under backpressure, which is counted, and
 * past `MAX_BUFFERED_BYTES` buffered the socket is closed too. Returns false when the socket was closed.
 *
 * A frame past `CHUNK_BYTES` to a direct socket that asked for chunks leaves as binary messages in the relay's inner
 * framing (flag byte, FIN on the last), unencrypted. The phone's URLSession hands over only whole messages, so one
 * large frame on a slow link would otherwise show no progress for longer than its pong timeout: the pong is queued
 * behind it, and the phone drops a live link mid-transfer.
 *
 * `compress` (a default-eligible result from `compressibleResult`, or `compressibleEvent`) to a socket that negotiated
 * `deflate` and can take binary (chunked direct, or relayed) sends raw DEFLATE with the DEFLATE flag instead. This is
 * decided before the size check: a 20 KB frame would otherwise go as plain text.
 */
/** How long a mid-replay drain may wait before the socket is closed as a last resort. */
export const REPLAY_DRAIN_MAX_MS = 30_000
/** After a drain wait, more frames may be sent once the buffer is at or below this. */
export const REPLAY_RESUME_BYTES = MAX_BUFFERED_BYTES / 2
/** Reserve headroom for Noise envelopes / headers on relayed replay sends so a chunked frame cannot push past the relay cap and trigger 4013. */
export const RELAY_HEADROOM_BYTES = 512 * 1024

export function replayHighWater(socket: GuardedSocket): number {
  const custom = socket.replayHighWaterBytes
  return typeof custom === "number" && Number.isFinite(custom) && custom > 0 ? custom : MAX_BUFFERED_BYTES
}

function replayResume(socket: GuardedSocket): number {
  const custom = socket.replayResumeBytes
  if (typeof custom === "number" && Number.isFinite(custom) && custom >= 0) return custom
  return socket.replayHighWaterBytes !== undefined ? Math.floor(replayHighWater(socket) / 2) : REPLAY_RESUME_BYTES
}

export function replayNeedsDrain(socket: GuardedSocket, raw: string | number, already: number): boolean {
  const highWater = replayHighWater(socket)
  if (already > highWater) return true
  if (socket.sendDeflated === undefined && socket.replayHighWaterBytes === undefined) return false
  if (already <= 0) return false
  const headroom = Math.min(RELAY_HEADROOM_BYTES, Math.floor(highWater / 4))
  const byteCount = typeof raw === "number" ? raw : Buffer.byteLength(raw, "utf8")
  return already + byteCount + headroom > highWater
}

export type ReplaySendOptions = {
  /** An allowlisted frame (`compressibleEvent`) to a socket that negotiated deflate goes DEFLATE-flagged. */
  compress?: boolean
  lane?: Lane
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  maxWaitMs?: number
  resumeBelow?: number
}

export type SendAttempt = { status: "ok" } | { status: "closed" } | { status: "dropped" } | { status: "buffered"; bytes: number }

/** A whole `\0RB1` binary frame for a relayed socket, which seals and chunks it itself. */
class BinaryFrame {
  constructor(readonly bytes: Buffer) {}
}

function sendWireMessages(socket: GuardedSocket, messages: Array<string | Uint8Array | Deflated | BinaryFrame>): SendAttempt {
  if (closing.has(socket)) return { status: "closed" }
  let queued = false
  let buffered = 0
  let sent = false
  for (const message of messages) {
    const status =
      typeof message === "string"
        ? socket.send(message)
        : message instanceof Deflated
          ? socket.sendDeflated?.(message.bytes)
          : message instanceof BinaryFrame
            ? socket.sendBinaryFrame?.(message.bytes)
            : socket.sendBinary?.(message)
    if (status === 0) {
      if (socket.readyState !== undefined && socket.readyState !== 1) return { status: "closed" }
      if (!sent) return { status: "dropped" }
      shut(socket, "a partial frame was dropped")
      return { status: "closed" }
    }
    sent = true
    if (status === -1) {
      if (!queued) backlogged.set(socket, (backlogged.get(socket) ?? 0) + 1)
      queued = true
      buffered = socket.getBufferedAmount?.() ?? 0
    }
  }
  if (queued && buffered > replayHighWater(socket)) return { status: "buffered", bytes: buffered }
  return { status: "ok" }
}

function binaryMessagesFor(socket: GuardedSocket, bytes: Buffer): Array<Uint8Array | BinaryFrame> | null {
  if (socket.sendBinaryFrame !== undefined) return [new BinaryFrame(bytes)]
  if (socket.data?.chunked && socket.sendBinary && bytes.byteLength <= MAX_FRAME_BYTES) {
    return chunkFrame(bytes, CHUNK_BYTES, 0)
  }
  return null
}

export function trySend(socket: GuardedSocket, raw: string, compress = false, lane: Lane = 1): SendAttempt {
  return trySendPrepared(socket, raw, compress, undefined, lane)
}

export function trySendPrepared(
  socket: GuardedSocket,
  raw: string,
  compress: boolean,
  preparedDeflated: Buffer | null | undefined,
  lane: Lane = 1,
): SendAttempt {
  if (closing.has(socket)) return { status: "closed" }
  if (socket.data?.muxLanes && socket.sendMux) {
    if (compress && socket.data.deflate) {
      const deflated = preparedDeflated === undefined ? deflateFrame(raw, SYNC_COMPRESS_MAX_BYTES) : preparedDeflated
      if (deflated) return socket.sendMux(deflated, DEFLATE, lane) ? { status: "ok" } : { status: "closed" }
    }
    return socket.sendMux(Buffer.from(raw, "utf8"), 0, lane) ? { status: "ok" } : { status: "closed" }
  }
  return sendWireMessages(socket, messagesForPrepared(socket, raw, compress, preparedDeflated))
}

export function trySendBinary(socket: GuardedSocket, bytes: Buffer, lane: Lane = 2): SendAttempt {
  if (closing.has(socket)) return { status: "closed" }
  if (socket.data?.muxLanes && socket.sendMux) {
    return socket.sendMux(bytes, 0, lane) ? { status: "ok" } : { status: "closed" }
  }
  const messages = binaryMessagesFor(socket, bytes)
  if (!messages) return { status: "dropped" }
  return sendWireMessages(socket, messages)
}

function applyGuardedAttempt(socket: GuardedSocket, attempt: SendAttempt): boolean {
  if (attempt.status === "ok") return true
  if (attempt.status === "closed") return false
  if (attempt.status === "dropped") return shut(socket, "a frame was dropped")
  return shut(socket, `${attempt.bytes} bytes waiting to be sent`)
}

export function sendGuarded(socket: GuardedSocket, raw: string, options: { compress?: boolean; lane?: Lane } = {}): boolean {
  return applyGuardedAttempt(socket, trySend(socket, raw, options.compress === true, options.lane ?? 1))
}

export function sendPreparedGuarded(
  socket: GuardedSocket,
  raw: string,
  compress: boolean,
  preparedDeflated: Buffer | null | undefined,
  lane: Lane = 1,
): boolean {
  return applyGuardedAttempt(socket, trySendPrepared(socket, raw, compress, preparedDeflated, lane))
}

export function sendBinaryGuarded(socket: GuardedSocket, bytes: Buffer, lane: Lane = 2): boolean {
  return applyGuardedAttempt(socket, trySendBinary(socket, bytes, lane))
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function drainAndSend(
  socket: GuardedSocket,
  byteLength: number,
  attemptFn: () => SendAttempt,
  options: ReplaySendOptions = {},
): Promise<boolean> {
  const sleep = options.sleep ?? defaultSleep
  const now = options.now ?? Date.now
  const maxWaitMs = options.maxWaitMs ?? REPLAY_DRAIN_MAX_MS
  const resumeBelow = options.resumeBelow ?? replayResume(socket)
  const started = now()
  let queued = false
  let draining = false
  while (!closing.has(socket)) {
    if (now() - started >= maxWaitMs) return shut(socket, `replay waited ${maxWaitMs} ms for the send buffer to drain`)
    const already = socket.getBufferedAmount?.() ?? 0
    if (replayNeedsDrain(socket, byteLength, already) || ((queued || draining) && already > resumeBelow)) {
      draining = true
      await sleep(20)
      continue
    }
    if (queued) return true
    const attempt = attemptFn()
    if (attempt.status === "ok") return true
    if (attempt.status === "closed") return false
    if (attempt.status === "buffered") {
      queued = true
      await sleep(20)
      continue
    }
    // dropped: wait and retry the same frame so the phone does not miss a replayed event.
    await sleep(20)
  }
  return false
}

/**
 * Sends one frame during a replay: if the socket is already over its replay high-water cap (8 MiB for direct sockets,
 * or the relay link's backpressure cap for relayed sockets), or this send queues past it, wait for the buffer to drain
 * instead of closing with 1013/4013. A dropped frame is retried after the same wait. The safety cap still closes the
 * socket if the buffer never drains.
 */
export async function sendReplaying(socket: GuardedSocket, raw: string, options: ReplaySendOptions = {}): Promise<boolean> {
  const compress = options.compress === true
  const lane = options.lane ?? 1
  const byteLength = Buffer.byteLength(raw, "utf8")
  const preparedDeflated = compress && shouldDeflateAsync(socket, raw) ? await deflateFrameAsync(raw) : undefined
  return drainAndSend(socket, byteLength, () => trySendPrepared(socket, raw, compress, preparedDeflated, lane), options)
}

export function sendReplayingBinary(socket: GuardedSocket, bytes: Buffer, options: ReplaySendOptions = {}): Promise<boolean> {
  return drainAndSend(socket, bytes.byteLength, () => trySendBinary(socket, bytes, options.lane ?? 2), options)
}

/** A whole deflated frame for a relayed socket, which seals and chunks it itself. */
class Deflated {
  constructor(readonly bytes: Buffer) {}
}

function messagesForPrepared(
  socket: GuardedSocket,
  raw: string,
  compress: boolean,
  preparedDeflated: Buffer | null | undefined,
): Array<string | Uint8Array | Deflated> {
  if (compress && socket.data?.deflate) {
    const relayed = socket.sendDeflated !== undefined
    if (relayed || (socket.data.chunked && socket.sendBinary)) {
      const deflated = preparedDeflated === undefined ? deflateFrame(raw, SYNC_COMPRESS_MAX_BYTES) : preparedDeflated
      if (deflated) return relayed ? [new Deflated(deflated)] : chunkFrame(deflated, CHUNK_BYTES, DEFLATE)
    }
  }
  // UTF-8 is at most 3 bytes per UTF-16 unit: a string this short fits one chunk without measuring it.
  if (!socket.data?.chunked || !socket.sendBinary || raw.length * 3 <= CHUNK_BYTES) return [raw]
  const bytes = Buffer.from(raw, "utf8")
  if (bytes.byteLength <= CHUNK_BYTES || bytes.byteLength > MAX_FRAME_BYTES) return [raw]
  return chunkFrame(bytes)
}

function messagesFor(socket: GuardedSocket, raw: string, compress: boolean): Array<string | Uint8Array | Deflated> {
  return messagesForPrepared(socket, raw, compress, undefined)
}

/** How many sends to this socket were queued under backpressure. */
export function backlogCount(socket: object): number {
  return backlogged.get(socket) ?? 0
}

/** The socket is gone (detached): sends and replays to it stop at once, with no close and no log. */
export function markClosed(socket: GuardedSocket): void {
  closing.add(socket)
}

/**
 * Closes a socket whose replay can no longer be completed in order (the ring moved past it), with the code phones
 * already reconnect on, so its next hello resyncs.
 */
export function closeForResync(socket: GuardedSocket, why: string): false {
  if (closing.has(socket)) return false
  closing.add(socket)
  console.warn(`rudderd: closing a phone socket so it resyncs (${why})`)
  socket.close?.(BACKPRESSURE_CLOSE, "resync")
  return false
}

function shut(socket: GuardedSocket, why: string): false {
  if (closing.has(socket)) return false
  closing.add(socket)
  console.warn(`rudderd: closing a phone socket for backpressure (${why}; ${backlogCount(socket)} sends queued under backpressure)`)
  socket.close?.(BACKPRESSURE_CLOSE, "backpressure")
  return false
}
