import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeAdapter } from "../adapter/fake"
import { inviteWatch, pairDevice } from "../pair"
import { invokeFrame } from "../protocol"
import { startServer } from "../server"
import { Store, parsePermission } from "../store"
import { watchStats } from "./stats"

const MIN = 60_000
const NOW = Date.UTC(2026, 11, 2, 12)
const since = NOW - 7 * 24 * 60 * MIN

function stored(rows: [string, number, number?][]): Store {
  const store = new Store(":memory:")
  for (const [actorKind, waitedMin, ago] of rows) {
    store.recordWaitSettle({ at: NOW - (ago ?? 1) * MIN, kind: "permission", actorKind, waitedMs: waitedMin * MIN })
  }
  return store
}

describe("watchStats", () => {
  test("no rows", () => {
    expect(watchStats(new Store(":memory:"), since, NOW)).toEqual({ handled: 0, savedMs: 0 })
  })

  test("watch waits against a 5-sample non-watch median", () => {
    const store = stored([["phone", 20], ["phone", 20], ["phone", 20], ["phone", 5], ["phone", 90], ["watch", 2], ["watch", 30]])
    expect(watchStats(store, since, NOW)).toEqual({ handled: 2, savedMs: 18 * MIN })
  })

  test("fewer than 5 non-watch samples fall back to 10 minutes", () => {
    const store = stored([["phone", 40], ["phone", 40], ["phone", 40], ["phone", 40], ["watch", 4]])
    expect(watchStats(store, since, NOW)).toEqual({ handled: 1, savedMs: 6 * MIN })
  })

  test("an even sample count averages the two middle waits and rounds the total credit", () => {
    const store = new Store(":memory:")
    for (const waitedMs of [1, 2, 3, 4, 5, 6]) store.recordWaitSettle({ at: NOW, kind: "message", actorKind: "phone", waitedMs })
    store.recordWaitSettle({ at: NOW, kind: "message", actorKind: "watch", waitedMs: 1 })
    expect(watchStats(store, since, NOW)).toEqual({ handled: 1, savedMs: 3 })
  })

  test("the baseline is capped at 60 minutes", () => {
    const store = stored([["phone", 300], ["phone", 300], ["phone", 300], ["phone", 300], ["phone", 300], ["watch", 10]])
    expect(watchStats(store, since, NOW)).toEqual({ handled: 1, savedMs: 50 * MIN })
  })

  test("rows before since are not counted but still feed the baseline", () => {
    const old = 10 * 24 * 60
    const store = stored([["phone", 20, old], ["phone", 20, old], ["phone", 20, old], ["phone", 20, old], ["phone", 20, old], ["watch", 2, old], ["watch", 5]])
    expect(watchStats(store, since, NOW)).toEqual({ handled: 1, savedMs: 15 * MIN })
  })

  test("rows older than 30 days are pruned on write", () => {
    const store = stored([["watch", 1, 31 * 24 * 60]])
    store.recordWaitSettle({ at: NOW, kind: "message", actorKind: "phone", waitedMs: MIN })
    expect(store.waitSettlesSince(0, NOW)).toHaveLength(1)
  })

  test("a slow watch answer credits nothing", () => {
    expect(watchStats(stored([["watch", 45]]), since, NOW)).toEqual({ handled: 1, savedMs: 0 })
  })
})

let cwd: string
let store: Store
let started: ReturnType<typeof startServer>
let origin: string
let phoneKey: string
let phoneId: string
let watchKey: string
let watchId: string

const auth = (key: string) => ({ authorization: `Bearer ${key}` })
const rpc = (key: string, body: unknown) => fetch(`${origin}/v1/watch/rpc`, { method: "POST", headers: auth(key), body: JSON.stringify(body) })

async function phoneCall(key: string, method: string, params: Record<string, unknown>): Promise<{ result?: unknown; error?: { code: string } }> {
  const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: auth(key) } as never)
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve())
    ws.addEventListener("error", () => reject(new Error("ws error")))
  })
  const frame = await new Promise<{ result?: unknown; error?: { code: string } }>((resolve) => {
    ws.addEventListener("message", (event) => {
      const parsed = JSON.parse(String(event.data)) as { id?: string; result?: unknown; error?: { code: string } }
      if (parsed.id === "st") resolve(parsed)
    })
    ws.send(JSON.stringify(invokeFrame("st", method, params)))
  })
  ws.close()
  return frame
}

/** A fresh session whose agent asks for approval after "run ls"; the sender is the phone. */
async function pending(): Promise<{ sessionId: string; permissionId: string }> {
  const sessionId = store.createSession({ title: "st", agent: "claude", cwd }).id
  expect((await phoneCall(phoneKey, "message.send", { sessionId, text: "run ls", clientMessageId: crypto.randomUUID() })).error).toBeUndefined()
  let permissionId = ""
  for (let i = 0; i < 100 && !permissionId; i++) {
    permissionId = store.listMessages(sessionId).find((row) => row.kind === "permission")?.id ?? ""
    if (!permissionId) await Bun.sleep(20)
  }
  expect(permissionId).not.toBe("")
  return { sessionId, permissionId }
}

const rows = () => store.waitSettlesSince(0, Date.now() + MIN)

beforeAll(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-watch-stats-")))
  store = new Store(":memory:")
  started = startServer({ store, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), workspaceRoot: cwd })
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

describe("wait_settles recording", () => {
  test("an approval answered by the watch, by the phone, and for the watch via the phone", async () => {
    const before = rows().length
    const a = await pending()
    expect((await rpc(watchKey, { method: "permission.respond", params: { id: a.permissionId, optionId: "allow_once" } })).status).toBe(200)
    const b = await pending()
    expect((await phoneCall(phoneKey, "permission.respond", { id: b.permissionId, optionId: "allow_once" })).error).toBeUndefined()
    const c = await pending()
    expect((await phoneCall(phoneKey, "permission.respond", { id: c.permissionId, optionId: "allow_once", onBehalfOf: watchId })).error).toBeUndefined()
    const added = rows().slice(before).filter((row) => row.kind === "permission")
    expect(added.map((row) => row.actor_kind)).toEqual(["watch", "phone", "watch"])
    expect(added.every((row) => row.waited_ms >= 0)).toBe(true)
  })

  test("a message into a running turn records nothing; one after the turn ended records a message row", async () => {
    const { sessionId, permissionId } = await pending()
    const before = rows().length
    await rpc(watchKey, { method: "message.send", params: { sessionId, text: "also", clientMessageId: crypto.randomUUID() } })
    expect(rows().length).toBe(before)
    expect((await rpc(watchKey, { method: "permission.respond", params: { id: permissionId, optionId: "allow_once" } })).status).toBe(200)
    for (let i = 0; i < 200 && store.latestVisibleTurn(sessionId)?.phase !== "done"; i++) await Bun.sleep(20)
    // The queued "also" may start a further turn; wait until the session is idle.
    for (let i = 0; i < 200; i++) {
      const phases = store.db.query("SELECT phase FROM session_turns WHERE session_id = ?").all(sessionId) as { phase: string }[]
      if (phases.every((row) => row.phase === "done")) break
      await Bun.sleep(20)
    }
    const mark = rows().length
    const sent = await rpc(watchKey, { method: "message.send", params: { sessionId, text: "thanks", clientMessageId: crypto.randomUUID() } })
    expect(sent.status).toBe(200)
    const added = rows().slice(mark).filter((row) => row.kind === "message")
    expect(added).toHaveLength(1)
    expect(added[0]!.actor_kind).toBe("watch")
  })

  test("a cancelled approval records nothing", async () => {
    const { sessionId } = await pending()
    const before = rows().length
    expect((await phoneCall(phoneKey, "message.steer", { sessionId, action: "cancel" })).error).toBeUndefined()
    await Bun.sleep(200)
    expect(store.listMessages(sessionId).some((row) => row.kind === "permission" && parsePermission(row.payload)?.status === "cancelled")).toBe(true)
    expect(rows().length).toBe(before)
  })
})

describe("watch.stats rpc", () => {
  test("a watch key gets unknown_method; onBehalfOf gets forbidden; the phone gets numbers", async () => {
    const response = await rpc(watchKey, { method: "watch.stats", params: { since: 0 } })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: "unknown_method" } })
    expect((await phoneCall(phoneKey, "watch.stats", { since: 0, onBehalfOf: watchId })).error?.code).toBe("forbidden")
    const own = await phoneCall(phoneKey, "watch.stats", { since: 0 })
    expect(own.result).toMatchObject({ handled: expect.any(Number), savedMs: expect.any(Number) })
    expect((await phoneCall(phoneKey, "watch.stats", { since: "x" })).error?.code).toBe("invalid")
  })
})
