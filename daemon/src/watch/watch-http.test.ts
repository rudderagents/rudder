import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { elicitForm, formQuestions } from "../adapter/elicitation"
import { createFakeAdapter } from "../adapter/fake"
import { inviteWatch, pairDevice, selfPair } from "../pair"
import { PushNotifier, openPush } from "../push"
import { startServer } from "../server"
import { invokeFrame } from "../protocol"
import { Store, parsePermission, parseQuestion } from "../store"
import { sanitizeWatchParams, statusForCode, WatchApi } from "./api"

const TICKET = "A".repeat(32)

let cwd: string
let store: Store
const adapter = createFakeAdapter()
let started: ReturnType<typeof startServer>
let origin: string
let phoneKey: string
let phoneId: string
let watchKey: string
let watchId: string
let sessionId: string

/** A solid PNG of this size: a BMP written by hand, converted with sips, so the test needs no fixture file. */
async function png(width: number, height: number): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "rudder-watch-thumb-test-"))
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
  for (let i = 54; i < data.length; i += 3) data[i] = 200
  await Bun.write(bmp, data)
  const out = join(dir, "out.png")
  await Bun.spawn(["sips", "-s", "format", "png", bmp, "--out", out], { stdout: "ignore", stderr: "ignore" }).exited
  const bytes = new Uint8Array(await Bun.file(out).arrayBuffer())
  await rm(dir, { recursive: true, force: true })
  return bytes
}

const auth = (key: string) => ({ authorization: `Bearer ${key}` })
const rpc = (key: string, body: unknown) =>
  fetch(`${origin}/v1/watch/rpc`, { method: "POST", headers: auth(key), body: JSON.stringify(body) })

beforeAll(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-watch-http-")))
  store = new Store(":memory:")
  sessionId = store.createSession({ title: "t", agent: "claude", cwd }).id
  started = startServer({ store, host: "127.0.0.1", port: 0, adapter, workspaceRoot: cwd })
  origin = `http://127.0.0.1:${started.server.port}`
  const phone = pairDevice(store, "iPhone")
  phoneKey = phone.sessionKey
  phoneId = phone.deviceId
  const watch = inviteWatch(store, store.deviceById(phoneId)!, "Watch")
  watchKey = watch.sessionKey
  watchId = watch.deviceId
})

afterAll(() => {
  started.server.stop(true)
  rmSync(cwd, { recursive: true, force: true })
})

describe("watch rpc", () => {
  test("a watch lists its home and reads a session", async () => {
    const response = await rpc(watchKey, { method: "watch.home", params: {} })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ result: { version: expect.any(Number), items: expect.any(Array) } })
    const read = await rpc(watchKey, { method: "watch.session", params: { sessionId } })
    expect(read.status).toBe(200)
  })

  test("only allowlisted methods and fields", async () => {
    expect((await rpc(watchKey, { method: "session.list", params: {} })).status).toBe(404)
    expect((await rpc(watchKey, { method: "device.revoke", params: { id: phoneId } })).status).toBe(404)
    const send = (extra: Record<string, unknown>) =>
      rpc(watchKey, { method: "message.send", params: { sessionId, text: "hi", clientMessageId: crypto.randomUUID(), ...extra } })
    expect((await send({ attachments: ["a"] })).status).toBe(400)
    expect((await send({ fireAt: 1 })).status).toBe(400)
    expect((await send({ answer: {} })).status).toBe(400)
    expect((await rpc(watchKey, { method: "device.registerPush", params: { ticket: TICKET, liveStart: {} } })).status).toBe(501)
    expect((await rpc(watchKey, { method: "device.registerPush", params: { ticket: TICKET, prefs: { done: false } } })).status).toBe(200)
    expect((await rpc(watchKey, "nope")).status).toBe(400)
  })

  test("a body past the cap is refused with 413", async () => {
    const big = await rpc(watchKey, { method: "watch.home", params: { pad: "x".repeat(20_000) } })
    expect(big.status).toBe(413)
    expect(await big.json()).toMatchObject({ error: { code: "too_large" } })
  })

  test.each(["__proto__", "constructor", " watch.home", "WATCH.HOME"])("method %p is unknown", async (method) => {
    const response = await rpc(watchKey, { method, params: {} })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: "unknown_method" } })
  })

  test("a watch cannot pick an always option", async () => {
    const own = store.createSession({ title: "p", agent: "claude", cwd }).id
    expect((await rpc(watchKey, { method: "message.send", params: { sessionId: own, text: "run ls", clientMessageId: crypto.randomUUID() } })).status).toBe(200)
    let permissionId = ""
    for (let i = 0; i < 100 && !permissionId; i++) {
      permissionId = store.listMessages(own).find((row) => row.kind === "permission")?.id ?? ""
      if (!permissionId) await Bun.sleep(20)
    }
    expect(permissionId).not.toBe("")
    const respond = (optionId: string, extra: Record<string, unknown> = {}) =>
      rpc(watchKey, { method: "permission.respond", params: { id: permissionId, optionId, ...extra } })
    expect((await respond("allow_always")).status).toBe(400)
    expect((await respond("allow_once", { allow: true })).status).toBe(400)
    expect((await respond("nope")).status).toBe(400)
    expect((await rpc(watchKey, { method: "permission.respond", params: { id: crypto.randomUUID(), optionId: "allow_once" } })).status).toBe(400)
    expect((await respond("allow_once")).status).toBe(200)
    const read = async (session: string, receiptId?: string) => (await rpc(watchKey, {
      method: "watch.session", params: { sessionId: session, receiptId },
    })).json() as Promise<{ result: { permission?: unknown } }>
    expect((await read(own)).result.permission).toBeUndefined()
    expect((await read(own, permissionId)).result.permission).toMatchObject({
      id: permissionId, status: "allowed", answeredBy: { kind: "watch", deviceId: watchId },
    })
    expect((await read(sessionId, permissionId)).result.permission).toBeUndefined()
  })

  test("a watch message is sent as the watch", async () => {
    const clientMessageId = crypto.randomUUID()
    expect((await rpc(watchKey, { method: "message.send", params: { sessionId, text: "继续", clientMessageId } })).status).toBe(200)
    expect(store.getSend({ sessionId, deviceId: watchId, clientMessageId, requestHash: "" })).not.toBeNull()
  })

  test("a watch key opens nothing else", async () => {
    const closed = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: auth(watchKey) } as never)
      ws.addEventListener("open", () => resolve("open"))
      ws.addEventListener("error", () => resolve("refused"))
      ws.addEventListener("close", () => resolve("refused"))
    })
    expect(closed).toBe("refused")
    const base = `${origin}/v1/sessions/${sessionId}`
    expect((await fetch(`${base}/attachments?name=a.png`, { method: "POST", headers: auth(watchKey), body: "x" })).status).toBe(403)
    expect((await fetch(`${base}/attachments/${crypto.randomUUID()}`, { headers: auth(watchKey) })).status).toBe(403)
    expect((await fetch(`${base}/turns/${crypto.randomUUID()}/preview`, { headers: auth(watchKey) })).status).toBe(403)
    // A phone key keeps its routes.
    expect((await fetch(`${base}/attachments/${crypto.randomUUID()}`, { headers: auth(phoneKey) })).status).toBe(404)
  })

  test("unknown, revoked and non-watch keys", async () => {
    expect((await rpc("f".repeat(64), { method: "watch.home", params: {} })).status).toBe(401)
    expect((await rpc(phoneKey, { method: "watch.home", params: {} })).status).toBe(403)
    expect((await fetch(`${origin}/v1/watch/rpc`, { method: "POST", body: "{}" })).status).toBe(401)
    const own = inviteWatch(store, store.deviceById(phoneId)!, "Short-lived")
    expect((await rpc(own.sessionKey, { method: "watch.home", params: {} })).status).toBe(200)
    store.deleteDevice(own.deviceId)
    const revoked = await rpc(own.sessionKey, { method: "watch.home", params: {} })
    expect(revoked.status).toBe(401)
    expect(await revoked.json()).toEqual({ error: { code: "unauthorized", message: expect.any(String) } })
  })
})

describe("watch thumbnails over HTTP", () => {
  const upload = async (bytes: Uint8Array) => {
    const response = await fetch(`${origin}/v1/sessions/${sessionId}/attachments?name=p.png`, { method: "POST", headers: auth(phoneKey), body: new Blob([bytes]) })
    expect(response.status).toBe(201)
    return ((await response.json()) as { attachment: { id: string } }).attachment.id
  }
  const get = (id: string, key: string, query = "") => fetch(`${origin}/v1/sessions/${sessionId}/attachments/${id}${query}`, { headers: auth(key) })

  test.skipIf(process.platform !== "darwin")("a watch key gets a JPEG thumbnail; a phone without w gets the original", async () => {
    const original = await png(1200, 800)
    const id = await upload(original)
    const thumb = await get(id, watchKey, "?w=300")
    expect(thumb.status).toBe(200)
    expect(thumb.headers.get("content-type")).toBe("image/jpeg")
    expect(thumb.headers.get("x-rudder-thumb-width")).toBe("300")
    expect(thumb.headers.get("x-rudder-thumb-height")).toBe("200")
    expect(thumb.headers.get("x-rudder-thumb-cropped")).toBe("0")
    expect((await thumb.arrayBuffer()).byteLength).toBeLessThan(original.byteLength)
    const phone = await get(id, phoneKey)
    expect(phone.status).toBe(200)
    expect(Buffer.from(await phone.arrayBuffer()).equals(Buffer.from(original))).toBe(true)
    expect((await get(id, phoneKey, "?w=200")).headers.get("x-rudder-thumb-width")).toBe("200")
  })

  test("without w a watch key is refused; bad w, unknown and non-image attachments", async () => {
    const id = await upload(new TextEncoder().encode("not a picture"))
    expect((await get(id, watchKey)).status).toBe(403)
    expect((await get(id, watchKey, "?w=abc")).status).toBe(400)
    expect((await get(id, watchKey, "?w=8")).status).toBe(400)
    expect((await get(id, phoneKey, "?w=8")).status).toBe(400)
    expect((await get(id, watchKey, "?w=300")).status).toBe(415)
    expect((await get(crypto.randomUUID(), watchKey, "?w=300")).status).toBe(404)
  })

  test("a watch revoked while a thumbnail fetch is in flight gets 401 over HTTP and in WatchApi.thumbnailRoute", async () => {
    // 1. Direct WatchApi.thumbnailRoute check (covers relay callers as well).
    const tempWatch = inviteWatch(store, store.deviceById(phoneId)!, "TempWatchDirect")
    const watchRow = store.deviceByKey(tempWatch.sessionKey)!
    const gateDirect = Promise.withResolvers<void>()
    const api = new WatchApi({
      store,
      invoke: async () => ({ v: 1, id: "1", type: "result", result: {} }) as never,
      touch: () => {},
      feed: started.feed,
      thumbnail: async () => {
        await gateDirect.promise
        return { kind: "ok", bytes: new Uint8Array([1, 2, 3]), width: 100, height: 100, cropped: false } as never
      },
    })
    const directPromise = api.thumbnailRoute(watchRow, sessionId, "att-1", new URLSearchParams("w=100"), new AbortController().signal)
    store.deleteDevice(tempWatch.deviceId)
    gateDirect.resolve()
    const directRes = await directPromise
    expect(directRes.status).toBe(401)

    // 2. HTTP /v1/sessions/:id/attachments/:id?w=... wrapped in withFileAccess + WatchApi.thumbnailRoute.
    const httpWatch = inviteWatch(store, store.deviceById(phoneId)!, "TempWatchHttp")
    const enteredRead = Promise.withResolvers<void>()
    const releaseRead = Promise.withResolvers<null>()
    const origRead = started.service.readAttachment.bind(started.service)
    started.service.readAttachment = (async () => {
      enteredRead.resolve()
      return releaseRead.promise
    }) as typeof started.service.readAttachment
    try {
      const httpPromise = fetch(`${origin}/v1/sessions/${sessionId}/attachments/${crypto.randomUUID()}?w=128`, {
        headers: auth(httpWatch.sessionKey),
      })
      await enteredRead.promise
      // Revoke watch mid-flight via device.revoke -> triggers deviceRevoked/cancelDeviceFiles + store.deleteDevice.
      await started.service.invoke("device.revoke", { id: httpWatch.deviceId }, "rev-watch", { deviceKey: phoneKey })
      releaseRead.resolve(null)
      const httpRes = await httpPromise
      expect(httpRes.status).toBe(401)
    } finally {
      started.service.readAttachment = origRead
    }
  })
})

test("sanitize copies only the allowed fields; statusForCode maps codes", () => {
  expect(sanitizeWatchParams("message.send", { sessionId: "s", text: "t", clientMessageId: "c", extra: 1 })).toEqual({ sessionId: "s", text: "t", clientMessageId: "c" })
  expect(sanitizeWatchParams("message.send", {
    sessionId: "s",
    text: "Option A",
    clientMessageId: "c",
    replyCardAnswer: { cardId: "c1", itemId: "1", optionId: "1" },
    extra: 1,
  })).toEqual({
    sessionId: "s",
    text: "Option A",
    clientMessageId: "c",
    replyCardAnswer: { cardId: "c1", itemId: "1", optionId: "1" },
  })
  expect(sanitizeWatchParams("message.send", {
    sessionId: "s",
    text: "Custom",
    clientMessageId: "c",
    replyCardAnswer: { cardId: "c1", itemId: "1", text: "Custom" },
  })).toEqual({
    sessionId: "s",
    text: "Custom",
    clientMessageId: "c",
    replyCardAnswer: { cardId: "c1", itemId: "1", text: "Custom" },
  })
  for (const bad of [
    { sessionId: "s", text: "t", clientMessageId: "c", replyCardAnswer: null },
    { sessionId: "s", text: "t", clientMessageId: "c", replyCardAnswer: { cardId: "c1", itemId: "1" } },
    { sessionId: "s", text: "t", clientMessageId: "c", replyCardAnswer: { cardId: "c1", itemId: "1", optionId: "1", text: "x" } },
    { sessionId: "s", text: "t", clientMessageId: "c", replyCardAnswer: { cardId: "c1", itemId: "1", optionId: "1", extra: 1 } },
  ]) {
    expect(() => sanitizeWatchParams("message.send", bad)).toThrow(expect.objectContaining({ code: "invalid" }))
  }
  expect(sanitizeWatchParams("message.steer", { sessionId: "s" })).toEqual({ sessionId: "s", action: "cancel" })
  expect(sanitizeWatchParams("message.steer", { sessionId: "s", action: "cancel", expectedTurnId: "t1", extra: 1 })).toEqual({
    sessionId: "s",
    action: "cancel",
    expectedTurnId: "t1",
  })
  for (const bad of [
    { sessionId: "s", action: "steer" },
    { sessionId: "s", action: "cancel", text: "hi" },
    { sessionId: "s", text: "hi" },
    { sessionId: "s", action: "invalid" },
  ]) {
    expect(() => sanitizeWatchParams("message.steer", bad)).toThrow(expect.objectContaining({ code: "invalid" }))
  }
  expect(sanitizeWatchParams("permission.respond", { id: "i", optionId: "o", sessionId: "s" })).toEqual({ id: "i", optionId: "o" })
  expect(sanitizeWatchParams("question.respond", { id: "i", sessionId: "s", selections: {}, junk: 1 })).toEqual({ id: "i", sessionId: "s", selections: {} })
  expect(["invalid", "unauthorized", "forbidden", "not_found", "unknown_method", "conflict", "busy", "unsupported", "failed"].map(statusForCode))
    .toEqual([400, 401, 403, 404, 404, 409, 409, 501, 500])
})

describe("watch changes", () => {
  const changes = (query: string, key = watchKey) => fetch(`${origin}/v1/watch/changes?${query}`, { headers: auth(key) })
  // Earlier tests leave fake-agent turns running; wait until the version stops moving.
  const settle = async () => {
    for (let quiet = 0; quiet < 10; ) {
      const before = store.sessionVersion()
      await Bun.sleep(30)
      quiet = store.sessionVersion() === before ? quiet + 1 : 0
    }
  }

  test("a session change wakes a long poll at once", async () => {
    const own = store.createSession({ title: "before", agent: "claude", cwd }).id
    await settle()
    const since = store.sessionVersion()
    const started = Date.now()
    const pending = changes(`since=${since}&wait=25`)
    await Bun.sleep(50)
    expect((await rpc(watchKey, { method: "message.send", params: { sessionId: own, text: "wake", clientMessageId: crypto.randomUUID() } })).status).toBe(200)
    const result = await pending
    expect(result.status).toBe(200)
    const body = (await result.json()) as { version: number; sessionIds: string[] }
    expect(body.sessionIds).toContain(own)
    expect(body.version).toBeGreaterThan(since)
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  test("no change answers with the same version after the wait", async () => {
    await settle()
    const since = store.sessionVersion()
    const started = Date.now()
    const response = await changes(`since=${since}&wait=1`)
    expect(await response.json()).toEqual({ version: since, sessionIds: [] })
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
  })

  test("a cursor ahead of the store is a reset with no ids", async () => {
    const since = store.sessionVersion() + 100
    const body = (await (await changes(`since=${since}&wait=0`)).json()) as { version: number; sessionIds: string[] }
    expect(body.sessionIds).toEqual([])
    expect(body.version).toBe(store.sessionVersion())
  })

  test("revoking a watch answers its parked poll with 401 at once", async () => {
    const own = inviteWatch(store, store.deviceById(phoneId)!, "Revoked mid-poll")
    await settle()
    const since = store.sessionVersion()
    const t0 = Date.now()
    const pending = changes(`since=${since}&wait=25`, own.sessionKey)
    await Bun.sleep(100)
    expect(started.feed.waiting).toBe(1)
    // The real revoke path: a phone revokes the watch over its socket.
    const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: auth(phoneKey) } as never)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("ws error")))
    })
    ws.send(JSON.stringify(invokeFrame("rv", "device.revoke", { id: own.deviceId })))
    const response = await pending
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } })
    expect(Date.now() - t0).toBeLessThan(1_000)
    expect(started.feed.waiting).toBe(0)
    ws.close()
  })

  test("bad queries and keys", async () => {
    expect((await changes("since=-1")).status).toBe(400)
    expect((await changes("since=1.5")).status).toBe(400)
    expect((await changes("")).status).toBe(400)
    expect((await changes("since=0&wait=abc")).status).toBe(400)
    expect((await changes("since=0&wait=0x10")).status).toBe(400)
    expect((await changes("since=0&wait=1e1")).status).toBe(400)
    expect((await changes("since=0", phoneKey)).status).toBe(403)
    expect((await fetch(`${origin}/v1/watch/changes?since=0`)).status).toBe(401)
  })

  test.skipIf(!process.env.RUDDER_SLOW)("idle: a change at 11 s is answered, not cut at Bun's 10 s timeout", async () => {
    const own = store.createSession({ title: "slow", agent: "claude", cwd }).id
    const since = store.sessionVersion()
    const pending = changes(`since=${since}&wait=12`)
    await Bun.sleep(11_000)
    store.touchSession(own)
    const response = await pending
    expect(response.status).toBe(200)
    expect(((await response.json()) as { sessionIds: string[] }).sessionIds).toContain(own)
  }, 20_000)
})

describe("device.inviteWatch", () => {
  let cwd2: string
  let store2: Store
  let started2: ReturnType<typeof startServer>
  let inviter: { deviceId: string; sessionKey: string }
  let other: { deviceId: string; sessionKey: string }
  const pushed: Array<{ ticket: string; ciphertext: string; collapseId?: string }> = []

  beforeAll(() => {
    cwd2 = realpathSync(mkdtempSync(join(tmpdir(), "rudder-watch-invite-")))
    store2 = new Store(":memory:")
    const fetchStub = (async (_url: unknown, init?: RequestInit) => {
      pushed.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ ok: true }))
    }) as typeof globalThis.fetch
    const push = new PushNotifier(store2, { gateway: "https://g", fetch: fetchStub })
    started2 = startServer({ store: store2, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), workspaceRoot: cwd2, push })
    inviter = pairDevice(store2, "Inviter")
    other = pairDevice(store2, "Other")
    store2.setDevicePushToken(other.sessionKey, "t-other")
    store2.setDevicePushToken(inviter.sessionKey, "t-inviter")
  })

  afterAll(() => {
    started2.server.stop(true)
    rmSync(cwd2, { recursive: true, force: true })
  })

  async function call(key: string, method: string, params: unknown): Promise<{ type: string; result?: Record<string, unknown>; error?: { code: string } }> {
    const ws = new WebSocket(`ws://127.0.0.1:${started2.server.port}/v1/ws`, { headers: auth(key) } as never)
    try {
      return await new Promise((resolve, reject) => {
        ws.addEventListener("open", () => ws.send(JSON.stringify(invokeFrame("i1", method, params))))
        ws.addEventListener("error", () => reject(new Error("ws error")))
        ws.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data))
          if (frame.id === "i1") resolve(frame)
        })
      })
    } finally {
      ws.close()
    }
  }

  test("a phone invites a watch; the other devices hear, the inviter does not", async () => {
    const frame = await call(inviter.sessionKey, "device.inviteWatch", { name: "Ann's Watch" })
    expect(frame.type).toBe("result")
    const result = frame.result as { deviceId: string; sessionKey: string; hosts: string[]; fp: string; machine: string }
    expect(result.sessionKey).toMatch(/^[0-9a-f]{64}$/)
    expect(result.hosts[0]).toEndWith(`:${started2.server.port}`)
    expect(result.fp).toBe("")
    expect(result.machine).toEqual(expect.any(String))
    expect(store2.deviceById(result.deviceId)?.invited_by).toBe(inviter.deviceId)
    const home = await fetch(`http://127.0.0.1:${started2.server.port}/v1/watch/rpc`, { method: "POST", headers: auth(result.sessionKey), body: JSON.stringify({ method: "watch.home", params: {} }) })
    expect(home.status).toBe(200)
    await Bun.sleep(100)
    expect(pushed.map((p) => p.ticket)).toEqual(["t-other"])
    const sealed = openPush(store2.deviceByKey(other.sessionKey)!.session_key, pushed[0]!.ciphertext)
    expect(sealed).toMatchObject({ kind: "deviceAdded", deviceId: result.deviceId, platform: "watchos", inviterName: "Inviter" })
  })

  test("a Mac key is forbidden; a non-string name is invalid", async () => {
    const mac = selfPair(store2, "Mac")
    expect((await call(mac.sessionKey, "device.inviteWatch", { name: "W" })).error?.code).toBe("forbidden")
    expect((await call(inviter.sessionKey, "device.inviteWatch", { name: 5 })).error?.code).toBe("invalid")
  })

  test("a storage failure while inviting answers failed, not invalid", async () => {
    const putDevice = store2.putDevice
    store2.putDevice = () => {
      throw new Error("SQLITE_FULL")
    }
    try {
      expect((await call(inviter.sessionKey, "device.inviteWatch", { name: "W" })).error?.code).toBe("failed")
    } finally {
      store2.putDevice = putDevice
    }
  })
  test("device.list shows kind and last seen; watch requests touch it at most every 30 s", async () => {
    const invited = (await call(inviter.sessionKey, "device.inviteWatch", { name: "Seen Watch" })).result as { deviceId: string; sessionKey: string }
    const watchRpc = () =>
      fetch(`http://127.0.0.1:${started2.server.port}/v1/watch/rpc`, { method: "POST", headers: auth(invited.sessionKey), body: JSON.stringify({ method: "watch.home", params: {} }) })
    expect((await watchRpc()).status).toBe(200)
    const list = async () => ((await call(inviter.sessionKey, "device.list", {})).result as { devices: Array<Record<string, unknown>> }).devices
    const row = (await list()).find((d) => d.id === invited.deviceId)
    expect(row).toMatchObject({ kind: "watch", lastSeenAt: expect.any(Number) })
    expect((await list()).find((d) => d.id === inviter.deviceId)).toMatchObject({ kind: "phone", lastSeenAt: expect.any(Number) })
    store2.touchDevice(invited.sessionKey, 5)
    expect((await watchRpc()).status).toBe(200)
    expect((await list()).find((d) => d.id === invited.deviceId)?.lastSeenAt).toBe(5)
  })

})

describe("onBehalfOf: the phone carries a call for its watch", () => {
  /** One request over a phone's own socket; the answer frame. */
  async function phoneCall(key: string, method: string, params: Record<string, unknown>): Promise<{ result?: unknown; error?: { code: string } }> {
    const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: auth(key) } as never)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("ws error")))
    })
    const frame = await new Promise<{ result?: unknown; error?: { code: string } }>((resolve) => {
      ws.addEventListener("message", (event) => {
        const parsed = JSON.parse(String(event.data)) as { id?: string; result?: unknown; error?: { code: string } }
        if (parsed.id === "ob") resolve(parsed)
      })
      ws.send(JSON.stringify(invokeFrame("ob", method, params)))
    })
    ws.close()
    return frame
  }

  /** A fresh session whose agent asks for approval; the id of that pending row. */
  async function pending(): Promise<{ sessionId: string; permissionId: string }> {
    const own = store.createSession({ title: "ob", agent: "claude", cwd }).id
    expect((await rpc(watchKey, { method: "message.send", params: { sessionId: own, text: "run ls", clientMessageId: crypto.randomUUID() } })).status).toBe(200)
    let permissionId = ""
    for (let i = 0; i < 100 && !permissionId; i++) {
      permissionId = store.listMessages(own).find((row) => row.kind === "permission")?.id ?? ""
      if (!permissionId) await Bun.sleep(20)
    }
    expect(permissionId).not.toBe("")
    return { sessionId: own, permissionId }
  }
  const answered = (sessionId: string, id: string) => parsePermission(store.listMessages(sessionId).find((row) => row.id === id)!.payload)?.answeredBy

  test("the inviting phone answers as the watch, naming itself in via", async () => {
    const { sessionId: own, permissionId } = await pending()
    const reply = await phoneCall(phoneKey, "permission.respond", { id: permissionId, optionId: "allow_once", onBehalfOf: watchId })
    expect(reply.error).toBeUndefined()
    expect(reply.result).toMatchObject({ ok: true })
    expect(answered(own, permissionId)).toEqual({ deviceId: watchId, kind: "watch", via: phoneId })
    const persisted = store.getMessage(permissionId)
    const retry = (key: string, optionId: string) => rpc(key, { method: "permission.respond", params: { id: permissionId, optionId } })
    expect(await (await retry(watchKey, "allow_once")).json()).toEqual({ result: reply.result })
    expect((await retry(watchKey, "reject_once")).status).toBe(409)
    const other = inviteWatch(store, store.deviceById(phoneId)!, "Other watch")
    expect((await retry(other.sessionKey, "allow_once")).status).toBe(409)
    expect(store.getMessage(permissionId)).toEqual(persisted)
  })

  test("the same phone without onBehalfOf answers as a phone", async () => {
    const { sessionId: own, permissionId } = await pending()
    expect((await phoneCall(phoneKey, "permission.respond", { id: permissionId, optionId: "allow_once" })).error).toBeUndefined()
    expect(answered(own, permissionId)).toEqual({ deviceId: phoneId, kind: "phone" })
    expect((await rpc(watchKey, { method: "permission.respond", params: { id: permissionId, optionId: "allow_once" } })).status).toBe(409)
  })

  test("a watch over HTTP answers as itself", async () => {
    const { sessionId: own, permissionId } = await pending()
    expect((await rpc(watchKey, { method: "permission.respond", params: { id: permissionId, optionId: "allow_once" } })).status).toBe(200)
    expect(answered(own, permissionId)).toEqual({ deviceId: watchId, kind: "watch" })
  })

  test("a phone that did not invite the watch is forbidden", async () => {
    const other = pairDevice(store, "Other phone")
    const { permissionId } = await pending()
    const reply = await phoneCall(other.sessionKey, "permission.respond", { id: permissionId, optionId: "allow_once", onBehalfOf: watchId })
    expect(reply.error?.code).toBe("forbidden")
    expect(parsePermission(store.getMessage(permissionId)!.payload)?.status).toBe("pending")
  })

  test("a method outside the watch allowlist is forbidden", async () => {
    expect((await phoneCall(phoneKey, "session.list", { onBehalfOf: watchId })).error?.code).toBe("forbidden")
  })

  test("a removed watch is watch_removed", async () => {
    const gone = inviteWatch(store, store.deviceById(phoneId)!, "Gone")
    store.deleteDevice(gone.deviceId)
    const reply = await phoneCall(phoneKey, "watch.home", { onBehalfOf: gone.deviceId })
    expect(reply.error?.code).toBe("watch_removed")
  })

  test("message.send is recorded as the watch", async () => {
    const clientMessageId = crypto.randomUUID()
    const reply = await phoneCall(phoneKey, "message.send", { sessionId, text: "from the wrist", clientMessageId, onBehalfOf: watchId })
    expect(reply.error).toBeUndefined()
    expect(store.getSend({ sessionId, deviceId: watchId, clientMessageId, requestHash: "" })).not.toBeNull()
  })

  test("the proxied path keeps the watch guards", async () => {
    const { permissionId } = await pending()
    expect((await phoneCall(phoneKey, "permission.respond", { id: permissionId, optionId: "allow_always", onBehalfOf: watchId })).error?.code).toBe("invalid")
    expect((await phoneCall(phoneKey, "permission.respond", { id: permissionId, allow: true, onBehalfOf: watchId })).error?.code).toBe("invalid")
    expect((await phoneCall(phoneKey, "message.send", { sessionId, text: "x", clientMessageId: "c", attachments: [], onBehalfOf: watchId })).error?.code).toBe("invalid")
    expect((await phoneCall(phoneKey, "message.send", {
      sessionId,
      text: "x",
      clientMessageId: "c2",
      replyCardAnswer: { cardId: "c1", itemId: "1" },
      onBehalfOf: watchId,
    })).error?.code).toBe("invalid")
    expect((await phoneCall(phoneKey, "message.steer", { sessionId, action: "steer", onBehalfOf: watchId })).error?.code).toBe("invalid")
    expect((await phoneCall(phoneKey, "message.steer", { sessionId, action: "cancel", text: "hi", onBehalfOf: watchId })).error?.code).toBe("invalid")
  })

  test("watch RPC and phone onBehalfOf allow cancel-only message.steer on a running session", async () => {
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
      const own = store.createSession({ title: "Watch cancel", agent: "claude", cwd }).id
      const start = await rpc(watchKey, {
        method: "message.send",
        params: { sessionId: own, text: "hold open", clientMessageId: crypto.randomUUID() },
      })
      expect(start.status).toBe(200)
      await startedTurn.promise
      const cancel = await rpc(watchKey, { method: "message.steer", params: { sessionId: own, action: "cancel" } })
      expect(cancel.status).toBe(200)
      expect(aborted).toBe(1)

      const refuseSteer = await rpc(watchKey, { method: "message.steer", params: { sessionId: own, action: "steer", text: "nope" } })
      expect(refuseSteer.status).toBe(400)

      const secondTurn = Promise.withResolvers<void>()
      adapter.reply = async (_text, ctx) => {
        secondTurn.resolve()
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            aborted += 1
            resolve()
          }, { once: true })
        })
      }
      const start2 = await rpc(watchKey, {
        method: "message.send",
        params: { sessionId: own, text: "hold open again", clientMessageId: crypto.randomUUID() },
      })
      expect(start2.status).toBe(200)
      await secondTurn.promise
      const viaProxy = await phoneCall(phoneKey, "message.steer", { sessionId: own, action: "cancel", onBehalfOf: watchId })
      expect(viaProxy.error).toBeUndefined()
      expect((viaProxy.result as { ok?: boolean } | undefined)?.ok).toBe(true)
      expect(aborted).toBe(2)
    } finally {
      adapter.reply = originalReply
    }
  })

  test("watch RPC and phone onBehalfOf submit replyCardAnswer and reject stale clicks with 409 conflict", async () => {
    const originalReply = adapter.reply
    let stage: "ask" | "followup" = "ask"
    adapter.reply = async (_text, ctx) => {
      if (stage === "ask") {
        ctx.emit({ type: "text", id: `card-${crypto.randomUUID()}`, text: "请选择：\n1. 合并（推荐）\n2. 放弃" })
      } else {
        ctx.emit({ type: "text", id: `done-${crypto.randomUUID()}`, text: "已处理。" })
      }
    }
    try {
      const own = store.createSession({ title: "Watch card", agent: "claude", cwd }).id
      const start = await rpc(watchKey, {
        method: "message.send",
        params: { sessionId: own, text: "start", clientMessageId: crypto.randomUUID() },
      })
      expect(start.status).toBe(200)
      for (let i = 0; i < 60; i++) {
        const res = await rpc(watchKey, { method: "watch.session", params: { sessionId: own } })
        const body = await res.json() as { result?: { state: string; replyCard?: { id: string; items: Array<{ id: string; options: Array<{ id: string; label: string }> }> } } }
        if (body.result?.state === "done" && body.result.replyCard) break
        await Bun.sleep(20)
      }
      const viewRes = await rpc(watchKey, { method: "watch.session", params: { sessionId: own } })
      const viewBody = await viewRes.json() as { result: { state: string; replyCard: { id: string; origin: string; kind: string; items: Array<{ id: string; options: Array<{ id: string; label: string }> }> } } }
      expect(viewBody.result.state).toBe("done")
      expect(viewBody.result.replyCard.origin).toBe("inferred")
      expect(viewBody.result.replyCard.kind).toBe("choice")
      const card = viewBody.result.replyCard
      const item = card.items[0]!
      const option = item.options[0]!

      stage = "followup"
      const pickViaProxy = await phoneCall(phoneKey, "message.send", {
        sessionId: own,
        text: option.label,
        clientMessageId: crypto.randomUUID(),
        replyCardAnswer: { cardId: card.id, itemId: item.id, optionId: option.id },
        onBehalfOf: watchId,
      })
      expect(pickViaProxy.error).toBeUndefined()

      const staleDirect = await rpc(watchKey, {
        method: "message.send",
        params: {
          sessionId: own,
          text: item.options[1]!.label,
          clientMessageId: crypto.randomUUID(),
          replyCardAnswer: { cardId: card.id, itemId: item.id, optionId: item.options[1]!.id },
        },
      })
      expect(staleDirect.status).toBe(409)
      expect(await staleDirect.json()).toMatchObject({ error: { code: "conflict" } })
    } finally {
      adapter.reply = originalReply
    }
  })
  test("the account-member link also lets a phone carry the call", async () => {
    const mine = pairDevice(store, "Account phone", Date.now(), "member-a")
    const wrist = pairDevice(store, "Account watch", Date.now(), "member-b", "watch")
    const { sessionId: own, permissionId } = await pending()
    expect((await phoneCall(mine.sessionKey, "permission.respond", { id: permissionId, optionId: "allow_once", onBehalfOf: wrist.deviceId })).error).toBeUndefined()
    expect(answered(own, permissionId)).toEqual({ deviceId: wrist.deviceId, kind: "watch", via: mine.deviceId })
  })

  test("a Mac key cannot carry a call", async () => {
    const mac = pairDevice(store, "Mac", Date.now(), null, "mac")
    expect((await phoneCall(mac.sessionKey, "watch.home", { onBehalfOf: watchId })).error?.code).toBe("forbidden")
  })

  test("file, attachment and turn.preview frames with onBehalfOf are forbidden", async () => {
    for (const method of ["file.list", "attachment.fetch", "turn.preview"]) {
      expect((await phoneCall(phoneKey, method, { onBehalfOf: watchId })).error?.code).toBe("forbidden")
    }
  })

  test("a carried call advances the watch's last seen time", async () => {
    const fresh = inviteWatch(store, store.deviceById(phoneId)!, "Seen")
    expect(store.deviceById(fresh.deviceId)?.last_seen_at ?? null).toBeNull()
    expect((await phoneCall(phoneKey, "watch.home", { onBehalfOf: fresh.deviceId })).error).toBeUndefined()
    expect(store.deviceById(fresh.deviceId)?.last_seen_at).toBeGreaterThan(0)
  })

  test("a blocking question records who answered it", async () => {
    const answeredQuestion = async (carried: boolean) => {
      const own = store.createSession({ title: "q", agent: "claude", cwd }).id
      expect((await rpc(watchKey, { method: "message.send", params: { sessionId: own, text: "ask: which?", clientMessageId: crypto.randomUUID() } })).status).toBe(200)
      let id = ""
      for (let i = 0; i < 100 && !id; i++) {
        id = store.listMessages(own).find((row) => row.kind === "question")?.id ?? ""
        if (!id) await Bun.sleep(20)
      }
      expect(id).not.toBe("")
      const selections = { "1": { optionIds: ["1"] } }
      if (carried) expect((await phoneCall(phoneKey, "question.respond", { id, selections, onBehalfOf: watchId })).error).toBeUndefined()
      else expect((await rpc(watchKey, { method: "question.respond", params: { id, selections } })).status).toBe(200)
      const persisted = store.getMessage(id)!
      const retry = { id, sessionId: own, selections }
      expect((await rpc(watchKey, { method: "question.respond", params: retry })).status).toBe(200)
      expect((await phoneCall(phoneKey, "question.respond", { ...retry, onBehalfOf: watchId })).error).toBeUndefined()
      expect((await rpc(watchKey, { method: "question.respond", params: { ...retry, selections: { "1": { optionIds: ["2"] } } } })).status).toBe(409)
      expect((await rpc(watchKey, { method: "question.respond", params: { ...retry, sessionId: "other" } })).status).toBe(404)
      expect(store.getMessage(id)).toEqual(persisted)
      return parseQuestion(persisted.payload)
    }
    expect((await answeredQuestion(false))?.answeredBy).toEqual({ deviceId: watchId, kind: "watch" })
    expect((await answeredQuestion(true))?.answeredBy).toEqual({ deviceId: watchId, kind: "watch", via: phoneId })
  })

  test("question.respond accepts answerSpecVersion + specSelections on watch RPC and rejects mixed params", async () => {
    expect(sanitizeWatchParams("question.respond", {
      id: "i",
      sessionId: "s",
      answerSpecVersion: 1,
      specSelections: { "field-0": { optionIds: ["option-0"] } },
      junk: 1,
    })).toEqual({
      id: "i",
      sessionId: "s",
      answerSpecVersion: 1,
      specSelections: { "field-0": { optionIds: ["option-0"] } },
    })

    for (const bad of [
      { id: "i", selections: {}, answerSpecVersion: 1, specSelections: {} },
      { id: "i", selections: {}, specSelections: {} },
      { id: "i", selections: {}, answerSpecVersion: 1 },
      { id: "i", answerSpecVersion: 0, specSelections: {} },
      { id: "i", answerSpecVersion: -1, specSelections: {} },
      { id: "i", answerSpecVersion: 1.5, specSelections: {} },
      { id: "i", answerSpecVersion: "1", specSelections: {} },
      { id: "i", answerSpecVersion: Number.NaN, specSelections: {} },
      { id: "i", answerSpecVersion: 1, specSelections: [] },
      { id: "i", answerSpecVersion: 1, specSelections: null },
      { id: "i", answerSpecVersion: 1 },
      { id: "i", specSelections: {} },
    ]) {
      expect(() => sanitizeWatchParams("question.respond", bad)).toThrow(expect.objectContaining({ code: "invalid" }))
    }

    const received: unknown[] = []
    const originalReply = adapter.reply
    let askMode: "pure" | "complex" = "pure"
    adapter.reply = async (_text, ctx) => {
      const form = askMode === "pure"
        ? formQuestions("", {
            type: "object",
            properties: {
              color: { type: "string", oneOf: [{ const: "red", title: "Same" }, { const: "blue", title: "Same" }] },
            },
            required: ["color"],
          })!
        : formQuestions("Fill carefully", {
            type: "object",
            properties: { note: { type: "string" } },
          })!
      received.push(await elicitForm(form, ctx.askQuestion, ctx.signal))
    }
    try {
      const askOne = async () => {
        const own = store.createSession({ title: "spec", agent: "claude", cwd }).id
        expect((await rpc(watchKey, { method: "message.send", params: { sessionId: own, text: "go", clientMessageId: crypto.randomUUID() } })).status).toBe(200)
        let id = ""
        for (let i = 0; i < 100 && !id; i++) {
          id = store.listMessages(own).find((row) => row.kind === "question")?.id ?? ""
          if (!id) await Bun.sleep(20)
        }
        expect(id).not.toBe("")
        return { own, id }
      }

      const first = await askOne()
      const view1Res = await rpc(watchKey, { method: "watch.session", params: { sessionId: first.own } })
      expect(view1Res.status).toBe(200)
      const view1 = (await view1Res.json()) as { result: { question: { phoneOnly?: boolean; answerSpec?: { items: Array<{ id: string; options: Array<{ id: string }> }> } } } }
      expect(view1.result.question.phoneOnly).toBeUndefined()
      const field = view1.result.question.answerSpec!.items[0]!
      const specSelections = { [field.id]: { optionIds: [field.options[1]!.id] } }

      const mixed = await rpc(watchKey, { method: "question.respond", params: { id: first.id, selections: {}, answerSpecVersion: 1, specSelections } })
      expect(mixed.status).toBe(400)
      expect(await mixed.json()).toMatchObject({ error: { code: "invalid" } })

      const badVer = await rpc(watchKey, { method: "question.respond", params: { id: first.id, answerSpecVersion: 0, specSelections } })
      expect(badVer.status).toBe(400)
      expect(await badVer.json()).toMatchObject({ error: { code: "invalid" } })

      const direct = await rpc(watchKey, { method: "question.respond", params: { id: first.id, sessionId: first.own, answerSpecVersion: 1, specSelections } })
      expect(direct.status).toBe(200)
      await Bun.sleep(30)
      expect(received[0]).toEqual({ action: "accept", content: { color: "blue" } })
      expect(parseQuestion(store.getMessage(first.id)!.payload)).toMatchObject({
        status: "answered",
        specSelections,
        answeredBy: { deviceId: watchId, kind: "watch" },
      })

      const second = await askOne()
      const carriedMixed = await phoneCall(phoneKey, "question.respond", {
        id: second.id,
        selections: {},
        answerSpecVersion: 1,
        specSelections,
        onBehalfOf: watchId,
      })
      expect(carriedMixed.error?.code).toBe("invalid")

      const carried = await phoneCall(phoneKey, "question.respond", {
        id: second.id,
        sessionId: second.own,
        answerSpecVersion: 1,
        specSelections,
        onBehalfOf: watchId,
      })
      expect(carried.error).toBeUndefined()
      await Bun.sleep(30)
      expect(received[1]).toEqual({ action: "accept", content: { color: "blue" } })
      const receipt = await rpc(watchKey, { method: "watch.session", params: { sessionId: second.own, receiptId: second.id } })
      expect(await receipt.json()).toMatchObject({ result: { question: {
        id: second.id, status: "answered", answeredBy: { kind: "watch", deviceId: watchId, via: phoneId },
      } } })
      const replayForm = (optionId: string) => rpc(watchKey, {
        method: "question.respond", params: { id: second.id, answerSpecVersion: 1, specSelections: { [field.id]: { optionIds: [optionId] } } },
      })
      expect((await replayForm(field.options[1]!.id)).status).toBe(200)
      expect((await replayForm(field.options[0]!.id)).status).toBe(409)
      expect(received).toHaveLength(2)
      expect(parseQuestion(store.getMessage(second.id)!.payload)).toMatchObject({
        status: "answered",
        specSelections,
        answeredBy: { deviceId: watchId, kind: "watch", via: phoneId },
      })

      askMode = "complex"
      const third = await askOne()
      const view3Res = await rpc(watchKey, { method: "watch.session", params: { sessionId: third.own } })
      expect(view3Res.status).toBe(200)
      const view3 = (await view3Res.json()) as { result: { question: { phoneOnly?: boolean } } }
      expect(view3.result.question.phoneOnly).toBe(true)
      const cancel = await rpc(watchKey, { method: "question.respond", params: { id: third.id, answerSpecVersion: 1, specSelections: {} } })
      expect(cancel.status).toBe(200)
    } finally {
      adapter.reply = originalReply
    }
  })

})

describe("a phone's watches go with it", () => {
  const watchHome = (key: string) => rpc(key, { method: "watch.home", params: {} })
  async function revokeOverSocket(actorKey: string, id: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: auth(actorKey) } as never)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("ws error")))
    })
    const done = new Promise<void>((resolve) => ws.addEventListener("message", (event) => (JSON.parse(String(event.data)).id === "cv" ? resolve() : undefined)))
    ws.send(JSON.stringify(invokeFrame("cv", "device.revoke", { id })))
    await done
    ws.close()
  }

  test("revoking phone A removes its watches (401, row gone, parked poll answered); B's and account watches stay", async () => {
    const a = pairDevice(store, "Phone A")
    const b = pairDevice(store, "Phone B")
    const mac = pairDevice(store, "Mac", Date.now() - 25 * 3_600_000, null, "mac")
    const wa = inviteWatch(store, store.deviceById(a.deviceId)!, "A watch")
    const wb = inviteWatch(store, store.deviceById(b.deviceId)!, "B watch")
    const account = pairDevice(store, "Account watch", Date.now(), "member-cascade", "watch")
    expect((await watchHome(wa.sessionKey)).status).toBe(200)
    // Earlier tests leave fake-agent turns running; wait until the version stops moving.
    for (let quiet = 0; quiet < 10; ) {
      const before = store.sessionVersion()
      await Bun.sleep(30)
      quiet = store.sessionVersion() === before ? quiet + 1 : 0
    }
    const since = store.sessionVersion()
    const parked = fetch(`${origin}/v1/watch/changes?since=${since}&wait=25`, { headers: auth(wa.sessionKey) })
    await Bun.sleep(100)
    await revokeOverSocket(mac.sessionKey, a.deviceId)
    const response = await parked
    expect(response.status).toBe(401)
    expect(store.deviceById(wa.deviceId)).toBeNull()
    expect(store.deviceById(a.deviceId)).toBeNull()
    expect((await watchHome(wa.sessionKey)).status).toBe(401)
    expect((await watchHome(wb.sessionKey)).status).toBe(200)
    expect((await watchHome(account.sessionKey)).status).toBe(200)
  })

  test("re-pairing that replaces a phone row re-parents the watches it invited until the new phone is revoked", async () => {
    const old = pairDevice(store, "Old phone", Date.now(), "member-repair")
    const wrist = inviteWatch(store, store.deviceById(old.deviceId)!, "Old wrist")
    const { deviceId: nextId, replaced } = pairDevice(store, "New phone", Date.now(), "member-repair")
    expect(replaced.map((d) => d.id)).toEqual([old.deviceId])
    expect(store.deviceById(wrist.deviceId)?.invited_by).toBe(nextId)
    expect((await watchHome(wrist.sessionKey)).status).toBe(200)
    const revoked = store.deleteDevice(nextId)
    expect(revoked?.cascaded.map((d) => d.id)).toEqual([wrist.deviceId])
    expect(store.deviceById(wrist.deviceId)).toBeNull()
  })
})

describe("unused invited watches expire", () => {
  const TTL = 24 * 60 * 60_000
  let cwd3: string
  let store3: Store
  let started3: ReturnType<typeof startServer>
  let phone3: { deviceId: string; sessionKey: string }

  beforeAll(() => {
    cwd3 = realpathSync(mkdtempSync(join(tmpdir(), "rudder-watch-expiry-")))
    store3 = new Store(":memory:")
    started3 = startServer({ store: store3, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), workspaceRoot: cwd3, watchSweepMs: 25 })
    phone3 = pairDevice(store3, "Phone")
  })
  afterAll(() => {
    started3.server.stop(true)
    rmSync(cwd3, { recursive: true, force: true })
  })

  const invite = (name: string, ageMs: number) => inviteWatch(store3, store3.deviceById(phone3.deviceId)!, name, Date.now() - ageMs)
  const home = (key: string) =>
    fetch(`http://127.0.0.1:${started3.server.port}/v1/watch/rpc`, { method: "POST", headers: auth(key), body: JSON.stringify({ method: "watch.home", params: {} }) })

  test("old and never seen: removed and its key gets 401; used, young and carried-only rows stay", async () => {
    const stale = invite("stale", TTL + 60_000)
    const used = invite("used", TTL + 60_000)
    store3.touchDevice(used.sessionKey, Date.now())
    const young = invite("young", TTL - 60_000)
    const carried = invite("carried", TTL + 60_000)
    // A watch used only through its phone: the carried call touches its row.
    const ws = new WebSocket(`ws://127.0.0.1:${started3.server.port}/v1/ws`, { headers: auth(phone3.sessionKey) } as never)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("ws error")))
    })
    const answered = new Promise<void>((resolve) => ws.addEventListener("message", (event) => (JSON.parse(String(event.data)).id === "ob3" ? resolve() : undefined)))
    ws.send(JSON.stringify(invokeFrame("ob3", "watch.home", { onBehalfOf: carried.deviceId })))
    await answered
    ws.close()
    // stale is swept before the first of these: race the sweeper (25 ms) deliberately.
    for (let i = 0; i < 100 && store3.deviceById(stale.deviceId); i++) await Bun.sleep(20)
    expect(store3.deviceById(stale.deviceId)).toBeNull()
    expect((await home(stale.sessionKey)).status).toBe(401)
    for (const keep of [used, young, carried]) {
      expect(store3.deviceById(keep.deviceId)).not.toBeNull()
      expect((await home(keep.sessionKey)).status).toBe(200)
    }
  })
})

describe("watch home seeded sample session", () => {
  test("omits untouched seeded sample session until a real message is appended", async () => {
    const sampleCwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-watch-sample-")))
    const sampleStore = new Store(":memory:")
    sampleStore.seedIfEmpty()
    const sampleServer = startServer({ store: sampleStore, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), workspaceRoot: sampleCwd })
    try {
      const phone = pairDevice(sampleStore, "Phone")
      const watch = inviteWatch(sampleStore, sampleStore.deviceById(phone.deviceId)!, "Watch")
      const callHome = async () => {
        const res = await fetch(`http://127.0.0.1:${sampleServer.server.port}/v1/watch/rpc`, {
          method: "POST",
          headers: auth(watch.sessionKey),
          body: JSON.stringify({ method: "watch.home", params: {} }),
        })
        expect(res.status).toBe(200)
        return (await res.json()) as { result: { items: Array<{ sessionId: string }> } }
      }
      expect((await callHome()).result.items).toEqual([])
      const sendRes = await fetch(`http://127.0.0.1:${sampleServer.server.port}/v1/watch/rpc`, {
        method: "POST",
        headers: auth(watch.sessionKey),
        body: JSON.stringify({
          method: "message.send",
          params: { sessionId: "11111111-1111-4111-8111-111111111111", text: "hi", clientMessageId: crypto.randomUUID() },
        }),
      })
      expect(sendRes.status).toBe(200)
      expect((await callHome()).result.items.map((item) => item.sessionId)).toEqual(["11111111-1111-4111-8111-111111111111"])
    } finally {
      sampleServer.server.stop(true)
      rmSync(sampleCwd, { recursive: true, force: true })
    }
  })
})
