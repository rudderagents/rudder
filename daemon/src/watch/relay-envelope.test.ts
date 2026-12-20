import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { randomFillSync } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { elicitForm, formQuestions } from "../adapter/elicitation"
import { createFakeAdapter, FAKE_PERMISSION_OPTIONS } from "../adapter/fake"
import { inviteWatch, pairDevice } from "../pair"
import { startServer } from "../server"
import { parseQuestion, Store } from "../store"
import { WATCH_TEXT_MAX } from "./view"
import type { WatchApi } from "./api"
import {
  handleWatchHttp,
  handleWatchPair,
  openWatch,
  openWatchPair,
  parseWatchHttpFrame,
  parseWatchPairFrame,
  sealWatch,
  sealWatchPair,
  WATCH_RELAY_IN_FLIGHT,
  WATCH_RELAY_MAX_CT,
  WATCH_RELAY_MAX_FRAME,
  WATCH_RELAY_THUMB_MAX_BYTES,
  type WatchHttpFrame,
  type WatchHttpResult,
} from "./relay-envelope"

const KEY = "11".repeat(32)

/** A PNG of this size, solid or random noise (noise does not compress); written as BMP, converted with sips. */
async function png(width: number, height: number, noise = false): Promise<Uint8Array> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rudder-relay-thumb-test-")))
  const bmp = join(dir, "in.bmp")
  const row = Math.ceil((width * 3) / 4) * 4
  const data = Buffer.alloc(54 + row * height)
  data.write("BM", 0)
  data.writeUInt32LE(data.length, 2)
  data.writeUInt32LE(54, 10)
  data.writeUInt32LE(40, 14)
  data.writeInt32LE(width, 18)
  data.writeInt32LE(height, 22)
  data.writeUInt16LE(1, 26)
  data.writeUInt16LE(24, 28)
  if (noise) randomFillSync(data, 54)
  else for (let i = 54; i < data.length; i += 3) data[i] = 200
  await Bun.write(bmp, data)
  const out = join(dir, "out.png")
  await Bun.spawn(["sips", "-s", "format", "png", bmp, "--out", out], { stdout: "ignore", stderr: "ignore" }).exited
  const bytes = new Uint8Array(await Bun.file(out).arrayBuffer())
  rmSync(dir, { recursive: true, force: true })
  return bytes
}

describe("watch relay envelope", () => {
  test("request and response boxes never share a nonce and open only for their own (direction, n, device)", () => {
    const req = sealWatch(KEY, "w1", 7, "request", Buffer.from("{}"))
    const res = sealWatch(KEY, "w1", 7, "response", Buffer.from("{}"))
    expect(Buffer.from(req, "base64").subarray(0, 12)).not.toEqual(Buffer.from(res, "base64").subarray(0, 12))
    expect(Buffer.from(req, "base64").subarray(0, 12).toString("hex")).toBe("00000001" + "0000000000000007")
    expect(openWatch(KEY, "w1", 7, "request", req).toString()).toBe("{}")
    expect(() => openWatch(KEY, "w1", 8, "request", req)).toThrow(expect.objectContaining({ code: "bad_envelope" }))
    expect(() => openWatch(KEY, "w2", 7, "request", req)).toThrow(expect.objectContaining({ code: "bad_envelope" }))
    expect(() => openWatch(KEY, "w1", 7, "response", req)).toThrow(expect.objectContaining({ code: "bad_envelope" }))
    expect(() => openWatch(KEY, "w1", 7, "request", "AAAA")).toThrow(expect.objectContaining({ code: "bad_envelope" }))
    expect(() => openWatch("22".repeat(32), "w1", 7, "request", req)).toThrow(expect.objectContaining({ code: "bad_envelope" }))
  })

  test("known-answer vector for the Swift side", () => {
    // Fixed key, device "w1", n 1, plaintext {"method":"watch.home","params":{}}: Plans 4/5 copy this value.
    expect(sealWatch(KEY, "w1", 1, "request", Buffer.from('{"method":"watch.home","params":{}}'))).toBe("AAAAAQAAAAAAAAABSmjhs/vNhPJzUGnfw60/cOsuwpkde7hRmxsUrBLdxlgs4PKgMeTDiDBjMt8vzl9u7xKe")
  })

  test("parses only well-formed watch.http frames", () => {
    const frame = { type: "watch.http", reqId: "r1", device: "w1", n: 3, ct: "AAAA", tier: "pro" }
    expect(parseWatchHttpFrame(JSON.stringify(frame))).toEqual(frame as WatchHttpFrame)
    expect(parseWatchHttpFrame("rudder-window-checkpoint:x")).toBeNull()
    expect(parseWatchHttpFrame("{")).toBeNull()
    expect(parseWatchHttpFrame(JSON.stringify({ ...frame, type: "other" }))).toBeNull()
    expect(parseWatchHttpFrame(JSON.stringify({ ...frame, reqId: 5 }))).toBeNull()
    // A wrong-typed counter still answers (bad_envelope), so the relay does not wait for a timeout.
    expect(parseWatchHttpFrame(JSON.stringify({ ...frame, n: "3" }))?.n).toBeNaN()
  })
})

let cwd: string
let store: Store
let started: ReturnType<typeof startServer>
let phoneId: string
let phoneKey: string
let watchId: string
let watchKey: string
let sessionId: string
let nextN = 1

const request = (body: unknown, n = nextN++, options: { device?: string; key?: string; tier?: string } = {}): WatchHttpFrame => {
  const device = options.device ?? watchId
  const ct = sealWatch(options.key ?? watchKey, device, n, "request", Buffer.from(JSON.stringify(body)))
  return { type: "watch.http", reqId: crypto.randomUUID(), device, n, ct, tier: options.tier ?? "pro" }
}

function opened(frame: WatchHttpFrame, result: WatchHttpResult): { status: number; body?: unknown; error?: unknown; contentType?: string; bodyBase64?: string } {
  expect(result.reqId).toBe(frame.reqId)
  expect(result.error).toBeUndefined()
  return JSON.parse(openWatch(watchKey, frame.device, frame.n, "response", result.ct!).toString("utf8"))
}

const adapter = createFakeAdapter()
const handle = (frame: WatchHttpFrame, signal?: AbortSignal) => handleWatchHttp(frame, { store, api: started.watchApi, signal })

beforeAll(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-watch-relay-")))
  store = new Store(":memory:")
  sessionId = store.createSession({ title: "t", agent: "claude", cwd }).id
  started = startServer({ store, host: "127.0.0.1", port: 0, adapter, workspaceRoot: cwd })
  const phone = pairDevice(store, "iPhone")
  phoneId = phone.deviceId
  phoneKey = phone.sessionKey
  const watch = inviteWatch(store, store.deviceById(phoneId)!, "Watch")
  watchId = watch.deviceId
  watchKey = watch.sessionKey
})

afterAll(() => {
  started.server.stop(true)
  rmSync(cwd, { recursive: true, force: true })
})

describe("handleWatchHttp", () => {
  test("a sealed watch.home opens to the home list", async () => {
    const frame = request({ method: "watch.home", params: {} })
    const result = await handle(frame)
    expect(result.type).toBe("watch.http.result")
    expect(opened(frame, result)).toMatchObject({ status: 200, body: { result: { items: expect.any(Array) } } })
  })

  test("a replayed or lower counter is stale", async () => {
    const frame = request({ method: "watch.home", params: {} }, 100)
    opened(frame, await handle(frame))
    expect(await handle(frame)).toEqual({ type: "watch.http.result", reqId: frame.reqId, error: "stale_counter" })
    const lower = request({ method: "watch.home", params: {} }, 50)
    expect((await handle(lower)).error).toBe("stale_counter")
    nextN = 101
  })

  test("a flipped byte is bad_envelope and does not move the counter", async () => {
    const n = nextN++
    const frame = request({ method: "watch.home", params: {} }, n)
    const bytes = Buffer.from(frame.ct, "base64")
    bytes[20]! ^= 0x01
    expect((await handle({ ...frame, ct: bytes.toString("base64") })).error).toBe("bad_envelope")
    // The same n still works: the forged box did not burn it.
    opened(frame, await handle(frame))
  })

  test("a counter that is not a positive safe integer is bad_envelope", async () => {
    for (const n of [0, -1, 1.5, Number.NaN, 2 ** 53]) {
      const frame = { ...request({ method: "watch.home", params: {} }, 1), n }
      expect((await handle(frame)).error).toBe("bad_envelope")
    }
  })

  test("free tier, unknown device, a phone's id", async () => {
    expect((await handle(request({ method: "watch.home", params: {} }, nextN++, { tier: "free" }))).error).toBe("relay_pro_only")
    const { tier: _tier, ...noTier } = request({ method: "watch.home", params: {} })
    expect((await handle(noTier)).error).toBe("relay_pro_only")
    expect((await handle(request({ method: "watch.home", params: {} }, nextN++, { device: "nobody" }))).error).toBe("unauthorized")
    expect((await handle(request({ method: "watch.home", params: {} }, nextN++, { device: phoneId, key: phoneKey }))).error).toBe("forbidden")
  })

  test("rpc errors and unknown routes come back sealed", async () => {
    const off = request({ method: "session.list", params: {} })
    expect(opened(off, await handle(off))).toMatchObject({ status: 404, body: { error: { code: "unknown_method" } } })
    const badSteer = request({ method: "message.steer", params: { sessionId: "s", action: "steer", text: "nope" } })
    expect(opened(badSteer, await handle(badSteer))).toMatchObject({ status: 400, body: { error: { code: "invalid" } } })
    const route = request({ path: "/v1/ws", query: {} })
    expect(opened(route, await handle(route))).toEqual({ status: 404 })
    const junk = request("hello")
    expect(opened(junk, await handle(junk)).status).toBe(400)
  })

  test("a sealed cancel-only message.steer interrupts a running session", async () => {
    const originalReply = adapter.reply
    const startedTurn = Promise.withResolvers<void>()
    let aborted = 0
    adapter.reply = async (_text, ctx) => {
      startedTurn.resolve()
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) {
          aborted += 1
          resolve()
          return
        }
        ctx.signal.addEventListener("abort", () => {
          aborted += 1
          resolve()
        }, { once: true })
      })
    }
    try {
      const own = store.createSession({ title: "Relay cancel", agent: "claude", cwd }).id
      const start = request({ method: "message.send", params: { sessionId: own, text: "hold", clientMessageId: crypto.randomUUID() } })
      expect(opened(start, await handle(start)).status).toBe(200)
      await startedTurn.promise
      const cancel = request({ method: "message.steer", params: { sessionId: own, action: "cancel" } })
      expect(opened(cancel, await handle(cancel)).status).toBe(200)
      expect(aborted).toBe(1)
    } finally {
      adapter.reply = originalReply
    }
  })

  test("changes answers the version", async () => {
    const frame = request({ path: "/v1/watch/changes", query: { since: "0", wait: "0" } })
    expect(opened(frame, await handle(frame))).toMatchObject({ status: 200, body: { version: expect.any(Number), sessionIds: expect.any(Array) } })
  })

  test("a thumbnail path without w is forbidden, with a bad w invalid", async () => {
    const path = `/v1/sessions/${encodeURIComponent(sessionId)}/attachments/a1`
    const bare = request({ path, query: {} })
    expect(opened(bare, await handle(bare))).toEqual({ status: 403 })
    const bad = request({ path, query: { w: "3" } })
    expect(opened(bad, await handle(bad)).status).toBe(400)
    const missing = request({ path, query: { w: "200" } })
    expect(opened(missing, await handle(missing)).status).toBe(404)
  })

  test("more than the in-flight cap for one device is busy", async () => {
    const probe = request({ path: "/v1/watch/changes", query: { since: "0", wait: "0" } })
    const { version } = opened(probe, await handle(probe)).body as { version: number }
    const controller = new AbortController()
    const parked = Array.from({ length: WATCH_RELAY_IN_FLIGHT }, () => {
      const frame = request({ path: "/v1/watch/changes", query: { since: String(version), wait: "20" } })
      return handle(frame, controller.signal).then((result) => opened(frame, result))
    })
    await Bun.sleep(20)
    expect((await handle(request({ method: "watch.home", params: {} }))).error).toBe("busy")
    // A dropped link aborts the parked polls, which frees the slots.
    controller.abort()
    for (const reply of await Promise.all(parked)) expect(reply.status).toBe(499)
    const after = request({ method: "watch.home", params: {} })
    expect(opened(after, await handle(after)).status).toBe(200)
  })

  test("an inbound ct longer than the largest request is bad_envelope before decoding", async () => {
    const frame = request({ method: "watch.home", params: {} })
    expect((await handle({ ...frame, ct: "A".repeat(WATCH_RELAY_MAX_CT + 4) })).error).toBe("bad_envelope")
    // The counter did not move: the same n still opens.
    opened(frame, await handle(frame))
    // The largest request the direct route takes (16 KiB of plaintext) still fits.
    const big = request({ method: "watch.home", params: {}, pad: "x".repeat(16 * 1024 - 60) })
    expect(big.ct.length).toBeLessThanOrEqual(WATCH_RELAY_MAX_CT)
    expect((await handle(big)).ct).toBeDefined()
  })

  test("an oversized rpc result is a sealed 413 inside the frame cap", async () => {
    const api = { rpc: async () => ({ status: 200, json: { result: "x".repeat(100_000) } }) } as unknown as WatchApi
    const frame = request({ method: "watch.home", params: {} })
    const result = await handleWatchHttp(frame, { store, api })
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(WATCH_RELAY_MAX_FRAME)
    expect(opened(frame, result)).toEqual({ status: 413, error: { code: "too_large" } })
  })

  const upload = async (bytes: Uint8Array) => {
    const origin = `http://127.0.0.1:${started.server.port}`
    const response = await fetch(`${origin}/v1/sessions/${sessionId}/attachments?name=p.png`, {
      method: "POST",
      headers: { authorization: `Bearer ${phoneKey}` },
      body: new Blob([bytes]),
    })
    return ((await response.json()) as { attachment: { id: string } }).attachment.id
  }

  test.skipIf(process.platform !== "darwin")("a relayed thumbnail is a sealed JPEG inside the frame cap", async () => {
    const id = await upload(await png(1200, 800))
    const frame = request({ path: `/v1/sessions/${sessionId}/attachments/${id}`, query: { w: "400" } })
    const result = await handle(frame)
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(WATCH_RELAY_MAX_FRAME)
    const reply = opened(frame, result)
    expect(reply).toMatchObject({ status: 200, contentType: "image/jpeg" })
    const jpeg = Buffer.from(reply.bodyBase64!, "base64")
    expect(jpeg.byteLength).toBeLessThanOrEqual(WATCH_RELAY_THUMB_MAX_BYTES)
    expect(jpeg[0]).toBe(0xff)
  })

  test.skipIf(process.platform !== "darwin")("a thumbnail over the relay budget even at lower quality is a sealed 413", async () => {
    const id = await upload(await png(400, 400, true))
    const frame = request({ path: `/v1/sessions/${sessionId}/attachments/${id}`, query: { w: "400" } })
    const result = await handle(frame)
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(WATCH_RELAY_MAX_FRAME)
    expect(opened(frame, result)).toEqual({ status: 413 })
  })

  test("a route that throws is a sealed 500, and the in-flight slot is given back", async () => {
    const api = { rpc: async () => { throw new Error("SQLITE_BUSY") } } as unknown as WatchApi
    for (let i = 0; i <= WATCH_RELAY_IN_FLIGHT; i++) {
      const frame = request({ method: "watch.home", params: {} })
      expect(opened(frame, await handleWatchHttp(frame, { store, api }))).toEqual({ status: 500, body: { error: { code: "failed" } } })
    }
  })

  test("a failure before the device key is read is a plaintext failed error", async () => {
    const frame = request({ method: "watch.home", params: {} })
    const broken = Object.create(store) as Store
    broken.deviceById = () => {
      throw new Error("SQLITE_IOERR")
    }
    expect(await handleWatchHttp(frame, { store: broken, api: started.watchApi })).toEqual({ type: "watch.http.result", reqId: frame.reqId, error: "failed" })
  })

  test("a 60 KB command still reads over the relay, cut, and can be answered", async () => {
    const reply = adapter.reply
    adapter.reply = async (_text, ctx) => {
      await ctx.askPermission({ tool: "Bash", kind: "execute", title: "Run", detail: `echo ${"x".repeat(60_000)}`, options: FAKE_PERMISSION_OPTIONS })
    }
    try {
      const own = store.createSession({ title: "long", agent: "claude", cwd }).id
      const send = request({ method: "message.send", params: { sessionId: own, text: "go", clientMessageId: crypto.randomUUID() } })
      expect(opened(send, await handle(send)).status).toBe(200)
      let permissionId = ""
      for (let i = 0; i < 100 && !permissionId; i++) {
        permissionId = store.listMessages(own).find((row) => row.kind === "permission")?.id ?? ""
        if (!permissionId) await Bun.sleep(20)
      }
      expect(permissionId).not.toBe("")
      const read = request({ method: "watch.session", params: { sessionId: own } })
      const result = await handle(read)
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(WATCH_RELAY_MAX_FRAME)
      const view = opened(read, result) as { status: number; body: { result: { permission: { id: string; detail: string; truncated?: boolean } } } }
      expect(view.status).toBe(200)
      expect(view.body.result.permission).toMatchObject({ id: permissionId, truncated: true })
      expect(view.body.result.permission.detail.length).toBeLessThanOrEqual(2_000)
      const answer = request({ method: "permission.respond", params: { id: permissionId, optionId: "allow_once" } })
      expect(opened(answer, await handle(answer)).status).toBe(200)
    } finally {
      adapter.reply = reply
    }
  })

  test("a deleted watch is unauthorized", async () => {
    const extra = inviteWatch(store, store.deviceById(phoneId)!, "Old Watch")
    store.deleteDevice(extra.deviceId)
    const frame = request({ method: "watch.home", params: {} }, 1, { device: extra.deviceId, key: extra.sessionKey })
    expect((await handle(frame)).error).toBe("unauthorized")
  })

  test("question.respond accepts answerSpecVersion + specSelections on watch RPC and rejects mixed params", async () => {
    const originalReply = adapter.reply
    const received: unknown[] = []
    let mode: "pure-long" | "complex-long" = "pure-long"
    adapter.reply = async (_text, ctx) => {
      const form = mode === "pure-long"
        ? formQuestions("", {
            type: "object",
            properties: {
              choice: {
                type: "string",
                description: `Pick ${"q".repeat(60_000)}`,
                oneOf: [
                  { const: "first", title: `First ${"a".repeat(60_000)}` },
                  { const: "second", title: "Second" },
                ],
              },
            },
            required: ["choice"],
          })!
        : formQuestions(`Intro ${"i".repeat(60_000)}`, {
            type: "object",
            properties: {
              choice: { type: "string", enum: ["Yes", "No"] },
            },
            required: ["choice"],
          })!
      received.push(await elicitForm(form, ctx.askQuestion, ctx.signal))
    }
    try {
      const startQuestion = async () => {
        const own = store.createSession({ title: "q-relay", agent: "claude", cwd }).id
        const send = request({ method: "message.send", params: { sessionId: own, text: "go", clientMessageId: crypto.randomUUID() } })
        expect(opened(send, await handle(send)).status).toBe(200)
        let questionId = ""
        for (let i = 0; i < 100 && !questionId; i++) {
          questionId = store.listMessages(own).find((row) => row.kind === "question")?.id ?? ""
          if (!questionId) await Bun.sleep(20)
        }
        expect(questionId).not.toBe("")
        return { own, questionId }
      }

      const pure = await startQuestion()
      const readPure = request({ method: "watch.session", params: { sessionId: pure.own } })
      const pureResult = await handle(readPure)
      expect(JSON.stringify(pureResult).length).toBeLessThanOrEqual(WATCH_RELAY_MAX_FRAME)
      const pureReply = opened(readPure, pureResult) as {
        status: number
        body: {
          result: {
            question: {
              id: string
              truncated?: boolean
              phoneOnly?: boolean
              answerSpec?: { items: Array<{ id: string; question: string; options: Array<{ id: string; label: string }> }> }
            }
          }
        }
      }
      expect(pureReply.status).toBe(200)
      const qView = pureReply.body.result.question
      expect(qView.truncated).toBe(true)
      expect(qView.phoneOnly).toBeUndefined()
      const item = qView.answerSpec!.items[0]!
      expect(item.question.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)
      expect(item.options[0]!.label.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)

      const specSelections = { [item.id]: { optionIds: [item.options[1]!.id] } }
      const mixed = request({
        method: "question.respond",
        params: { id: pure.questionId, selections: {}, answerSpecVersion: 1, specSelections },
      })
      expect(opened(mixed, await handle(mixed))).toMatchObject({ status: 400, body: { error: { code: "invalid" } } })

      const answer = request({
        method: "question.respond",
        params: { id: pure.questionId, sessionId: pure.own, answerSpecVersion: 1, specSelections },
      })
      expect(opened(answer, await handle(answer)).status).toBe(200)
      await Bun.sleep(30)
      expect(received[0]).toEqual({ action: "accept", content: { choice: "second" } })
      expect(parseQuestion(store.getMessage(pure.questionId)!.payload)).toMatchObject({
        status: "answered",
        specSelections,
        answeredBy: { deviceId: watchId, kind: "watch" },
      })

      mode = "complex-long"
      const complex = await startQuestion()
      const readComplex = request({ method: "watch.session", params: { sessionId: complex.own } })
      const complexResult = await handle(readComplex)
      expect(JSON.stringify(complexResult).length).toBeLessThanOrEqual(WATCH_RELAY_MAX_FRAME)
      const complexReply = opened(readComplex, complexResult) as {
        status: number
        body: {
          result: {
            question: {
              id: string
              truncated?: boolean
              phoneOnly?: boolean
              answerSpec?: { intro?: string; items: Array<{ id: string; options: Array<{ id: string }> }> }
            }
          }
        }
      }
      expect(complexReply.status).toBe(200)
      expect(complexReply.body.result.question.truncated).toBe(true)
      expect(complexReply.body.result.question.phoneOnly).toBe(true)
      expect(complexReply.body.result.question.answerSpec!.intro!.length).toBeLessThanOrEqual(WATCH_TEXT_MAX)

      const cItem = complexReply.body.result.question.answerSpec!.items[0]!
      const finishComplex = request({
        method: "question.respond",
        params: { id: complex.questionId, answerSpecVersion: 1, specSelections: { [cItem.id]: { optionIds: [cItem.options[0]!.id] } } },
      })
      expect(opened(finishComplex, await handle(finishComplex)).status).toBe(200)
    } finally {
      adapter.reply = originalReply
    }
  })

  test("seals replyCard on watch.session and submits dictated replyCardAnswer with 409 conflict guard", async () => {
    const originalReply = adapter.reply
    let stage: "ask" | "done" = "ask"
    adapter.reply = async (_text, ctx) => {
      if (stage === "ask") {
        ctx.emit({ type: "text", id: `relay-card-${crypto.randomUUID()}`, text: "旧的临时表没用了，删掉吗？" })
      } else {
        ctx.emit({ type: "text", id: `relay-done-${crypto.randomUUID()}`, text: "已保留表。" })
      }
    }
    try {
      const own = store.createSession({ title: "relay-replycard", agent: "claude", cwd }).id
      const start = request({ method: "message.send", params: { sessionId: own, text: "check", clientMessageId: crypto.randomUUID() } })
      expect(opened(start, await handle(start)).status).toBe(200)

      let card: { id: string; kind: string; items: Array<{ id: string; options: Array<{ id: string }> }> } | undefined
      for (let i = 0; i < 60 && !card; i++) {
        const read = request({ method: "watch.session", params: { sessionId: own } })
        const body = opened(read, await handle(read)) as { status: number; body: { result: { state: string; replyCard?: typeof card } } }
        if (body.body.result.state === "done" && body.body.result.replyCard) card = body.body.result.replyCard
        else await Bun.sleep(20)
      }
      expect(card).toBeDefined()
      expect(card!.kind).toBe("confirm")

      stage = "done"
      const answerReq = request({
        method: "message.send",
        params: {
          sessionId: own,
          text: "先备份再删",
          clientMessageId: crypto.randomUUID(),
          replyCardAnswer: { cardId: card!.id, itemId: card!.items[0]!.id, text: "先备份再删" },
        },
      })
      expect(opened(answerReq, await handle(answerReq)).status).toBe(200)

      const staleReq = request({
        method: "message.send",
        params: {
          sessionId: own,
          text: "确认继续",
          clientMessageId: crypto.randomUUID(),
          replyCardAnswer: { cardId: card!.id, itemId: card!.items[0]!.id, optionId: card!.items[0]!.options[0]!.id },
        },
      })
      const staleRes = opened(staleReq, await handle(staleReq)) as { status: number; body: { error?: { code?: string } } }
      expect(staleRes.status).toBe(409)
      expect(staleRes.body.error?.code).toBe("conflict")
    } finally {
      adapter.reply = originalReply
    }
  })
})

test("a restart keeps the last counter", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rudder-watch-relay-restart-")))
  try {
    const path = join(dir, "db.sqlite")
    const first = new Store(path)
    const phone = pairDevice(first, "iPhone")
    const watch = inviteWatch(first, first.deviceById(phone.deviceId)!, "Watch")
    const seal = (n: number): WatchHttpFrame => ({
      type: "watch.http",
      reqId: `r${n}`,
      device: watch.deviceId,
      n,
      ct: sealWatch(watch.sessionKey, watch.deviceId, n, "request", Buffer.from('{"method":"watch.home","params":{}}')),
      tier: "pro",
    })
    const one = startServer({ store: first, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), workspaceRoot: dir })
    expect((await handleWatchHttp(seal(5), { store: first, api: one.watchApi })).ct).toBeDefined()
    one.server.stop(true)
    first.db.close()
    const reopened = new Store(path)
    const two = startServer({ store: reopened, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), workspaceRoot: dir })
    expect((await handleWatchHttp(seal(5), { store: reopened, api: two.watchApi })).error).toBe("stale_counter")
    expect((await handleWatchHttp(seal(6), { store: reopened, api: two.watchApi })).ct).toBeDefined()
    two.server.stop(true)
    reopened.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * The frames rudderd and the relay exchange, pinned byte for byte (`fixtures/watch-lane-vector.json`, copied to
 * `server/relay/test/fixtures/` and RudderKit's `Tests/RudderWatchTests/Resources/`). Regenerate with `WRITE_WATCH_VECTOR=1 bun test src/watch/relay-envelope.test.ts`.
 */
test("the shared watch lane vector", async () => {
  const device = "0b4c7a52-9d3e-4f61-a2b5-6c7d8e9f0a1b"
  const token = "ab".repeat(16)
  const vectorStore = new Store(":memory:")
  vectorStore.putDevice({ id: device, session_key: KEY, name: "Watch", created_at: 0, push_token: null, kind: "watch" })
  const api = { rpc: async () => ({ status: 200, json: { result: { items: [] } } }) } as unknown as WatchApi
  const http = { type: "watch.http", reqId: "vector-http", device, n: 1, ct: sealWatch(KEY, device, 1, "request", Buffer.from('{"method":"watch.home","params":{}}')), tier: "pro" } as const
  const pair = { type: "watch.pair", reqId: "vector-pair", ct: sealWatchPair(token, "request", Buffer.from('{"name":"Apple Watch"}')), tier: "pro" } as const
  const httpResult = await handleWatchHttp(http, { store: vectorStore, api })
  const httpError = await handleWatchHttp({ ...http, reqId: "vector-error", tier: "free" }, { store: vectorStore, api })
  const pairResult = await handleWatchPair(pair, {
    tokens: () => ["cd".repeat(16), token],
    redeem: async () => ({ deviceId: "5e6f7a8b-1c2d-4e3f-9a0b-c1d2e3f4a5b6", sessionKey: "22".repeat(32), accountMemberId: "member-watch" }),
  })
  const vector = {
    httpFrame: JSON.stringify(http),
    httpResult: JSON.stringify(httpResult),
    httpError: JSON.stringify(httpError),
    pairFrame: JSON.stringify(pair),
    pairResult: JSON.stringify(pairResult),
  }
  const path = join(import.meta.dir, "../relay/fixtures/watch-lane-vector.json")
  if (process.env.WRITE_WATCH_VECTOR) writeFileSync(path, `${JSON.stringify(vector, null, 2)}\n`)
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(vector)
  // In the monorepo the relay suite parses its own copy; the public daemon-only repo has no relay tree.
  const relayCopy = join(import.meta.dir, "../../../server/relay/test/fixtures/watch-lane-vector.json")
  if (existsSync(relayCopy)) expect(readFileSync(relayCopy, "utf8")).toBe(readFileSync(path, "utf8"))
  // RudderKit's RudderWatchTests seal and open against their own copy.
  const watchCopy = join(import.meta.dir, "../../../apps/apple/Packages/RudderKit/Tests/RudderWatchTests/Resources/watch-lane-vector.json")
  if (existsSync(watchCopy)) expect(readFileSync(watchCopy, "utf8")).toBe(readFileSync(path, "utf8"))
  // The relay routes daemon text frames by this prefix, so `type` leads every result.
  for (const raw of [vector.httpResult, vector.httpError, vector.pairResult]) expect(raw.startsWith('{"type":"watch.')).toBe(true)
  expect(vector.httpError).toBe('{"type":"watch.http.result","reqId":"vector-error","error":"relay_pro_only"}')
  expect(parseWatchHttpFrame(vector.httpFrame)).toEqual(http)
  expect(parseWatchPairFrame(vector.pairFrame)).toEqual(pair)
  expect(JSON.parse(openWatch(KEY, device, 1, "response", httpResult.ct!).toString())).toEqual({ status: 200, body: { result: { items: [] } } })
  expect(JSON.parse(openWatchPair(token, "response", pairResult.ct!).toString())).toEqual({
    status: 200,
    body: { deviceId: "5e6f7a8b-1c2d-4e3f-9a0b-c1d2e3f4a5b6", sessionKey: "22".repeat(32), accountMemberId: "member-watch" },
  })
})

test("relayed thumbnail response preserves width, height, and cropped headers", async () => {
  const device = "0b4c7a52-9d3e-4f61-a2b5-6c7d8e9f0a1c"
  const s = new Store(":memory:")
  s.putDevice({ id: device, session_key: KEY, name: "Watch", created_at: 0, push_token: null, kind: "watch" })
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
  const api = {
    thumbnailRoute: async () =>
      new Response(jpeg, {
        headers: {
          "content-type": "image/jpeg",
          "content-length": String(jpeg.byteLength),
          "x-rudder-thumb-width": "320",
          "x-rudder-thumb-height": "480",
          "x-rudder-thumb-cropped": "1",
        },
      }),
  } as unknown as WatchApi
  const frame: WatchHttpFrame = {
    type: "watch.http",
    reqId: "thumb-meta",
    device,
    n: 1,
    ct: sealWatch(KEY, device, 1, "request", Buffer.from(JSON.stringify({ path: "/v1/sessions/s1/attachments/a1", query: { w: "320" } }))),
    tier: "pro",
  }
  const result = await handleWatchHttp(frame, { store: s, api })
  expect(result.ct).toBeDefined()
  expect(JSON.parse(openWatch(KEY, device, 1, "response", result.ct!).toString("utf8"))).toEqual({
    status: 200,
    contentType: "image/jpeg",
    bodyBase64: Buffer.from(jpeg).toString("base64"),
    width: 320,
    height: 480,
    cropped: true,
  })
})
