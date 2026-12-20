import { randomBytes } from "node:crypto"
import { inflateRawSync } from "node:zlib"
import { describe, expect, test } from "bun:test"
import { createFakeAdapter } from "./adapter/fake"
import { EventHub } from "./event-hub"
import { eventFrame, resultFrame } from "./protocol"
import type { RelayConn } from "./relay/conn"
import { CHUNK_BYTES, DEFLATE, SecureChannel } from "./relay/frame"
import type { RelayIdentity } from "./relay/identity"
import { DEFAULT_MAX_BUFFERED_BYTES, DEFAULT_PER_CONN_BUFFERED_SHARE, RelayLink } from "./relay/link"
import { decodeMux, encodeMux, RelayClose } from "./relay/mux"
import { NoiseHandshake, pairingPsk, relayPrologue } from "./relay/noise"
import { SessionService } from "./session-service"
import { Store } from "./store"
import {
  BACKPRESSURE_CLOSE,
  backlogCount,
  COMPRESS_MAX_BYTES,
  COMPRESS_MIN_BYTES,
  compressibleEvent,
  compressibleResult,
  deflateFrame,
  MAX_BUFFERED_BYTES,
  markClosed,
  RELAY_HEADROOM_BYTES,
  replayNeedsDrain,
  sendGuarded,
  sendReplaying,
  trySend,
} from "./ws-send"

function fakeSocket(answers: number[], buffered = 0) {
  const sent: string[] = []
  const closes: Array<{ code?: number; reason?: string }> = []
  return {
    sent,
    closes,
    buffered,
    send(raw: string) {
      sent.push(raw)
      return answers.shift() ?? raw.length
    },
    close(code?: number, reason?: string) {
      closes.push({ code, reason })
    },
    getBufferedAmount() {
      return this.buffered
    },
  }
}

describe("sendGuarded", () => {
  test("a sent frame leaves the socket open", () => {
    const socket = fakeSocket([5])
    expect(sendGuarded(socket, "hello")).toBe(true)
    expect(socket.closes).toEqual([])
  })

  test("a dropped frame closes the socket with 1013 backpressure, once", () => {
    const socket = fakeSocket([0, 0])
    expect(sendGuarded(socket, "a")).toBe(false)
    expect(sendGuarded(socket, "b")).toBe(false)
    expect(socket.closes).toEqual([{ code: BACKPRESSURE_CLOSE, reason: "backpressure" }])
    expect(socket.sent).toEqual(["a"])
  })

  test("backpressure is counted, and closes the socket past 8 MB buffered", () => {
    const socket = fakeSocket([-1, -1, -1], 1024)
    expect(sendGuarded(socket, "a")).toBe(true)
    expect(sendGuarded(socket, "b")).toBe(true)
    expect(backlogCount(socket)).toBe(2)
    expect(socket.closes).toEqual([])
    socket.buffered = MAX_BUFFERED_BYTES + 1
    expect(sendGuarded(socket, "c")).toBe(false)
    expect(socket.closes).toEqual([{ code: BACKPRESSURE_CLOSE, reason: "backpressure" }])
  })

  test("a large frame to a socket that asked for chunks leaves as binary chunks, FIN on the last", () => {
    const socket = { ...fakeSocket([]), data: { chunked: true }, binary: [] as Uint8Array[] }
    const chunked = Object.assign(socket, {
      sendBinary(data: Uint8Array) {
        socket.binary.push(data)
        return data.byteLength
      },
    })
    const frame = JSON.stringify({ text: "é".repeat(70_000) })
    expect(sendGuarded(chunked, frame)).toBe(true)
    expect(socket.sent).toEqual([])
    expect(socket.binary.map((chunk) => chunk[0])).toEqual([0, 0, 1])
    expect(socket.binary.map((chunk) => chunk.byteLength)).toEqual([65_001, 65_001, Buffer.byteLength(frame) - 130_000 + 1])
    expect(Buffer.concat(socket.binary.map((chunk) => chunk.subarray(1))).toString("utf8")).toBe(frame)
    // A small frame stays one text message.
    expect(sendGuarded(chunked, "small")).toBe(true)
    expect(socket.sent).toEqual(["small"])
  })

  test("a socket that did not ask for chunks gets a large frame whole", () => {
    const socket = { ...fakeSocket([]), data: { chunked: false }, sendBinary: () => 0 }
    const frame = "x".repeat(200_000)
    expect(sendGuarded(socket, frame)).toBe(true)
    expect(socket.sent).toEqual([frame])
  })

  test("a dropped chunk closes the socket and sends no more of the frame", () => {
    const binary: Uint8Array[] = []
    const answers = [65_001, 0]
    const socket = {
      ...fakeSocket([]),
      data: { chunked: true },
      sendBinary(data: Uint8Array) {
        binary.push(data)
        return answers.shift() ?? data.byteLength
      },
    }
    expect(sendGuarded(socket, "x".repeat(200_000))).toBe(false)
    expect(binary.length).toBe(2)
    expect(socket.closes).toEqual([{ code: BACKPRESSURE_CLOSE, reason: "backpressure" }])
  })

  test("replay closes after a partial binary frame and never retransmits its prefix", async () => {
    const binary: Uint8Array[] = []
    const socket = {
      ...fakeSocket([]),
      data: { chunked: true },
      sendBinary(data: Uint8Array) {
        binary.push(data)
        return binary.length === 2 ? 0 : data.byteLength
      },
    }
    expect(await sendReplaying(socket, "x".repeat(200_000))).toBe(false)
    expect(binary).toHaveLength(2)
    expect(socket.closes).toEqual([{ code: BACKPRESSURE_CLOSE, reason: "backpressure" }])
  })

  test("the event hub closes a phone socket that dropped a live frame", () => {
    const hub = new EventHub(null)
    const socket = fakeSocket([0])
    hub.attach(socket)
    hub.invoked(socket)
    hub.publish(eventFrame("session.upsert", { id: "s" }))
    expect(socket.closes).toEqual([{ code: BACKPRESSURE_CLOSE, reason: "backpressure" }])
    hub.close()
  })
})

/** A direct socket that sent `X-Rudder-Chunks: 1`; `deflate` is what its hello negotiated. */
function binarySocket(data: { chunked?: boolean; deflate?: boolean }) {
  const socket = { ...fakeSocket([]), data, binary: [] as Uint8Array[] }
  return Object.assign(socket, {
    sendBinary(bytes: Uint8Array) {
      socket.binary.push(bytes)
      return bytes.byteLength
    },
  })
}

/** About 20 KB of transcript-like JSON: varied rows, so it compresses like a real window rather than a run of one byte. */
function changesFrame(rows = 60): string {
  const words = ["build", "the", "chat", "opens", "rudderd", "session", "tail", "页面", "打开", "回复", "src/server.ts", "message", "outline", "relay"]
  const messages = Array.from({ length: rows }, (_, index) => ({
    id: `m${index}`,
    seq: index + 1,
    rev: 1000 + index,
    role: index % 2 ? "assistant" : "user",
    kind: "text",
    text: Array.from({ length: 40 }, (_, word) => words[(index * 7 + word * 3) % words.length]).join(" "),
    createdAt: 1_764_000_000_000 + index * 997,
  }))
  return JSON.stringify(resultFrame("c1", { generation: 1, lastRev: 1000 + rows, messages }))
}

describe("deflate", () => {
  test("a large allowlisted frame goes out deflated with flag 0x02", () => {
    const socket = binarySocket({ chunked: true, deflate: true })
    const frame = changesFrame()
    expect(Buffer.byteLength(frame)).toBeGreaterThan(15_000)
    expect(sendGuarded(socket, frame, { compress: compressibleResult("message.changes", JSON.parse(frame)) })).toBe(true)
    expect(socket.sent).toEqual([])
    expect(socket.binary.map((chunk) => chunk[0])).toEqual([DEFLATE | 0x01])
    const body = Buffer.concat(socket.binary.map((chunk) => chunk.subarray(1)))
    expect(body.byteLength).toBeLessThan(Buffer.byteLength(frame))
    expect(inflateRawSync(body).toString("utf8")).toBe(frame)
  })

  test("a deflated frame past one chunk keeps FIN on the last and DEFLATE on every chunk", async () => {
    const socket = binarySocket({ chunked: true, deflate: true })
    // 65,500 random bytes in hex (131,011 bytes <= 128 KiB sync cap) cannot compress below 65,500 bytes (> 65,000 chunk),
    // so even synchronous sendGuarded produces >1 deflated chunk.
    const frame = JSON.stringify({ text: randomBytes(65_500).toString("hex") })
    expect(sendGuarded(socket, frame, { compress: true })).toBe(true)
    const flags = socket.binary.map((chunk) => chunk[0])
    expect(flags.length).toBeGreaterThan(1)
    expect(flags.slice(0, -1).every((flag) => flag === DEFLATE)).toBe(true)
    expect(flags.at(-1)).toBe(DEFLATE | 0x01)
    expect(socket.binary.slice(0, -1).every((chunk) => chunk.byteLength === CHUNK_BYTES + 1)).toBe(true)
    expect(inflateRawSync(Buffer.concat(socket.binary.map((chunk) => chunk.subarray(1)))).toString("utf8")).toBe(frame)

    // Frames > 128 KiB avoid synchronous deflation on sendGuarded and offload via sendReplaying/deflateFrameAsync.
    const bigSocket = binarySocket({ chunked: true, deflate: true })
    const bigFrame = JSON.stringify({ text: randomBytes(160_000).toString("hex") })
    expect(sendGuarded(bigSocket, bigFrame, { compress: true })).toBe(true)
    expect(bigSocket.binary.every((chunk) => (chunk[0]! & DEFLATE) === 0)).toBe(true)

    const replayed = binarySocket({ chunked: true, deflate: true })
    expect(await sendReplaying(replayed, bigFrame, { compress: true })).toBe(true)
    expect(replayed.binary.length).toBeGreaterThan(1)
    expect(replayed.binary.slice(0, -1).every((chunk) => chunk[0] === DEFLATE)).toBe(true)
    expect(replayed.binary.at(-1)?.[0]).toBe(DEFLATE | 0x01)
    expect(inflateRawSync(Buffer.concat(replayed.binary.map((chunk) => chunk.subarray(1)))).toString("utf8")).toBe(bigFrame)
  })

  test("a socket without deflate never gets flag 0x02 (Android, older iPhones)", () => {
    const frame = changesFrame()
    for (const data of [{ chunked: true }, { chunked: true, deflate: false }, { chunked: false, deflate: true }, {}]) {
      const socket = binarySocket(data)
      expect(sendGuarded(socket, frame, { compress: true })).toBe(true)
      expect(socket.binary).toEqual([])
      expect(socket.sent).toEqual([frame])
    }
    // A socket with deflate but no binary path at all gets the frame as text too.
    const textOnly = { ...fakeSocket([]), data: { chunked: true, deflate: true } }
    expect(sendGuarded(textOnly, frame, { compress: true })).toBe(true)
    expect(textOnly.sent).toEqual([frame])
  })

  test("a relayed socket hands the deflated bytes to sendDeflated, never as text", () => {
    const deflated: Buffer[] = []
    const relayed = {
      ...fakeSocket([]),
      data: { deflate: true },
      sendDeflated(bytes: Buffer) {
        deflated.push(bytes)
        return bytes.byteLength
      },
    }
    const frame = changesFrame()
    expect(sendGuarded(relayed, frame, { compress: true })).toBe(true)
    expect(relayed.sent).toEqual([])
    expect(inflateRawSync(deflated[0]!).toString("utf8")).toBe(frame)
    // Without compress the same socket sends text through `send` (Noise seals it unflagged).
    expect(sendGuarded(relayed, frame)).toBe(true)
    expect(relayed.sent).toEqual([frame])
    // A dropped deflated frame closes the socket like a dropped text frame.
    const dropping = { ...fakeSocket([]), data: { deflate: true }, sendDeflated: () => 0 }
    expect(sendGuarded(dropping, frame, { compress: true })).toBe(false)
    expect(dropping.closes).toEqual([{ code: BACKPRESSURE_CLOSE, reason: "backpressure" }])
  })

  test("a frame under 1 KB or one that does not shrink goes plain", () => {
    const small = JSON.stringify({ text: "a".repeat(COMPRESS_MIN_BYTES - 20) })
    expect(Buffer.byteLength(small)).toBeLessThanOrEqual(COMPRESS_MIN_BYTES)
    expect(deflateFrame(small)).toBeNull()
    // Whatever deflateFrame returns is strictly smaller than the text, or it returns null and the frame goes plain.
    for (const length of [1100, 4000, 40_000]) {
      const dense = JSON.stringify({ text: randomBytes(length).toString("base64") })
      const deflated = deflateFrame(dense)
      expect(deflated === null || deflated.byteLength < Buffer.byteLength(dense)).toBe(true)
    }
    const socket = binarySocket({ chunked: true, deflate: true })
    expect(sendGuarded(socket, small, { compress: true })).toBe(true)
    expect(socket.sent).toEqual([small])
    expect(socket.binary).toEqual([])
    // A frame over the 16 MB cap is never deflated: the phone refuses to inflate past it.
    expect(deflateFrame("x".repeat(16 * 1024 * 1024 + 1))).toBeNull()
  })

  test("a frame over 4 MB goes out plain and chunked as before, not deflated", () => {
    expect(COMPRESS_MAX_BYTES).toBe(4 * 1024 * 1024)
    // Highly compressible, so only the cap keeps it plain.
    const big = JSON.stringify({ text: "x".repeat(COMPRESS_MAX_BYTES) })
    expect(deflateFrame(big)).toBeNull()
    const socket = binarySocket({ chunked: true, deflate: true })
    expect(sendGuarded(socket, big, { compress: true })).toBe(true)
    expect(socket.sent).toEqual([])
    expect(socket.binary.every((chunk) => (chunk[0]! & DEFLATE) === 0)).toBe(true)
    expect(socket.binary.at(-1)![0]).toBe(0x01)
    expect(Buffer.concat(socket.binary.map((chunk) => chunk.subarray(1))).toString("utf8")).toBe(big)
    // Right at the cap still deflates.
    const atCap = JSON.stringify({ text: "x".repeat(COMPRESS_MAX_BYTES - 11) })
    expect(Buffer.byteLength(atCap)).toBe(COMPRESS_MAX_BYTES)
    expect(deflateFrame(atCap)).not.toBeNull()
  })

  test("one frame sent to several sockets is deflated once", () => {
    const deflated: Buffer[] = []
    const relayed = () => ({
      ...fakeSocket([]),
      data: { deflate: true },
      sendDeflated(bytes: Buffer) {
        deflated.push(bytes)
        return bytes.byteLength
      },
    })
    const frame = changesFrame()
    for (const socket of [relayed(), relayed(), relayed()]) expect(sendGuarded(socket, frame, { compress: true })).toBe(true)
    expect(deflated.length).toBe(3)
    expect(deflated[1]).toBe(deflated[0]!)
    expect(deflated[2]).toBe(deflated[0]!)
    // A different frame gets its own bytes.
    const other = changesFrame().replace("{", '{"other":1,')
    expect(sendGuarded(relayed(), other, { compress: true })).toBe(true)
    expect(deflated[3]).not.toBe(deflated[0]!)
    expect(inflateRawSync(deflated[3]!).toString("utf8")).toBe(other)
  })

  test("hello, pair, relay, account and other token-bearing frames are never compressed, even when large", () => {
    const large = { pad: "x".repeat(50_000) }
    const neverCompressed = [
      "hello",
      "pair.redeem",
      "pair.start",
      "relay.auth",
      "relay.token",
      "relay.status",
      "account.get",
      "account.signIn",
      "device.list",
      "device.revoke",
      "device.registerPush",
      "device.joinRequests",
      "device.joinAnswer",
      "liveActivity.register",
      "liveActivity.sync",
      "liveActivity.end",
      "machine.get",
      "file.get",
      "attachment.get",
      "attachment.put",
      "config.set",
      "usage.get",
      "events.replay",
      "session.watch",
    ]
    for (const method of neverCompressed) {
      expect(compressibleResult(method, resultFrame("x", large))).toBe(false)
      expect(compressibleEvent(method)).toBe(false)
      const socket = binarySocket({ chunked: true, deflate: true })
      const raw = JSON.stringify(resultFrame("x", large))
      expect(sendGuarded(socket, raw, { compress: compressibleResult(method, resultFrame("x", large)) })).toBe(true)
      expect(socket.binary).toEqual([])
      expect(socket.sent).toEqual([raw])
    }
    for (const name of ["machine.upsert", "device.joinRequest", "liveActivity.update", "relay.status", "session.removed", "push", "pair.rotated"]) {
      expect(compressibleEvent(name)).toBe(false)
    }
  })

  test("default-on compression covers directorySync and transcript/listing RPCs while error frames never compress", () => {
    for (const method of [
      "commands.list",
      "history.page",
      "message.bodies",
      "message.changes",
      "message.search",
      "models.list",
      "session.directorySync",
      "session.export",
      "session.get",
      "session.list",
      "session.open",
      "draft.list",
      "scheduled.list",
      "git.status",
    ]) {
      expect(compressibleResult(method, resultFrame("x", {})), method).toBe(true)
    }
    for (const name of ["message.upsert", "message.delta", "message.removed", "session.upsert", "session.tail"]) expect(compressibleEvent(name)).toBe(true)
    expect(compressibleResult("session.get", { v: 1, id: "x", type: "error", error: { code: "failed", message: "y".repeat(5000) } })).toBe(false)
    expect(compressibleResult("session.directorySync", { v: 1, id: "x", type: "error", error: { code: "failed", message: "y".repeat(5000) } })).toBe(false)
  })
})

/**
 * A 300-row outline window shaped like a coding chat: prompts, markdown replies with code, tool calls with diffs and
 * output, reasoning. Words are drawn by a fixed LCG from a mixed English / Chinese / path vocabulary, so the text varies
 * like a real transcript instead of repeating one line.
 */
async function outlineWindow300(): Promise<string> {
  let seed = 20_251_125
  const next = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
    return seed % n
  }
  const vocab = (
    "the a to of and in is it for on that this with function return const let value error test file build run "
    + "session message outline relay phone daemon socket frame chunk deflate window page cache store query row rev "
    + "修复 打开 聊天 页面 回复 测试 构建 电脑端 中继 压缩 消息 窗口 缓存 失败 通过 提交 分支 运行 "
    + "src/server.ts src/ws-send.ts apps/apple/Screens/Chat.swift RudderRuntime.swift bun xcodebuild git"
  ).split(" ")
  const sentence = (words: number) => Array.from({ length: words }, () => vocab[next(vocab.length)]).join(" ")
  const store = new Store(":memory:")
  const service = new SessionService(store, createFakeAdapter(), () => {})
  try {
    const session = store.createSession()
    for (let seq = 1; seq <= 300; seq++) {
      const id = `m${seq}`
      const base = { id, session_id: session.id, created_at: 1_764_000_000_000 + seq * 4_211 }
      switch (seq % 6) {
        case 1:
          store.insertMessage({ ...base, kind: "text", role: "user", text: sentence(12 + next(30)) })
          break
        case 2:
          store.insertMessage({ ...base, kind: "reasoning", role: "assistant", text: sentence(30 + next(60)), payload: JSON.stringify({ startedAt: 1000, endedAt: 1000 + next(20_000) }) })
          break
        case 3:
        case 4: {
          const tool = ["Bash", "Read", "Edit", "Grep"][next(4)]!
          const detail = tool === "Bash" ? `bun test ${vocab[next(vocab.length)]}` : `src/${vocab[next(vocab.length)]}.ts`
          store.insertMessage({
            ...base,
            kind: "tool",
            role: "assistant",
            text: `${tool}: ${detail}`,
            payload: JSON.stringify({
              id: `t${seq}`,
              tool,
              title: detail,
              detail: sentence(8),
              status: "completed",
              kind: tool === "Edit" ? "edit" : "execute",
              output: Array.from({ length: 6 + next(20) }, () => sentence(6 + next(8))).join("\n"),
              diffs: tool === "Edit" ? [{ path: detail, patch: Array.from({ length: 12 }, () => `+${sentence(7)}`).join("\n"), oldText: sentence(20), newText: sentence(22) }] : undefined,
            }),
          })
          break
        }
        default:
          store.insertMessage({
            ...base,
            kind: "text",
            role: "assistant",
            text: `${sentence(40 + next(80))}\n\n\`\`\`ts\n${Array.from({ length: 4 + next(8) }, () => `const ${vocab[next(vocab.length)]} = ${sentence(5)}`).join("\n")}\n\`\`\`\n\n- ${sentence(12)}\n- ${sentence(12)}`,
          })
      }
    }
    const frame = await service.invoke("session.get", { id: session.id, outline: true, limit: 300 }, "w")
    expect(frame.type).toBe("result")
    expect((frame.result as { messages: unknown[] }).messages).toHaveLength(300)
    return JSON.stringify(frame)
  } finally {
    service.shutdown()
  }
}

describe("deflate ratio", () => {
  test("a 300-row outline window deflates to well under half", async () => {
    const raw = await outlineWindow300()
    const deflated = deflateFrame(raw)!
    const plain = Buffer.byteLength(raw)
    const ratio = deflated.byteLength / plain
    console.log(`deflate ratio, 300-row outline window: ${plain} -> ${deflated.byteLength} bytes (${(ratio * 100).toFixed(1)} %)`)
    expect(inflateRawSync(deflated).toString("utf8")).toBe(raw)
    expect(ratio).toBeLessThan(0.5)
  })
})

describe("sendReplaying", () => {
  test("waits for the buffer to drain instead of closing with 1013, then sends the frame", async () => {
    const socket = fakeSocket([-1], MAX_BUFFERED_BYTES + 1)
    let slept = 0
    const ok = await sendReplaying(socket, "hello", {
      sleep: async () => {
        slept += 1
        socket.buffered = 0
      },
      maxWaitMs: 1_000,
    })
    expect(ok).toBe(true)
    expect(slept).toBeGreaterThan(0)
    expect(socket.closes).toEqual([])
    expect(socket.sent).toEqual(["hello"])
  })

  test("a queued frame over the cap is not sent twice once the buffer drains", async () => {
    const socket = fakeSocket([-1, -1], 0)
    socket.buffered = 0
    const originalSend = socket.send.bind(socket)
    socket.send = (raw: string) => {
      const status = originalSend(raw)
      socket.buffered = MAX_BUFFERED_BYTES + 1
      return status
    }
    let drained = false
    const ok = await sendReplaying(socket, "hello", {
      sleep: async () => {
        drained = true
        socket.buffered = 0
      },
      maxWaitMs: 1_000,
    })
    expect(ok).toBe(true)
    expect(drained).toBe(true)
    expect(socket.sent).toEqual(["hello"])
    expect(socket.closes).toEqual([])
  })

  test("closes with 1013 when the buffer never drains within the safety cap", async () => {
    const socket = fakeSocket([], MAX_BUFFERED_BYTES + 1)
    let now = 0
    const ok = await sendReplaying(socket, "hello", {
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
      maxWaitMs: 50,
    })
    expect(ok).toBe(false)
    expect(socket.sent).toEqual([])
    expect(socket.closes).toEqual([{ code: BACKPRESSURE_CLOSE, reason: "backpressure" }])
  })
})

describe("closed sockets", () => {
  test("aDroppedSendOnANonOpenSocketIsClosed", () => {
    const socket = { ...fakeSocket([0]), readyState: 3 }
    expect(trySend(socket, "{}")).toEqual({ status: "closed" })
  })

  test("a dropped send on an open socket is still dropped", () => {
    const socket = { ...fakeSocket([0]), readyState: 1 }
    expect(trySend(socket, "{}")).toEqual({ status: "dropped" })
  })

  test("sendReplayingReturnsAtOnceAfterMarkClosed", async () => {
    const socket = fakeSocket([], MAX_BUFFERED_BYTES + 1)
    let slept = 0
    markClosed(socket)
    const ok = await sendReplaying(socket, "hello", {
      sleep: async () => {
        slept += 1
      },
      maxWaitMs: 1_000,
    })
    expect(ok).toBe(false)
    expect(slept).toBe(0)
    expect(socket.sent).toEqual([])
    expect(socket.closes).toEqual([])
  })

  test("relayed sendReplaying pauses for headroom before crossing MAX_BUFFERED_BYTES", async () => {
    const payload = "x".repeat(400_000)
    const socket = {
      ...fakeSocket([]),
      sendDeflated(_bytes: Buffer) {
        return 1
      },
    }
    socket.buffered = MAX_BUFFERED_BYTES - RELAY_HEADROOM_BYTES - 100_000
    expect(replayNeedsDrain(socket, payload, socket.buffered)).toBe(true)
    let drained = false
    const ok = await sendReplaying(socket, payload, {
      sleep: async () => {
        drained = true
        socket.buffered = 0
      },
      maxWaitMs: 1_000,
    })
    expect(ok).toBe(true)
    expect(drained).toBe(true)
  })

  test("direct sockets keep 8 MiB high-water while RelayConn drains under RelayLink's 2 MiB / 1 MiB limits without 4013", async () => {
    // Direct socket without replayHighWaterBytes keeps the 8 MiB threshold unchanged.
    const direct = fakeSocket([], DEFAULT_MAX_BUFFERED_BYTES)
    expect(replayNeedsDrain(direct, "x".repeat(200_000), direct.buffered)).toBe(false)
    expect(replayNeedsDrain(direct, "x".repeat(200_000), MAX_BUFFERED_BYTES + 1)).toBe(true)

    // Slow-uplink fake WebSocket backing a real RelayLink with default 2 MiB / 1 MiB limits.
    const TOKEN = "00112233445566778899aabbccddeeff"
    const outbound: Buffer[] = []
    class SlowRelaySocket extends EventTarget {
      readyState: number = WebSocket.OPEN
      binaryType = "arraybuffer"
      bufferedAmount = 0
      maxObservedBuffered = 0
      ping() {}
      send(frame: unknown) {
        if (frame instanceof Uint8Array) {
          const copy = Buffer.from(frame)
          outbound.push(copy)
          this.bufferedAmount += copy.byteLength
          if (this.bufferedAmount > this.maxObservedBuffered) this.maxObservedBuffered = this.bufferedAmount
        }
      }
      close() {
        this.readyState = WebSocket.CLOSED
      }
    }

    const fakeWs = new SlowRelaySocket()
    let readyConn: RelayConn | null = null
    let closedCount = 0
    const link = new RelayLink({
      base: "wss://relay.test",
      identity: { slotId: "slot", sign: () => ({}) } as unknown as RelayIdentity,
      host: {
        deviceKey: () => null,
        pairingToken: () => TOKEN,
        ready(conn) {
          readyConn = conn
        },
        text() {},
        closed() {
          closedCount += 1
        },
      },
      openSocket: () => fakeWs as unknown as WebSocket,
    })

    const hub = new EventHub(null, {
      replaySleep: async () => {
        // Simulate a slow uplink draining 128 KiB per tick.
        fakeWs.bufferedAmount = Math.max(0, fakeWs.bufferedAmount - 128 * 1024)
      },
      replayMaxWaitMs: 5_000,
    })

    try {
      link.start()
      fakeWs.dispatchEvent(new Event("open"))

      // Open connection 1 and complete the Noise handshake as a phone.
      const openFrame = encodeMux("open", 1, Buffer.from(JSON.stringify({ deviceId: "", tier: "pro" }), "utf8"))
      fakeWs.dispatchEvent(new MessageEvent("message", { data: openFrame.buffer.slice(openFrame.byteOffset, openFrame.byteOffset + openFrame.byteLength) }))
      const phone = new NoiseHandshake("initiator", { psk: pairingPsk(TOKEN), prologue: relayPrologue("slot", "") })
      const msg1 = encodeMux("data", 1, phone.writeMessage())
      fakeWs.dispatchEvent(new MessageEvent("message", { data: msg1.buffer.slice(msg1.byteOffset, msg1.byteOffset + msg1.byteLength) }))
      const msg2 = decodeMux(outbound.at(-1)!)
      expect(msg2.type).toBe("data")
      phone.readMessage(msg2.payload)
      const phoneKeys = phone.split()
      const phoneChannel = new SecureChannel(phoneKeys.send, phoneKeys.receive)
      for (const message of phoneChannel.seal("{}")) {
        const dataFrame = encodeMux("data", 1, message)
        fakeWs.dispatchEvent(new MessageEvent("message", { data: dataFrame.buffer.slice(dataFrame.byteOffset, dataFrame.byteOffset + dataFrame.byteLength) }))
      }
      phone.close()

      expect(readyConn).not.toBeNull()
      const conn = readyConn!
      expect(conn.replayHighWaterBytes).toBe(DEFAULT_PER_CONN_BUFFERED_SHARE)
      expect(conn.replayResumeBytes).toBe(Math.floor(DEFAULT_PER_CONN_BUFFERED_SHARE / 2))

      // Reset buffer and publish ~2.4 MiB of replay events (> 2 MiB link cap and > 1 MiB per-conn share).
      fakeWs.bufferedAmount = 0
      fakeWs.maxObservedBuffered = 0
      outbound.length = 0
      const cursor = hub.lastEventId
      const eventCount = 24
      for (let i = 0; i < eventCount; i += 1) {
        hub.publish(eventFrame("session.upsert", { id: `s${i}`, pad: "a".repeat(100 * 1024) }))
      }

      hub.attach(conn)
      hub.helloStarted(conn)
      const resumed = hub.resume(conn, { lastEventId: cursor })
      expect(resumed.result.resync).toBe(false)
      await resumed.flush()

      expect(conn.isClosed).toBe(false)
      expect(conn.closeCode).toBeUndefined()
      expect(closedCount).toBe(0)
      expect(fakeWs.maxObservedBuffered).toBeLessThanOrEqual(DEFAULT_PER_CONN_BUFFERED_SHARE)

      // Decrypt every mux data frame sent to the phone and confirm all 24 events arrived intact and no 4013 close was emitted.
      const decodedIds: string[] = []
      for (const rawMux of outbound) {
        const mux = decodeMux(rawMux)
        expect(mux.type).not.toBe("close")
        if (mux.type === "data") {
          const plain = phoneChannel.open(mux.payload)
          if (plain) {
            const parsed = JSON.parse(plain.toString("utf8")) as { payload?: { id?: string } }
            if (parsed.payload?.id) decodedIds.push(parsed.payload.id)
          }
        }
      }
      expect(decodedIds).toHaveLength(eventCount)
      expect(decodedIds[0]).toBe("s0")
      expect(decodedIds.at(-1)).toBe(`s${eventCount - 1}`)
      expect(conn.closeCode).not.toBe(RelayClose.backpressure)
      phoneChannel.close()
    } finally {
      hub.close()
      link.stop()
    }
  })

  test("paced large relayed file RPC responses serialize via sendReplaying without exceeding per-conn share or tripping 4013", async () => {
    const token = "00112233445566778899aabbccddeeff"
    const outbound: Buffer[] = []
    class SlowRelaySocket extends EventTarget {
      readyState: number = WebSocket.OPEN
      binaryType = "arraybuffer"
      bufferedAmount = 0
      maxObservedBuffered = 0
      ping() {}
      send(frame: unknown) {
        if (frame instanceof Uint8Array) {
          const copy = Buffer.from(frame)
          outbound.push(copy)
          this.bufferedAmount += copy.byteLength
          this.maxObservedBuffered = Math.max(this.maxObservedBuffered, this.bufferedAmount)
        }
      }
      close() {
        this.readyState = WebSocket.CLOSED
      }
    }
    const fakeWs = new SlowRelaySocket()

    let readyConn: RelayConn | null = null
    let closedCount = 0
    const link = new RelayLink({
      base: "wss://relay.test",
      identity: { slotId: "slot", sign: () => ({}) } as unknown as RelayIdentity,
      host: {
        deviceKey: () => null,
        pairingToken: () => token,
        ready(conn) { readyConn = conn },
        text() {},
        closed() { closedCount += 1 },
      },
      openSocket: () => fakeWs as unknown as WebSocket,
    })

    try {
      link.start()
      fakeWs.dispatchEvent(new Event("open"))
      const openFrame = encodeMux("open", 1, Buffer.from(JSON.stringify({ deviceId: "", tier: "pro" }), "utf8"))
      fakeWs.dispatchEvent(new MessageEvent("message", { data: openFrame.buffer.slice(openFrame.byteOffset, openFrame.byteOffset + openFrame.byteLength) }))
      const phone = new NoiseHandshake("initiator", { psk: pairingPsk(token), prologue: relayPrologue("slot", "") })
      const msg1 = encodeMux("data", 1, phone.writeMessage())
      fakeWs.dispatchEvent(new MessageEvent("message", { data: msg1.buffer.slice(msg1.byteOffset, msg1.byteOffset + msg1.byteLength) }))
      const msg2 = decodeMux(outbound.at(-1)!)
      phone.readMessage(msg2.payload)
      const keys = phone.split()
      const channel = new SecureChannel(keys.send, keys.receive)
      for (const msg of channel.seal("{}")) {
        const df = encodeMux("data", 1, msg)
        fakeWs.dispatchEvent(new MessageEvent("message", { data: df.buffer.slice(df.byteOffset, df.byteOffset + df.byteLength) }))
      }
      phone.close()

      const conn = readyConn!
      fakeWs.bufferedAmount = 0
      fakeWs.maxObservedBuffered = 0
      outbound.length = 0

      // Fire 4 concurrent ~683 KiB file chunk responses (2.73 MiB total > 1 MiB per-conn share & 2 MiB link cap).
      const payload = JSON.stringify({ v: 1, id: "c", type: "result", result: { data: "A".repeat(680 * 1024) } })
      let queue: Promise<void> = Promise.resolve()
      const sendPaced = (raw: string) => {
        const next = queue.then(async () => {
          const ok = await sendReplaying(conn, raw, {
            sleep: async () => { fakeWs.bufferedAmount = Math.max(0, fakeWs.bufferedAmount - 256 * 1024) },
            maxWaitMs: 5_000,
          })
          expect(ok).toBe(true)
        })
        queue = next
        return next
      }
      await Promise.all([sendPaced(payload), sendPaced(payload), sendPaced(payload), sendPaced(payload)])
      expect(conn.isClosed).toBe(false)
      expect(closedCount).toBe(0)
      expect(fakeWs.maxObservedBuffered).toBeLessThanOrEqual(DEFAULT_PER_CONN_BUFFERED_SHARE)
      const received = outbound.filter((raw) => decodeMux(raw).type === "data")
      expect(received.length).toBeGreaterThan(0)
      channel.close()
    } finally {
      link.stop()
    }
  })
})
