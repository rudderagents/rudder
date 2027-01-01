import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, truncateSync, unlinkSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { generateKeyPairSync } from "node:crypto"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { inflateRawSync } from "node:zlib"
import { describe, expect, setSystemTime, spyOn, test } from "bun:test"
import { ACCOUNT_FILE, ACCOUNT_KEY_FILE, loadComputerKey } from "./account/claim"
import { keyIdFor, newLetterKey, sealLetter } from "./account/letter"
import { createFakeAdapter } from "./adapter/fake"
import { EventHub } from "./event-hub"
import { cpaceIsk, cpaceShare, lanTags, scalarMultVfy } from "./lan-cpace"
import { localRequest } from "./local"
import { mintIntroductionToken, pairDevice } from "./pair"
import { relayPhone, startFakeRelay } from "./relay/fake-relay"
import { Reassembler } from "./relay/frame"
import { identityFrom } from "./relay/identity"
import { eventFrame, invokeFrame, type Frame } from "./protocol"
import { PushNotifier } from "./push"
import { startServer } from "./server"
import * as wsSend from "./ws-send"
import { Store } from "./store"
import { ensureTlsMaterial } from "./tls"
import { openWatchPair, sealWatchPair } from "./watch/relay-envelope"
import { WORKSPACE_ROOT } from "./workspace"

// The link names the platform it was printed on (win32 / darwin only).
const OS = process.platform === "win32" || process.platform === "darwin" ? `&os=${process.platform}` : ""

describe("HTTP pairing and websocket", () => {
  test("health, pair, list sessions over ws", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const started = startServer({ store, host: "127.0.0.1", port: 0 })
    const port = started.server.port
    const origin = `http://127.0.0.1:${port}`

    const health = await (await fetch(`${origin}/health`)).json() as { ok: boolean; features: string[] }
    expect(health.ok).toBe(true)
    expect(health.features).toEqual(["watch"])

    const info = started.pairLink()
    // Plain HTTP (RUDDER_TLS=0 path): the link has no fp, which the app reads as http/ws.
    expect(started.fingerprint).toBeNull()
    expect(info.url).toBe(`rudder://pair?host=127.0.0.1:${port}&exp=${Math.floor(info.expiresAt / 1000)}${OS}&token=${info.token}`)
    // The token is not served over TCP any more (r59 F-02).
    expect((await fetch(`${origin}/v1/pair-info`)).status).toBe(404)
    const paired = await (await fetch(`${origin}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: info.token, name: "test" }),
    })).json() as { sessionKey: string }
    expect(paired.sessionKey.length).toBeGreaterThan(10)

    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
      headers: { authorization: `Bearer ${paired.sessionKey}` },
    })
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("ws error")))
    })

    const listed = await new Promise<Record<string, unknown>>((resolve) => {
      ws.addEventListener("message", (event) => {
        resolve(JSON.parse(String(event.data)) as Record<string, unknown>)
      })
      ws.send(JSON.stringify(invokeFrame("list-1", "session.list", {})))
    })
    expect(listed.type).toBe("result")
    ws.close()
    started.server.stop(true)
  })
})

test.skipIf(process.platform === "win32")("a local drain lease keeps new turns and due jobs out until release", async () => {
  const dir = mkdtempSync(join("/tmp", "rudder-drain-"))
  const socket = join(dir, "ctl.sock")
  const store = new Store(":memory:")
  const running = store.createSession({ agent: "claude" }).id
  const idle = store.createSession({ agent: "claude" }).id
  const startedReply = Promise.withResolvers<void>()
  const finishReply = Promise.withResolvers<void>()
  const started = startServer({
    store, host: "127.0.0.1", port: 0, localSocket: socket,
    adapter: { ...createFakeAdapter(), reply: async () => { startedReply.resolve(); await finishReply.promise } },
  })
  const leaseId = crypto.randomUUID()
  const lease = (action: string, id = leaseId) => localRequest(socket, "POST", `/local/drain/${action}`, { id })
  try {
    const { service } = started
    const send = (sessionId: string, text: string) => service.invoke("message.send", { sessionId, text }, text)
    expect((await send(running, "first")).type).toBe("result")
    await startedReply.promise
    const job = store.insertScheduled({ id: crypto.randomUUID(), session_id: idle, text: "due", fire_at: 1 })

    const prepared = await lease("prepare")
    expect(prepared?.status).toBe(200)
    expect(prepared?.body).toMatchObject({ runningTurns: 1 })
    expect((await lease("prepare", crypto.randomUUID()))?.status).toBe(409)
    expect((await lease("release", crypto.randomUUID()))?.status).toBe(409)
    expect((await send(idle, "stay in outbox")).error?.code).toBe("busy")
    await service.tickScheduled()
    expect(store.listScheduled(idle).find((row) => row.id === job.id)?.status).toBe("pending")
    expect(store.listMessages(idle)).toHaveLength(0)

    const stopping = service.invoke("message.steer", { sessionId: running, action: "cancel" }, "stop")
    finishReply.resolve()
    expect((await stopping).type).toBe("result")
    await service.turnSettled(running)
    expect((await lease("status"))?.body).toMatchObject({ runningTurns: 0 })
    expect((await fetch(`http://127.0.0.1:${started.server.port}/local/drain/prepare`, { method: "POST" })).status).toBe(404)
    expect((await lease("release"))?.status).toBe(200)
    await service.tickScheduled()
    expect(store.listScheduled(idle).find((row) => row.id === job.id)?.status).toBe("sent")
    await service.turnSettled(idle)
  } finally {
    finishReply.resolve()
    started.local?.stop()
    started.server.stop(true)
    await started.service.shutdown()
    rmSync(dir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === "win32")("logout fences an accepted login response still being read", async () => {
  const dir = mkdtempSync(join("/tmp", "rudder-login-race-"))
  const socket = join(dir, "ctl.sock")
  const accountFile = join(dir, ACCOUNT_FILE)
  writeFileSync(accountFile, JSON.stringify({ accountId: "previous" }))
  const store = new Store(":memory:")
  const pollStarted = Promise.withResolvers<void>()
  const acceptOld = Promise.withResolvers<unknown>()
  const leaveStarted = Promise.withResolvers<void>()
  const finishLeave = Promise.withResolvers<Response>()
  let pollSignal: AbortSignal | null | undefined
  const requests: string[] = []
  const fetch = (async (input: string | URL, options?: RequestInit) => {
    const path = new URL(String(input)).pathname
    requests.push(path)
    if (path === "/v1/computer-claims/old-claim") {
      pollSignal = options?.signal
      const response = new Response(null, { status: 200 })
      Object.defineProperty(response, "json", { value: () => {
        pollStarted.resolve()
        return acceptOld.promise
      } })
      return response
    }
    if (path === "/v1/computers/self/leave") {
      leaveStarted.resolve()
      return finishLeave.promise
    }
    if (path === "/v1/computers/self/devices") return Response.json({ accountId: "previous", revision: 1, devices: [] })
    if (path === "/v1/mailbox") return Response.json({ letters: [] })
    const { publicKey } = JSON.parse(String(options?.body)) as { publicKey: string }
    const payload = path === "/v1/computer-claims"
      ? { claimId: "old-claim", computerSecret: "secret", expiresAt: Date.now() + 60_000 }
      : { nonce: "fixture", expiresAt: Date.now() + 60_000 }
    return Response.json({ letter: await sealLetter(await newLetterKey(), publicKey, JSON.stringify(payload)) })
  }) as typeof globalThis.fetch
  const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, adapter: createFakeAdapter(),
    account: { api: "https://fixture.invalid", dataDir: dir, fetch } })
  try {
    await started.accountDevices!.sync()
    await started.introductions!.poll()
    requests.length = 0
    const login = await localRequest(socket, "POST", "/local/login")
    expect(login?.status).toBe(200)
    await pollStarted.promise
    const lastEvent = started.pairLobby.events.latest
    const logout = localRequest(socket, "POST", "/local/logout")
    await leaveStarted.promise
    expect(pollSignal?.aborted).toBe(true)
    acceptOld.resolve({ state: "accepted", accountId: "obsolete" })
    finishLeave.resolve(new Response(null, { status: 204 }))
    expect((await logout)?.body).toEqual({ left: true, revoked: 0 })
    expect(existsSync(accountFile)).toBe(false)
    expect(started.pairLobby.events.latest).toBe(lastEvent)
    expect(requests).toEqual(["/v1/computer-claims", "/v1/computer-claims/old-claim", "/v1/computers/self/challenge", "/v1/computers/self/leave"])
  } finally {
    acceptOld.resolve({ state: "expired" })
    finishLeave.resolve(new Response(null, { status: 204 }))
    started.stopAccountDevices()
    started.local?.stop()
    started.server.stop(true)
    await started.service.shutdown()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("chunked frames on a direct socket", () => {
  test("a phone that sends X-Rudder-Chunks gets a large frame as binary chunks; one that does not gets it whole", async () => {
    const store = new Store(":memory:")
    const started = startServer({ store, host: "127.0.0.1", port: 0 })
    const port = started.server.port as number
    const info = started.pairLink()
    const paired = await (await pair(`http://127.0.0.1:${port}`, info.token, "test")).json() as { sessionKey: string }
    const open = async (headers: Record<string, string>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${paired.sessionKey}`, ...headers } } as never)
      ws.binaryType = "arraybuffer"
      const messages: Array<string | ArrayBuffer> = []
      ws.addEventListener("message", (event) => messages.push(event.data as string | ArrayBuffer))
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve())
        ws.addEventListener("error", () => reject(new Error("ws error")))
      })
      ws.send(JSON.stringify(invokeFrame("l", "session.list", {})))
      while (messages.length === 0) await Bun.sleep(5)
      messages.length = 0
      return { ws, messages }
    }
    const chunked = await open({ "x-rudder-chunks": "1" })
    const plain = await open({})
    started.broadcast(eventFrame("machine.upsert", { name: "m".repeat(150_000) }))
    while (plain.messages.length === 0 || !chunked.messages.some((m) => m instanceof ArrayBuffer && new Uint8Array(m)[0] === 1)) {
      await Bun.sleep(5)
    }
    expect(plain.messages.length).toBe(1)
    expect(typeof plain.messages[0]).toBe("string")
    const chunks = chunked.messages.map((m) => new Uint8Array(m as ArrayBuffer))
    expect(chunks.map((c) => c[0])).toEqual([0, 0, 1])
    const joined = Buffer.concat(chunks.map((c) => c.subarray(1))).toString("utf8")
    expect(joined).toBe(plain.messages[0] as string)
    chunked.ws.close()
    plain.ws.close()
    started.server.stop(true)
  })
})

describe("deflate on a direct socket", () => {
  test("hello negotiates deflate; allowlisted frames go DEFLATE-flagged, hello and other frames stay plain, and a phone that did not ask never sees 0x02", async () => {
    const store = new Store(":memory:")
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
    const port = started.server.port as number
    const info = started.pairLink()
    const paired = await (await pair(`http://127.0.0.1:${port}`, info.token, "test")).json() as { sessionKey: string }
    const open = async (features: string[]) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${paired.sessionKey}`, "x-rudder-chunks": "1" } } as never)
      ws.binaryType = "arraybuffer"
      const messages: Array<string | ArrayBuffer> = []
      ws.addEventListener("message", (event) => messages.push(event.data as string | ArrayBuffer))
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve())
        ws.addEventListener("error", () => reject(new Error("ws error")))
      })
      ws.send(JSON.stringify(invokeFrame("h", "hello", { features, pad: "p".repeat(5000) })))
      while (messages.length === 0) await Bun.sleep(5)
      // The hello result is never compressed, even to a phone that asked for deflate.
      expect(typeof messages[0]).toBe("string")
      const hello = JSON.parse(messages[0] as string) as { result: { features: string[] } }
      messages.length = 0
      return { ws, messages, features: hello.result.features }
    }
    const phone = await open(["deflate"])
    const android = await open([])
    expect(phone.features).toContain("deflate")
    expect(phone.features).not.toContain("watch")
    const asking = await open(["watch", "deflate"])
    expect(asking.features).toEqual(expect.arrayContaining(["watch", "deflate"]))
    asking.ws.close()
    expect(android.features).not.toContain("deflate")
    const rows = Array.from({ length: 300 }, (_, index) => `row ${index} of a long title`).join(" ")
    started.broadcast(eventFrame("session.upsert", { id: "s", title: rows }))
    started.broadcast(eventFrame("machine.upsert", { name: rows }))
    while (phone.messages.length < 2 || android.messages.length < 2) await Bun.sleep(5)
    const deflated = new Uint8Array(phone.messages[0] as ArrayBuffer)
    expect(deflated[0]).toBe(0x03)
    const upsert = JSON.parse(inflateRawSync(deflated.subarray(1)).toString("utf8")) as Frame
    expect(upsert.name).toBe("session.upsert")
    expect(typeof phone.messages[1]).toBe("string")
    expect((JSON.parse(phone.messages[1] as string) as Frame).name).toBe("machine.upsert")
    expect(android.messages.every((message) => typeof message === "string")).toBe(true)
    phone.ws.close()
    android.ws.close()
    started.server.stop(true)
  })
})

type Started = ReturnType<typeof startServer>

async function pair(origin: string, token: string, name: string) {
  return fetch(`${origin}/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, name }),
  })
}

// The token reaches the CLI over the local socket only (cli.test.ts); here the test reads it in-process.
async function pairInfo(source: Started) {
  return source.pairLink()
}

type Client = {
  ws: WebSocket
  closed: Promise<{ code: number }>
  call(method: string, params?: unknown): Promise<Record<string, unknown>>
}

async function connect(port: number, sessionKey: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${sessionKey}` } } as never)
  const closed = new Promise<{ code: number }>((resolve) => ws.addEventListener("close", (event) => resolve({ code: event.code })))
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve())
    ws.addEventListener("error", () => reject(new Error("ws error")))
  })
  const waiting = new Map<string, (frame: Record<string, unknown>) => void>()
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>
    waiting.get(String(frame.id))?.(frame)
  })
  return {
    ws,
    closed,
    call(method, params) {
      const id = crypto.randomUUID()
      return new Promise((resolve) => {
        waiting.set(id, resolve)
        ws.send(JSON.stringify(invokeFrame(id, method, params)))
      })
    },
  }
}

test("directorySyncRequiresNegotiation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "directory-rpc-"))
  const store = new Store(join(dir, "db"))
  store.createSession({ title: "中文目录", agent: "codex" })
  const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
  const port = started.server.port!
  const response = await pair(`http://127.0.0.1:${port}`, started.pairLink().token, "phone")
  const { sessionKey } = await response.json() as { sessionKey: string }
  const client = await connect(port, sessionKey)
  try {
    const before = await client.call("session.list")
    expect((await client.call("session.directorySync")).error).toMatchObject({ code: "unknown_method" })
    const hello = await client.call("hello", { features: ["directorySync"] })
    expect(hello.result).toMatchObject({ features: expect.arrayContaining(["effectiveSettings", "directorySync"]) })
    for (const invalid of [null, [], 1, { base: null }, { cursor: "x", extra: true }]) {
      expect((await client.call("session.directorySync", invalid)).error).toMatchObject({ code: "invalid" })
    }
    const first = await client.call("session.directorySync")
    expect(first.result).toMatchObject({ records: [{ kind: "upsert", session: (before.result as { sessions: unknown[] }).sessions[0] }] })
    expect((await client.call("session.list")).result).toEqual(before.result)
    await client.call("hello", { features: [] })
    expect((await client.call("session.directorySync")).error).toMatchObject({ code: "unknown_method" })
  } finally {
    client.ws.close()
    await client.closed
    started.hub.close()
    started.server.stop(true)
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("hello accepts the turn activity features only for clients that ask for them", async () => {
  const store = new Store(":memory:")
  const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
  const port = started.server.port!
  const paired = await pair(`http://127.0.0.1:${port}`, started.pairLink().token, "phone")
  const { sessionKey } = await paired.json() as { sessionKey: string }
  const client = await connect(port, sessionKey)
  try {
    const base = ["compaction", "contextWindow", "lastTurn", "turnChanges", "modelDraft", "effectiveSettings", "localPreview", "gitActions", "guideTour"]
    const asked = await client.call("hello", { features: ["turn.activity.v1", "turn.continue.v1"] })
    expect((asked.result as Record<string, unknown>).features).toEqual([...base, "turn.activity.v1", "turn.continue.v1"])
    const older = await client.call("hello", { features: ["delta"] })
    expect((older.result as Record<string, unknown>).features).toEqual([...base, "delta"])
  } finally {
    client.ws.close()
    await client.closed
    started.hub.close()
    started.server.stop(true)
    await started.service.shutdown()
    store.db.close()
  }
})

test("hello includes directoryEpoch when directorySync is enabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hello-directory-epoch-"))
  const diskStore = new Store(join(dir, "db"))
  const diskStarted = startServer({ store: diskStore, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
  const diskPort = diskStarted.server.port!
  const diskPair = await pair(`http://127.0.0.1:${diskPort}`, diskStarted.pairLink().token, "phone")
  const { sessionKey: diskKey } = await diskPair.json() as { sessionKey: string }
  const diskClient = await connect(diskPort, diskKey)

  const memStore = new Store(":memory:")
  const memStarted = startServer({ store: memStore, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
  const memPort = memStarted.server.port!
  const memPair = await pair(`http://127.0.0.1:${memPort}`, memStarted.pairLink().token, "phone")
  const { sessionKey: memKey } = await memPair.json() as { sessionKey: string }
  const memClient = await connect(memPort, memKey)

  try {
    const diskHello = await diskClient.call("hello", { features: ["directorySync", "directoryDeltaRebase"] })
    const diskResult = diskHello.result as Record<string, unknown>
    expect(typeof diskResult.directoryEpoch).toBe("string")
    expect((diskResult.directoryEpoch as string).length).toBeGreaterThan(0)
    expect(diskResult.directoryEpoch).toBe(diskStore.directoryEpoch())
    expect(diskResult.projectionEpoch).toBe(diskStarted.service.projectionEpoch)
    expect(diskResult.features).toContain("directoryDeltaRebase")

    const memHello = await memClient.call("hello", { features: ["directorySync", "directoryDeltaRebase"] })
    const memResult = memHello.result as Record<string, unknown>
    expect(memResult.directoryEpoch).toBeUndefined()
    expect("directoryEpoch" in memResult).toBe(false)
    expect(memResult.projectionEpoch).toBeUndefined()
    expect(memResult.features).toEqual(["compaction", "contextWindow", "lastTurn", "turnChanges", "modelDraft", "effectiveSettings", "localPreview", "gitActions", "guideTour"])
  } finally {
    diskClient.ws.close()
    memClient.ws.close()
    await Promise.all([diskClient.closed, memClient.closed])
    diskStarted.hub.close()
    memStarted.hub.close()
    diskStarted.server.stop(true)
    memStarted.server.stop(true)
    await Promise.all([diskStarted.service.shutdown(), memStarted.service.shutdown()])
    diskStore.db.close()
    memStore.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test.each(["scope", "expiry", "closed"])("directory continuation rechecks %s immediately before delivery", async change => {
  const dir = mkdtempSync(join(tmpdir(), "directory-admission-"))
  const store = new Store(join(dir, "db"))
  for (let i = 0; i < 2; i++) store.createSession({ title: "目".repeat(95_000), agent: "fake" })
  const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
  const port = started.server.port!
  const response = await pair(`http://127.0.0.1:${port}`, started.pairLink().token, "phone")
  const { sessionKey } = await response.json() as { sessionKey: string }
  let client = await connect(port, sessionKey)
  const sync = started.service.directorySync!
  const completed = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const read = sync.next.bind(sync)
  const held = spyOn(sync, "next").mockImplementationOnce(async (...args) => {
    const page = await read(...args)
    completed.resolve()
    await release.promise
    return page
  })
  const published = Date.now()
  try {
    setSystemTime(published)
    await client.call("hello", { features: ["directorySync"] })
    const first = await client.call("session.directorySync")
    const cursor = (first.result as { nextCursor: string }).nextCursor
    expect(cursor).toBeString()
    setSystemTime(published + 200_000)
    const pending = client.call("session.directorySync", { cursor })
    await completed.promise
    if (change === "scope") {
      store.db.query("UPDATE devices SET account_member_id = 'different' WHERE session_key = ?").run(sessionKey)
      store.invalidateDevicesCache()
    } else if (change === "expiry") {
      setSystemTime(published + 301_000)
    } else {
      const observed = Promise.withResolvers<void>()
      const detach = started.hub.detach.bind(started.hub)
      const observedDetach = spyOn(started.hub, "detach").mockImplementationOnce(conn => {
        detach(conn)
        observed.resolve()
      })
      try {
        client.ws.close()
        await Promise.all([client.closed, observed.promise])
      } finally { observedDetach.mockRestore() }
    }
    release.resolve()
    if (change === "closed") {
      client = await connect(port, sessionKey)
      await client.call("hello", { features: ["directorySync"] })
    } else {
      expect((await pending).error).toMatchObject({ code: "directory_snapshot_expired" })
    }
    store.db.query("UPDATE devices SET account_member_id = NULL WHERE session_key = ?").run(sessionKey)
    store.invalidateDevicesCache()
    setSystemTime(published + 301_000)
    expect((await client.call("session.directorySync", { cursor })).error).toMatchObject({ code: "directory_snapshot_expired" })
  } finally {
    release.resolve()
    held.mockRestore()
    setSystemTime()
    client.ws.close()
    await client.closed
    started.hub.close()
    started.server.stop(true)
    await started.service.shutdown()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === "win32")("directory snapshots revalidate terminal symlinks while keeping the captured verdict", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rudder-directory-symlink-")))
  const root = join(dir, "workspace")
  const outside = join(dir, "outside")
  const link = join(root, "target")
  mkdirSync(root)
  mkdirSync(outside)
  symlinkSync(outside, link)
  const store = new Store(join(dir, "db"))
  for (let i = 0; i < 2; i++) store.createSession({ agent: "fake", cwd: link, origin: "terminal", title: "中".repeat(95_000) })
  const started = startServer({ store, workspaceRoot: root, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0,
    handoff: { registryDir: join(dir, "registry"), projectsDir: join(dir, "projects") } })
  const port = started.server.port!
  const response = await pair(`http://127.0.0.1:${port}`, started.pairLink().token, "phone")
  const { sessionKey } = await response.json() as { sessionKey: string }
  const client = await connect(port, sessionKey)
  const originalNow = Date.now.bind(Date)
  let shift = 0
  const clock = spyOn(Date, "now").mockImplementation(() => originalNow() + shift)
  const page = async (cursor?: string) => {
    const frame = await client.call("session.directorySync", cursor ? { cursor } : {})
    expect(frame.type).toBe("result")
    return frame.result as { records: [{ session: { writable: boolean } }]; nextCursor: string }
  }
  const expectNextVerdict = async (value: boolean) => {
    const deadline = performance.now() + 1500
    while ((await page()).records[0].session.writable !== value) {
      if (performance.now() >= deadline) throw new Error(`Expected refreshed writable=${value}`)
      await Bun.sleep(25)
    }
  }
  try {
    await client.call("hello", { features: ["directorySync"] })
    const first = await page()
    expect(first.records[0].session.writable).toBe(true)
    await expectNextVerdict(false)
    expect((await page(first.nextCursor)).records[0].session.writable).toBe(true)
    unlinkSync(link)
    symlinkSync(root, link)
    shift = 31_000
    const stale = await page()
    expect(stale.records[0].session.writable).toBe(false)
    await expectNextVerdict(true)
    expect((await page(stale.nextCursor)).records[0].session.writable).toBe(false)
  } finally {
    clock.mockRestore()
    client.ws.close()
    await client.closed
    started.hub.close()
    started.server.stop(true)
    await started.service.shutdown()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("pairing lifecycle and devices", () => {
  let started: Started
  const boot = (options: Partial<Parameters<typeof startServer>[0]> = {}) => {
    const store = new Store(":memory:")
    started = startServer({ store, host: "127.0.0.1", port: 0, ...options })
    return { store, port: started.server.port as number, origin: `http://127.0.0.1:${started.server.port}` }
  }

  test("a pair link is single use and the daemon announces the next one", async () => {
    let rotated = 0
    const { origin } = boot({
      onPairingRotated: () => {
        rotated += 1
      },
    })
    const info = await pairInfo(started)
    expect(info.expiresAt).toBeGreaterThan(Date.now())
    expect(started.pairLink().url).toBe(info.url)
    expect((await pair(origin, info.token, "one")).status).toBe(200)
    expect(rotated).toBe(1)
    expect((await pair(origin, info.token, "two")).status).toBe(401)
    const next = await pairInfo(started)
    expect(next.token).not.toBe(info.token)
    expect(started.pairLink().url).toBe(next.url)
    expect((await pair(origin, next.token, "two")).status).toBe(200)
    started.server.stop(true)
  })

  test("the link printed without a token has no token in it", () => {
    boot()
    const link = started.pairLink()
    expect(link.url).toContain(`token=${link.token}`)
    expect(link.redacted).not.toContain("token")
    expect(link.redacted).not.toContain(link.token)
    started.server.stop(true)
  })

  test("device.list marks the caller; device.revoke deletes the device and closes its sockets", async () => {
    const { origin, port, store } = boot()
    const a = (await (await pair(origin, (await pairInfo(started)).token, "A")).json()) as { deviceId: string; sessionKey: string }
    const b = (await (await pair(origin, (await pairInfo(started)).token, "B")).json()) as { deviceId: string; sessionKey: string }
    const acct = pairDevice(store, "Acct", Date.now(), "member-origin-1")
    const clientA = await connect(port, a.sessionKey)
    const clientB = await connect(port, b.sessionKey)

    const listed = await clientA.call("device.list")
    const devices = (listed.result as { devices: Array<{ id: string; name: string; createdAt: number; current: boolean; origin: string }> }).devices
    expect(devices.map((device) => [device.name, device.current, device.origin])).toEqual([
      ["A", true, "paired"],
      ["B", false, "paired"],
      ["Acct", false, "account"],
    ])
    expect(Object.keys(devices[0]!).sort()).toEqual(["createdAt", "current", "id", "kind", "lastSeenAt", "name", "origin"])
    expect(devices.find((device) => device.id === acct.deviceId)?.origin).toBe("account")

    const revoked = await clientA.call("device.revoke", { id: b.deviceId })
    expect(revoked.type).toBe("result")
    expect((await clientB.closed).code).toBe(4001)
    expect(store.deviceByKey(b.sessionKey)).toBeNull()
    const retry = await fetch(`${origin}/v1/ws`, { headers: { authorization: `Bearer ${b.sessionKey}`, upgrade: "websocket" } })
    expect(retry.status).toBe(401)

    const missing = await clientA.call("device.revoke", { id: "nope" })
    expect((missing.error as { code: string }).code).toBe("not_found")

    const self = await clientA.call("device.revoke", { id: a.deviceId })
    expect(self.type).toBe("result")
    expect((await clientA.closed).code).toBe(4001)
    started.server.stop(true)
  })

  test("a throw outside the service answers that request and keeps the socket", async () => {
    const { origin, port, store } = boot()
    const a = (await (await pair(origin, (await pairInfo(started)).token, "A")).json()) as { sessionKey: string }
    const client = await connect(port, a.sessionKey)
    const lookup = store.deviceByKey.bind(store)
    let calls = 0
    // The first lookup passes the revoked check; the next one fails like a busy database would.
    store.deviceByKey = (key: string) => {
      calls += 1
      if (calls === 2) throw new Error("SQLITE_BUSY: database is locked")
      return lookup(key)
    }
    const failed = await client.call("session.list")
    expect(failed.type).toBe("error")
    expect((failed.error as { code: string; message: string }).message).toContain("SQLITE_BUSY")
    store.deviceByKey = lookup
    expect((await client.call("session.list")).type).toBe("result")
    client.ws.close()
    started.server.stop(true)
  })

  test("requests for a foreign Host are refused (DNS rebinding)", async () => {
    const { origin, port } = boot()
    const evil = await fetch(`${origin}/v1/pair`, { method: "POST", body: "{}", headers: { host: `evil.example:${port}` } })
    expect(evil.status).toBe(403)
    const health = await fetch(`${origin}/health`, { headers: { host: "rebind.attacker.test" } })
    expect(health.status).toBe(403)
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, "127.0.0.1"]) {
      const ok = await fetch(`${origin}/health`, { headers: { host } })
      expect(ok.status).toBe(200)
    }
    started.server.stop(true)
  })

  test("the advertised host is accepted", async () => {
    const { origin, port } = boot({ advertiseHost: "10.9.8.7" })
    const ok = await fetch(`${origin}/health`, { headers: { host: `10.9.8.7:${port}` } })
    expect(ok.status).toBe(200)
    started.server.stop(true)
  })

  test("a malformed session path answers 401 before pairing and a plain 400 after, never an error page", async () => {
    const { origin } = boot()
    // Off, so an uncaught throw answers the error() handler's bare 500, not Bun's ~50 KB page with source.
    expect(started.server.development).toBe(false)
    const routes: [string, string][] = [
      ["POST", "/v1/sessions/%E0%A4%A/attachments?name=a.png"],
      ["GET", "/v1/sessions/%E0%A4%A/attachments/x"],
      ["GET", "/v1/sessions/s/attachments/%"],
      ["GET", "/v1/sessions/%/turns/t/preview"],
      ["GET", "/v1/sessions/s/turns/%ZZ/preview"],
    ]
    for (const [method, path] of routes) {
      const stranger = await fetch(`${origin}${path}`, { method, ...(method === "POST" ? { body: "x" } : {}) })
      expect(stranger.status).toBe(401)
      expect((await stranger.text()).length).toBeLessThan(100)
    }
    const paired = (await (await pair(origin, (await pairInfo(started)).token, "phone")).json()) as { sessionKey: string }
    for (const [method, path] of routes) {
      const bad = await fetch(`${origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${paired.sessionKey}` },
        ...(method === "POST" ? { body: "x" } : {}),
      })
      expect(bad.status).toBe(400)
      expect((await bad.text()).length).toBeLessThan(100)
    }
    started.server.stop(true)
  })

  test("revoking one device cancels its active upload but leaves another device authorized", async () => {
    const dir = mkdtempSync(join(WORKSPACE_ROOT, "rudder-revoked-att-"))
    const { origin, port, store } = boot()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const upload = started.service.uploadAttachment.bind(started.service)
    const revoked = Promise.withResolvers<void>()
    started.service.uploadAttachment = async (id, name, data, access) => {
      if (name === "paused.txt") {
        access?.signal.addEventListener("abort", () => revoked.resolve(), { once: true })
        entered.resolve()
        await release.promise
      }
      return upload(id, name, data, access)
    }
    try {
      const first = (await (await pair(origin, (await pairInfo(started)).token, "owner")).json()) as { sessionKey: string }
      const second = (await (await pair(origin, (await pairInfo(started)).token, "second")).json()) as { deviceId: string; sessionKey: string }
      const client = await connect(port, first.sessionKey)
      const created = await client.call("session.create", { title: "revocation" })
      const sessionId = (created.result as { session: { id: string } }).session.id
      store.patchSession(sessionId, { cwd: dir })
      const post = (sessionKey: string, name: string) => fetch(`${origin}/v1/sessions/${sessionId}/attachments?name=${name}`, {
        method: "POST", headers: { authorization: `Bearer ${sessionKey}` }, body: "fixture",
      })
      const pending = post(second.sessionKey, "paused.txt")
      await entered.promise
      expect((await client.call("device.revoke", { id: second.deviceId })).result).toEqual({ ok: true })
      await revoked.promise
      release.resolve()
      expect((await pending).status).toBe(401)
      expect((await post(first.sessionKey, "owner.txt")).status).toBe(201)
      const files = readdirSync(join(dir, ".rudder", "attachments", sessionId))
      expect(files).toHaveLength(1)
      expect(files[0]).toEndWith("-owner.txt")
      client.ws.close()
    } finally {
      release.resolve()
      started.server.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("GET returns attachment bytes to a paired device", async () => {
    // Inside the workspace: uploads to a session whose folder is outside it are refused.
    const dir = mkdtempSync(join(WORKSPACE_ROOT, "rudder-att-"))
    const { origin, port, store } = boot()
    try {
      const paired = (await (await pair(origin, (await pairInfo(started)).token, "phone")).json()) as { sessionKey: string }
      const client = await connect(port, paired.sessionKey)
      const created = await client.call("session.create", { title: "img" })
      const sessionId = (created.result as { session: { id: string } }).session.id
      store.patchSession(sessionId, { cwd: dir })
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12P4z8AAAAADAAEABf4C/tzMWecAAAAASUVORK5CYII=",
        "base64",
      )
      const posted = await fetch(`${origin}/v1/sessions/${sessionId}/attachments?name=launch-poster.png`, {
        method: "POST",
        headers: { authorization: `Bearer ${paired.sessionKey}` },
        body: png,
      })
      expect(posted.status).toBe(201)
      const uploaded = (await posted.json()) as { attachment: { id: string } }
      const got = await fetch(`${origin}/v1/sessions/${sessionId}/attachments/${uploaded.attachment.id}`, {
        headers: { authorization: `Bearer ${paired.sessionKey}` },
      })
      expect(got.status).toBe(200)
      expect(got.headers.get("content-type")).toBe("image/png")
      expect(Buffer.from(await got.arrayBuffer())).toEqual(png)
      expect((await fetch(`${origin}/v1/sessions/${sessionId}/attachments/${uploaded.attachment.id}`)).status).toBe(401)
      const missing = await fetch(`${origin}/v1/sessions/${sessionId}/attachments/not-an-id`, {
        headers: { authorization: `Bearer ${paired.sessionKey}` },
      })
      expect(missing.status).toBe(404)
      const other = await client.call("session.create", { title: "other" })
      const otherId = (other.result as { session: { id: string } }).session.id
      const wrong = await fetch(`${origin}/v1/sessions/${otherId}/attachments/${uploaded.attachment.id}`, {
        headers: { authorization: `Bearer ${paired.sessionKey}` },
      })
      expect(wrong.status).toBe(404)
      client.ws.close()
    } finally {
      started.server.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})


describe("message body pages over direct transport", () => {
  test("sendGuarded chunks each bounded page and leaves legacy errors explicit", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const sessionId = store.listSessions()[0]!.id
    const ids = Array.from({ length: 40 }, (_, index) => `direct-body-${index}`)
    for (const id of ids) store.insertMessage({ id, session_id: sessionId, kind: "text", role: "assistant", text: "x".repeat(512 * 1024), created_at: 1 })
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
    let ws: WebSocket | undefined
    try {
      const origin = `http://127.0.0.1:${started.server.port}`
      const paired = await (await pair(origin, started.pairLink().token, "body-test")).json() as { sessionKey: string }
      ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, {
        headers: { authorization: `Bearer ${paired.sessionKey}`, "x-rudder-chunks": "1" },
      })
      ws.binaryType = "arraybuffer"
      const socket = ws
      const pending = new Map<string, (frame: Frame) => void>()
      const reassembler = new Reassembler()
      let chunks = 0
      socket.addEventListener("message", (event) => {
        let raw: string
        if (typeof event.data === "string") raw = event.data
        else {
          chunks += 1
          const frame = reassembler.push(Buffer.from(event.data as ArrayBuffer))
          if (!frame) return
          raw = frame.toString("utf8")
        }
        const frame = JSON.parse(raw) as Frame
        if (frame.id) { pending.get(frame.id)?.(frame); pending.delete(frame.id) }
      })
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve())
        socket.addEventListener("error", () => reject(new Error("body socket failed to open")))
      })
      let serial = 0
      const call = (method: string, params: Record<string, unknown>) => new Promise<Frame>((resolve, reject) => {
        const id = `body-wire-${serial++}`
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} did not answer`)) }, 5000)
        pending.set(id, (frame) => { clearTimeout(timer); resolve(frame) })
        socket.send(JSON.stringify(invokeFrame(id, method, params)))
      })
      const legacy = await call("message.bodies", { sessionId, ids: ids.slice(0, 3) })
      expect((legacy.result as { messages: { id: string }[] }).messages.map((row) => row.id)).toEqual(ids.slice(0, 3))
      const oversized = await call("message.bodies", { sessionId, ids })
      expect(oversized.error?.code).toBe("body_too_large")
      const hello = await call("hello", { features: ["outline", "bodyPages"] })
      expect((hello.result as { features: string[] }).features).toContain("bodyPages")
      const found: string[] = []
      let offset = 0
      let pages = 0
      do {
        const frame = await call("message.bodies", { sessionId, ids, paged: true, offset })
        expect(frame.type).toBe("result")
        expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(4_194_304)
        const page = frame.result as { messages: { id: string }[]; nextOffset?: number }
        found.push(...page.messages.map((row) => row.id))
        pages += 1
        if (page.nextOffset === undefined) break
        expect(page.nextOffset).toBeGreaterThan(offset)
        offset = page.nextOffset
        if (pages > ids.length) throw new Error("direct body cursor did not terminate")
      } while (offset < ids.length)
      expect(found).toEqual(ids)
      expect(chunks).toBeGreaterThan(pages)
      expect(socket.readyState).toBe(WebSocket.OPEN)
    } finally { ws?.close(); started.server.stop(true) }
  })
})

describe("connection reliability hardening", () => {
  test("hello serialization holds subsequent invokes until hello and replay flush finish", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
    let releaseHello!: () => void
    const helloBlocked = new Promise<void>((resolve) => {
      releaseHello = resolve
    })
    let helloFinished = false
    const origInvoke = started.service.invoke.bind(started.service)
    started.service.invoke = async (method, params, id, context) => {
      if (method === "hello") {
        await helloBlocked
        helloFinished = true
      }
      return origInvoke(method, params, id, context)
    }
    let ws: WebSocket | undefined
    try {
      const origin = `http://127.0.0.1:${started.server.port}`
      const paired = await (await fetch(`${origin}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: started.pairLink().token, name: "serial-test" }),
      })).json() as { sessionKey: string }
      ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: { authorization: `Bearer ${paired.sessionKey}` } })
      const got: Frame[] = []
      ws.addEventListener("message", (event) => got.push(JSON.parse(String(event.data)) as Frame))
      await new Promise<void>((resolve, reject) => {
        ws!.addEventListener("open", () => resolve())
        ws!.addEventListener("error", () => reject(new Error("ws error")))
      })
      ws.send(JSON.stringify(invokeFrame("h1", "hello", { features: ["delta"] })))
      await Bun.sleep(15)
      ws.send(JSON.stringify(invokeFrame("s1", "session.list", {})))
      await Bun.sleep(25)
      const modelsStartedDuringHello = got.some((f) => f.id === "s1")
      expect(modelsStartedDuringHello).toBe(false)
      expect(helloFinished).toBe(false)
      releaseHello()
      const deadline = Date.now() + 2000
      while (!(got.some((f) => f.id === "h1") && got.some((f) => f.id === "s1"))) {
        if (Date.now() > deadline) throw new Error("timed out waiting for serialized frames")
        await Bun.sleep(5)
      }
      const order = got.filter((f) => f.type === "result").map((f) => f.id)
      expect(order).toEqual(["h1", "s1"])
    } finally {
      ws?.close()
      started.server.stop(true)
    }
  })

  test("post-hello RPCs do not stall while replay flush is draining", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const drainGate = Promise.withResolvers<void>()
    let flushStarted = false
    let flushFinished = false
    const origResume = EventHub.prototype.resume
    const resumeSpy = spyOn(EventHub.prototype, "resume").mockImplementation(function (this: EventHub, socket, request) {
      const resumed = origResume.call(this, socket, request)
      return {
        result: resumed.result,
        flush: async () => {
          flushStarted = true
          const inner = resumed.flush()
          await drainGate.promise
          if (inner) await inner
          flushFinished = true
        },
      }
    })
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
    let ws: WebSocket | undefined
    try {
      const origin = `http://127.0.0.1:${started.server.port}`
      const paired = await (await fetch(`${origin}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: started.pairLink().token, name: "post-hello-unblocked" }),
      })).json() as { sessionKey: string }
      ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: { authorization: `Bearer ${paired.sessionKey}` } })
      const got: Frame[] = []
      ws.addEventListener("message", (event) => got.push(JSON.parse(String(event.data)) as Frame))
      await new Promise<void>((resolve, reject) => {
        ws!.addEventListener("open", () => resolve())
        ws!.addEventListener("error", () => reject(new Error("ws error")))
      })

      ws.send(JSON.stringify(invokeFrame("h1", "hello", { features: ["delta"] })))
      const helloDeadline = Date.now() + 2000
      while (!got.some((f) => f.id === "h1") || !flushStarted) {
        if (Date.now() > helloDeadline) throw new Error("timed out waiting for hello reply")
        await Bun.sleep(5)
      }
      expect(flushFinished).toBe(false)

      ws.send(JSON.stringify(invokeFrame("s1", "session.list", {})))
      const listDeadline = Date.now() + 500
      while (!got.some((f) => f.id === "s1")) {
        if (Date.now() > listDeadline) throw new Error("post-hello session.list stalled behind replay flush")
        await Bun.sleep(5)
      }
      expect(flushFinished).toBe(false)

      drainGate.resolve()
      const flushDeadline = Date.now() + 2000
      while (!flushFinished) {
        if (Date.now() > flushDeadline) throw new Error("timed out waiting for flush to finish")
        await Bun.sleep(5)
      }
    } finally {
      drainGate.resolve()
      resumeSpy.mockRestore()
      ws?.close()
      started.server.stop(true)
    }
  })

  test("concurrent hello traces correlate successful and failed replies without payloads", async () => {
    const store = new Store(":memory:")
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
    const good = crypto.randomUUID()
    const failed = crypto.randomUUID()
    const refused = crypto.randomUUID()
    const refusedSend = Promise.withResolvers<void>()
    const send = wsSend.sendGuarded
    const guarded = spyOn(wsSend, "sendGuarded").mockImplementation((socket, raw, options) => {
      if (raw.includes(refused)) {
        refusedSend.resolve()
        return false
      }
      return send(socket, raw, options)
    })
    const original = started.service.invoke.bind(started.service)
    started.service.invoke = async (method, params, id, context) => {
      if (method === "hello" && id === failed) throw new Error("unavailable")
      return original(method, params, id, context)
    }
    const output = spyOn(console, "log").mockImplementation(() => {})
    const port = started.server.port
    const sockets: WebSocket[] = []
    try {
      const pair = async () => {
        const { sessionKey } = await (await fetch(`http://127.0.0.1:${port}/v1/pair`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: started.pairLink().token, name: "trace-test" }),
        })).json() as { sessionKey: string }
        return sessionKey
      }
      const reply = (id: string, sessionKey: string) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${sessionKey}` } })
        sockets.push(ws)
        return new Promise<Frame>((resolve, reject) => {
          ws.onerror = () => reject(new Error("hello test socket failed"))
          ws.onmessage = event => {
            const frame = JSON.parse(String(event.data)) as Frame
            if (frame.id === id) resolve(frame)
          }
          ws.onopen = () => ws.send(JSON.stringify(invokeFrame(id, "hello", { privateField: "trace-payload-sentinel" })))
        })
      }
      const first = await pair()
      const second = await pair()
      const third = await pair()
      const [results] = await Promise.all([
        Promise.all([reply(good, first), reply(failed, second)]),
        Promise.race([reply(refused, third), refusedSend.promise]),
      ])
      expect(results.map(frame => frame.type)).toEqual(["result", "error"])
      for (const [id, expected] of [[good, "reply-queued"], [failed, "error-queued"], [refused, "send-failed"]]) {
        const trace = output.mock.calls.map(args => args.join(" ")).filter(line => line.includes(`hello ${id} `))
        expect(trace[0]).toContain("received via=direct")
        expect(trace.at(-1)).toContain(expected)
        expect(trace.join(" ")).not.toContain("trace-payload-sentinel")
      }
    } finally {
      for (const ws of sockets) ws.close()
      guarded.mockRestore()
      output.mockRestore()
      started.server.stop(true)
    }
  })

  test("post-disconnect hello does not log or run resume", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    let releaseHello!: () => void
    const helloGate = new Promise<void>((resolve) => {
      releaseHello = resolve
    })
    const logs: string[] = []
    const origLog = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.join(" "))
    }
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
    const origInvoke = started.service.invoke.bind(started.service)
    started.service.invoke = async (method, params, id, context) => {
      if (method === "hello") await helloGate
      return origInvoke(method, params, id, context)
    }
    try {
      const origin = `http://127.0.0.1:${started.server.port}`
      const paired = await (await fetch(`${origin}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: started.pairLink().token, name: "drop-test" }),
      })).json() as { sessionKey: string }
      const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: { authorization: `Bearer ${paired.sessionKey}` } })
      await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()))
      ws.send(JSON.stringify(invokeFrame("fb86046c-9fd0-4163-852c-e7a749725bdb", "hello", { lastEventId: 1 })))
      await Bun.sleep(15)
      ws.close()
      await Bun.sleep(15)
      releaseHello()
      await Bun.sleep(25)
      expect(logs.some((line) => line.includes("resumed after event"))).toBe(false)
      const trace = logs.filter((line) => line.includes("hello fb86046c-9fd0-4163-852c-e7a749725bdb"))
      expect(trace.some((line) => line.includes("received"))).toBe(true)
      expect(trace.some((line) => line.includes("socket-gone"))).toBe(true)
      expect(trace.some((line) => line.includes("reply-queued"))).toBe(false)
    } finally {
      console.log = origLog
      started.server.stop(true)
    }
  })

  test("direct WebSocket inbound-idle sweeper closes silent sockets", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    let clock = 1000
    const started = startServer({ store, host: "127.0.0.1", port: 0, directInboundIdleMs: 80, now: () => clock })
    try {
      const origin = `http://127.0.0.1:${started.server.port}`
      const paired = await (await fetch(`${origin}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: started.pairLink().token, name: "idle-test" }),
      })).json() as { sessionKey: string }
      const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: { authorization: `Bearer ${paired.sessionKey}` } })
      const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)))
      await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()))
      clock += 100
      expect(await closed).toBe(4000)
    } finally {
      started.server.stop(true)
    }
  })

  test("client keepalive pings count as inbound for the idle sweeper", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    let clock = 1000
    const started = startServer({ store, host: "127.0.0.1", port: 0, directInboundIdleMs: 80, now: () => clock })
    try {
      const origin = `http://127.0.0.1:${started.server.port}`
      const paired = await (await fetch(`${origin}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: started.pairLink().token, name: "ping-test" }),
      })).json() as { sessionKey: string }
      const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: { authorization: `Bearer ${paired.sessionKey}` } })
      let closedCode: number | undefined
      ws.addEventListener("close", (event) => { closedCode = event.code })
      await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()))
      // Apple clients keep an idle link alive with WebSocket pings only (no app frames).
      for (let round = 0; round < 3; round++) {
        clock += 60
        ;(ws as unknown as { ping(): void }).ping()
        await Bun.sleep(120)
        expect(closedCode).toBeUndefined()
      }
      ws.close()
    } finally {
      started.server.stop(true)
    }
  })
})

describe("protocol range advertisement", () => {
  test("GET /health and hello advertise protocol and protocolMin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "protocol-range-"))
    const store = new Store(join(dir, "db"))
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
    try {
      const port = started.server.port!
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json()
      expect(health).toMatchObject({ protocol: 1, protocolMin: 1 })
      const response = await pair(`http://127.0.0.1:${port}`, started.pairLink().token, "phone")
      const { sessionKey } = await response.json() as { sessionKey: string }
      const client = await connect(port, sessionKey)
      try {
        const hello = await client.call("hello", { features: [] })
        expect(hello.result).toMatchObject({ protocol: 1, protocolMin: 1 })
      } finally {
        client.ws.close()
      }
    } finally {
      started.server.stop(true)
    }
  })
})

describe("cards capability negotiation", () => {
  test("GET /health advertises cards.answerSpec", async () => {
    const store = new Store(":memory:")
    const started = startServer({ store, host: "127.0.0.1", port: 0 })
    try {
      const origin = `http://127.0.0.1:${started.server.port}`
      const health = await (await fetch(`${origin}/health`)).json() as Record<string, unknown>
      expect(health).toMatchObject({ ok: true, features: ["watch"], cards: { answerSpec: 1, replyCard: 1 } })
    } finally {
      started.server.stop(true)
    }
  })

  test("WebSocket hello advertises result.cards.answerSpec without event-hub overwrite", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0 })
    const port = started.server.port!
    const response = await pair(`http://127.0.0.1:${port}`, started.pairLink().token, "cards-client")
    const { sessionKey } = await response.json() as { sessionKey: string }
    const client = await connect(port, sessionKey)
    try {
      const base = ["compaction", "contextWindow", "lastTurn", "turnChanges", "modelDraft", "effectiveSettings", "localPreview", "gitActions", "guideTour"]
      const first = await client.call("hello", { features: ["delta"] })
      expect(first.result).toMatchObject({
        features: [...base, "delta"],
        cards: { answerSpec: 1, replyCard: 1 },
        questionAnswerSpec: 1,
      })
      const second = await client.call("hello", { features: [] })
      expect(second.result).toMatchObject({
        features: base,
        cards: { answerSpec: 1, replyCard: 1 },
        questionAnswerSpec: 1,
      })
    } finally {
      client.ws.close()
      await client.closed
      started.hub.close()
      started.server.stop(true)
    }
  })

  test("startServer wires processWatchdog and stops it cleanly without leaking handles", () => {
    const store = new Store(":memory:")
    const started = startServer({ store, adapter: createFakeAdapter(), host: "127.0.0.1", port: 0, processWatchdog: { intervalMs: 50 } })
    try {
      expect(typeof started.processWatchdog.stop).toBe("function")
      expect(typeof started.processWatchdog.tick).toBe("function")
      started.processWatchdog.stop()
    } finally {
      started.processWatchdog.stop()
      started.perf.stop()
      started.hub.close()
      started.server.stop(true)
    }
  })
})

describe("account logout, revocation, and switch isolation", () => {
  test.skipIf(process.platform === "win32")("logout purges introduction tokens and rejects stale member tokens even if account.json is missing", async () => {
    const dir = mkdtempSync(join("/tmp", "rudder-logout-intro-"))
    const socket = join(dir, "ctl.sock")
    const accountFile = join(dir, ACCOUNT_FILE)
    writeFileSync(accountFile, JSON.stringify({ accountId: "acct-a", joinedAt: 1 }))
    const store = new Store(":memory:")
    const fetch = (async (input: string | URL, options?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/computers/self/leave") return new Response(null, { status: 204 })
      if (path === "/v1/computers/self/devices") return Response.json({ accountId: "acct-a", revision: 1, devices: [] })
      if (path === "/v1/mailbox") return Response.json({ letters: [] })
      const { publicKey } = JSON.parse(String(options?.body)) as { publicKey: string }
      return Response.json({ letter: await sealLetter(await newLetterKey(), publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
    }) as typeof globalThis.fetch
    const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, adapter: createFakeAdapter(), account: { api: "https://fixture.invalid", dataDir: dir, fetch } })
    try {
      const origin = `http://127.0.0.1:${started.server.port}`
      const minted = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "member-d")
      const out = await localRequest(socket, "POST", "/local/logout", undefined, 15_000)
      expect(out).toEqual({ status: 200, body: { left: true, revoked: 0 } })
      const res1 = await pair(origin, minted.token, "Device D")
      expect(res1.status).toBe(401)

      // Even if a member token row remained in SQLite without account.json, /v1/pair refuses it and purges the stale row.
      const dangling = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "member-d")
      const res2 = await pair(origin, dangling.token, "Device D")
      expect(res2.status).toBe(401)
      expect(store.devicesWithAccountMember()).toEqual([])
      expect(store.db.query("SELECT COUNT(*) AS n FROM introduction_tokens").get()).toEqual({ n: 0 })
    } finally {
      started.stopAccountDevices()
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === "win32")("account switch A -> B isolates concurrent notMember sync and revokes A devices/tokens", async () => {
    const dir = mkdtempSync(join("/tmp", "rudder-switch-epoch-"))
    const socket = join(dir, "ctl.sock")
    const accountFile = join(dir, ACCOUNT_FILE)
    writeFileSync(accountFile, JSON.stringify({ accountId: "acct-a", joinedAt: 1 }))
    const store = new Store(":memory:")
    const devAKey = await newLetterKey()
    const devAMember = await keyIdFor(devAKey.publicKey)
    const devBKey = await newLetterKey()
    const devBMember = await keyIdFor(devBKey.publicKey)
    const devA = pairDevice(store, "Phone A", Date.now(), devAMember)
    const devQR = pairDevice(store, "QR Phone", Date.now(), null)
    const tokA = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), devAMember)
    store.setMeta("account_devices", JSON.stringify({ accountId: "acct-a", revision: 1, fetchedAt: Date.now(), devices: [{ memberId: devAMember, publicKey: devAKey.publicKey, name: "Phone A", platform: "ios", addedAt: 1 }] }))

    const syncFetchStarted = Promise.withResolvers<void>()
    const finishOldSync = Promise.withResolvers<Response>()
    let devicesCalls = 0
    let claimPolls = 0
    const fetch = (async (input: string | URL, options?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/computers/self/devices") {
        devicesCalls++
        if (devicesCalls === 1) {
          syncFetchStarted.resolve()
          return finishOldSync.promise
        }
        return Response.json({ accountId: "acct-b", revision: 1, devices: [{ memberId: devBMember, publicKey: devBKey.publicKey, name: "Phone B", platform: "ios", addedAt: 2 }] })
      }
      if (path === "/v1/computer-claims/claim-b") {
        claimPolls++
        return Response.json(claimPolls === 1 ? { state: "accepted", accountId: "acct-b", maskedEmail: "b@example.com" } : { state: "expired" })
      }
      if (path === "/v1/mailbox") return Response.json({ letters: [] })
      const { publicKey } = JSON.parse(String(options?.body)) as { publicKey: string }
      const payload = path === "/v1/computer-claims"
        ? { claimId: "claim-b", computerSecret: "secret-b", expiresAt: Date.now() + 60_000 }
        : { nonce: "n-1", expiresAt: Date.now() + 60_000 }
      return Response.json({ letter: await sealLetter(await newLetterKey(), publicKey, JSON.stringify(payload)) })
    }) as typeof globalThis.fetch
    const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, adapter: createFakeAdapter(), account: { api: "https://fixture.invalid", dataDir: dir, fetch } })
    try {
      const port = started.server.port!
      const wsA = await connect(port, devA.sessionKey)
      const wsQR = await connect(port, devQR.sessionKey)
      const staleSync = started.accountDevices!.sync()
      await syncFetchStarted.promise

      const login = await localRequest(socket, "POST", "/local/login")
      expect(login?.status).toBe(200)
      const deadline = Date.now() + 2000
      while (JSON.parse(readFileSync(accountFile, "utf8") || "{}").accountId !== "acct-b") {
        if (Date.now() > deadline) throw new Error("timed out waiting for watchClaim to switch to acct-b")
        await Bun.sleep(10)
      }

      // Account A's device was disconnected and its intro token is invalid; QR device remains paired.
      expect((await wsA.closed).code).toBe(4001)
      expect(store.deviceById(devA.deviceId)).toBeNull()
      expect(store.deviceById(devQR.deviceId)).not.toBeNull()
      expect((await pair(`http://127.0.0.1:${port}`, tokA.token, "Stale A")).status).toBe(401)

      // Stale Account A sync resolving with 404 not_member must NOT wipe Account B's account.json.
      finishOldSync.resolve(Response.json({ error: "not_member" }, { status: 404 }))
      await staleSync
      expect(existsSync(accountFile)).toBe(true)
      expect(JSON.parse(readFileSync(accountFile, "utf8")).accountId).toBe("acct-b")
      expect(await started.accountDevices!.lookup(devBKey.publicKey, 60_000)).toMatchObject({ memberId: devBMember })
      expect(await started.accountDevices!.lookup(devAKey.publicKey, 0)).toBeNull()
      wsQR.ws.close()
    } finally {
      finishOldSync.resolve(Response.json({ error: "not_member" }, { status: 404 }))
      started.stopAccountDevices()
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("server wires member revocation to clear pending join requests and introduction tokens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-server-revoke-intro-"))
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-a", joinedAt: 1 }))
    const store = new Store(":memory:")
    store.setMeta("require_device_approval", "1")
    const computerKey = await (await import("./account/claim")).loadComputerKey(dir)
    const devMKey = await newLetterKey()
    const devMMember = await keyIdFor(devMKey.publicKey)
    const devMRow = { memberId: devMMember, publicKey: devMKey.publicKey, name: "iPad M", platform: "ipados", addedAt: 1 }
    let listed = [devMRow]
    const letter = {
      id: "letter-1",
      ciphertext: await sealLetter(devMKey, computerKey.publicKey, JSON.stringify({ type: "join", name: "iPad M" })),
    }
    const fetch = (async (input: string | URL) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computerKey.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
      }
      if (path === "/v1/computers/self/devices") {
        return Response.json({ accountId: "acct-a", revision: 1, devices: listed })
      }
      if (path === "/v1/mailbox") {
        return Response.json({ letters: [letter] })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch
    const started = startServer({ store, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), account: { api: "https://fixture.invalid", dataDir: dir, fetch } })
    try {
      await started.introductions!.poll()
      expect(started.introductions!.pending()).toHaveLength(1)
      mintIntroductionToken(store, Date.now() + 60_000, Date.now(), devMMember)

      listed = []
      await started.accountDevices!.sync()
      expect(started.introductions!.pending()).toEqual([])
      expect((await started.service.invoke("device.joinRequests", {}, "1")).result).toEqual({ requests: [] })
      expect(store.db.query("SELECT COUNT(*) AS n FROM introduction_tokens").get()).toEqual({ n: 0 })
    } finally {
      started.stopAccountDevices()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("server wires store into Introductions so seen letters stay blocked across server restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-server-seen-letters-"))
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-a", joinedAt: 1 }))
    const dbPath = join(dir, "rudder.db")
    const computerKey = await (await import("./account/claim")).loadComputerKey(dir)
    const devKey = await newLetterKey()
    const devMember = await keyIdFor(devKey.publicKey)
    const devRow = { memberId: devMember, publicKey: devKey.publicKey, name: "iPad", platform: "ipados", addedAt: 1 }
    let letter = {
      id: "letter-1",
      ciphertext: await sealLetter(devKey, computerKey.publicKey, JSON.stringify({ type: "connect", name: "iPad", platform: "ipados", sentAt: Date.now(), nonce: "server-nonce-123456" })),
    }
    const fetch = (async (input: string | URL) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computerKey.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
      }
      if (path === "/v1/computers/self/devices") {
        return Response.json({ accountId: "acct-a", revision: 1, devices: [devRow] })
      }
      if (path === "/v1/mailbox") {
        return Response.json({ letters: [letter] })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch

    const store1 = new Store(dbPath)
    store1.setMeta("require_device_approval", "1")
    const first = startServer({ store: store1, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), account: { api: "https://fixture.invalid", dataDir: dir, fetch } })
    try {
      await first.introductions!.poll()
      expect(first.introductions!.pending()).toHaveLength(1)
    } finally {
      first.stopAccountDevices()
      first.server.stop(true)
      await first.service.shutdown()
      store1.db.close()
    }

    // Reopen Store and simulate re-POST of the exact same ciphertext under a new server letter.id.
    letter = { id: "letter-2", ciphertext: letter.ciphertext }
    const store2 = new Store(dbPath)
    const second = startServer({ store: store2, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), account: { api: "https://fixture.invalid", dataDir: dir, fetch } })
    try {
      await second.introductions!.poll()
      expect(second.introductions!.pending()).toEqual([])
    } finally {
      second.stopAccountDevices()
      second.server.stop(true)
      await second.service.shutdown()
      store2.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("task D3: split-brain logout, startup heal, immediate sync, watchClaim events, and corrupt key isolation", () => {
  test.skipIf(process.platform === "win32")("POST /local/logout with missing account.json but present account-key.json still calls leave", async () => {
    const dir = mkdtempSync(join("/tmp", "rudder-d3-logout-"))
    const socket = join(dir, "ctl.sock")
    const store = new Store(":memory:")
    let leaveStatus = 204
    let leaveBody: unknown = null
    let leaveCalls = 0
    const fetch = (async (input: string | URL, options?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/computers/self/challenge") {
        const { publicKey } = JSON.parse(String(options?.body)) as { publicKey: string }
        return Response.json({ letter: await sealLetter(await newLetterKey(), publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
      }
      if (path === "/v1/computers/self") return Response.json({ account: null })
      if (path === "/v1/computers/self/leave") {
        leaveCalls += 1
        return leaveBody === null ? new Response(null, { status: leaveStatus }) : Response.json(leaveBody, { status: leaveStatus })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch
    const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, adapter: createFakeAdapter(), account: { api: "https://fixture.invalid", dataDir: dir, fetch } })
    try {
      // Without account-key.json or account.json: no leave call, returns { left: false, revoked: 0 }.
      expect(await localRequest(socket, "POST", "/local/logout", undefined, 15_000)).toEqual({ status: 200, body: { left: false, revoked: 0 } })
      expect(leaveCalls).toBe(0)
      expect(existsSync(join(dir, ACCOUNT_KEY_FILE))).toBe(false)

      // With account-key.json present and account.json missing, server 204 returns { left: true, revoked: 1 }.
      await loadComputerKey(dir)
      pairDevice(store, "Acct Phone", Date.now(), "member-x")
      const resLeft = await localRequest(socket, "POST", "/local/logout", undefined, 15_000)
      expect(leaveCalls).toBe(1)
      expect(resLeft).toEqual({ status: 200, body: { left: true, revoked: 1 } })
      expect(store.devicesWithAccountMember()).toEqual([])

      // With account-key.json present and account.json missing, server 404 not_member returns { left: false, revoked } cleanly and still runs forgetAccount.
      leaveStatus = 404
      leaveBody = { error: "not_member" }
      const tok = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "member-y")
      pairDevice(store, "Dangling Phone", Date.now(), "member-y")
      const resNotMember = await localRequest(socket, "POST", "/local/logout", undefined, 15_000)
      expect(leaveCalls).toBe(2)
      expect(resNotMember).toEqual({ status: 200, body: { left: false, revoked: 1 } })
      expect(store.devicesWithAccountMember()).toEqual([])
      expect(store.db.query("SELECT COUNT(*) AS n FROM introduction_tokens WHERE token = ?").get(tok.token)).toEqual({ n: 0 })
    } finally {
      started.stopAccountDevices()
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("startup probes currentMembership when account-key.json exists without account.json and heals if joined", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-d3-heal-"))
    const computer = await loadComputerKey(dir)
    const store = new Store(":memory:")
    const paths: string[] = []
    const fetch = (async (input: string | URL) => {
      const path = new URL(String(input)).pathname
      paths.push(path)
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
      }
      if (path === "/v1/computers/self") return Response.json({ account: { accountId: "acct-healed", maskedEmail: "h@example.com" } })
      if (path === "/v1/computers/self/devices") return Response.json({ accountId: "acct-healed", revision: 1, devices: [] })
      if (path === "/v1/mailbox") return Response.json({ letters: [] })
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch
    const started = startServer({ store, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), account: { api: "https://fixture.invalid", dataDir: dir, fetch } })
    try {
      const deadline = Date.now() + 2000
      while (!existsSync(join(dir, ACCOUNT_FILE))) {
        if (Date.now() > deadline) throw new Error("timed out waiting for startup heal")
        await Bun.sleep(5)
      }
      expect(JSON.parse(readFileSync(join(dir, ACCOUNT_FILE), "utf8")).accountId).toBe("acct-healed")
      const syncDeadline = Date.now() + 2000
      while (!(paths.includes("/v1/computers/self/devices") && paths.includes("/v1/mailbox"))) {
        if (Date.now() > syncDeadline) throw new Error(`timed out waiting for post-heal sync/poll: ${paths.join(",")}`)
        await Bun.sleep(5)
      }
    } finally {
      started.stopAccountDevices()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("startup backfills legacy account.json maskedEmail, code finish & hello send it, and logout omits both", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-v298-mask-"))
    const tlsDir = mkdtempSync(join(tmpdir(), "rudder-v298-tls-"))
    const material = ensureTlsMaterial(tlsDir, { generator: "builtin" })
    const computer = await loadComputerKey(dir)
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-bf", joinedAt: 1 }))
    const store = new Store(":memory:")
    const fetchFn = (async (input: string | URL) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-bf", expiresAt: Date.now() + 60_000 })) })
      }
      if (path === "/v1/computers/self") return Response.json({ account: { accountId: "acct-bf", maskedEmail: "b•••@gmail.com" } })
      if (path === "/v1/computers/self/devices") return Response.json({ accountId: "acct-bf", revision: 1, devices: [] })
      if (path === "/v1/mailbox") return Response.json({ letters: [] })
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch
    const started = startServer({ store, host: "127.0.0.1", port: 0, tls: material, adapter: createFakeAdapter(), account: { api: "https://fixture.invalid", dataDir: dir, fetch: fetchFn } })
    let ws: WebSocket | null = null
    try {
      const deadline = Date.now() + 2000
      while (!Object.hasOwn(JSON.parse(readFileSync(join(dir, ACCOUNT_FILE), "utf8")), "maskedEmail")) {
        if (Date.now() > deadline) throw new Error("timed out waiting for maskedEmail backfill")
        await Bun.sleep(5)
      }
      expect(JSON.parse(readFileSync(join(dir, ACCOUNT_FILE), "utf8")).maskedEmail).toBe("b•••@gmail.com")

      const origin = `https://127.0.0.1:${started.server.port}`
      started.pairWindow.open("terminal")
      const since = started.pairLobby.events.latest
      const startRes = (await (await fetch(`${origin}/v1/pair/code/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceName: "Code Phone" }),
        tls: { rejectUnauthorized: false },
      } as RequestInit)).json()) as { attempt: string; sid: string }
      const shownCode = started.pairLobby.events.after(since).find((ev) => ev.kind === "code")?.digits ?? ""
      const own = cpaceShare(shownCode, Buffer.from(started.fingerprint ?? "", "hex"), Buffer.from(startRes.sid, "base64url"))
      const exRes = (await (await fetch(`${origin}/v1/pair/code/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attempt: startRes.attempt, Ya: Buffer.from(own.Y).toString("base64url") }),
        tls: { rejectUnauthorized: false },
      } as RequestInit)).json()) as { Yb: string }
      const Yb = Buffer.from(exRes.Yb, "base64url")
      const tags = lanTags(cpaceIsk(Buffer.from(startRes.sid, "base64url"), scalarMultVfy(own.y, Yb)!, own.Y, Yb))
      const finishRes = await fetch(`${origin}/v1/pair/code/finish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attempt: startRes.attempt, tagP: Buffer.from(tags.tagP).toString("base64url") }),
        tls: { rejectUnauthorized: false },
      } as RequestInit)
      expect(finishRes.status).toBe(200)
      const finishBody = (await finishRes.json()) as Record<string, unknown>
      expect(finishBody.accountMemberId).toBe(await keyIdFor(computer.publicKey))
      expect(finishBody.accountMaskedEmail).toBe("b•••@gmail.com")

      ws = new WebSocket(`wss://127.0.0.1:${started.server.port}/v1/ws`, {
        headers: { authorization: `Bearer ${String(finishBody.sessionKey)}` },
        tls: { rejectUnauthorized: false },
      } as never)
      const replies = new Map<string, (frame: Record<string, unknown>) => void>()
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as Record<string, unknown>
        replies.get(String(frame.id))?.(frame)
      })
      await new Promise<void>((resolve, reject) => {
        ws!.addEventListener("open", () => resolve())
        ws!.addEventListener("error", () => reject(new Error("ws error")))
      })
      const callWs = (method: string, params?: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          const reqId = crypto.randomUUID()
          replies.set(reqId, resolve)
          ws!.send(JSON.stringify(invokeFrame(reqId, method, params)))
        })
      const helloBefore = (await callWs("hello", {})).result as Record<string, unknown>
      expect(helloBefore.accountMemberId).toBe(await keyIdFor(computer.publicKey))
      expect(helloBefore.accountMaskedEmail).toBe("b•••@gmail.com")

      rmSync(join(dir, ACCOUNT_FILE), { force: true })
      const helloAfter = (await callWs("hello", {})).result as Record<string, unknown>
      expect(helloAfter.accountMemberId).toBeUndefined()
      expect(helloAfter.accountMaskedEmail).toBeUndefined()
    } finally {
      ws?.close()
      started.stopAccountDevices()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
      rmSync(tlsDir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === "win32")("startup, watchClaim join, and network change immediately sync devices and poll mailbox", async () => {
    const dir = mkdtempSync(join("/tmp", "rudder-d3-sync-"))
    const socket = join(dir, "ctl.sock")
    const computer = await loadComputerKey(dir)
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-a", joinedAt: 1 }))
    let iface = "en0/192.168.1.10"
    let deviceSyncs = 0
    let mailboxPolls = 0
    let onNet = 0
    const fetch = (async (input: string | URL) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
      }
      if (path === "/v1/computers/self/devices") {
        deviceSyncs += 1
        return Response.json({ accountId: "acct-b", revision: 1, devices: [] })
      }
      if (path === "/v1/mailbox") {
        mailboxPolls += 1
        return Response.json({ letters: [] })
      }
      if (path === "/v1/computer-claims") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ claimId: "claim-sync", computerSecret: "sec", expiresAt: Date.now() + 60_000 })) })
      }
      if (path === "/v1/computer-claims/claim-sync") {
        return Response.json({ state: "accepted", accountId: "acct-b", maskedEmail: "b@example.com" })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch
    const store = new Store(":memory:")
    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      localSocket: socket,
      adapter: createFakeAdapter(),
      account: { api: "https://fixture.invalid", dataDir: dir, fetch },
      onNetworkChange: () => {
        onNet += 1
      },
      netWatch: { intervalMs: 15, read: () => iface },
    })
    try {
      const waitFor = async (pred: () => boolean, label: string) => {
        const deadline = Date.now() + 2000
        while (!pred()) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
          await Bun.sleep(5)
        }
      }
      // 1. Immediate startup sync + poll when account.json exists.
      await waitFor(() => deviceSyncs >= 1 && mailboxPolls >= 1, "startup sync & poll")

      // 2. Immediate sync + poll when watchClaim completes join.
      const beforeJoinSyncs = deviceSyncs
      const beforeJoinPolls = mailboxPolls
      expect((await localRequest(socket, "POST", "/local/login"))?.status).toBe(200)
      await waitFor(() => deviceSyncs > beforeJoinSyncs && mailboxPolls > beforeJoinPolls, "watchClaim join sync & poll")

      // 3. Immediate sync + poll when net-watch observes network change.
      const beforeNetSyncs = deviceSyncs
      const beforeNetPolls = mailboxPolls
      iface = "en0/10.0.0.25"
      await waitFor(() => onNet >= 1 && deviceSyncs > beforeNetSyncs && mailboxPolls > beforeNetPolls, "network change sync & poll")
    } finally {
      started.stopRelay()
      started.stopAccountDevices()
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === "win32")("startLogin emits failed with reason on 401 and expired on claim expiry", async () => {
    const dir = mkdtempSync(join("/tmp", "rudder-d3-events-"))
    const socket = join(dir, "ctl.sock")
    const computer = await loadComputerKey(dir)
    let claimResp = Response.json({ state: "expired" })
    const fetch = (async (input: string | URL) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/computer-claims") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ claimId: "claim-ev", computerSecret: "sec", expiresAt: Date.now() + 60_000 })) })
      }
      if (path === "/v1/computer-claims/claim-ev") return claimResp
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch
    const store = new Store(":memory:")
    const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, adapter: createFakeAdapter(), account: { api: "https://fixture.invalid", dataDir: dir, fetch } })
    try {
      const waitEvent = async (after: number) => {
        const deadline = Date.now() + 2000
        for (;;) {
          const evs = started.pairLobby.events.after(after)
          if (evs.length > 0) return evs[0]!
          if (Date.now() > deadline) throw new Error("timed out waiting for pair event")
          await Bun.sleep(5)
        }
      }

      const first = await localRequest(socket, "POST", "/local/login")
      const ev1 = await waitEvent((first!.body as { eventsAfter: number }).eventsAfter)
      expect(ev1.kind).toBe("expired")

      claimResp = new Response(null, { status: 401 })
      const second = await localRequest(socket, "POST", "/local/login")
      const ev2 = await waitEvent((second!.body as { eventsAfter: number }).eventsAfter)
      expect(ev2.kind).toBe("failed")
      expect(ev2.reason).toContain("401")
    } finally {
      started.stopAccountDevices()
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("corrupt account-key.json does not break handlePair, handlePairInvoke, handleCodeRoute, redeemWatchOverRelay, or session.directorySync", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-d3-corrupt-"))
    const tlsDir = mkdtempSync(join(tmpdir(), "rudder-d3-tls-"))
    const material = ensureTlsMaterial(tlsDir, { generator: "builtin" })
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-c", joinedAt: 1 }))
    writeFileSync(join(dir, ACCOUNT_KEY_FILE), "{corrupt-key")

    const fakeRelay = startFakeRelay()
    const id = identityFrom(generateKeyPairSync("ed25519").privateKey)
    const store = new Store(join(dir, "db"))
    store.createSession({ title: "Dir sync session", agent: "fake" })

    // Also attach a second relay server that speaks watch.pair text frames.
    const watchDaemonWs = Promise.withResolvers<{ send(data: string): unknown }>()
    const watchPairAnswer = Promise.withResolvers<string>()
    const watchRelaySrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined
        return new Response("no", { status: 500 })
      },
      websocket: {
        open(ws) {
          watchDaemonWs.resolve(ws)
        },
        message(_ws, msg) {
          if (typeof msg === "string" && msg.includes("watch.pair.result")) watchPairAnswer.resolve(msg)
        },
      },
    })

    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      tls: material,
      adapter: createFakeAdapter(),
      account: { api: "https://fixture.invalid", dataDir: dir },
      relay: { bases: [fakeRelay.url, `ws://127.0.0.1:${watchRelaySrv.port}`], identity: id, minBackoffMs: 10, maxBackoffMs: 50 },
    })
    let relayPairing: ReturnType<typeof relayPhone> | null = null
    let wsClient: WebSocket | null = null
    try {
      const daemonWs = await watchDaemonWs.promise
      const deadline = Date.now() + 3000
      while (!started.relayLinks().every((link) => link.state === "connected")) {
        if (Date.now() > deadline) throw new Error("timed out waiting for relay links")
        await Bun.sleep(5)
      }
      const origin = `https://127.0.0.1:${started.server.port}`

      // 1. handlePair (POST /v1/pair)
      const qrToken = started.pairLink().token
      const pairRes = await fetch(`${origin}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: qrToken, name: "QR Phone", deviceIdentity: "identity-qr-phone-0001" }),
        tls: { rejectUnauthorized: false },
      } as RequestInit)
      expect(pairRes.status).toBe(200)
      const pairBody = (await pairRes.json()) as Record<string, unknown>
      expect(typeof pairBody.sessionKey).toBe("string")
      expect(pairBody.accountMemberId).toBeUndefined()

      // 2. handlePairInvoke (pair.redeem over relay)
      const relayToken = started.pairLink().token
      relayPairing = relayPhone({ relayUrl: fakeRelay.url, slotId: id.slotId, deviceId: "", pairingToken: relayToken })
      await relayPairing.ready
      const redeemRes = await relayPairing.call("pair.redeem", { token: relayToken, name: "Relay Phone", deviceIdentity: "identity-relay-phone-02" })
      expect(redeemRes.type).toBe("result")
      const relayDeviceId = String((redeemRes.result as Record<string, unknown>).deviceId)
      expect(store.deviceById(relayDeviceId)?.device_identity).toBe("identity-relay-phone-02")
      expect((redeemRes.result as Record<string, unknown>).accountMemberId).toBeUndefined()

      // 3. handleCodeRoute (POST /v1/pair/code/finish)
      started.pairWindow.open("terminal")
      const since = started.pairLobby.events.latest
      const startRes = (await (await fetch(`${origin}/v1/pair/code/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // An identity sent before the computer proved the code is ignored; only `finish` carries it.
        body: JSON.stringify({ deviceName: "Code Phone", deviceIdentity: "identity-sent-too-early" }),
        tls: { rejectUnauthorized: false },
      } as RequestInit)).json()) as { attempt: string; sid: string }
      const shownCode = started.pairLobby.events.after(since).find((ev) => ev.kind === "code")?.digits ?? ""
      const own = cpaceShare(shownCode, Buffer.from(started.fingerprint ?? "", "hex"), Buffer.from(startRes.sid, "base64url"))
      const exRes = (await (await fetch(`${origin}/v1/pair/code/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attempt: startRes.attempt, Ya: Buffer.from(own.Y).toString("base64url") }),
        tls: { rejectUnauthorized: false },
      } as RequestInit)).json()) as { Yb: string }
      const Yb = Buffer.from(exRes.Yb, "base64url")
      const tags = lanTags(cpaceIsk(Buffer.from(startRes.sid, "base64url"), scalarMultVfy(own.y, Yb)!, own.Y, Yb))
      const finishRes = await fetch(`${origin}/v1/pair/code/finish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attempt: startRes.attempt, tagP: Buffer.from(tags.tagP).toString("base64url"), deviceIdentity: "identity-relay-phone-02" }),
        tls: { rejectUnauthorized: false },
      } as RequestInit)
      expect(finishRes.status).toBe(200)
      const finishBody = (await finishRes.json()) as Record<string, unknown>
      expect(typeof finishBody.sessionKey).toBe("string")
      expect(finishBody.accountMemberId).toBeUndefined()
      // The same phone paired again with a code: its relay-paired row is replaced, the QR phone's row is not.
      expect(store.deviceById(relayDeviceId)).toBeNull()
      expect(store.deviceById(String(finishBody.deviceId))?.device_identity).toBe("identity-relay-phone-02")
      expect(store.deviceById(String(pairBody.deviceId))?.device_identity).toBe("identity-qr-phone-0001")

      // 4. redeemWatchOverRelay (watch.pair over relay)
      const watchInvite = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "member-w", "watch")
      daemonWs.send(JSON.stringify({
        type: "watch.pair",
        reqId: "wp-corrupt",
        ct: sealWatchPair(watchInvite.token, "request", Buffer.from(JSON.stringify({ name: "Apple Watch" }))),
        tier: "pro",
      }))
      const watchResult = JSON.parse(await watchPairAnswer.promise) as { ct?: string; error?: string }
      expect(watchResult.error).toBeUndefined()
      const openedWatch = JSON.parse(openWatchPair(watchInvite.token, "response", watchResult.ct!).toString("utf8")) as { status: number; body: Record<string, unknown> }
      expect(openedWatch.status).toBe(200)
      expect(typeof openedWatch.body.sessionKey).toBe("string")
      expect(openedWatch.body.accountMemberId).toBeUndefined()

      // 5. session.directorySync over WebSocket
      wsClient = new WebSocket(`wss://127.0.0.1:${started.server.port}/v1/ws`, {
        headers: { authorization: `Bearer ${String(pairBody.sessionKey)}` },
        tls: { rejectUnauthorized: false },
      } as never)
      const replies = new Map<string, (frame: Record<string, unknown>) => void>()
      wsClient.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as Record<string, unknown>
        replies.get(String(frame.id))?.(frame)
      })
      await new Promise<void>((resolve, reject) => {
        wsClient!.addEventListener("open", () => resolve())
        wsClient!.addEventListener("error", () => reject(new Error("ws error")))
      })
      const callWs = (method: string, params?: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          const reqId = crypto.randomUUID()
          replies.set(reqId, resolve)
          wsClient!.send(JSON.stringify(invokeFrame(reqId, method, params)))
        })
      await callWs("hello", { features: ["directorySync"] })
      const dirSync = await callWs("session.directorySync", {})
      expect(dirSync.type).toBe("result")
      expect((dirSync.result as { records: unknown[] }).records).toHaveLength(1)
    } finally {
      wsClient?.close()
      relayPairing?.close()
      started.stopRelay()
      started.stopAccountDevices()
      started.server.stop(true)
      await started.service.shutdown()
      fakeRelay.stop()
      watchRelaySrv.stop(true)
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
      rmSync(tlsDir, { recursive: true, force: true })
    }
  })
})

describe("task D4: pairing window & introduction token lifecycle", () => {
  test("redeeming an introduction token keeps an open QR pairing window and QR token intact, while QR redemption closes and rotates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-d4-intro-window-"))
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-d4", joinedAt: 1 }))
    await loadComputerKey(dir)
    const fakeRelay = startFakeRelay()
    const id = identityFrom(generateKeyPairSync("ed25519").privateKey)
    const store = new Store(join(dir, "db"))
    let rotations = 0
    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      adapter: createFakeAdapter(),
      account: { api: "https://fixture.invalid", dataDir: dir },
      relay: { bases: [fakeRelay.url], identity: id, minBackoffMs: 10, maxBackoffMs: 50 },
      onPairingRotated: () => {
        rotations += 1
      },
    })
    let relayIntro: ReturnType<typeof relayPhone> | null = null
    let relayQr: ReturnType<typeof relayPhone> | null = null
    try {
      const deadline = Date.now() + 3000
      while (!started.relayLinks().every((link) => link.state === "connected")) {
        if (Date.now() > deadline) throw new Error("timed out waiting for relay link")
        await Bun.sleep(5)
      }
      const origin = `http://127.0.0.1:${started.server.port}`
      started.pairWindow.open("terminal")
      const openQr = started.pairLink().token
      const since = started.pairLobby.events.latest

      // 1. Introduction token over HTTP POST /v1/pair leaves QR window & QR token open.
      const introHttp = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "member-http")
      const resHttp = await fetch(`${origin}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: introHttp.token, name: "Intro HTTP Phone" }),
      })
      expect(resHttp.status).toBe(200)
      expect(started.pairWindow.state().open).toBe(true)
      expect(started.pairLink().token).toBe(openQr)
      expect(rotations).toBe(0)
      expect(started.pairLobby.events.after(since)).toEqual([])

      // 2. Introduction token over relay pair.redeem leaves QR window & QR token open.
      const introRelay = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "member-relay")
      relayIntro = relayPhone({ relayUrl: fakeRelay.url, slotId: id.slotId, deviceId: "", pairingToken: introRelay.token })
      await relayIntro.ready
      const resRelay = await relayIntro.call("pair.redeem", { token: introRelay.token, name: "Intro Relay Phone" })
      expect(resRelay.type).toBe("result")
      expect(started.pairWindow.state().open).toBe(true)
      expect(started.pairLink().token).toBe(openQr)
      expect(rotations).toBe(0)
      expect(started.pairLobby.events.after(since)).toEqual([])

      // 3. QR token over HTTP POST /v1/pair closes window ("paired") and rotates QR token.
      const resQrHttp = await fetch(`${origin}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: openQr, name: "QR HTTP Phone" }),
      })
      expect(resQrHttp.status).toBe(200)
      expect(started.pairWindow.state().open).toBe(false)
      const rotatedQr = started.pairLink().token
      expect(rotatedQr).not.toBe(openQr)
      expect(rotations).toBe(1)
      expect(started.pairLobby.events.after(since).map((ev) => ev.kind)).toContain("paired")
      expect(started.pairLobby.events.after(since).map((ev) => ev.kind)).toContain("rotated")

      // 4. QR token over relay pair.redeem closes window ("paired") and rotates QR token.
      started.pairWindow.open("terminal")
      const afterQr = started.pairLobby.events.latest
      relayQr = relayPhone({ relayUrl: fakeRelay.url, slotId: id.slotId, deviceId: "", pairingToken: rotatedQr })
      await relayQr.ready
      const resQrRelay = await relayQr.call("pair.redeem", { token: rotatedQr, name: "QR Relay Phone" })
      expect(resQrRelay.type).toBe("result")
      expect(started.pairWindow.state().open).toBe(false)
      expect(started.pairLink().token).not.toBe(rotatedQr)
      expect(rotations).toBe(2)
      expect(started.pairLobby.events.after(afterQr).map((ev) => ev.kind)).toContain("paired")
      expect(started.pairLobby.events.after(afterQr).map((ev) => ev.kind)).toContain("rotated")
    } finally {
      relayIntro?.close()
      relayQr?.close()
      started.stopRelay()
      started.stopAccountDevices()
      started.server.stop(true)
      await started.service.shutdown()
      fakeRelay.stop()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === "win32")("overlapping startLogin emits replaced with claimId, tags terminal events, and trims >64-char .local names", async () => {
    const dir = mkdtempSync(join("/tmp", "rudder-d5-overlap-"))
    const socket = join(dir, "ctl.sock")
    const computer = await loadComputerKey(dir)
    let claimCount = 0
    const claimBodies: Array<{ name?: string }> = []
    const firstPoll = Promise.withResolvers<void>()
    let finishSecondClaim = false
    const fetch = (async (input: string | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/computer-claims") {
        claimCount += 1
        claimBodies.push(JSON.parse(String(init?.body)) as { name?: string })
        const claimId = `claim-${claimCount}`
        return Response.json({
          letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ claimId, computerSecret: `sec-${claimCount}`, expiresAt: Date.now() + 60_000 })),
        })
      }
      if (path === "/v1/computer-claims/claim-1") {
        firstPoll.resolve()
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
        })
      }
      if (path === "/v1/computer-claims/claim-2") {
        return Response.json(finishSecondClaim ? { state: "accepted", accountId: "acct-2", maskedEmail: "two@example.com" } : { state: "open" })
      }
      if (path === "/v1/computers/self/devices") return Response.json({ accountId: "acct-2", revision: 1, devices: [] })
      if (path === "/v1/mailbox") return Response.json({ letters: [] })
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch

    const store = new Store(":memory:")
    store.setMeta("machine_name", `${"long-machine-".repeat(6)}host.local`)
    const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, adapter: createFakeAdapter(), account: { api: "https://fixture.invalid", dataDir: dir, fetch } })
    try {
      const first = await localRequest(socket, "POST", "/local/login")
      expect(first?.status).toBe(200)
      const afterFirst = (first?.body as { eventsAfter: number } | undefined)?.eventsAfter ?? 0
      expect(claimBodies[0]?.name?.length).toBeLessThanOrEqual(64)
      expect(claimBodies[0]?.name).not.toContain(".local")
      await firstPoll.promise

      finishSecondClaim = true
      const second = await localRequest(socket, "POST", "/local/login")
      expect(second?.status).toBe(200)

      const deadline = Date.now() + 2000
      let events = started.pairLobby.events.after(afterFirst)
      while (!events.some((ev) => ev.kind === "joined")) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for joined event: ${JSON.stringify(events)}`)
        await Bun.sleep(5)
        events = started.pairLobby.events.after(afterFirst)
      }
      expect(events).toContainEqual(expect.objectContaining({ kind: "replaced", claimId: "claim-1" }))
      expect(events).toContainEqual(expect.objectContaining({ kind: "joined", claimId: "claim-2", maskedEmail: "two@example.com" }))
    } finally {
      started.stopAccountDevices()
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === "win32")("#021 device revocation and re-pair replacement end active live cards across RPC, local socket, HTTP pair, relay pair, and account sync", async () => {
    const dir = mkdtempSync(join("/tmp", "rudder-rev-lc-"))
    const socket = join(dir, "ctl.sock")
    const store = new Store(":memory:")
    const computerKey = await loadComputerKey(dir)
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-lc", joinedAt: 1 }))

    const devKey = await newLetterKey()
    const devMember = await keyIdFor(devKey.publicKey)
    let accountDevicesList = [{ memberId: devMember, publicKey: devKey.publicKey, name: "AcctPhone", platform: "ios", addedAt: 1 }]
    const endPosts: Array<{ ticket: string; token: string; event: string }> = []
    const origFetch = globalThis.fetch

    const gatewayFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith("https://push.example")) {
        const body = JSON.parse(String(init?.body)) as { ticket: string; token: string; event: string }
        if (body.event === "end") endPosts.push({ ticket: body.ticket, token: body.token, event: body.event })
        return Response.json({ ok: true })
      }
      if (url.startsWith("https://fixture.invalid")) {
        const path = new URL(url).pathname
        if (path === "/v1/computers/self/challenge") {
          return Response.json({ letter: await sealLetter(await newLetterKey(), computerKey.publicKey, JSON.stringify({ nonce: "n-lc", expiresAt: Date.now() + 60_000 })) })
        }
        if (path === "/v1/computers/self/devices") {
          return Response.json({ accountId: "acct-lc", revision: 1, devices: accountDevicesList })
        }
        if (path === "/v1/mailbox") return Response.json({ letters: [] })
        return new Response(null, { status: 404 })
      }
      return origFetch(input, init)
    }) as typeof globalThis.fetch

    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(gatewayFetch)
    const fakeRelay = startFakeRelay()
    const relayId = identityFrom(generateKeyPairSync("ed25519").privateKey)
    const push = new PushNotifier(store, { gateway: "https://push.example", fetch: gatewayFetch, log: () => {} })
    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      localSocket: socket,
      push,
      adapter: createFakeAdapter(),
      account: { api: "https://fixture.invalid", dataDir: dir, fetch: gatewayFetch },
      relay: { bases: [fakeRelay.url], identity: relayId, minBackoffMs: 10, maxBackoffMs: 50 },
    })
    let relayClient: ReturnType<typeof relayPhone> | null = null
    try {
      const deadline = Date.now() + 3000
      while (!started.relayLinks().every((link) => link.state === "connected")) {
        if (Date.now() > deadline) throw new Error("timed out waiting for relay link")
        await Bun.sleep(5)
      }
      const sessionId = store.createSession({ title: "CardSession", agent: "fake" }).id
      const actor = pairDevice(store, "Controller", Date.now(), null, "mac")

      const registerCardFor = async (deviceKey: string, ticket: string, token: string, actId: string) => {
        await started.service.invoke("device.registerPush", { ticket }, "reg-push", { deviceKey })
        const res = await started.service.invoke(
          "liveActivity.register",
          { scope: "computer", activityId: actId, pushToken: token, keepSeconds: 300, locale: "zh-Hans" },
          "reg-card",
          { deviceKey },
        )
        expect(res.type).toBe("result")
        expect(store.liveCard(deviceKey)?.push_token).toBe(token)
      }

      // 1. device.revoke RPC (interaction-rpc.ts)
      const pRpc = pairDevice(store, "RpcPhone")
      await registerCardFor(pRpc.sessionKey, "ticket-rpc-aaaaaaaaaaaa", "aa".repeat(32), "act-rpc")
      await started.service.invoke("device.revoke", { id: pRpc.deviceId }, "rev-rpc", { deviceKey: actor.sessionKey })

      // 2. local.revoke (/local/devices/revoke)
      const pLocal = pairDevice(store, "LocalPhone")
      await registerCardFor(pLocal.sessionKey, "ticket-local-bbbbbbbbbb", "bb".repeat(32), "act-local")
      expect((await localRequest(socket, "POST", "/local/devices/revoke", { target: pLocal.deviceId }))?.status).toBe(200)

      // 3. HTTP POST /v1/pair re-pair replacement (handlePair)
      const pHttp = pairDevice(store, "HttpOld", Date.now(), "member-http-rep")
      await registerCardFor(pHttp.sessionKey, "ticket-http-cccccccccc", "cc".repeat(32), "act-http")
      const introHttp = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "member-http-rep")
      const httpPairRes = await origFetch(`http://127.0.0.1:${started.server.port}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: introHttp.token, name: "HttpNew" }),
      })
      expect(httpPairRes.status).toBe(200)

      // 4. Relay pair.redeem re-pair replacement (handlePairInvoke)
      const pRelay = pairDevice(store, "RelayOld", Date.now(), "member-relay-rep")
      await registerCardFor(pRelay.sessionKey, "ticket-relay-ddddddddd", "dd".repeat(32), "act-relay")
      const introRelay = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "member-relay-rep")
      relayClient = relayPhone({ relayUrl: fakeRelay.url, slotId: relayId.slotId, deviceId: "", pairingToken: introRelay.token })
      await relayClient.ready
      const relayPairRes = await relayClient.call("pair.redeem", { token: introRelay.token, name: "RelayNew" })
      expect(relayPairRes.type).toBe("result")

      // 5. AccountDevices member revocation (server.ts revokeDevice)
      const pAcct = pairDevice(store, "AcctOld", Date.now(), devMember)
      await registerCardFor(pAcct.sessionKey, "ticket-acct-eeeeeeeeee", "ee".repeat(32), "act-acct")
      accountDevicesList = []
      await started.accountDevices!.sync()

      // Keep a turn running briefly or wait for all async postEnd dispatches.
      expect(sessionId).toBeString()
      const waitEnd = Date.now() + 2000
      while (endPosts.length < 5 && Date.now() < waitEnd) await Bun.sleep(10)

      expect(endPosts).toEqual(
        expect.arrayContaining([
          { ticket: "ticket-rpc-aaaaaaaaaaaa", token: "aa".repeat(32), event: "end" },
          { ticket: "ticket-local-bbbbbbbbbb", token: "bb".repeat(32), event: "end" },
          { ticket: "ticket-http-cccccccccc", token: "cc".repeat(32), event: "end" },
          { ticket: "ticket-relay-ddddddddd", token: "dd".repeat(32), event: "end" },
          { ticket: "ticket-acct-eeeeeeeeee", token: "ee".repeat(32), event: "end" },
        ]),
      )
    } finally {
      relayClient?.close()
      started.stopRelay()
      started.stopAccountDevices()
      started.local?.stop()
      started.server.stop(true)
      await started.service.shutdown()
      fetchSpy.mockRestore()
      fakeRelay.stop()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("periodic quota background warmup runs only while a client socket is connected and stops cleanly on server.stop()", async () => {
    const store = new Store(":memory:")
    let reads = 0
    const adapter = {
      ...createFakeAdapter(),
      limits: async () => {
        reads += 1
        // Return an older updatedAt so periodic ticks treat the provider as stale.
        return { plan: "max", windows: [{ kind: "five_hour", minutes: 300, usedPercent: 10 + reads }], updatedAt: 1 }
      },
    }
    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      adapter,
      quotaWarmupIntervalMs: 30,
      quotaWarmupStaggerMs: 0,
      quotaStaleMs: 0,
    })
    let ws: WebSocket | undefined
    try {
      // Confirm idle ticks do not run quota warmup when sockets.size === 0.
      await Bun.sleep(90)
      expect(reads).toBe(0)

      // Connect an authenticated client socket: periodic warmup now triggers and broadcasts updates.
      const device = pairDevice(store, "WarmupPhone")
      ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, {
        headers: { authorization: `Bearer ${device.sessionKey}` },
      })
      await new Promise<void>((resolve, reject) => {
        ws!.addEventListener("open", () => resolve())
        ws!.addEventListener("error", () => reject(new Error("ws error")))
      })
      const deadline = Date.now() + 1000
      while (reads < 2 && Date.now() < deadline) await Bun.sleep(10)
      expect(reads).toBeGreaterThanOrEqual(2)

      // Stopping the server clears the warmup timer so no further reads occur.
      ws.close()
      started.server.stop(true)
      await started.service.shutdown()
      const afterStop = reads
      await Bun.sleep(90)
      expect(reads).toBe(afterStop)
    } finally {
      ws?.close()
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
    }
  })

  test("device.registerPush with deviceIdentity clears duplicate phone row and drops its live card", async () => {
    const store = new Store(":memory:")
    const adapter = createFakeAdapter()
    const started = startServer({
      store,
      adapter,
      port: 0,
      host: "127.0.0.1",
      push: {
        gateway: "https://gw.test",
        fetch: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch,
      } as never,
    })
    try {
      const oldPhone = pairDevice(store, "OldSandbox")
      const newPhone = pairDevice(store, "NewProd")
      const sharedId = "L7TYzFiE-HuNpb4sBLQl4xF-c2bbv7l7gNTL0hOYIg8"
      const oldTicket = "ticket-old-sandbox-1111111"
      const newTicket = "ticket-new-prod-2222222222"
      const oldCardToken = "aa".repeat(32)
      store.db.query("UPDATE devices SET device_identity = ? WHERE id = ?").run(sharedId, oldPhone.deviceId)
      await started.service.invoke("device.registerPush", { ticket: oldTicket }, "r1", { deviceKey: oldPhone.sessionKey })
      await started.service.invoke(
        "liveActivity.register",
        { scope: "computer", activityId: "act-old", pushToken: oldCardToken, keepSeconds: 300, locale: "zh-Hans" },
        "c1",
        { deviceKey: oldPhone.sessionKey },
      )
      expect(store.liveCard(oldPhone.sessionKey)?.push_token).toBe(oldCardToken)

      // Claiming the same identity from the new phone clears oldPhone push state and drops its live card.
      const res = await started.service.invoke(
        "device.registerPush",
        { ticket: newTicket, deviceIdentity: sharedId },
        "r2",
        { deviceKey: newPhone.sessionKey },
      )
      expect(res.type).toBe("result")
      expect(store.deviceById(oldPhone.deviceId)?.push_token).toBeNull()
      expect(store.deviceById(newPhone.deviceId)?.device_identity).toBe(sharedId)
      const dropDeadline = Date.now() + 1_000
      while (store.liveCard(oldPhone.sessionKey) !== null && Date.now() < dropDeadline) {
        await Bun.sleep(10)
      }
      expect(store.liveCard(oldPhone.sessionKey)).toBeNull()
    } finally {
      started.server.stop(true)
      await started.service.shutdown()
      store.db.close()
    }
  })
})

describe("direct vs relay file RPC limits", () => {
  test("file RPC unlimited flag follows conn.data.via === direct rather than client IP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-ws-unlimited-"))
    const workspace = join(dir, "ws")
    const external = join(dir, "ext")
    mkdirSync(workspace, { recursive: true })
    mkdirSync(external, { recursive: true })
    const over50Mb = 52 * 1024 * 1024
    const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64")
    const bigPng = join(external, "big.png")
    writeFileSync(bigPng, png1x1)
    truncateSync(bigPng, over50Mb)
    const bigVideo = join(workspace, "big.mp4")
    writeFileSync(bigVideo, Buffer.alloc(64))
    truncateSync(bigVideo, over50Mb)

    const store = new Store(":memory:")
    const fakeRelay = startFakeRelay()
    const relayId = identityFrom(generateKeyPairSync("ed25519").privateKey)
    const tailnetHost = "mac-studio.tailxxxx.ts.net"
    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      adapter: createFakeAdapter(),
      workspaceRoot: workspace,
      localSocket: null,
      tls: null,
      advertise: null,
      tailnetName: () => tailnetHost,
      relay: { bases: [fakeRelay.url], identity: relayId, minBackoffMs: 10, maxBackoffMs: 50 },
    })
    const requestIpSpy = spyOn(started.server, "requestIP").mockReturnValue({
      address: "100.64.0.1",
      family: "IPv4",
      port: 54321,
    })
    let directWs: WebSocket | null = null
    let relayClient: ReturnType<typeof relayPhone> | null = null
    try {
      const deadline = Date.now() + 3000
      while (!started.relayLinks().every((link) => link.state === "connected")) {
        if (Date.now() > deadline) throw new Error("timed out waiting for relay link")
        await Bun.sleep(5)
      }
      const created = await started.service.invoke("session.create", { title: "unlimited-test" }, "c1")
      const sessionId = (created.result as { session: { id: string } }).session.id
      store.patchSession(sessionId, { cwd: workspace })

      const paired = pairDevice(store, "TailnetClient")
      const port = started.server.port!
      directWs = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
        headers: {
          host: tailnetHost,
          authorization: `Bearer ${paired.sessionKey}`,
        },
      } as never)
      await new Promise<void>((resolve, reject) => {
        directWs!.addEventListener("open", () => resolve())
        directWs!.addEventListener("error", () => reject(new Error("direct ws error")))
      })
      const waiting = new Map<string, (frame: Record<string, unknown>) => void>()
      directWs.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as Record<string, unknown>
        const id = String(frame.id)
        const resolve = waiting.get(id)
        if (resolve) {
          waiting.delete(id)
          resolve(frame)
        }
      })
      const callDirect = (method: string, params: Record<string, unknown>) => {
        const id = crypto.randomUUID()
        return new Promise<Record<string, unknown>>((resolve) => {
          waiting.set(id, resolve)
          directWs!.send(JSON.stringify(invokeFrame(id, method, params)))
        })
      }

      // Direct WS with Tailscale Host and CGNAT peer IP gets unlimited = true.
      const directStat = await callDirect("file.stat", { sessionId, path: bigPng })
      expect(directStat.type).toBe("result")
      expect((directStat.result as { size?: number }).size).toBe(over50Mb)
      const directGet = await callDirect("file.get", { sessionId, path: "big.mp4", offset: 0, length: 16 })
      expect(directGet.type).toBe("result")

      // Relay WS keeps unlimited = false for the exact same >50 MB files.
      const relayPaired = pairDevice(store, "RelayClient")
      relayClient = relayPhone({
        relayUrl: fakeRelay.url,
        slotId: relayId.slotId,
        deviceId: relayPaired.deviceId,
        sessionKey: relayPaired.sessionKey,
      })
      await relayClient.ready
      const relayStat = await relayClient.call("file.stat", { sessionId, path: bigPng })
      expect(relayStat.type).toBe("error")
      expect((relayStat.error as { code?: string }).code).toBe("too_large")
      const relayGet = await relayClient.call("file.get", { sessionId, path: "big.mp4", offset: 0, length: 16 })
      expect(relayGet.type).toBe("error")
      expect((relayGet.error as { code?: string }).code).toBe("too_large")
    } finally {
      directWs?.close()
      relayClient?.close()
      requestIpSpy.mockRestore()
      started.stopRelay()
      started.server.stop(true)
      await started.service.shutdown()
      fakeRelay.stop()
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
