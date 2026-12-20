import { randomBytes } from "node:crypto"
import { deflateRawSync } from "node:zlib"
import { afterEach, describe, expect, test } from "bun:test"
import noiseVectors from "../fixtures/vectors/noise.json"
import { parseReplyChoices } from "../cards/reply-choice-extractor"
import { cpaceShare } from "../lan-cpace"
import { SecureChannel } from "../relay/frame"
import { NoiseHandshake, relayPrologue, relayPsk } from "../relay/noise"
import { resetRustBridgeForTests, rustBridgeStatus, rustDeflateRaw } from "./rust-bridge"

const savedWire = process.env.RUDDER_WIRE_IMPL
const savedRules = process.env.RUDDER_RULES_IMPL

const requireNative = savedWire === "rust" || savedRules === "rust"
const hasNativeLib = rustBridgeStatus().available
const testNative = requireNative ? test : test.skipIf(!hasNativeLib)

afterEach(() => {
  if (savedWire === undefined) delete process.env.RUDDER_WIRE_IMPL
  else process.env.RUDDER_WIRE_IMPL = savedWire
  if (savedRules === undefined) delete process.env.RUDDER_RULES_IMPL
  else process.env.RUDDER_RULES_IMPL = savedRules
  resetRustBridgeForTests()
})

function timeMs(fn: () => void): number {
  const start = performance.now()
  fn()
  return performance.now() - start
}

describe("Rust FFI vs TypeScript wire & rules benchmarks", () => {
  testNative("benchmarks Noise handshakes, 64 KB SecureChannel frames, CPace, and ReplyChoices", () => {
    expect(rustBridgeStatus().available).toBe(true)

    const psk = relayPsk(noiseVectors.relay.sessionKey)
    const prologue = relayPrologue(noiseVectors.relay.slotId, noiseVectors.relay.deviceId)
    const frame64k = Buffer.alloc(64 * 1024, 0x41)

    const runFrames = (impl: "ts" | "rust"): number => {
      process.env.RUDDER_WIRE_IMPL = impl
      const hsI = new NoiseHandshake("initiator", { psk, prologue })
      const hsR = new NoiseHandshake("responder", { psk, prologue })
      hsR.readMessage(hsI.writeMessage())
      hsI.readMessage(hsR.writeMessage())
      const cI = hsI.split()
      const cR = hsR.split()
      hsI.close()
      hsR.close()
      const scI = new SecureChannel(cI.send, cI.receive)
      const scR = new SecureChannel(cR.send, cR.receive)
      try {
        return timeMs(() => {
          for (let i = 0; i < 200; i++) {
            const chunks = scI.seal(frame64k)
            let out: Buffer | null = null
            for (const c of chunks) out = scR.open(c)
            if (!out || out.byteLength !== frame64k.byteLength) throw new Error("unexpected frame size")
          }
        })
      } finally {
        scI.close()
        scR.close()
      }
    }

    const runHandshakes = (impl: "ts" | "rust"): number => {
      process.env.RUDDER_WIRE_IMPL = impl
      return timeMs(() => {
        for (let i = 0; i < 100; i++) {
          const hsI = new NoiseHandshake("initiator", { psk, prologue })
          const hsR = new NoiseHandshake("responder", { psk, prologue })
          hsR.readMessage(hsI.writeMessage())
          hsI.readMessage(hsR.writeMessage())
          const a = hsI.split()
          const b = hsR.split()
          a.send.close()
          a.receive.close()
          b.send.close()
          b.receive.close()
          hsI.close()
          hsR.close()
        }
      })
    }

    const runCpace = (impl: "ts" | "rust"): number => {
      process.env.RUDDER_WIRE_IMPL = impl
      const fp = randomBytes(32)
      const sid = randomBytes(16)
      return timeMs(() => {
        for (let i = 0; i < 50; i++) {
          const side = cpaceShare("482910", fp, sid)
          if (side.Y.byteLength !== 32) throw new Error("bad share")
        }
      })
    }

    const runRules = (impl: "ts" | "rust"): number => {
      process.env.RUDDER_RULES_IMPL = impl
      const sample = "已完成主要验证。\n\n请选择 **① 合入并关闭（推荐）**、② 暂存稍后再试、③ 丢弃修改。"
      return timeMs(() => {
        for (let i = 0; i < 200; i++) {
          const parsed = parseReplyChoices(sample)
          if (parsed?.choices.length !== 3) throw new Error("bad parse")
        }
      })
    }

    const deflateSample = Buffer.from("{\"v\":1,\"id\":\"evt-1\",\"type\":\"event\",\"name\":\"message.delta\",\"payload\":{\"text\":\"hello world \"}}".repeat(400), "utf8")
    const runDeflate = (impl: "ts" | "rust"): number =>
      timeMs(() => {
        for (let i = 0; i < 50; i++) {
          const out = impl === "rust" ? rustDeflateRaw(deflateSample) : deflateRawSync(deflateSample)
          if (out.byteLength === 0) throw new Error("empty deflate")
        }
      })

    const framesTs = runFrames("ts")
    const framesRust = runFrames("rust")
    const hsTs = runHandshakes("ts")
    const hsRust = runHandshakes("rust")
    const cpaceTs = runCpace("ts")
    const cpaceRust = runCpace("rust")
    const rulesTs = runRules("ts")
    const rulesRust = runRules("rust")
    const deflateTs = runDeflate("ts")
    const deflateRust = runDeflate("rust")

    console.info(
      `rust-bench 200x64KB frames: TS=${framesTs.toFixed(2)}ms Rust=${framesRust.toFixed(2)}ms | ` +
        `100x handshake: TS=${hsTs.toFixed(2)}ms Rust=${hsRust.toFixed(2)}ms | ` +
        `50x cpaceShare: TS=${cpaceTs.toFixed(2)}ms Rust=${cpaceRust.toFixed(2)}ms | ` +
        `200x replyChoices: TS=${rulesTs.toFixed(2)}ms Rust=${rulesRust.toFixed(2)}ms | ` +
        `50x deflateRaw: TS=${deflateTs.toFixed(2)}ms Rust=${deflateRust.toFixed(2)}ms`,
    )

    expect(framesRust).toBeLessThan(5_000)
    expect(hsRust).toBeLessThan(1_000)
    // Pure-Rust CPace & ReplyChoices stay fast well under tight budgets; bulk AES-GCM defaults to "ts" (BoringSSL HW AES).
    expect(cpaceRust).toBeLessThan(250)
    expect(rulesRust).toBeLessThan(100)
    expect(deflateRust).toBeLessThan(2_000)
  })
})
