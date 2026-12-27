import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { createFakeAdapter } from "../adapter/fake"
import { pairDevice } from "../pair"
import { startServer } from "../server"
import { Store } from "../store"
import { WORKSPACE_ROOT } from "../workspace"
import { UpdateControl, type ControlCoordinator } from "./control"
import type { UpdateStatus } from "./types"

let root: string
let started: ReturnType<typeof startServer>
let wsUrl: string
let httpUrl: string
let phoneKey: string
let macKey: string
let watchKey: string
const applied: unknown[][] = []
let clock = 1_000_000
const status = { phase: "available", target: "1.2.0", current: "1.0.0" } as unknown as UpdateStatus

beforeAll(() => {
  root = mkdtempSync(join(WORKSPACE_ROOT, "rudder-update-control-"))
  mkdirSync(join(root, "ws"), { recursive: true })
  const store = new Store(":memory:")
  phoneKey = pairDevice(store, "phone").sessionKey
  macKey = pairDevice(store, "mac", undefined, null, "mac").sessionKey
  watchKey = pairDevice(store, "watch", undefined, null, "watch").sessionKey
  started = startServer({
    store,
    host: "127.0.0.1",
    port: 0,
    tls: null,
    adapter: createFakeAdapter(),
    workspaceRoot: join(root, "ws"),
    localSocket: null,
    push: null,
    relay: null,
    processWatchdog: { enabled: false },
  })
  const coordinator = {
    status: () => status,
    checkNow: async () => status,
    applyNow: async (...args: unknown[]) => (applied.push(args), { accepted: true as const }),
    setAuto: async () => status,
    cancelManual: async () => status,
  } as ControlCoordinator
  started.setUpdateControl(new UpdateControl({ coordinator, log: { record() {} }, now: () => clock }))
  wsUrl = `ws://127.0.0.1:${started.server.port}/v1/ws`
  httpUrl = `http://127.0.0.1:${started.server.port}/v1/update`
})

afterAll(async () => {
  await started?.service.shutdown()
  started?.server.stop(true)
  rmSync(root, { recursive: true, force: true })
})

type Msg = Record<string, unknown>
async function open(key: string) {
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${key}` } })
  const inbox: Msg[] = []
  const waiters: (() => void)[] = []
  ws.addEventListener("message", (event) => {
    inbox.push(JSON.parse(String(event.data)) as Msg)
    for (const w of waiters.splice(0)) w()
  })
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true })
    ws.addEventListener("error", () => reject(new Error("ws error")), { once: true })
  })
  const next = async (match: (m: Msg) => boolean): Promise<Msg> => {
    const deadline = Date.now() + 3000
    for (;;) {
      const hit = inbox.find(match)
      if (hit) return hit
      if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(inbox)}`)
      await new Promise<void>((resolve) => {
        waiters.push(resolve)
        setTimeout(resolve, 50)
      })
    }
  }
  return { ws, next, inbox, send: (frame: object) => ws.send(JSON.stringify(frame)) }
}

test("accepts update.status with v=2 before hello on /v1/ws", async () => {
  const c = await open(phoneKey)
  try {
    for (const v of [2, 0, 99]) {
      c.send({ v, id: `s${v}`, type: "invoke", method: "update.status" })
      const reply = await c.next((m) => m.id === `s${v}`)
      expect(reply.type).toBe("result")
      expect(reply.v).toBe(v)
      expect((reply.result as UpdateStatus).phase).toBe("available")
    }
  } finally {
    c.ws.close()
  }
})

test("other methods with v=2 answer unsupported_protocol preserving id", async () => {
  const c = await open(phoneKey)
  try {
    c.send({ v: 2, id: "x", type: "invoke", method: "session.list" })
    const reply = await c.next((m) => m.type === "error")
    expect(reply.id).toBe("x")
    expect(reply.error).toMatchObject({ code: "unsupported_protocol", version: 2, protocol: 1, protocolMin: 1 })
    c.send({ v: 2, id: "y", type: "invoke", method: "update.install" })
    const reply2 = await c.next((m) => m.type === "error" && m.id === "y")
    expect(reply2.error).toMatchObject({ code: "unsupported_protocol", version: 2, protocol: 1, protocolMin: 1 })
  } finally {
    c.ws.close()
  }
})

test("update.apply over WS ignores params and update.setAuto validates", async () => {
  const c = await open(phoneKey)
  try {
    c.send({ v: 1, id: "a", type: "invoke", method: "update.apply", params: { version: "9.9.9" } })
    expect((await c.next((m) => m.id === "a")).result).toEqual({ accepted: true })
    expect(applied.at(-1)).toEqual([])
    c.send({ v: 1, id: "b", type: "invoke", method: "update.setAuto", params: {} })
    expect(((await c.next((m) => m.id === "b")).error as { code: string }).code).toBe("invalid")
    c.send({ v: 1, id: "c", type: "invoke", method: "update.apply" })
    expect(((await c.next((m) => m.id === "c")).error as { code: string }).code).toBe("rate_limited")
  } finally {
    c.ws.close()
  }
})

test("GET /v1/update without a device key is 401; with one returns status", async () => {
  expect((await fetch(httpUrl)).status).toBe(401)
  expect((await fetch(httpUrl, { headers: { authorization: "Bearer nope" } })).status).toBe(401)
  const ok = await fetch(httpUrl, { headers: { authorization: `Bearer ${phoneKey}` } })
  expect(ok.status).toBe(200)
  expect(((await ok.json()) as UpdateStatus).target).toBe("1.2.0")
  expect((await fetch(httpUrl, { headers: { authorization: `Bearer ${watchKey}` } })).status).toBe(403)
})

test("POST /v1/update {action:'apply'} returns accepted, a repeat is 429, junk is 400", async () => {
  clock += 61_000
  const headers = { authorization: `Bearer ${macKey}`, "content-type": "application/json" }
  const first = await fetch(httpUrl, { method: "POST", headers, body: JSON.stringify({ action: "apply", version: "9.9.9" }) })
  expect(first.status).toBe(200)
  expect(await first.json()).toEqual({ accepted: true })
  const again = await fetch(httpUrl, { method: "POST", headers, body: JSON.stringify({ action: "apply" }) })
  expect(again.status).toBe(429)
  expect((await fetch(httpUrl, { method: "POST", headers, body: JSON.stringify({ action: "install" }) })).status).toBe(400)
  expect((await fetch(httpUrl, { method: "POST", headers, body: "not json" })).status).toBe(400)
  expect((await fetch(httpUrl, { method: "POST", headers, body: JSON.stringify({ action: "cancel" }) })).status).toBe(200)
})

test("update.restarting reaches attached sockets, is not replayable, and update.requested goes to the Mac only", async () => {
  const phone = await open(phoneKey)
  const mac = await open(macKey)
  try {
    const before = started.hub.lastEventId
    started.sendUpdateEvent("update.restarting", { target: "1.2.0" })
    for (const c of [phone, mac]) {
      const event = await c.next((m) => m.name === "update.restarting")
      expect(event.type).toBe("event")
      expect(event.payload).toEqual({ target: "1.2.0" })
      expect(event.eventId).toBeUndefined()
    }
    expect(started.hub.lastEventId).toBe(before)
    expect(started.sendUpdateEventToKind("mac", "update.requested", {})).toBe(1)
    await mac.next((m) => m.name === "update.requested")
    await Bun.sleep(50)
    expect(phone.inbox.some((m) => m.name === "update.requested")).toBe(false)
  } finally {
    phone.ws.close()
    mac.ws.close()
  }
})
