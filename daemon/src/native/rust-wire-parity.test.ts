import { createHash, randomBytes } from "node:crypto"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { afterEach, describe, expect, test } from "bun:test"
import cpaceVectors from "../fixtures/vectors/lan-cpace.json"
import noiseVectors from "../fixtures/vectors/noise.json"
import replyVectors from "../fixtures/vectors/reply-choices-inline.json"
import pinVector from "../fixtures/vectors/tls-pin.json"
import { createFakeAdapter } from "../adapter/fake"
import { parseReplyChoices } from "../cards/reply-choice-extractor"
import { cpaceIsk, cpaceRespond, cpaceShare, lanTags, scalarFromLE, scalarMultVfy, scalarToLE } from "../lan-cpace"
import { localRequest } from "../local"
import { DEFLATE, SecureChannel, chunkFrame } from "../relay/frame"
import { CipherState, NoiseError, NoiseHandshake, pairingPsk, relayPrologue, relayPsk } from "../relay/noise"
import { startServer } from "../server"
import { Store } from "../store"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  RUDDER_DAEMON_ABI_VERSION,
  RustFfiError,
  RustStatus,
  resetRustBridgeForTests,
  rustBridgeStatus,
  rustCpaceCalculateGenerator,
  rustCpaceIsPeerShare,
  rustCpaceIsk,
  rustCpaceRespondFromGenerator,
  rustCpaceScalarMultVfy,
  rustCpaceTags,
  rustCreateCipherState,
  rustCreateNoiseHandshake,
  rustDeflateRaw,
  rustImageEncodeJpeg,
  rustImageEncodeJpegLadder,
  rustInflateRaw,
  rustPairingPsk,
  rustParseReplyChoices,
  rustPinFingerprintDerHex,
  rustPinMatchesDer,
  rustPinNormalize,
  rustRelayPrologue,
  rustRelayPsk,
  rustValidateFrameEnvelope,
} from "./rust-bridge"

const hex = (value: string) => Buffer.from(value, "hex")
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

const savedWire = process.env.RUDDER_WIRE_IMPL
const savedRules = process.env.RUDDER_RULES_IMPL
const savedLibPath = process.env.RUDDER_RUST_LIB_PATH

const requireNative = savedWire === "rust" || savedRules === "rust"
const hasNativeLib = rustBridgeStatus().available
const testNative = requireNative ? test : test.skipIf(!hasNativeLib)

function restoreEnv(): void {
  if (savedWire === undefined) delete process.env.RUDDER_WIRE_IMPL
  else process.env.RUDDER_WIRE_IMPL = savedWire
  if (savedRules === undefined) delete process.env.RUDDER_RULES_IMPL
  else process.env.RUDDER_RULES_IMPL = savedRules
  if (savedLibPath === undefined) delete process.env.RUDDER_RUST_LIB_PATH
  else process.env.RUDDER_RUST_LIB_PATH = savedLibPath
  resetRustBridgeForTests()
}

afterEach(() => {
  restoreEnv()
})

describe("Rust daemon FFI bridge", () => {
  testNative("loads built native library cleanly with matching ABI", () => {
    delete process.env.RUDDER_RUST_LIB_PATH
    resetRustBridgeForTests()
    const status = rustBridgeStatus()
    expect(status.available).toBe(true)
    expect(status.abiVersion).toBe(RUDDER_DAEMON_ABI_VERSION)
    expect(status.loadError).toBeNull()
    expect(status.libraryPath).toBeTruthy()
  })

  testNative("matches contracts/vectors/noise.json official & relay vectors byte for byte", () => {
    const off = noiseVectors.official
    const hsI = rustCreateNoiseHandshake("initiator", hex(off.psk), hex(off.prologue), hex(off.initEphemeral))
    const hsR = rustCreateNoiseHandshake("responder", hex(off.psk), hex(off.prologue), hex(off.respEphemeral))
    try {
      const [m1, m2, ...rest] = off.messages
      const c1 = hsI.writeMessage(hex(m1![0]!))
      expect(toHex(c1)).toBe(m1![1]!)
      expect(toHex(hsR.readMessage(c1))).toBe(m1![0]!)

      const c2 = hsR.writeMessage(hex(m2![0]!))
      expect(toHex(c2)).toBe(m2![1]!)
      expect(toHex(hsI.readMessage(c2))).toBe(m2![0]!)

      const a = hsI.split()
      const b = hsR.split()
      try {
        expect(toHex(a.handshakeHash)).toBe(off.handshakeHash)
        expect(toHex(b.handshakeHash)).toBe(off.handshakeHash)
        for (const [index, [payload, ciphertext]] of rest.entries()) {
          const sender = index % 2 === 0 ? a.send : b.send
          const receiver = index % 2 === 0 ? b.receive : a.receive
          const sealed = sender.encrypt(Buffer.alloc(0), hex(payload!))
          expect(toHex(sealed)).toBe(ciphertext!)
          expect(toHex(receiver.decrypt(Buffer.alloc(0), sealed))).toBe(payload!)
        }
      } finally {
        a.send.close()
        a.receive.close()
        b.send.close()
        b.receive.close()
      }
    } finally {
      hsI.close()
      hsR.close()
    }

    const rv = noiseVectors.relay
    expect(toHex(rustRelayPsk(rv.sessionKey))).toBe(rv.relayPsk)
    expect(toHex(rustPairingPsk(rv.pairingToken))).toBe(rv.pairingPsk)

    const prologue = rustRelayPrologue(rv.slotId, rv.deviceId)
    const psk = rustRelayPsk(rv.sessionKey)
    const rI = rustCreateNoiseHandshake("initiator", psk, prologue, hex(rv.initEphemeral))
    const rR = rustCreateNoiseHandshake("responder", psk, prologue, hex(rv.respEphemeral))
    try {
      const m1 = rI.writeMessage()
      expect(toHex(m1)).toBe(rv.message1)
      expect(rR.readMessage(m1).byteLength).toBe(0)
      const m2 = rR.writeMessage()
      expect(toHex(m2)).toBe(rv.message2)
      expect(rI.readMessage(m2).byteLength).toBe(0)
      expect(toHex(rI.handshakeHash())).toBe(rv.handshakeHash)

      const phone = rI.split()
      const daemon = rR.split()
      try {
        const helloChunks = phone.send.sealChunks(Buffer.from(rv.hello, "utf8"), 65_000, 0)
        expect(helloChunks).toHaveLength(1)
        expect(toHex(helloChunks[0]!)).toBe(rv.helloSealed)
        const openedHello = daemon.receive.decrypt(Buffer.alloc(0), helloChunks[0]!)
        expect(openedHello[0]).toBe(0x01)
        expect(openedHello.subarray(1).toString("utf8")).toBe(rv.hello)

        const big = Buffer.alloc(rv.bigLength, 0x78)
        const bigChunks = daemon.send.sealChunks(big, 65_000, 0)
        expect(bigChunks).toHaveLength(rv.bigChunks)
        const sha = createHash("sha256").update(Buffer.concat(bigChunks)).digest("hex")
        expect(sha).toBe(rv.bigSealedSha256)
      } finally {
        phone.send.close()
        phone.receive.close()
        daemon.send.close()
        daemon.receive.close()
      }
    } finally {
      rI.close()
      rR.close()
    }
  })

  testNative("bidirectional TS <-> Rust Noise NNpsk0, multi-chunk framing, and DEFLATE interop", () => {
    const psk = rustRelayPsk(noiseVectors.relay.sessionKey)
    const prologue = rustRelayPrologue(noiseVectors.relay.slotId, noiseVectors.relay.deviceId)

    for (const rustInitiator of [true, false]) {
      process.env.RUDDER_WIRE_IMPL = rustInitiator ? "rust" : "ts"
      const initiator = new NoiseHandshake("initiator", { psk, prologue })
      process.env.RUDDER_WIRE_IMPL = rustInitiator ? "ts" : "rust"
      const responder = new NoiseHandshake("responder", { psk, prologue })

      try {
        const m1 = initiator.writeMessage()
        expect(responder.readMessage(m1).byteLength).toBe(0)
        const m2 = responder.writeMessage()
        expect(initiator.readMessage(m2).byteLength).toBe(0)

        const iChan = initiator.split()
        const rChan = responder.split()
        expect(iChan.handshakeHash.equals(rChan.handshakeHash)).toBe(true)

        const scI = new SecureChannel(iChan.send, iChan.receive)
        const scR = new SecureChannel(rChan.send, rChan.receive)
        try {
          // Multi-chunk 100 KB plaintext from initiator -> responder
          const large = Buffer.from("RUDDER-INTEROP-".repeat(7_000), "utf8")
          const sealedChunks = scI.seal(large)
          expect(sealedChunks.length).toBeGreaterThan(1)
          let opened: Buffer | null = null
          for (const chunk of sealedChunks) {
            opened = scR.open(chunk)
          }
          expect(opened?.equals(large)).toBe(true)

          // Reverse direction with raw DEFLATE interop
          const rustDeflated = rustDeflateRaw(large)
          const tsDeflated = deflateRawSync(large)
          expect(inflateRawSync(rustDeflated).equals(large)).toBe(true)
          expect(rustInflateRaw(tsDeflated, 16 * 1024 * 1024).equals(large)).toBe(true)

          // Seal compressed bytes on responder, decrypt raw chunk with DEFLATE bit set
          const deflatedChunks = scR.seal(rustDeflated, DEFLATE)
          const firstDecrypted = iChan.receive.decrypt(Buffer.alloc(0), deflatedChunks[0]!)
          expect((firstDecrypted[0]! & DEFLATE) !== 0).toBe(true)
          expect(rustInflateRaw(firstDecrypted.subarray(1), 16 * 1024 * 1024).equals(large)).toBe(true)
        } finally {
          scI.close()
          scR.close()
        }
      } finally {
        initiator.close()
        responder.close()
      }
    }
  })

  testNative("matches contracts/vectors/lan-cpace.json and exchanges between TS and Rust", () => {
    const d = cpaceVectors.draftRistretto255
    const g = rustCpaceCalculateGenerator(hex(d.PRS), hex(d.CI), hex(d.sid))
    expect(toHex(g)).toBe(d.g)
    const yaBytes = hex(d.ya)
    const ybBytes = hex(d.yb)
    const yaShare = rustCpaceScalarMultVfy(yaBytes, g)!
    const ybShare = rustCpaceScalarMultVfy(ybBytes, g)!
    expect(toHex(yaShare)).toBe(d.Ya)
    expect(toHex(ybShare)).toBe(d.Yb)
    const kab = rustCpaceScalarMultVfy(yaBytes, ybShare)!
    expect(toHex(kab)).toBe(d.K)
    expect(toHex(rustCpaceIsk(hex(d.sid), kab, yaShare, ybShare, hex(d.ADa), hex(d.ADb)))).toBe(d.ISK_ir)

    for (const bad of cpaceVectors.invalidPoints) {
      const bytes = hex(bad)
      expect(rustCpaceIsPeerShare(bytes)).toBe(false)
      expect(rustCpaceScalarMultVfy(yaBytes, bytes)).toBeNull()
    }
    expect(rustCpaceIsPeerShare(yaShare)).toBe(true)

    for (const v of cpaceVectors.cases) {
      const vg = rustCpaceCalculateGenerator(Buffer.from(v.K, "utf8"), hex(v.F), hex(v.sid))
      expect(toHex(vg)).toBe(v.g)
      const k1 = rustCpaceScalarMultVfy(hex(v.ya), hex(v.Yb))!
      const isk = rustCpaceIsk(hex(v.sid), k1, hex(v.Ya), hex(v.Yb))
      expect(toHex(isk)).toBe(v.ISK)
      const tags = rustCpaceTags(isk)
      expect(toHex(tags.tagC)).toBe(v.tagC)
      expect(toHex(tags.tagP)).toBe(v.tagP)
    }

    // Live exchange across TS and Rust CPace paths
    const certFp = randomBytes(32)
    const sid = randomBytes(16)
    process.env.RUDDER_WIRE_IMPL = "rust"
    const phone = cpaceShare("482910", certFp, sid)
    process.env.RUDDER_WIRE_IMPL = "ts"
    const gTs = cpaceShare("482910", certFp, sid)
    expect(gTs.Y.byteLength).toBe(32)
    const gBytes = rustCpaceCalculateGenerator("482910", certFp, sid)
    const yb = scalarToLE(scalarFromLE(randomBytes(32)) & ((1n << 252n) - 1n))
    const ybPt = rustCpaceScalarMultVfy(yb, gBytes)!
    const kRust = rustCpaceScalarMultVfy(scalarToLE(phone.y), ybPt)!
    const kTs = rustCpaceScalarMultVfy(yb, phone.Y)!
    expect(kRust.equals(kTs)).toBe(true)
    const iskRust = rustCpaceIsk(sid, kRust, phone.Y, ybPt)
    process.env.RUDDER_WIRE_IMPL = "ts"
    const iskTs = cpaceIsk(sid, kTs, phone.Y, ybPt)
    expect(iskRust.equals(iskTs)).toBe(true)
    expect(lanTags(iskTs)).toEqual(rustCpaceTags(iskRust))

    // Also test cpaceRespond under rust mode
    process.env.RUDDER_WIRE_IMPL = "rust"
    const { decodeShare, calculateGenerator } = require("../lan-cpace") as typeof import("../lan-cpace")
    const gObj = calculateGenerator(Buffer.from("123456", "utf8"), certFp, sid)
    const client = cpaceShare("123456", certFp, sid)
    const point = decodeShare(client.Y)!
    const resp = cpaceRespond(gObj, sid, client.Y, point)!
    const kBack = rustCpaceScalarMultVfy(scalarToLE(client.y), resp.Yb)!
    const backTags = rustCpaceTags(rustCpaceIsk(sid, kBack, client.Y, resp.Yb))
    expect(backTags.tagC.equals(resp.tagC)).toBe(true)
    expect(backTags.tagP.equals(resp.tagP)).toBe(true)
  })

  testNative("TLS pin, frame envelope validation, and reply choices match contracts", () => {
    const der = Buffer.from(pinVector.certDerBase64, "base64")
    const hexFp = rustPinFingerprintDerHex(der)
    expect(hexFp).toBe(pinVector.sha256Hex)
    expect(rustPinMatchesDer(pinVector.sha256Hex.toUpperCase(), der)).toBe(true)
    const colonPin = pinVector.sha256Hex.match(/.{2}/g)!.join(":")
    expect(rustPinNormalize(colonPin)).toBe(pinVector.sha256Hex)
    expect(rustPinMatchesDer(colonPin, der)).toBe(true)
    expect(rustPinNormalize("short")).toBeNull()

    const meta = rustValidateFrameEnvelope(
      JSON.stringify({ v: 1, id: "e-1", type: "event", name: "message.delta", eventId: 9, prev: 8, tip: 10 }),
    )
    expect(meta).toEqual({
      version: 1,
      id: "e-1",
      kind: "event",
      rawType: "event",
      methodOrName: "message.delta",
      eventId: 9,
      prev: 8,
      tip: 10,
      errorCode: null,
      errorMessage: null,
    })
    expect(() => rustValidateFrameEnvelope('{"v":2,"id":"1","type":"invoke","method":"x"}')).toThrow(RustFfiError)
    expect(() => rustValidateFrameEnvelope('{"v":1,"id":"\\ud800\\u0041","type":"event","name":"x"}')).toThrow(RustFfiError)
    expect(() => rustValidateFrameEnvelope('{"v":1,"id":"\\udc00","type":"event","name":"x"}')).toThrow(RustFfiError)
    expect(() => rustValidateFrameEnvelope("not-json")).toThrow(RustFfiError)

    for (const v of replyVectors) {
      const actual = rustParseReplyChoices(v.body)
      if (v.expected === null) {
        expect(actual, v.id).toBeUndefined()
      } else {
        expect(actual, v.id).toEqual({
          origin: "inline_circled",
          choices: v.expected,
        })
      }
    }

    // Compare TS fallback vs Rust on inline circled, P2 lettered/numbered blocks, and non-circled inline rejection.
    for (const sample of [
      "请选择：① **继续**、② 停止？",
      "A. 合并进 `main`\nB. 保留分支\n\n选哪一个？",
      "3. 从第三步恢复\n4. 跳过本步\n\n选哪个？",
      "请选择：(1) 合并、(2) 放弃。",
    ]) {
      process.env.RUDDER_RULES_IMPL = "rust"
      const rustRes = parseReplyChoices(sample)
      process.env.RUDDER_RULES_IMPL = "ts"
      const tsRes = parseReplyChoices(sample)
      expect(tsRes).toEqual(rustRes)
    }
  })

  test("explicit close is idempotent and missing dylib falls back seamlessly to TS", () => {
    if (hasNativeLib) {
      const cipher = rustCreateCipherState(Buffer.alloc(32, 3))
      cipher.close()
      cipher.close()
      expect(() => cipher.encrypt(Buffer.alloc(0), Buffer.from("hi"))).toThrow(RustFfiError)

      const hs = rustCreateNoiseHandshake("initiator", Buffer.alloc(32, 4), Buffer.alloc(0), Buffer.alloc(32, 5))
      hs.close()
      hs.close()
      expect(() => hs.writeMessage()).toThrow(RustFfiError)
    }

    // Missing RUDDER_RUST_LIB_PATH with rust flags requested must gracefully fall back to TS
    process.env.RUDDER_RUST_LIB_PATH = "/nonexistent/path/librudder_daemon_ffi.dylib"
    process.env.RUDDER_WIRE_IMPL = "rust"
    process.env.RUDDER_RULES_IMPL = "rust"
    resetRustBridgeForTests()

    const status = rustBridgeStatus()
    expect(status.available).toBe(false)
    expect(status.wireRequested).toBe("rust")
    expect(status.wireActive).toBe(false)
    expect(status.rulesRequested).toBe("rust")
    expect(status.rulesActive).toBe(false)
    expect(status.loadError).toBeTruthy()

    const psk = relayPsk(noiseVectors.relay.sessionKey)
    const prologue = relayPrologue(noiseVectors.relay.slotId, noiseVectors.relay.deviceId)
    const i = new NoiseHandshake("initiator", { psk, prologue })
    const r = new NoiseHandshake("responder", { psk, prologue })
    r.readMessage(i.writeMessage())
    i.readMessage(r.writeMessage())
    const ci = i.split()
    const cr = r.split()
    const plain = cr.receive.decrypt(Buffer.alloc(0), ci.send.encrypt(Buffer.alloc(0), Buffer.from("fallback-ok")))
    expect(plain.toString("utf8")).toBe("fallback-ok")

    const pairing = pairingPsk(noiseVectors.relay.pairingToken)
    expect(pairing.byteLength).toBe(32)
    const share = cpaceShare("123456", randomBytes(32), randomBytes(16))
    expect(share.Y.byteLength).toBe(32)
    expect(parseReplyChoices("请选择：① 继续、② 取消")?.choices).toHaveLength(2)
  })

  testNative("/local/activity exposes rustBridge diagnostics", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "rudder-rust-activity-")))
    const socket = join(tmp, "rudder.sock")
    const store = new Store(":memory:")
    const adapter = createFakeAdapter()
    process.env.RUDDER_WIRE_IMPL = "rust"
    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      localSocket: socket,
      adapter,
    })
    try {
      const activity = await localRequest(socket, "GET", "/local/activity")
      expect(activity?.status).toBe(200)
      expect(activity?.body).toMatchObject({
        rustBridge: {
          available: true,
          abiVersion: RUDDER_DAEMON_ABI_VERSION,
          wireRequested: "rust",
          wireActive: true,
        },
      })
    } finally {
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  testNative("enforces RC-110/118/120/121/124 bounds, duplicate split, CPace respond, and ReplyChoices parity", () => {
    const psk = relayPsk(noiseVectors.relay.sessionKey)
    const prologue = relayPrologue(noiseVectors.relay.slotId, noiseVectors.relay.deviceId)

    // RC-110: CipherState key length enforcement in both TS and Rust.
    for (const impl of ["ts", "rust"] as const) {
      process.env.RUDDER_WIRE_IMPL = impl
      const cs = new CipherState()
      for (const badLen of [0, 16, 31, 33]) {
        expect(() => cs.initializeKey(Buffer.alloc(badLen, 7))).toThrow(NoiseError)
      }
      cs.close()
    }
    expect(() => rustCreateCipherState(null)).toThrow(RustFfiError)
    for (const badLen of [0, 16, 31, 33]) {
      try {
        rustCreateCipherState(Buffer.alloc(badLen, 7))
        throw new Error(`expected failure for key len ${badLen}`)
      } catch (err) {
        expect(err).toBeInstanceOf(RustFfiError)
        expect((err as RustFfiError).code).toBe(RustStatus.ERR_BAD_KEY)
      }
    }

    // RC-118: chunkBytes bounds in chunkFrame and sealChunks.
    const sampleFrame = Buffer.alloc(100, 0x42)
    for (const badChunk of [0, -1, 65_001]) {
      expect(() => chunkFrame(sampleFrame, badChunk)).toThrow()
      const nativeCipher = rustCreateCipherState(Buffer.alloc(32, 9))
      try {
        expect(() => nativeCipher.sealChunks(sampleFrame, badChunk, 0)).toThrow(RustFfiError)
      } finally {
        nativeCipher.close()
      }
    }

    // RC-120: split() rejects incomplete and duplicate calls in both TS and Rust.
    for (const impl of ["ts", "rust"] as const) {
      process.env.RUDDER_WIRE_IMPL = impl
      const hsI = new NoiseHandshake("initiator", { psk, prologue })
      const hsR = new NoiseHandshake("responder", { psk, prologue })
      expect(() => hsI.split()).toThrow(NoiseError)
      hsR.readMessage(hsI.writeMessage())
      hsI.readMessage(hsR.writeMessage())
      const chI = hsI.split()
      const chR = hsR.split()
      expect(() => hsI.split()).toThrow(NoiseError)
      expect(() => hsR.split()).toThrow(NoiseError)
      chI.send.close()
      chI.receive.close()
      chR.send.close()
      chR.receive.close()
      hsI.close()
      hsR.close()
    }

    // RC-121: CPace scalar bounds (0 and Ristretto255 order L) and cpaceRespond parity/invalid point handling.
    const ristrettoOrder = 2n ** 252n + 27742317777372353535851937790883648493n
    expect(() => scalarToLE(0n)).toThrow()
    expect(() => scalarToLE(ristrettoOrder)).toThrow()
    expect(() => scalarMultVfy(0n, Buffer.alloc(32, 1))).toThrow()
    expect(() => scalarMultVfy(ristrettoOrder, Buffer.alloc(32, 1))).toThrow()

    const { decodeShare, calculateGenerator } = require("../lan-cpace") as typeof import("../lan-cpace")
    const certFp = randomBytes(32)
    const sid = randomBytes(16)
    const gObj = calculateGenerator(Buffer.from("654321", "utf8"), certFp, sid)
    const client = cpaceShare("654321", certFp, sid)
    const yaPt = decodeShare(client.Y)!
    const fixedRng = () => Buffer.alloc(32, 0x2a)
    process.env.RUDDER_WIRE_IMPL = "ts"
    const tsResp = cpaceRespond(gObj, sid, client.Y, yaPt, fixedRng)!
    process.env.RUDDER_WIRE_IMPL = "rust"
    const rustResp = cpaceRespond(gObj, sid, client.Y, yaPt, fixedRng)!
    expect(Buffer.from(rustResp.Yb).equals(Buffer.from(tsResp.Yb))).toBe(true)
    expect(rustResp.tagC.equals(tsResp.tagC)).toBe(true)
    expect(rustResp.tagP.equals(tsResp.tagP)).toBe(true)
    expect(rustCpaceRespondFromGenerator(gObj.toBytes(), sid, Buffer.alloc(32, 0x11), Buffer.alloc(32, 0))).toBeNull()

    // RC-124: ReplyChoices TS vs Rust parity on tricky edge cases.
    const edgeSamples = [
      "① Foo, ② Bar",
      "1. Outer\n  - nested\n2. Second\n\n选哪个？",
      "Plan a backup\n1.5s latency\nRatio 1:1\nC:\\src\\main.ts",
      "(a) lower\n(b) second",
      "请选择 ① **`echo **`**、② 取消",
      "请选择：(A) **保留** / (B) **删除**",
    ]
    for (const sample of edgeSamples) {
      process.env.RUDDER_RULES_IMPL = "rust"
      const rustRes = parseReplyChoices(sample)
      process.env.RUDDER_RULES_IMPL = "ts"
      const tsRes = parseReplyChoices(sample)
      expect(tsRes, sample).toEqual(rustRes)
    }

    if (process.platform === "darwin") {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR42mP8z8AARAwMjAgAAKcBAQ0m2a4AAAAASUVORK5CYII=",
        "base64",
      )
      const jpg = rustImageEncodeJpeg(tinyPng, 2, 75)
      expect(jpg).not.toBeNull()
      expect(jpg!.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))

      const ladderJpg = rustImageEncodeJpegLadder(tinyPng, [[4, 90], [2, 60]], 16 * 1024)
      expect(ladderJpg).not.toBeNull()
      expect(ladderJpg!.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
      expect(() => rustImageEncodeJpegLadder(tinyPng, [[4, 90]], 1)).toThrow()
    }
  })
})
