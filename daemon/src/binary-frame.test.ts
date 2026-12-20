import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createFakeAdapter } from "./adapter/fake"
import {
  BINARY_FRAME_MAGIC,
  attachBinaryPayload,
  decodeBinaryFrame,
  encodeBinaryFrame,
  isBinaryFrame,
  MAX_BINARY_HEADER_BYTES,
  takeBinaryPayload,
} from "./binary-frame"
import { pairDevice } from "./pair"
import { invokeFrame } from "./protocol"
import { CHUNK_BYTES, Reassembler } from "./relay/frame"
import { startServer } from "./server"
import { Store } from "./store"
import { WORKSPACE_ROOT } from "./workspace"
import { sendBinaryGuarded, sendReplayingBinary, trySendBinary, type GuardedSocket } from "./ws-send"

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR42mP8z8AARAwMjAgAAKcBAQ0m2a4AAAAASUVORK5CYII=",
  "base64",
)

function wsClient(url: string, key: string, headers: Record<string, string> = {}) {
  const reassembler = new Reassembler()
  const waiters = new Map<string, { resolve: (value: { json: Record<string, unknown>; binary?: Uint8Array }) => void; reject: (err: Error) => void }>()
  const ws = new WebSocket(url, {
    headers: { authorization: `Bearer ${key}`, ...headers },
  })
  ws.binaryType = "arraybuffer"

  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true })
    ws.addEventListener("error", () => reject(new Error("ws error")), { once: true })
  })

  const deliver = (bytes: Uint8Array) => {
    const { headerText, payload } = isBinaryFrame(bytes)
      ? decodeBinaryFrame(bytes)
      : { headerText: Buffer.from(bytes).toString("utf8"), payload: undefined }
    const parsed = JSON.parse(headerText) as Record<string, unknown>
    const id = typeof parsed.id === "string" ? parsed.id : ""
    const w = waiters.get(id)
    if (!w) return
    waiters.delete(id)
    w.resolve({ json: parsed, binary: payload })
  }

  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      deliver(Buffer.from(event.data, "utf8"))
      return
    }
    const chunk = Buffer.from(event.data as ArrayBuffer)
    const whole = headers["X-Rudder-Chunks"] === "1" ? reassembler.push(chunk) : chunk
    if (whole) deliver(whole)
  })

  const rpc = async (id: string, method: string, params: Record<string, unknown> = {}, binary?: Uint8Array) => {
    await opened
    const frame = invokeFrame(id, method, params)
    const pending = new Promise<{ json: Record<string, unknown>; binary?: Uint8Array }>((resolve, reject) => {
      waiters.set(id, { resolve, reject })
    })
    if (binary) {
      ws.send(encodeBinaryFrame(frame, binary))
    } else {
      ws.send(JSON.stringify(frame))
    }
    return pending
  }

  return { ws, rpc, close: () => ws.close() }
}

describe("binary attachment framing (\\0RB1)", () => {
  test("encode/decode roundtrips and validates magic & bounds", () => {
    const header = { v: 1, id: "abc", type: "result", result: { bytes: 5, offset: 0, binary: true } }
    const payload = Buffer.from([1, 2, 3, 4, 5])
    const encoded = encodeBinaryFrame(header, payload)
    expect(isBinaryFrame(encoded)).toBe(true)
    expect(encoded.subarray(0, 4)).toEqual(BINARY_FRAME_MAGIC)
    const decoded = decodeBinaryFrame(encoded)
    expect(JSON.parse(decoded.headerText)).toEqual(header)
    expect(Buffer.from(decoded.payload)).toEqual(payload)

    expect(isBinaryFrame(Buffer.from("{}"))).toBe(false)
    expect(() => decodeBinaryFrame(Buffer.from([0x00, 0x52, 0x42, 0x31]))).toThrow()
    const badLen = Buffer.alloc(12)
    BINARY_FRAME_MAGIC.copy(badLen, 0)
    badLen.writeUInt32BE(0, 4)
    expect(() => decodeBinaryFrame(badLen)).toThrow()
    badLen.writeUInt32BE(MAX_BINARY_HEADER_BYTES + 1, 4)
    expect(() => decodeBinaryFrame(badLen)).toThrow()
    badLen.writeUInt32BE(100, 4)
    expect(() => decodeBinaryFrame(badLen)).toThrow()
  })

  test("BINARY_PAYLOAD symbol stays invisible in JSON and clears on take", () => {
    const obj = attachBinaryPayload({ bytes: 3, binary: true }, Buffer.from([7, 8, 9]))
    expect(JSON.stringify(obj)).toBe('{"bytes":3,"binary":true}')
    expect(Buffer.from(takeBinaryPayload(obj)!)).toEqual(Buffer.from([7, 8, 9]))
    expect(takeBinaryPayload(obj)).toBeUndefined()
  })

  test("ws-send binary helpers dispatch via relay sendBinaryFrame and chunked direct sendBinary", async () => {
    const relaySent: Buffer[] = []
    const relaySock: GuardedSocket = {
      send: () => 1,
      sendBinaryFrame: (bytes) => {
        relaySent.push(Buffer.from(bytes))
        return 1
      },
      replayHighWaterBytes: 2 * 1024 * 1024,
      getBufferedAmount: () => 0,
    }
    const packet = encodeBinaryFrame({ v: 1, id: "r1", type: "result" }, Buffer.alloc(70_000, 0x5a))
    expect(trySendBinary(relaySock, packet)).toEqual({ status: "ok" })
    expect(relaySent).toHaveLength(1)
    expect(relaySent[0]).toEqual(packet)
    expect(await sendReplayingBinary(relaySock, packet)).toBe(true)
    expect(relaySent).toHaveLength(2)

    const chunks: Uint8Array[] = []
    const directChunked: GuardedSocket = {
      send: () => 1,
      sendBinary: (chunk) => {
        chunks.push(Uint8Array.from(chunk))
        return 1
      },
      readyState: 1,
      data: { chunked: true, binaryFrames: true },
    }
    expect(sendBinaryGuarded(directChunked, packet)).toBe(true)
    expect(chunks.length).toBe(Math.ceil(packet.byteLength / CHUNK_BYTES))
    const reassembled = new Reassembler()
    let rebuilt: Uint8Array | null = null
    for (const c of chunks) rebuilt = reassembled.push(Buffer.from(c))
    expect(Buffer.compare(Buffer.from(rebuilt!), packet)).toBe(0)

    let closedCode: number | undefined
    const unchunkedDirect: GuardedSocket = {
      send: () => 1,
      sendBinary: () => 1,
      readyState: 1,
      data: { chunked: false },
      close: (code) => {
        closedCode = code
      },
    }
    expect(sendBinaryGuarded(unchunkedDirect, packet)).toBe(false)
    expect(closedCode).toBe(1013)
  })
})

describe("end-to-end binary attachment RPC over server WS", () => {
  let root: string
  let workspace: string
  let started: ReturnType<typeof startServer>
  let url: string
  let binKey: string
  let legacyKey: string

  beforeAll(() => {
    root = mkdtempSync(join(WORKSPACE_ROOT, "rudder-binframe-"))
    workspace = join(root, "ws")
    mkdirSync(workspace, { recursive: true })
    const store = new Store(":memory:")
    const paired1 = pairDevice(store, "bin-phone")
    const paired2 = pairDevice(store, "legacy-phone")
    binKey = paired1.sessionKey
    legacyKey = paired2.sessionKey
    started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      tls: null,
      adapter: createFakeAdapter(),
      workspaceRoot: workspace,
      localSocket: null,
      push: null,
      relay: null,
      processWatchdog: { enabled: false },
    })
    url = `ws://127.0.0.1:${started.server.port}/v1/ws`
  })

  afterAll(async () => {
    await started?.service.shutdown()
    started?.server.stop(true)
    rmSync(root, { recursive: true, force: true })
  })

  test("attachment.put/get and file.get/thumb negotiate binaryFrames and preserve Base64 for legacy clients", async () => {
    const binClient = wsClient(url, binKey, { "X-Rudder-Chunks": "1" })
    const legacyClient = wsClient(url, legacyKey, { "X-Rudder-Chunks": "1" })
    try {
      const helloBin = await binClient.rpc("h1", "hello", { features: ["binaryFrames", "relayBlob"] })
      const binFeatures = (helloBin.json.result as { features: string[] }).features
      expect(binFeatures).toContain("binaryFrames")
      expect(binFeatures).toContain("relayBlob")

      const helloLegacy = await legacyClient.rpc("h2", "hello", { features: [] })
      expect((helloLegacy.json.result as { features: string[] }).features).not.toContain("binaryFrames")

      const created = await binClient.rpc("c1", "session.create", { cwd: workspace, title: "bin" })
      const sessionId = (created.json.result as { session: { id: string } }).session.id

      const uploadId = crypto.randomUUID()
      const largePayload = Buffer.concat([Buffer.from("HELLO-BIN-"), Buffer.alloc(80 * 1024, 0x3b)])
      const putRes = await binClient.rpc(
        "p1",
        "attachment.put",
        { sessionId, uploadId, name: "pic.bin", total: largePayload.byteLength, offset: 0 },
        largePayload,
      )
      const attachment = (putRes.json.result as { attachment: { id: string; bytes: number } }).attachment
      expect(attachment.bytes).toBe(largePayload.byteLength)

      // Binary client receives raw binary payload across Reassembler without base64 `data` field.
      const getBin = await binClient.rpc("g1", "attachment.get", {
        sessionId,
        attachmentId: attachment.id,
        offset: 0,
        length: largePayload.byteLength,
      })
      const getBinResult = getBin.json.result as { bytes: number; binary?: boolean; data?: string }
      expect(getBinResult.binary).toBe(true)
      expect(getBinResult.data).toBeUndefined()
      expect(Buffer.from(getBin.binary!)).toEqual(largePayload)

      // Legacy client without `binaryFrames` receives standard Base64 JSON response.
      const getLegacy = await legacyClient.rpc("g2", "attachment.get", {
        sessionId,
        attachmentId: attachment.id,
        offset: 0,
        length: largePayload.byteLength,
      })
      expect(getLegacy.binary).toBeUndefined()
      const getLegacyResult = getLegacy.json.result as { data: string; binary?: boolean }
      expect(getLegacyResult.binary).toBeUndefined()
      expect(Buffer.from(getLegacyResult.data, "base64")).toEqual(largePayload)

      // File read + thumb over binary framing.
      writeFileSync(join(workspace, "img.png"), PNG)
      const fileGetBin = await binClient.rpc("fg1", "file.get", { sessionId, path: "img.png", offset: 0, length: 4096 })
      expect((fileGetBin.json.result as { binary?: boolean }).binary).toBe(true)
      expect(Buffer.from(fileGetBin.binary!)).toEqual(PNG)

      if (process.platform === "darwin") {
        const thumbBin = await binClient.rpc("ft1", "file.thumb", { sessionId, path: "img.png" })
        const thumbRes = thumbBin.json.result as { mediaType: string; binary?: boolean; data?: string }
        expect(thumbRes.mediaType).toBe("image/jpeg")
        expect(thumbRes.binary).toBe(true)
        expect(thumbRes.data).toBeUndefined()
        expect(thumbBin.binary!.slice(0, 3)).toEqual(new Uint8Array([0xff, 0xd8, 0xff]))
      }
    } finally {
      binClient.close()
      legacyClient.close()
    }
  })
})
