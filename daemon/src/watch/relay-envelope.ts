// The relay HTTP lane of a watch away from home: the relay forwards a sealed request as a `watch.http` text frame
// on the daemon's relay socket, and the daemon answers `watch.http.result` (plan 1, Contract issues 3–6). A watch that
// joined through the account redeems its pair link the same way, as `watch.pair` / `watch.pair.result` (plan 3,
// Contract issue 4). Every result object is built with `type` first: the relay routes text frames by that prefix.

import { createCipheriv, createDecipheriv, createHash, hkdfSync } from "node:crypto"
import { cleanDeviceName, PAIRING_TTL_MS } from "../pair"
import type { Store } from "../store"
import { WATCH_RPC_BODY_LIMIT, type WatchApi, type WatchReply } from "./api"

export const WATCH_RELAY_INFO = "rudder watch relay v1"
export const WATCH_PAIR_INFO = "rudder watch pair v1"
export const WATCH_PAIR_AAD = "watch.pair"
/** Pair requests the daemon redeems at once; the next one is answered `busy`. */
export const WATCH_PAIR_IN_FLIGHT = 2
/** Longest inbound `watch.pair` ct, the relay's `WATCH_PAIR_MAX_CT`. */
const WATCH_PAIR_MAX_CT = 2048
/** Nonce tag 00000001 for watch → daemon, 00000002 for daemon → watch. */
export type WatchDirection = "request" | "response"
/** Requests one device may have running at once; the next one is answered `busy`. */
export const WATCH_RELAY_IN_FLIGHT = 4
/** The whole serialized `watch.http.result`; the relay node drops the daemon link on frames over 80,000 bytes. */
export const WATCH_RELAY_MAX_FRAME = 64_000
/** Raw JPEG budget of a relayed thumbnail; one re-encode at quality 50 before answering 413. */
export const WATCH_RELAY_THUMB_MAX_BYTES = 32 * 1024
const RELAY_THUMB_RETRY_QUALITY = 50

const NONCE_BYTES = 12
const TAG_BYTES = 16
/** Longest inbound `ct`: base64 of the direct route's body limit plus nonce and tag. */
export const WATCH_RELAY_MAX_CT = 4 * Math.ceil((WATCH_RPC_BODY_LIMIT + NONCE_BYTES + TAG_BYTES) / 3)
const THUMB_PATH = /^\/v1\/sessions\/([^/]+)\/attachments\/([^/]+)$/

export type WatchHttpFrame = { type: "watch.http"; reqId: string; device: string; n: number; ct: string; tier?: string }
/** `failed`: the daemon broke before it could read the device key, so the answer cannot be sealed. */
export type WatchRelayError = "unauthorized" | "forbidden" | "stale_counter" | "bad_envelope" | "relay_pro_only" | "busy" | "failed"
export type WatchHttpResult = { type: "watch.http.result"; reqId: string; ct?: string; error?: WatchRelayError }
export type WatchPairFrame = { type: "watch.pair"; reqId: string; ct: string; tier?: string }
export type WatchPairResult = { type: "watch.pair.result"; reqId: string; ct?: string; error?: "bad_envelope" | "relay_pro_only" | "busy" | "failed" }

const badEnvelope = (message: string) => Object.assign(new Error(message), { code: "bad_envelope" })
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

const WATCH_RELAY_KEY_CACHE_MAX = 64
const watchRelayKeyCache = new Map<string, Buffer>()

/** HKDF-SHA256 over the device's 32-byte session key, as `pushKey`, with its own info string. */
export function watchRelayKey(sessionKeyHex: string): Buffer {
  const cached = watchRelayKeyCache.get(sessionKeyHex)
  if (cached) {
    watchRelayKeyCache.delete(sessionKeyHex)
    watchRelayKeyCache.set(sessionKeyHex, cached)
    return cached
  }
  const ikm = Buffer.from(sessionKeyHex, "hex")
  if (ikm.byteLength !== 32) throw new Error(`session key must be 32 bytes of hex, got ${ikm.byteLength} bytes`)
  const key = Buffer.from(hkdfSync("sha256", ikm, Buffer.alloc(0), WATCH_RELAY_INFO, 32))
  watchRelayKeyCache.set(sessionKeyHex, key)
  if (watchRelayKeyCache.size > WATCH_RELAY_KEY_CACHE_MAX) {
    const oldest = watchRelayKeyCache.keys().next().value
    if (oldest !== undefined) watchRelayKeyCache.delete(oldest)
  }
  return key
}

function nonceFor(direction: WatchDirection, n: number): Buffer {
  if (!Number.isSafeInteger(n) || n < 0) throw badEnvelope("n must be a non-negative safe integer")
  const nonce = Buffer.alloc(NONCE_BYTES)
  nonce.writeUInt32BE(direction === "request" ? 1 : 2, 0)
  nonce.writeBigUInt64BE(BigInt(n), 4)
  return nonce
}

function seal(key: Buffer, nonce: Buffer, aad: string, plaintext: Uint8Array): string {
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  cipher.setAAD(Buffer.from(aad, "utf8"))
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("base64")
}

function open(key: () => Buffer, expected: Buffer, aad: string, ct: string): Buffer {
  const combined = Buffer.from(ct, "base64")
  if (combined.byteLength < NONCE_BYTES + TAG_BYTES) throw badEnvelope("envelope is shorter than a nonce and a tag")
  if (!combined.subarray(0, NONCE_BYTES).equals(expected)) throw badEnvelope("envelope nonce does not match its direction and counter")
  try {
    const decipher = createDecipheriv("aes-256-gcm", key(), expected)
    decipher.setAAD(Buffer.from(aad, "utf8"))
    decipher.setAuthTag(combined.subarray(combined.byteLength - TAG_BYTES))
    return Buffer.concat([decipher.update(combined.subarray(NONCE_BYTES, combined.byteLength - TAG_BYTES)), decipher.final()])
  } catch {
    throw badEnvelope("envelope does not open")
  }
}

/** base64(nonce ‖ AES-256-GCM ciphertext ‖ tag), CryptoKit's `SealedBox.combined`; AAD is the device id. */
export function sealWatch(sessionKeyHex: string, device: string, n: number, direction: WatchDirection, plaintext: Uint8Array): string {
  return seal(watchRelayKey(sessionKeyHex), nonceFor(direction, n), device, plaintext)
}

/** Throws `bad_envelope` when the tag fails or the embedded nonce is not (direction, n). */
export function openWatch(sessionKeyHex: string, device: string, n: number, direction: WatchDirection, ct: string): Buffer {
  return open(() => watchRelayKey(sessionKeyHex), nonceFor(direction, n), device, ct)
}

/** HKDF-SHA256 over the 16-byte introduction token (plan 3, Contract issue 4); the token is single use, so `n` is 0. */
function watchPairKey(tokenHex: string): Buffer {
  const ikm = Buffer.from(tokenHex, "hex")
  if (ikm.byteLength !== 16) throw new Error(`pairing token must be 16 bytes of hex, got ${ikm.byteLength} bytes`)
  return Buffer.from(hkdfSync("sha256", ikm, Buffer.alloc(0), WATCH_PAIR_INFO, 32))
}

/** A `watch.pair` box: nonce is the direction tag ‖ 0^8, AAD is `"watch.pair"`. */
export function sealWatchPair(token: string, direction: WatchDirection, plaintext: Uint8Array): string {
  return seal(watchPairKey(token), nonceFor(direction, 0), WATCH_PAIR_AAD, plaintext)
}

/** Throws `bad_envelope` unless `ct` was sealed with this token's key in this direction. */
export function openWatchPair(token: string, direction: WatchDirection, ct: string): Buffer {
  return open(() => watchPairKey(token), nonceFor(direction, 0), WATCH_PAIR_AAD, ct)
}

/**
 * A `watch.http` frame, or null for any other text. A counter of the wrong type is kept as NaN so the handler still
 * answers (`bad_envelope`) instead of leaving the relay to time out.
 */
export function parseWatchHttpFrame(raw: string): WatchHttpFrame | null {
  if (!raw.startsWith("{")) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(value) || value.type !== "watch.http") return null
  const { reqId, device, n, ct, tier } = value
  if (typeof reqId !== "string" || !reqId || reqId.length > 128) return null
  if (typeof device !== "string" || typeof ct !== "string") return null
  return {
    type: "watch.http",
    reqId,
    device,
    n: typeof n === "number" ? n : Number.NaN,
    ct,
    ...(typeof tier === "string" ? { tier } : {}),
  }
}

type ResponsePlaintext =
  | { status: number; body?: unknown }
  | { status: number; contentType: string; bodyBase64: string; width: number; height: number; cropped: boolean }

const inFlight = new Map<string, number>()
const never = new AbortController().signal

/**
 * Runs one relayed watch request through the same WatchApi paths as direct HTTPS. Never rejects: the relay would only
 * time out, so a throw becomes a sealed 500, or a plaintext `failed` while no device key was read yet.
 */
export async function handleWatchHttp(frame: WatchHttpFrame, deps: { store: Store; api: WatchApi; signal?: AbortSignal }): Promise<WatchHttpResult> {
  try {
    return await answerWatchHttp(frame, deps)
  } catch (error) {
    console.warn(`rudderd: watch relay request ${frame.reqId} failed before it could be sealed: ${error instanceof Error ? error.message : String(error)}`)
    return { type: "watch.http.result", reqId: frame.reqId, error: "failed" }
  }
}

async function answerWatchHttp(frame: WatchHttpFrame, deps: { store: Store; api: WatchApi; signal?: AbortSignal }): Promise<WatchHttpResult> {
  const refuse = (error: WatchRelayError): WatchHttpResult => ({ type: "watch.http.result", reqId: frame.reqId, error })
  if (frame.tier !== "pro") return refuse("relay_pro_only")
  const row = deps.store.deviceById(frame.device)
  if (!row) return refuse("unauthorized")
  if (row.kind !== "watch") return refuse("forbidden")
  if (!Number.isSafeInteger(frame.n) || frame.n < 1) return refuse("bad_envelope")
  if (frame.ct.length > WATCH_RELAY_MAX_CT) return refuse("bad_envelope")
  let plaintext: Buffer
  try {
    plaintext = openWatch(row.session_key, row.id, frame.n, "request", frame.ct)
  } catch {
    // The counter moves only for a box that opened, so a forged envelope cannot burn counters.
    return refuse("bad_envelope")
  }
  if (!deps.store.acceptWatchCounter(row.id, frame.n)) return refuse("stale_counter")
  const running = inFlight.get(row.id) ?? 0
  if (running >= WATCH_RELAY_IN_FLIGHT) return refuse("busy")
  inFlight.set(row.id, running + 1)
  let reply: ResponsePlaintext
  try {
    reply = await route(row, plaintext, deps.api, deps.signal ?? never)
  } catch (error) {
    console.warn(`rudderd: watch relay request ${frame.reqId} failed: ${error instanceof Error ? error.message : String(error)}`)
    reply = { status: 500, body: { error: { code: "failed" } } }
  } finally {
    const left = (inFlight.get(row.id) ?? 1) - 1
    if (left > 0) inFlight.set(row.id, left)
    else inFlight.delete(row.id)
  }
  const frameHeader = { type: "watch.http.result" as const, reqId: frame.reqId, ct: "" }
  let json = JSON.stringify(reply)
  const sealedBytes = NONCE_BYTES + Buffer.byteLength(json) + TAG_BYTES
  if (JSON.stringify(frameHeader).length + 4 * Math.ceil(sealedBytes / 3) > WATCH_RELAY_MAX_FRAME) {
    json = JSON.stringify({ status: 413, error: { code: "too_large" } })
  }
  return { ...frameHeader, ct: sealWatch(row.session_key, row.id, frame.n, "response", Buffer.from(json)) }
}

const fromReply = (reply: WatchReply): ResponsePlaintext => (reply.json === undefined ? { status: reply.status } : { status: reply.status, body: reply.json })

async function route(row: NonNullable<ReturnType<Store["deviceById"]>>, plaintext: Buffer, api: WatchApi, signal: AbortSignal): Promise<ResponsePlaintext> {
  let body: unknown
  try {
    body = JSON.parse(plaintext.toString("utf8"))
  } catch {
    body = undefined
  }
  if (!isRecord(body)) return { status: 400, body: { error: { code: "invalid", message: "request must be {method, params} or {path, query}" } } }
  if (typeof body.method === "string") return fromReply(await api.rpc(row, { method: body.method, params: body.params }))
  if (typeof body.path !== "string") return { status: 404 }
  const query: Record<string, string> = {}
  if (body.query !== undefined) {
    if (!isRecord(body.query)) return { status: 400, body: { error: { code: "invalid", message: "query must be an object of strings" } } }
    for (const [key, value] of Object.entries(body.query)) {
      if (typeof value !== "string") return { status: 400, body: { error: { code: "invalid", message: "query must be an object of strings" } } }
      query[key] = value
    }
  }
  if (body.path === "/v1/watch/changes") return fromReply(await api.changes(row, query, signal))
  const thumb = THUMB_PATH.exec(body.path)
  if (!thumb) return { status: 404 }
  // As on direct HTTPS: a watch key never downloads an original.
  if (!("w" in query)) return { status: 403 }
  let sessionId: string
  let attachmentId: string
  try {
    sessionId = decodeURIComponent(thumb[1]!)
    attachmentId = decodeURIComponent(thumb[2]!)
  } catch {
    return { status: 400, body: { error: "malformed path" } }
  }
  const params = new URLSearchParams(query)
  const first = await api.thumbnailRoute(row, sessionId, attachmentId, params, signal)
  if (!overThumbBudget(first)) return fromResponse(first)
  await first.body?.cancel()
  const second = await api.thumbnailRoute(row, sessionId, attachmentId, params, signal, RELAY_THUMB_RETRY_QUALITY)
  if (!overThumbBudget(second)) return fromResponse(second)
  await second.body?.cancel()
  return { status: 413 }
}

// The local thumbnail route sets the JPEG byte length before the relay base64 encoding.
const overThumbBudget = (response: Response) =>
  response.headers.get("content-type") === "image/jpeg" && Number(response.headers.get("content-length")) > WATCH_RELAY_THUMB_MAX_BYTES

async function fromResponse(response: Response): Promise<ResponsePlaintext> {
  const contentType = response.headers.get("content-type") ?? ""
  if (contentType.startsWith("image/")) {
    const rawWidth = Number(response.headers.get("x-rudder-thumb-width"))
    const rawHeight = Number(response.headers.get("x-rudder-thumb-height"))
    return {
      status: response.status,
      contentType,
      bodyBase64: Buffer.from(await response.arrayBuffer()).toString("base64"),
      width: Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 0,
      height: Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 0,
      cropped: response.headers.get("x-rudder-thumb-cropped") === "1",
    }
  }
  const text = await response.text()
  if (!text) return { status: response.status }
  try {
    return { status: response.status, body: JSON.parse(text) }
  } catch {
    return { status: response.status }
  }
}

/** A `watch.pair` frame, or null for any other text. */
export function parseWatchPairFrame(raw: string): WatchPairFrame | null {
  if (!raw.startsWith("{")) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(value) || value.type !== "watch.pair") return null
  const { reqId, ct, tier } = value
  if (typeof reqId !== "string" || !reqId || reqId.length > 128) return null
  if (typeof ct !== "string") return null
  return { type: "watch.pair", reqId, ct, ...(typeof tier === "string" ? { tier } : {}) }
}

let pairsInFlight = 0
/**
 * SHA-256 of every token this process has claimed: in flight, or answered with its one sealed success. The response
 * nonce is fixed per token (direction tag ‖ 0^8), so a second sealed reply under the same key would reuse an AES-GCM
 * nonce and let the relay forge replies; a claimed token is never sealed to again until `PAIRING_TTL_MS` elapses.
 */
const claimedPairTokens = new Map<string, number>()
const tokenId = (token: string) => createHash("sha256").update(token, "utf8").digest("hex")

function pruneClaimedPairTokens(now: number): void {
  for (const [id, expiresAt] of claimedPairTokens) {
    if (expiresAt <= now) claimedPairTokens.delete(id)
  }
}

/**
 * Redeems a watch-kind introduction token sealed into a `watch.pair` box. The token whose key opens the box is the
 * token: no token id travels in clear, and QR or phone tokens are never tried. Never rejects.
 *
 * At most one sealed reply per token, ever: only a successful redeem is sealed. Every failure is a plaintext error;
 * one that leaves the token unspent (bad plaintext, a redeem that failed before it committed) releases the claim so a
 * later frame can still succeed. `redeem` resolves once its row is committed and must not reject after that.
 */
export async function handleWatchPair(
  frame: WatchPairFrame,
  deps: {
    tokens: () => string[]
    redeem: (token: string, name: string) => Promise<{ deviceId: string; sessionKey: string; accountMemberId?: string }>
  },
): Promise<WatchPairResult> {
  const refuse = (error: NonNullable<WatchPairResult["error"]>): WatchPairResult => ({ type: "watch.pair.result", reqId: frame.reqId, error })
  if (frame.tier !== "pro") return refuse("relay_pro_only")
  if (frame.ct.length > WATCH_PAIR_MAX_CT) return refuse("bad_envelope")
  if (pairsInFlight >= WATCH_PAIR_IN_FLIGHT) return refuse("busy")
  pairsInFlight += 1
  try {
    let token: string | undefined
    let plaintext: Buffer | undefined
    try {
      for (const candidate of deps.tokens()) {
        try {
          plaintext = openWatchPair(candidate, "request", frame.ct)
          token = candidate
          break
        } catch {}
      }
    } catch (error) {
      console.warn(`rudderd: watch pair request ${frame.reqId} failed before a token was found: ${error instanceof Error ? error.message : String(error)}`)
      return refuse("failed")
    }
    if (token === undefined || plaintext === undefined) return refuse("bad_envelope")
    const now = Date.now()
    if (claimedPairTokens.size > 0) pruneClaimedPairTokens(now)
    const id = tokenId(token)
    // A duplicate racing the first frame, or a replay after its answer: never a second sealed reply.
    if (claimedPairTokens.has(id)) return refuse("bad_envelope")
    claimedPairTokens.set(id, Number.POSITIVE_INFINITY)
    let body: unknown
    try {
      body = JSON.parse(plaintext.toString("utf8"))
    } catch {
      body = undefined
    }
    if (!isRecord(body) || typeof body.name !== "string") {
      claimedPairTokens.delete(id)
      return refuse("bad_envelope")
    }
    let paired: { deviceId: string; sessionKey: string; accountMemberId?: string }
    try {
      paired = await deps.redeem(token, cleanDeviceName(body.name, "Apple Watch"))
    } catch (error) {
      // pair_invalid: the token was spent elsewhere (or lost a race), so it stays claimed. Anything else failed before
      // the row was committed, so the token is still live and may be tried again.
      if ((error as { code?: unknown }).code === "pair_invalid") {
        claimedPairTokens.set(id, Date.now() + PAIRING_TTL_MS)
        return refuse("bad_envelope")
      }
      claimedPairTokens.delete(id)
      console.warn(`rudderd: watch pair request ${frame.reqId} failed: ${error instanceof Error ? error.message : String(error)}`)
      return refuse("failed")
    }
    claimedPairTokens.set(id, Date.now() + PAIRING_TTL_MS)
    return {
      type: "watch.pair.result",
      reqId: frame.reqId,
      ct: sealWatchPair(token, "response", Buffer.from(JSON.stringify({ status: 200, body: paired }), "utf8")),
    }
  } finally {
    pairsInFlight -= 1
  }
}
