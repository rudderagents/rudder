import { dlopen, FFIType, toArrayBuffer } from "bun:ffi"
import { existsSync, realpathSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

export const RUDDER_DAEMON_ABI_VERSION = 3

const MAX_CHUNK_BYTES = 65_000
const MAX_JS_OUTPUT_BYTES = Number.MAX_SAFE_INTEGER

export const RustStatus = {
  OK: 0,
  NONE: 1,
  ERR_NULL_PTR: -1,
  ERR_INVALID_INPUT: -2,
  ERR_BAD_KEY: -3,
  ERR_OUT_OF_TURN: -4,
  ERR_TOO_SHORT: -5,
  ERR_NOT_AUTHENTIC: -6,
  ERR_NONCE_EXHAUSTED: -7,
  ERR_BAD_CHUNK: -8,
  ERR_FRAME_TOO_LARGE: -9,
  ERR_INVALID_POINT: -10,
  ERR_INVALID_FRAME: -11,
  ERR_PANIC: -99,
} as const

export class RustFfiError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
    this.name = "RustFfiError"
  }
}

function errorMessageForCode(code: number, op: string): string {
  switch (code) {
    case RustStatus.ERR_NULL_PTR:
      return `${op}: null pointer across FFI`
    case RustStatus.ERR_INVALID_INPUT:
      return `${op}: invalid input`
    case RustStatus.ERR_BAD_KEY:
      return `${op}: invalid key`
    case RustStatus.ERR_OUT_OF_TURN:
      return `${op}: out of turn`
    case RustStatus.ERR_TOO_SHORT:
      return `${op}: message too short`
    case RustStatus.ERR_NOT_AUTHENTIC:
      return `${op}: message did not authenticate`
    case RustStatus.ERR_NONCE_EXHAUSTED:
      return `${op}: nonce exhausted`
    case RustStatus.ERR_BAD_CHUNK:
      return `${op}: invalid chunk or deflate stream`
    case RustStatus.ERR_FRAME_TOO_LARGE:
      return `${op}: frame exceeds maximum size`
    case RustStatus.ERR_INVALID_POINT:
      return `${op}: invalid Ristretto255 point`
    case RustStatus.ERR_INVALID_FRAME:
      return `${op}: invalid frame envelope`
    case RustStatus.ERR_PANIC:
      return `${op}: native Rust panic caught at FFI boundary`
    default:
      return `${op}: unexpected Rust FFI error (${code})`
  }
}

const SYMBOLS_DEF = {
  rudder_daemon_abi_version: { args: [], returns: FFIType.u32 },
  rudder_daemon_free_bytes: { args: [FFIType.ptr, FFIType.u64, FFIType.u64], returns: FFIType.void },
  rudder_daemon_deflate_raw: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_inflate_raw: { args: [FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_relay_psk: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_relay_psk_into: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  rudder_daemon_pairing_psk: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_relay_prologue: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_cipher_new: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_cipher_free: { args: [FFIType.ptr], returns: FFIType.void },
  rudder_daemon_cipher_encrypt: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_cipher_decrypt: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_cipher_seal_chunks: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.u8, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_handshake_new: { args: [FFIType.u8, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_handshake_free: { args: [FFIType.ptr], returns: FFIType.void },
  rudder_daemon_handshake_write: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_handshake_read: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_handshake_hash: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_handshake_split: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_cpace_calculate_generator: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_cpace_is_peer_share: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  rudder_daemon_cpace_scalar_mult_vfy: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_cpace_isk: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_cpace_tags: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_cpace_respond_from_generator: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
    ],
    returns: FFIType.i32,
  },
  rudder_daemon_pin_normalize: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_pin_fingerprint_der_hex: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_pin_matches_der: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  rudder_daemon_validate_frame_envelope: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_parse_reply_choices: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  rudder_daemon_image_encode_jpeg: {
    args: [FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.u8, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  rudder_daemon_image_encode_jpeg_ladder: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
} as const

type LoadedLib = ReturnType<typeof dlopen<typeof SYMBOLS_DEF>>
type NativeSymbols = LoadedLib["symbols"]

export type RustBridgeState = {
  available: boolean
  abiVersion: number | null
  libraryPath: string | null
  loadError: string | null
}

export type RustBridgeDiagnostics = RustBridgeState & {
  wireRequested: "ts" | "rust"
  wireActive: boolean
  rulesRequested: "ts" | "rust"
  rulesActive: boolean
}

type LibSlot = {
  lib: LoadedLib
  syms: NativeSymbols
  status: RustBridgeState
  refs: number
  retired: boolean
}

let cachedLib: LibSlot | null = null
let cachedFailure: RustBridgeState | null = null
let warnedBridgeUnavailable = false

const emptyBuf = new Uint8Array(0)

function retainSlot(slot: LibSlot): void {
  slot.refs += 1
}

function releaseSlot(slot: LibSlot): void {
  if (slot.refs > 0) slot.refs -= 1
  if (slot.refs === 0 && slot.retired) {
    slot.lib.close()
  }
}

function dylibFilename(): string {
  if (process.platform === "darwin") return "librudder_daemon_ffi.dylib"
  if (process.platform === "win32") return "rudder_daemon_ffi.dll"
  return "librudder_daemon_ffi.so"
}

function execDirPath(): string {
  try {
    return dirname(realpathSync(process.execPath)) // hotpath-lint: allow(no-sync-fs-hotpath) one-time native library discovery cached per process
  } catch {
    return dirname(process.execPath)
  }
}

function isRegularFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile() // hotpath-lint: allow(no-sync-fs-hotpath) one-time native library discovery cached per process
  } catch {
    return false
  }
}

function candidateLibraryPaths(): string[] {
  const override = process.env.RUDDER_RUST_LIB_PATH?.trim()
  if (override) return [override]
  const filename = dylibFilename()
  const repoNative = resolve(import.meta.dir, "../../native", filename)
  const execSibling = join(execDirPath(), filename)
  const inRepoCheckout = existsSync(resolve(import.meta.dir, "../../../crates")) // hotpath-lint: allow(no-sync-fs-hotpath) one-time native library discovery cached per process
  const ordered = inRepoCheckout ? [repoNative, execSibling] : [execSibling, repoNative]
  return ordered.filter((candidate, idx) => ordered.indexOf(candidate) === idx)
}

export function resetRustBridgeForTests(): void {
  if (cachedLib) {
    cachedLib.retired = true
    releaseSlot(cachedLib)
    cachedLib = null
  }
  cachedFailure = null
  warnedBridgeUnavailable = false
}

function bufArg(bytes: Uint8Array): Uint8Array | null {
  return bytes.byteLength === 0 ? null : bytes
}

function asBytes(input: Uint8Array | string): Uint8Array {
  return typeof input === "string" ? Buffer.from(input, "utf8") : input
}

export function loadRustBridge(): RustBridgeState {
  if (cachedLib) return cachedLib.status
  if (cachedFailure) return cachedFailure

  const candidates = candidateLibraryPaths()
  let lastError: string | null = null
  let hasLoadError = false
  for (const candidate of candidates) {
    if (!isRegularFile(candidate)) {
      if (!hasLoadError) lastError = `library file not found at ${candidate}`
      continue
    }
    try {
      const lib = dlopen(candidate, SYMBOLS_DEF)
      const syms = lib.symbols
      const abi = syms.rudder_daemon_abi_version()
      if (abi !== RUDDER_DAEMON_ABI_VERSION) {
        lib.close()
        lastError = `ABI mismatch at ${candidate}: expected ${RUDDER_DAEMON_ABI_VERSION}, got ${abi}`
        hasLoadError = true
        continue
      }
      const status: RustBridgeState = {
        available: true,
        abiVersion: abi,
        libraryPath: candidate,
        loadError: null,
      }
      cachedLib = { lib, syms, status, refs: 1, retired: false }
      return status
    } catch (error) {
      lastError = `failed to load ${candidate}: ${error instanceof Error ? error.message : String(error)}`
      hasLoadError = true
    }
  }

  cachedFailure = {
    available: false,
    abiVersion: null,
    libraryPath: null,
    loadError: lastError ?? "no candidate Rust library found",
  }
  return cachedFailure
}

function requireNativeSlot(): LibSlot {
  const state = loadRustBridge()
  if (!state.available || !cachedLib) {
    throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, state.loadError ?? "Rust FFI bridge unavailable")
  }
  return cachedLib
}

function warnFallbackOnce(envVar: string, loadError: string | null): void {
  if (warnedBridgeUnavailable) return
  warnedBridgeUnavailable = true
  console.warn(`[rust-bridge] ${envVar}=rust requested, falling back to TypeScript: ${loadError ?? "library unavailable"}`)
}

/**
 * Wire backend selector. Defaults to `"ts"` because Bun's `node:crypto` uses hardware-accelerated BoringSSL
 * AES-GCM whereas zero-dep pure-Rust `rudder-core` AES-GCM software T-tables are slower on bulk 64 KB frames
 * (while CPace Ristretto255 is faster in Rust). Enable `"rust"` via `RUDDER_WIRE_IMPL=rust`.
 */
export function requestedWireImpl(): "ts" | "rust" {
  return process.env.RUDDER_WIRE_IMPL === "rust" ? "rust" : "ts"
}

export function requestedRulesImpl(): "ts" | "rust" {
  return process.env.RUDDER_RULES_IMPL === "rust" ? "rust" : "ts"
}

export function isRustWireEnabled(): boolean {
  if (requestedWireImpl() !== "rust") return false
  const state = loadRustBridge()
  if (!state.available) {
    warnFallbackOnce("RUDDER_WIRE_IMPL", state.loadError)
    return false
  }
  return true
}

export function isRustRulesEnabled(): boolean {
  if (requestedRulesImpl() !== "rust") return false
  const state = loadRustBridge()
  if (!state.available) {
    warnFallbackOnce("RUDDER_RULES_IMPL", state.loadError)
    return false
  }
  return true
}

export function rustBridgeStatus(): RustBridgeDiagnostics {
  const wireRequested = requestedWireImpl()
  const rulesRequested = requestedRulesImpl()
  const state = loadRustBridge()
  return {
    ...state,
    wireRequested,
    wireActive: wireRequested === "rust" && state.available,
    rulesRequested,
    rulesActive: rulesRequested === "rust" && state.available,
  }
}

type OutInvoke = (outPtr: BigUint64Array, outLen: BigUint64Array, outCap: BigUint64Array) => number

function callBytesOutOptional(
  syms: NativeSymbols,
  op: string,
  invoke: OutInvoke,
  nullStatuses: readonly number[],
): Buffer | null {
  const outPtrBuf = new BigUint64Array(1)
  const outLenBuf = new BigUint64Array(1)
  const outCapBuf = new BigUint64Array(1)
  const rc = invoke(outPtrBuf, outLenBuf, outCapBuf)
  const outPtrVal = outPtrBuf[0] ?? 0n
  const outLenVal = outLenBuf[0] ?? 0n
  const outCapVal = outCapBuf[0] ?? 0n
  try {
    if (nullStatuses.includes(rc)) return null
    if (rc !== RustStatus.OK) throw new RustFfiError(rc, errorMessageForCode(rc, op))
    if (outLenVal > BigInt(MAX_JS_OUTPUT_BYTES)) {
      throw new RustFfiError(RustStatus.ERR_FRAME_TOO_LARGE, `${op}: output length ${outLenVal} exceeds safe JS integer`)
    }
    const len = Number(outLenVal)
    if (len === 0) return Buffer.alloc(0)
    if (outPtrVal === 0n) {
      throw new RustFfiError(RustStatus.ERR_NULL_PTR, `${op}: non-empty output had null pointer`)
    }
    const view = new Uint8Array(toArrayBuffer(outPtrVal, 0, len))
    return Buffer.from(view)
  } finally {
    if (outPtrVal !== 0n && outCapVal !== 0n) {
      syms.rudder_daemon_free_bytes(outPtrVal, outLenVal, outCapVal)
    }
  }
}

function callBytesOutRequired(syms: NativeSymbols, op: string, invoke: OutInvoke): Buffer {
  const out = callBytesOutOptional(syms, op, invoke, [])
  if (out === null) {
    throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, `${op}: unexpected empty result`)
  }
  return out
}

type HandleCleanupSpec = { kind: "cipher" | "handshake"; ptrVal: bigint; slot: LibSlot }

const nativeHandleRegistry = new FinalizationRegistry<HandleCleanupSpec>((spec) => {
  if (spec.ptrVal !== 0n) {
    if (spec.kind === "cipher") spec.slot.syms.rudder_daemon_cipher_free(spec.ptrVal)
    else spec.slot.syms.rudder_daemon_handshake_free(spec.ptrVal)
  }
  releaseSlot(spec.slot)
})

export class RustCipherState {
  private handlePtr: bigint | null
  private readonly cleanupToken = {}

  constructor(
    private readonly slot: LibSlot,
    rawPtr: bigint,
  ) {
    this.handlePtr = rawPtr
    retainSlot(slot)
    nativeHandleRegistry.register(this, { kind: "cipher", ptrVal: rawPtr, slot }, this.cleanupToken)
  }

  private requirePtr(): bigint {
    if (this.handlePtr === null || this.handlePtr === 0n) {
      throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, "CipherState handle already closed")
    }
    return this.handlePtr
  }

  encrypt(ad: Uint8Array, plaintext: Uint8Array): Buffer {
    const handle = this.requirePtr()
    return callBytesOutRequired(this.slot.syms, "cipher_encrypt", (op, ol, oc) =>
      this.slot.syms.rudder_daemon_cipher_encrypt(handle, bufArg(ad), ad.byteLength, bufArg(plaintext), plaintext.byteLength, op, ol, oc),
    )
  }

  decrypt(ad: Uint8Array, ciphertext: Uint8Array): Buffer {
    const handle = this.requirePtr()
    return callBytesOutRequired(this.slot.syms, "cipher_decrypt", (op, ol, oc) =>
      this.slot.syms.rudder_daemon_cipher_decrypt(handle, bufArg(ad), ad.byteLength, bufArg(ciphertext), ciphertext.byteLength, op, ol, oc),
    )
  }

  sealChunks(frame: Uint8Array, chunkBytes: number, flags: number): Buffer[] {
    if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > MAX_CHUNK_BYTES) {
      throw new RustFfiError(RustStatus.ERR_BAD_CHUNK, `cipher_seal_chunks: chunkBytes must be 1..${MAX_CHUNK_BYTES}, got ${chunkBytes}`)
    }
    if (!Number.isSafeInteger(flags) || flags < 0 || flags > 0xff) {
      throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, `cipher_seal_chunks: invalid flags ${flags}`)
    }
    const handle = this.requirePtr()
    const packed = callBytesOutRequired(this.slot.syms, "cipher_seal_chunks", (op, ol, oc) =>
      this.slot.syms.rudder_daemon_cipher_seal_chunks(handle, bufArg(frame), frame.byteLength, chunkBytes, flags, op, ol, oc),
    )
    if (packed.byteLength < 4) {
      throw new RustFfiError(RustStatus.ERR_BAD_CHUNK, "cipher_seal_chunks: truncated packed header")
    }
    const count = packed.readUInt32LE(0)
    if (count * 4 > packed.byteLength - 4) {
      throw new RustFfiError(RustStatus.ERR_BAD_CHUNK, `cipher_seal_chunks: invalid chunk count ${count}`)
    }
    const out: Buffer[] = new Array(count)
    let offset = 4
    for (let i = 0; i < count; i++) {
      if (offset + 4 > packed.byteLength) {
        throw new RustFfiError(RustStatus.ERR_BAD_CHUNK, `cipher_seal_chunks: truncated chunk ${i} header`)
      }
      const len = packed.readUInt32LE(offset)
      offset += 4
      if (len > packed.byteLength - offset) {
        throw new RustFfiError(RustStatus.ERR_BAD_CHUNK, `cipher_seal_chunks: chunk ${i} length ${len} exceeds buffer`)
      }
      // Copy slice so each chunk owns independent buffer storage without retaining the packed slab.
      out[i] = Buffer.from(packed.subarray(offset, offset + len))
      offset += len
    }
    if (offset !== packed.byteLength) {
      throw new RustFfiError(RustStatus.ERR_BAD_CHUNK, `cipher_seal_chunks: unexpected trailing ${packed.byteLength - offset} bytes`)
    }
    return out
  }

  close(): void {
    const raw = this.handlePtr
    if (raw === null) return
    this.handlePtr = null
    nativeHandleRegistry.unregister(this.cleanupToken)
    if (raw !== 0n) this.slot.syms.rudder_daemon_cipher_free(raw)
    releaseSlot(this.slot)
  }

  [Symbol.dispose](): void {
    this.close()
  }
}

export class RustNoiseHandshake {
  private handlePtr: bigint | null
  private readonly cleanupToken = {}

  constructor(
    private readonly slot: LibSlot,
    rawPtr: bigint,
  ) {
    this.handlePtr = rawPtr
    retainSlot(slot)
    nativeHandleRegistry.register(this, { kind: "handshake", ptrVal: rawPtr, slot }, this.cleanupToken)
  }

  private requirePtr(): bigint {
    if (this.handlePtr === null || this.handlePtr === 0n) {
      throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, "NoiseHandshake handle already closed")
    }
    return this.handlePtr
  }

  writeMessage(payload: Uint8Array = emptyBuf): Buffer {
    const handle = this.requirePtr()
    return callBytesOutRequired(this.slot.syms, "handshake_write", (op, ol, oc) =>
      this.slot.syms.rudder_daemon_handshake_write(handle, bufArg(payload), payload.byteLength, op, ol, oc),
    )
  }

  readMessage(message: Uint8Array): Buffer {
    const handle = this.requirePtr()
    return callBytesOutRequired(this.slot.syms, "handshake_read", (op, ol, oc) =>
      this.slot.syms.rudder_daemon_handshake_read(handle, bufArg(message), message.byteLength, op, ol, oc),
    )
  }

  handshakeHash(): Buffer {
    const handle = this.requirePtr()
    return callBytesOutRequired(this.slot.syms, "handshake_hash", (op, ol, oc) =>
      this.slot.syms.rudder_daemon_handshake_hash(handle, op, ol, oc),
    )
  }

  split(): { send: RustCipherState; receive: RustCipherState; handshakeHash: Buffer } {
    const handle = this.requirePtr()
    const sendOut = new BigUint64Array(1)
    const recvOut = new BigUint64Array(1)
    let sendPtr = 0n
    let recvPtr = 0n
    let hash: Buffer
    try {
      hash = callBytesOutRequired(this.slot.syms, "handshake_split", (op, ol, oc) => {
        const rc = this.slot.syms.rudder_daemon_handshake_split(handle, sendOut, recvOut, op, ol, oc)
        sendPtr = sendOut[0] ?? 0n
        recvPtr = recvOut[0] ?? 0n
        return rc
      })
    } catch (error) {
      if (sendPtr !== 0n) this.slot.syms.rudder_daemon_cipher_free(sendPtr)
      if (recvPtr !== 0n) this.slot.syms.rudder_daemon_cipher_free(recvPtr)
      throw error
    }
    if (sendPtr === 0n || recvPtr === 0n) {
      if (sendPtr !== 0n) this.slot.syms.rudder_daemon_cipher_free(sendPtr)
      if (recvPtr !== 0n) this.slot.syms.rudder_daemon_cipher_free(recvPtr)
      throw new RustFfiError(RustStatus.ERR_OUT_OF_TURN, "handshake_split returned null cipher handle")
    }
    return {
      send: new RustCipherState(this.slot, sendPtr),
      receive: new RustCipherState(this.slot, recvPtr),
      handshakeHash: hash,
    }
  }

  close(): void {
    const raw = this.handlePtr
    if (raw === null) return
    this.handlePtr = null
    nativeHandleRegistry.unregister(this.cleanupToken)
    if (raw !== 0n) this.slot.syms.rudder_daemon_handshake_free(raw)
    releaseSlot(this.slot)
  }

  [Symbol.dispose](): void {
    this.close()
  }
}

export function rustCreateCipherState(key: Uint8Array | null): RustCipherState {
  const slot = requireNativeSlot()
  const keyBytes = key ?? emptyBuf
  const handleOut = new BigUint64Array(1)
  const rc = slot.syms.rudder_daemon_cipher_new(bufArg(keyBytes), keyBytes.byteLength, handleOut)
  const ptrVal = handleOut[0] ?? 0n
  if (rc !== RustStatus.OK || ptrVal === 0n) {
    throw new RustFfiError(rc, errorMessageForCode(rc, "cipher_new"))
  }
  return new RustCipherState(slot, ptrVal)
}

export function rustCreateNoiseHandshake(
  role: "initiator" | "responder",
  psk: Uint8Array,
  prologue: Uint8Array,
  ephemeral: Uint8Array,
): RustNoiseHandshake {
  const slot = requireNativeSlot()
  const handleOut = new BigUint64Array(1)
  const rc = slot.syms.rudder_daemon_handshake_new(
    role === "initiator" ? 0 : 1,
    bufArg(psk),
    psk.byteLength,
    bufArg(prologue),
    prologue.byteLength,
    bufArg(ephemeral),
    ephemeral.byteLength,
    handleOut,
  )
  const ptrVal = handleOut[0] ?? 0n
  if (rc !== RustStatus.OK || ptrVal === 0n) {
    throw new RustFfiError(rc, errorMessageForCode(rc, "handshake_new"))
  }
  return new RustNoiseHandshake(slot, ptrVal)
}

export function rustRelayPsk(sessionKeyHex: string): Buffer {
  const slot = requireNativeSlot()
  const bytes = Buffer.from(sessionKeyHex, "utf8")
  const out = Buffer.allocUnsafe(32)
  const rc = slot.syms.rudder_daemon_relay_psk_into(bufArg(bytes), bytes.byteLength, out, out.byteLength)
  if (rc !== RustStatus.OK) {
    out.fill(0)
    throw new RustFfiError(rc, errorMessageForCode(rc, "relay_psk"))
  }
  return out
}

export function rustPairingPsk(tokenHex: string): Buffer {
  const slot = requireNativeSlot()
  const bytes = Buffer.from(tokenHex, "utf8")
  return callBytesOutRequired(slot.syms, "pairing_psk", (op, ol, oc) =>
    slot.syms.rudder_daemon_pairing_psk(bufArg(bytes), bytes.byteLength, op, ol, oc),
  )
}

export function rustRelayPrologue(slotId: string, deviceId: string): Buffer {
  const slot = requireNativeSlot()
  const slotBytes = Buffer.from(slotId, "utf8")
  const dev = Buffer.from(deviceId, "utf8")
  return callBytesOutRequired(slot.syms, "relay_prologue", (op, ol, oc) =>
    slot.syms.rudder_daemon_relay_prologue(bufArg(slotBytes), slotBytes.byteLength, bufArg(dev), dev.byteLength, op, ol, oc),
  )
}

export function rustDeflateRaw(input: Uint8Array): Buffer {
  const slot = requireNativeSlot()
  return callBytesOutRequired(slot.syms, "deflate_raw", (op, ol, oc) =>
    slot.syms.rudder_daemon_deflate_raw(bufArg(input), input.byteLength, op, ol, oc),
  )
}

export function rustInflateRaw(input: Uint8Array, maxOutput: number): Buffer {
  if (!Number.isSafeInteger(maxOutput) || maxOutput < 0) {
    throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, `inflate_raw: invalid maxOutput ${maxOutput}`)
  }
  const slot = requireNativeSlot()
  return callBytesOutRequired(slot.syms, "inflate_raw", (op, ol, oc) =>
    slot.syms.rudder_daemon_inflate_raw(bufArg(input), input.byteLength, maxOutput, op, ol, oc),
  )
}

export function rustCpaceCalculateGenerator(prs: Uint8Array | string, ci: Uint8Array, sid: Uint8Array): Buffer {
  const slot = requireNativeSlot()
  const prsBytes = asBytes(prs)
  return callBytesOutRequired(slot.syms, "cpace_calculate_generator", (op, ol, oc) =>
    slot.syms.rudder_daemon_cpace_calculate_generator(bufArg(prsBytes), prsBytes.byteLength, bufArg(ci), ci.byteLength, bufArg(sid), sid.byteLength, op, ol, oc),
  )
}

export function rustCpaceIsPeerShare(encoded: Uint8Array): boolean {
  const slot = requireNativeSlot()
  const rc = slot.syms.rudder_daemon_cpace_is_peer_share(bufArg(encoded), encoded.byteLength)
  if (rc === RustStatus.OK) return true
  if (rc === RustStatus.NONE) return false
  throw new RustFfiError(rc, errorMessageForCode(rc, "cpace_is_peer_share"))
}

export function rustCpaceScalarMultVfy(scalar: Uint8Array, encoded: Uint8Array): Buffer | null {
  const slot = requireNativeSlot()
  return callBytesOutOptional(
    slot.syms,
    "cpace_scalar_mult_vfy",
    (op, ol, oc) =>
      slot.syms.rudder_daemon_cpace_scalar_mult_vfy(bufArg(scalar), scalar.byteLength, bufArg(encoded), encoded.byteLength, op, ol, oc),
    [RustStatus.ERR_INVALID_POINT, RustStatus.ERR_INVALID_INPUT],
  )
}

export function rustCpaceIsk(
  sid: Uint8Array,
  k: Uint8Array,
  ya: Uint8Array,
  yb: Uint8Array,
  ada: Uint8Array = emptyBuf,
  adb: Uint8Array = emptyBuf,
): Buffer {
  const slot = requireNativeSlot()
  return callBytesOutRequired(slot.syms, "cpace_isk", (op, ol, oc) =>
    slot.syms.rudder_daemon_cpace_isk(
      bufArg(sid),
      sid.byteLength,
      bufArg(k),
      k.byteLength,
      bufArg(ya),
      ya.byteLength,
      bufArg(yb),
      yb.byteLength,
      bufArg(ada),
      ada.byteLength,
      bufArg(adb),
      adb.byteLength,
      op,
      ol,
      oc,
    ),
  )
}

export function rustCpaceTags(isk: Uint8Array): { tagC: Buffer; tagP: Buffer } {
  const slot = requireNativeSlot()
  const combined = callBytesOutRequired(slot.syms, "cpace_tags", (op, ol, oc) =>
    slot.syms.rudder_daemon_cpace_tags(bufArg(isk), isk.byteLength, op, ol, oc),
  )
  return {
    tagC: Buffer.from(combined.subarray(0, 32)),
    tagP: Buffer.from(combined.subarray(32, 64)),
  }
}

export function rustCpaceRespondFromGenerator(
  g: Uint8Array,
  sid: Uint8Array,
  y: Uint8Array,
  ya: Uint8Array,
  ada: Uint8Array = emptyBuf,
  adb: Uint8Array = emptyBuf,
): { Yb: Uint8Array; tagC: Buffer; tagP: Buffer } | null {
  const slot = requireNativeSlot()
  const yb = Buffer.allocUnsafe(32)
  const tags = Buffer.allocUnsafe(64)
  const rc = slot.syms.rudder_daemon_cpace_respond_from_generator(
    bufArg(g),
    g.byteLength,
    bufArg(sid),
    sid.byteLength,
    bufArg(y),
    y.byteLength,
    bufArg(ya),
    ya.byteLength,
    bufArg(ada),
    ada.byteLength,
    bufArg(adb),
    adb.byteLength,
    yb,
    yb.byteLength,
    tags,
    tags.byteLength,
  )
  if (rc === RustStatus.ERR_INVALID_POINT) return null
  if (rc !== RustStatus.OK) {
    yb.fill(0)
    tags.fill(0)
    throw new RustFfiError(rc, errorMessageForCode(rc, "cpace_respond_from_generator"))
  }
  return {
    Yb: yb,
    tagC: tags.subarray(0, 32),
    tagP: tags.subarray(32, 64),
  }
}

export function rustPinNormalize(raw: string): string | null {
  const slot = requireNativeSlot()
  const bytes = Buffer.from(raw, "utf8")
  const norm = callBytesOutOptional(
    slot.syms,
    "pin_normalize",
    (op, ol, oc) => slot.syms.rudder_daemon_pin_normalize(bufArg(bytes), bytes.byteLength, op, ol, oc),
    [RustStatus.NONE],
  )
  return norm ? norm.toString("utf8") : null
}

export function rustPinFingerprintDerHex(der: Uint8Array): string {
  const slot = requireNativeSlot()
  const hex = callBytesOutRequired(slot.syms, "pin_fingerprint_der_hex", (op, ol, oc) =>
    slot.syms.rudder_daemon_pin_fingerprint_der_hex(bufArg(der), der.byteLength, op, ol, oc),
  )
  return hex.toString("utf8")
}

export function rustPinMatchesDer(pinned: string, der: Uint8Array): boolean {
  const slot = requireNativeSlot()
  const pinBytes = Buffer.from(pinned, "utf8")
  const rc = slot.syms.rudder_daemon_pin_matches_der(bufArg(pinBytes), pinBytes.byteLength, bufArg(der), der.byteLength)
  if (rc === RustStatus.OK) return true
  if (rc === RustStatus.NONE) return false
  throw new RustFfiError(rc, errorMessageForCode(rc, "pin_matches_der"))
}

export type RustFrameEnvelopeMeta = {
  version: number
  id: string
  kind: "invoke" | "result" | "error" | "event" | "unknown"
  rawType: string
  methodOrName: string | null
  eventId: number | null
  prev: number | null
  tip: number | null
  errorCode: string | null
  errorMessage: string | null
}

export function rustValidateFrameEnvelope(json: Uint8Array | string): RustFrameEnvelopeMeta {
  const slot = requireNativeSlot()
  const bytes = asBytes(json)
  const metaJson = callBytesOutRequired(slot.syms, "validate_frame_envelope", (op, ol, oc) =>
    slot.syms.rudder_daemon_validate_frame_envelope(bufArg(bytes), bytes.byteLength, op, ol, oc),
  )
  return JSON.parse(metaJson.toString("utf8")) as RustFrameEnvelopeMeta
}

export type RustParsedReplyChoice = {
  badge: string
  marker: string | null
  title: string
  detail: string
  recommended: boolean
}

export type RustReplyChoiceParseResult = {
  origin: "block" | "inline_circled"
  choices: RustParsedReplyChoice[]
}

export function rustParseReplyChoices(text: string): RustReplyChoiceParseResult | undefined {
  const slot = requireNativeSlot()
  const bytes = Buffer.from(text, "utf8")
  const out = callBytesOutOptional(
    slot.syms,
    "parse_reply_choices",
    (op, ol, oc) => slot.syms.rudder_daemon_parse_reply_choices(bufArg(bytes), bytes.byteLength, op, ol, oc),
    [RustStatus.NONE],
  )
  if (!out) return undefined
  return JSON.parse(out.toString("utf8")) as RustReplyChoiceParseResult
}

export function isRustImageAvailable(): boolean {
  return process.platform === "darwin" && loadRustBridge().available
}

/**
 * Decodes an image and re-encodes as upright opaque JPEG (never upscaling past source size).
 * Returns `null` when native ImageIO is unavailable on the current OS (`STATUS_NONE`).
 */
export function rustImageEncodeJpeg(input: Uint8Array, maxEdge: number, quality: number): Buffer | null {
  if (input.byteLength === 0) {
    throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, "image_encode_jpeg: empty input")
  }
  if (!Number.isInteger(maxEdge) || maxEdge < 0 || maxEdge > 0xffff_ffff) {
    throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, `image_encode_jpeg: invalid maxEdge ${maxEdge}`)
  }
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) {
    throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, `image_encode_jpeg: invalid quality ${quality}`)
  }
  const slot = requireNativeSlot()
  return callBytesOutOptional(
    slot.syms,
    "image_encode_jpeg",
    (op, ol, oc) => slot.syms.rudder_daemon_image_encode_jpeg(bufArg(input), input.byteLength, maxEdge, quality, op, ol, oc),
    [RustStatus.NONE],
  )
}

/**
 * Evaluates a `(maxEdge, quality)` JPEG ladder over a single decoded image source and returns the first rung
 * that fits `<= maxBytes`. Returns `null` when native ImageIO is unavailable (`STATUS_NONE`) and throws
 * `RustFfiError(ERR_FRAME_TOO_LARGE)` if every rung exceeds `maxBytes`.
 */
export function rustImageEncodeJpegLadder(
  input: Uint8Array,
  ladder: ReadonlyArray<readonly [edge: number, quality: number]>,
  maxBytes: number,
): Buffer | null {
  if (input.byteLength === 0) {
    throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, "image_encode_jpeg_ladder: empty input")
  }
  if (ladder.length === 0 || ladder.length > 64) {
    throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, `image_encode_jpeg_ladder: invalid ladder length ${ladder.length}`)
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, `image_encode_jpeg_ladder: invalid maxBytes ${maxBytes}`)
  }
  const edges = new Uint32Array(ladder.length)
  const qualities = new Uint8Array(ladder.length)
  for (let i = 0; i < ladder.length; i++) {
    const [edge, quality] = ladder[i]!
    if (!Number.isInteger(edge) || edge < 0 || edge > 0xffff_ffff) {
      throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, `image_encode_jpeg_ladder: invalid maxEdge ${edge}`)
    }
    if (!Number.isInteger(quality) || quality < 1 || quality > 100) {
      throw new RustFfiError(RustStatus.ERR_INVALID_INPUT, `image_encode_jpeg_ladder: invalid quality ${quality}`)
    }
    edges[i] = edge
    qualities[i] = quality
  }
  const edgeBytes = new Uint8Array(edges.buffer, edges.byteOffset, edges.byteLength)
  const slot = requireNativeSlot()
  return callBytesOutOptional(
    slot.syms,
    "image_encode_jpeg_ladder",
    (op, ol, oc) =>
      slot.syms.rudder_daemon_image_encode_jpeg_ladder(
        bufArg(input),
        input.byteLength,
        bufArg(edgeBytes),
        bufArg(qualities),
        ladder.length,
        maxBytes,
        op,
        ol,
        oc,
      ),
    [RustStatus.NONE],
  )
}
