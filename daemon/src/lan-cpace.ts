import { createHash, createHmac, randomBytes } from "node:crypto"
import { ristretto255, ristretto255_hasher } from "@noble/curves/ed25519.js"
import {
  isRustWireEnabled,
  rustCpaceCalculateGenerator,
  rustCpaceIsk,
  rustCpaceRespondFromGenerator,
  rustCpaceScalarMultVfy,
  rustCpaceTags,
} from "./native/rust-bridge"

/**
 * CPace over ristretto255 with SHA-512 (contract C3 v2), following draft-irtf-cfrg-cpace-21 §7, §8.1, §8.3 and
 * appendix A: initiator-responder transcript, the phone is the initiator, ADa and ADb are empty.
 */
export const CPACE_DRAFT = "draft-irtf-cfrg-cpace-21"

const DSI = Buffer.from("CPaceRistretto255", "utf8")
const DSI_ISK = Buffer.from("CPaceRistretto255_ISK", "utf8")
/** SHA-512 input block size (`H.s_in_bytes`). */
const S_IN_BYTES = 128
const TAG_COMPUTER = "rudder lan cpace v2 computer"
const TAG_PHONE = "rudder lan cpace v2 phone"

export type Point = InstanceType<typeof ristretto255.Point>
const ORDER = ristretto255.Point.Fn.ORDER

/** LEB128 length followed by the bytes (draft A.1.1). */
export function prependLen(data: Uint8Array): Buffer {
  const length: number[] = []
  let n = data.length
  do {
    length.push(n < 128 ? n : (n & 0x7f) | 0x80)
    n >>>= 7
  } while (n !== 0)
  return Buffer.concat([Buffer.from(length), data])
}

export function lvCat(...parts: Uint8Array[]): Buffer {
  return Buffer.concat(parts.map(prependLen))
}

/** draft A.2: DSI and PRS, zero padded to fill the first hash block, then CI and sid. */
export function generatorString(dsi: Uint8Array, prs: Uint8Array, ci: Uint8Array, sid: Uint8Array, sInBytes: number): Buffer {
  const zpad = Math.max(0, sInBytes - 1 - prependLen(prs).length - prependLen(dsi).length)
  return lvCat(dsi, prs, new Uint8Array(zpad), ci, sid)
}

/** RFC 9496 §4.3.4 element derivation from 64 uniform bytes. */
export function deriveElement(bytes: Uint8Array): Point {
  return ristretto255_hasher.deriveToCurve!(bytes)
}

/** `G.calculate_generator(H, PRS, CI, sid)` for G_Ristretto255 and SHA-512 (draft §8.3). */
export function calculateGenerator(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array): Point {
  if (isRustWireEnabled()) {
    return ristretto255.Point.fromBytes(rustCpaceCalculateGenerator(prs, ci, sid))
  }
  const hash = createHash("sha512").update(generatorString(DSI, prs, ci, sid, S_IN_BYTES)).digest()
  return deriveElement(hash)
}

function assertValidScalar(y: bigint): void {
  if (y <= 0n || y >= ORDER) {
    throw new RangeError("scalar out of range: expected 1 <= y < ORDER")
  }
}

/** Encode a 256-bit scalar into 32 little-endian bytes for Rust CPace FFI. */
export function scalarToLE(y: bigint): Buffer {
  assertValidScalar(y)
  const out = Buffer.alloc(32)
  let v = y
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn)
    v >>= 8n
  }
  return out
}

/** A little-endian scalar, as the draft's vectors write them. */
export function scalarFromLE(bytes: Uint8Array): bigint {
  let n = 0n
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]!)
  return n
}

/** draft §8.3 recommended `sample_scalar`: 32 random bytes with the bits above 252 cleared; zero is drawn again. */
export function sampleScalar(random: (n: number) => Uint8Array = (n) => randomBytes(n)): bigint {
  for (;;) {
    const bytes = Uint8Array.from(random(32))
    bytes[31]! &= 0x0f
    const y = scalarFromLE(bytes)
    if (y !== 0n && y < ORDER) return y
  }
}

/** `G.scalar_mult(y, g)`: the encoded public share. */
export function publicShare(y: bigint, g: Point): Uint8Array {
  return g.multiply(y).toBytes()
}

/** A peer's share as a non-identity element, or null when it is not 32 bytes, not a canonical encoding, or the identity. */
export function decodeShare(encoded: Uint8Array): Point | null {
  if (encoded.length !== 32) return null
  let X: Point
  try {
    X = ristretto255.Point.fromBytes(encoded)
  } catch {
    return null
  }
  return X.is0() ? null : X
}

/** `G.scalar_mult_vfy(y, X)`: null when `X` does not decode or the result is the identity (the draft's abort). */
export function scalarMultVfy(y: bigint, encoded: Uint8Array): Uint8Array | null {
  assertValidScalar(y)
  if (isRustWireEnabled()) {
    return rustCpaceScalarMultVfy(scalarToLE(y), encoded)
  }
  const X = decodeShare(encoded)
  if (!X) return null
  const K = X.multiply(y)
  return K.is0() ? null : K.toBytes()
}

/** ISK = SHA-512(lv_cat(DSI_ISK, sid, K) || lv_cat(Ya, ADa) || lv_cat(Yb, ADb)), draft §7.2 initiator-responder. */
export function cpaceIsk(sid: Uint8Array, K: Uint8Array, Ya: Uint8Array, Yb: Uint8Array, ADa: Uint8Array = new Uint8Array(0), ADb: Uint8Array = new Uint8Array(0)): Buffer {
  if (isRustWireEnabled()) {
    return rustCpaceIsk(sid, K, Ya, Yb, ADa, ADb)
  }
  return createHash("sha512")
    .update(lvCat(DSI_ISK, sid, K))
    .update(lvCat(Ya, ADa))
    .update(lvCat(Yb, ADb))
    .digest()
}

/** Key confirmation: the computer proves the code with `tagC`, the phone with `tagP`. */
export function lanTags(isk: Uint8Array): { tagC: Buffer; tagP: Buffer } {
  if (isRustWireEnabled()) {
    return rustCpaceTags(isk)
  }
  return {
    tagC: createHmac("sha256", isk).update(TAG_COMPUTER, "utf8").digest(),
    tagP: createHmac("sha256", isk).update(TAG_PHONE, "utf8").digest(),
  }
}

/** The six-digit code `K`, uniform over 000000–999999 (rejection sampling over 32 bits). */
export function generateCode(random: (n: number) => Uint8Array = (n) => randomBytes(n)): string {
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000
  for (;;) {
    const n = Buffer.from(random(4)).readUInt32BE(0)
    if (n < limit) return String(n % 1_000_000).padStart(6, "0")
  }
}

export type CpaceSide = { y: bigint; Y: Uint8Array }

/** One side's share for code `K` on certificate `F` (CI) and session `sid`. */
export function cpaceShare(code: string, F: Uint8Array, sid: Uint8Array, random?: (n: number) => Uint8Array): CpaceSide {
  const y = sampleScalar(random)
  if (isRustWireEnabled()) {
    const g = rustCpaceCalculateGenerator(Buffer.from(code, "utf8"), F, sid)
    const Y = rustCpaceScalarMultVfy(scalarToLE(y), g)
    if (Y) return { y, Y }
  }
  return { y, Y: publicShare(y, calculateGenerator(Buffer.from(code, "utf8"), F, sid)) }
}

/**
 * The computer's answer to the phone's `Ya`, already decoded by `decodeShare`: its own share on generator `g` and
 * both tags. Nothing here touches the code; `g` was derived from it once, when the attempt started.
 */
export function cpaceRespond(g: Point, sid: Uint8Array, Ya: Uint8Array, YaPoint: Point, random?: (n: number) => Uint8Array): { Yb: Uint8Array; tagC: Buffer; tagP: Buffer } | null {
  const yb = sampleScalar(random)
  if (isRustWireEnabled()) {
    return rustCpaceRespondFromGenerator(g.toBytes(), sid, scalarToLE(yb), Ya)
  }
  const Yb = publicShare(yb, g)
  const K = YaPoint.multiply(yb)
  if (K.is0()) return null
  return { Yb, ...lanTags(cpaceIsk(sid, K.toBytes(), Ya, Yb)) }
}
