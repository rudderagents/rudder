import { generateKeyPairSync, randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { connect as netConnect, createServer as netCreateServer, type Server as NetServer, type Socket as NetSocket } from "node:net"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createFakeAdapter } from "../adapter/fake"
import { pairDevice } from "../pair"
import { startServer } from "../server"
import { Store } from "../store"
import type { RelayConn } from "./conn"
import { SecureChannel } from "./frame"
import { identityFrom, type RelayIdentity } from "./identity"
import { RelayLink } from "./link"
import { NoiseHandshake, relayPrologue, relayPsk } from "./noise"

type RelayNodeStats = {
  slots: number
  phones: number
  hits: number
  daemonTimes: number
  spent: number
  meters: number
  watchHits: number
}

type RelayNodeHandle = {
  url: string
  stop: () => void
  stats: () => RelayNodeStats
}

type StartRelayNodeFn = (options: { keys: string; hostname?: string; port?: number }) => RelayNodeHandle
type SignAccessTokenFn = (
  privateKey: CryptoKey,
  kid: string,
  claims: { sub: string; tier: "pro" | "free"; slots: string[]; ttlSeconds: number },
  nowMs?: number,
) => Promise<{ token: string }>

// Loaded dynamically like fixtures/verify-pass.ts so rudderd's tsconfig stays scoped to rudderd/src.
// Skipped in the public daemon-only repository where server/ is absent.
const MONOREPO_RELAY_NODE = join(import.meta.dir, "../../../server/relay-node/src/server.ts")
const MONOREPO_RELAY_JWT = join(import.meta.dir, "../../../server/relay/src/jwt.ts")
const hasMonorepoRelay = existsSync(MONOREPO_RELAY_NODE) && existsSync(MONOREPO_RELAY_JWT)
const startRelayNode = hasMonorepoRelay
  ? ((await import(MONOREPO_RELAY_NODE)) as { startRelayNode: StartRelayNodeFn }).startRelayNode
  : (() => { throw new Error("monorepo relay-node is not present") }) as StartRelayNodeFn
const signAccessToken = hasMonorepoRelay
  ? ((await import(MONOREPO_RELAY_JWT)) as { signAccessToken: SignAccessTokenFn }).signAccessToken
  : (async () => { throw new Error("monorepo relay jwt helper is not present") }) as SignAccessTokenFn

const TOKEN_KEYS_PROMISE = crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as unknown as Promise<CryptoKeyPair>

async function makeRelayAuth(slotId: string, sub = "chaos-sub"): Promise<{ keysJson: string; token: string }> {
  const pair = await TOKEN_KEYS_PROMISE
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const keysJson = JSON.stringify({ k1: Buffer.from(rawPub).toString("base64url") })
  const signed = await signAccessToken(pair.privateKey, "k1", { sub, tier: "pro", slots: [slotId], ttlSeconds: 300 }, Date.now())
  return { keysJson, token: signed.token }
}

function makeIdentity(): RelayIdentity {
  return identityFrom(generateKeyPairSync("ed25519").privateKey)
}

async function until(check: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(5)
  }
}

type ProxyPair = {
  client: NetSocket
  upstream: NetSocket | null
  timers: Set<ReturnType<typeof setTimeout>>
}

type RequestTimings = {
  /** Timestamp (ms) when the first inbound chunk after mark() reached the daemon socket. */
  deliveredToDaemonMs: number
  /** Timestamp (ms) when the daemon's first reply chunk arrived at the proxy. */
  receivedFromDaemonMs: number
  /** Timestamp (ms) when the daemon's reply chunk was forwarded to relay-node after proxy delay. */
  forwardedToRelayMs: number
}

type TcpChaosProxy = {
  port: number
  wsUrl: string
  markRequestWindow(): void
  requestTimings(): RequestTimings
  setOneWayDelayMs(ms: number): void
  setBlackhole(enabled: boolean): void
  pauseClientReads(paused: boolean): void
  dropAll(): void
  close(): Promise<void>
}

async function startTcpChaosProxy(targetPort: number, initialOneWayDelayMs = 0): Promise<TcpChaosProxy> {
  let oneWayDelayMs = initialOneWayDelayMs
  let blackholed = false
  let clientReadsPaused = false
  let windowActive = false
  let deliveredToDaemonMs = 0
  let receivedFromDaemonMs = 0
  let forwardedToRelayMs = 0
  const pairs = new Set<ProxyPair>()

  function scheduleFifo(
    write: (chunk: Buffer) => void,
    timers: Set<ReturnType<typeof setTimeout>>,
  ): (chunk: Buffer) => void {
    const queue: { due: number; chunk: Buffer }[] = []
    let headTimer: ReturnType<typeof setTimeout> | null = null

    const armHead = (waitMs: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        headTimer = null
        flush()
      }, Math.max(0, waitMs))
      timer.unref?.()
      headTimer = timer
      timers.add(timer)
    }

    const flush = () => {
      if (blackholed) {
        queue.length = 0
        return
      }
      const now = performance.now()
      while (queue.length > 0 && queue[0]!.due <= now) {
        write(queue.shift()!.chunk)
      }
      if (queue.length > 0 && !headTimer) {
        armHead(queue[0]!.due - performance.now())
      }
    }

    return (chunk: Buffer) => {
      if (blackholed) return
      const delay = oneWayDelayMs
      if (delay <= 0 && queue.length === 0) {
        write(chunk)
        return
      }
      const now = performance.now()
      const tailDue = queue.length > 0 ? queue[queue.length - 1]!.due : 0
      queue.push({ due: Math.max(now + delay, tailDue), chunk })
      if (!headTimer) {
        armHead(queue[0]!.due - now)
      }
    }
  }

  function cleanupPair(pair: ProxyPair): void {
    if (!pairs.delete(pair)) return
    for (const timer of pair.timers) clearTimeout(timer)
    pair.timers.clear()
    if (!pair.client.destroyed) pair.client.destroy()
    if (pair.upstream && !pair.upstream.destroyed) pair.upstream.destroy()
  }

  const server: NetServer = netCreateServer((client) => {
    client.setNoDelay(true)
    const pair: ProxyPair = { client, upstream: null, timers: new Set() }
    pairs.add(pair)
    if (clientReadsPaused) client.pause()

    if (blackholed) {
      // Accept TCP but never dial upstream: models a half-open/blackholed dial stuck in CONNECTING.
      client.on("data", () => {})
      client.on("close", () => cleanupPair(pair))
      client.on("error", () => cleanupPair(pair))
      return
    }

    const upstream = netConnect({ host: "127.0.0.1", port: targetPort })
    upstream.setNoDelay(true)
    pair.upstream = upstream

    const toUpstream = scheduleFifo((chunk) => {
      if (!upstream.destroyed) {
        if (windowActive && receivedFromDaemonMs > 0 && forwardedToRelayMs === 0) {
          forwardedToRelayMs = performance.now()
        }
        upstream.write(chunk)
      }
    }, pair.timers)
    const toClient = scheduleFifo((chunk) => {
      if (!client.destroyed) {
        if (windowActive && deliveredToDaemonMs === 0) {
          deliveredToDaemonMs = performance.now()
        }
        client.write(chunk)
      }
    }, pair.timers)

    client.on("data", (chunk: Buffer) => {
      if (windowActive && deliveredToDaemonMs > 0 && receivedFromDaemonMs === 0) {
        receivedFromDaemonMs = performance.now()
      }
      toUpstream(Buffer.from(chunk))
    })
    upstream.on("data", (chunk: Buffer) => {
      toClient(Buffer.from(chunk))
    })

    const teardown = () => cleanupPair(pair)
    client.on("close", teardown)
    client.on("error", teardown)
    upstream.on("close", teardown)
    upstream.on("error", teardown)
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  server.unref()
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("unexpected TCP proxy address")

  return {
    port: address.port,
    wsUrl: `ws://127.0.0.1:${address.port}`,
    markRequestWindow() {
      windowActive = true
      deliveredToDaemonMs = 0
      receivedFromDaemonMs = 0
      forwardedToRelayMs = 0
    },
    requestTimings() {
      return { deliveredToDaemonMs, receivedFromDaemonMs, forwardedToRelayMs }
    },
    setOneWayDelayMs(ms) {
      oneWayDelayMs = ms
    },
    setBlackhole(enabled) {
      blackholed = enabled
    },
    pauseClientReads(paused) {
      clientReadsPaused = paused
      for (const pair of pairs) {
        if (pair.client.destroyed) continue
        if (paused) pair.client.pause()
        else pair.client.resume()
      }
    },
    dropAll() {
      for (const pair of [...pairs]) cleanupPair(pair)
    },
    async close() {
      for (const pair of [...pairs]) cleanupPair(pair)
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

type ChaosPhone = {
  ready: Promise<void>
  closed: Promise<{ code: number; reason: string }>
  isClosed: () => boolean
  events: Record<string, unknown>[]
  call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  nextEvent(predicate: (frame: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>
  close(): void
}

function connectChaosPhone(options: {
  relayUrl: string
  slotId: string
  deviceId: string
  sessionKey: string
  token: string
  timeoutMs?: number
}): ChaosPhone {
  const waitMs = options.timeoutMs ?? 8000
  const deadline = <T>(promise: Promise<T>, label: string, ms = waitMs): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`chaos phone: no ${label} within ${ms} ms`)), ms)
      timer.unref?.()
    })
    return Promise.race([promise, late]).finally(() => clearTimeout(timer))
  }

  const query = new URLSearchParams({ slot: options.slotId, device: options.deviceId })
  const ws = new WebSocket(`${options.relayUrl}/v1/phone?${query}`, {
    headers: { authorization: `Bearer ${options.token}` },
  } as never)
  ws.binaryType = "arraybuffer"

  const handshake = new NoiseHandshake("initiator", {
    psk: relayPsk(options.sessionKey),
    prologue: relayPrologue(options.slotId, options.deviceId),
  })
  let channel: SecureChannel | null = null
  let closedFlag = false
  const events: Record<string, unknown>[] = []
  const waiting = new Map<string, { resolve: (frame: Record<string, unknown>) => void; reject: (error: Error) => void }>()
  const watchers: {
    predicate: (frame: Record<string, unknown>) => boolean
    resolve: (frame: Record<string, unknown>) => void
    reject: (error: Error) => void
  }[] = []

  let markReady: () => void = () => {}
  let failReady: (error: Error) => void = () => {}
  const ready = deadline(
    new Promise<void>((resolve, reject) => {
      markReady = resolve
      failReady = reject
    }),
    "handshake",
  )
  ready.catch(() => {})

  const closing = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (event) => {
      closedFlag = true
      const closeError = new Error(`closed ${event.code} (${event.reason})`)
      failReady(new Error(`closed ${event.code} (${event.reason}) before handshake`))
      for (const pending of waiting.values()) pending.reject(closeError)
      waiting.clear()
      for (const watcher of watchers.splice(0)) watcher.reject(closeError)
      resolve({ code: event.code, reason: event.reason })
    })
  })

  ws.addEventListener("open", () => {
    ws.send(handshake.writeMessage())
  })

  ws.addEventListener("message", (event) => {
    const bytes = Buffer.from(event.data as ArrayBuffer)
    if (!channel) {
      handshake.readMessage(bytes)
      const split = handshake.split()
      channel = new SecureChannel(split.send, split.receive)
      markReady()
      return
    }
    const frame = channel.open(bytes)
    if (!frame) return
    const parsed = JSON.parse(frame.toString("utf8")) as Record<string, unknown>
    const id = String(parsed.id ?? "")
    const pending = waiting.get(id)
    if (pending && (parsed.type === "result" || parsed.type === "error")) {
      waiting.delete(id)
      pending.resolve(parsed)
      return
    }
    events.push(parsed)
    for (const [index, watcher] of watchers.entries()) {
      if (!watcher.predicate(parsed)) continue
      watchers.splice(index, 1)
      watcher.resolve(parsed)
      break
    }
  })

  let counter = 0
  return {
    ready,
    get closed() {
      return deadline(closing, "close")
    },
    isClosed: () => closedFlag,
    events,
    call(method, params = {}) {
      const id = `c${++counter}`
      return deadline(
        new Promise((resolve, reject) => {
          if (closedFlag) {
            reject(new Error(`cannot invoke ${method}: phone socket already closed`))
            return
          }
          waiting.set(id, { resolve, reject })
          for (const msg of channel!.seal(JSON.stringify({ v: 1, id, type: "invoke", method, params }))) ws.send(msg)
        }),
        `reply to ${method}`,
      )
    },
    nextEvent(predicate, timeoutMs = waitMs) {
      const found = events.find(predicate)
      if (found) return Promise.resolve(found)
      if (closedFlag) return Promise.reject(new Error("cannot await event: phone socket already closed"))
      return deadline(new Promise((resolve, reject) => watchers.push({ predicate, resolve, reject })), "matching event", timeoutMs)
    },
    close() {
      if (!closedFlag) ws.close(1000)
    },
  }
}

let savedPublicHost: string | undefined
let activeNode: RelayNodeHandle | null = null
let activeProxy: TcpChaosProxy | null = null
let activeServer: ReturnType<typeof startServer> | null = null
let activeStore: Store | null = null
let activeLink: RelayLink | null = null
const activePhones: ChaosPhone[] = []

beforeEach(() => {
  savedPublicHost = process.env.RELAY_PUBLIC_HOST
  delete process.env.RELAY_PUBLIC_HOST
})

afterEach(async () => {
  for (const phone of activePhones.splice(0)) phone.close()
  activeLink?.stop()
  activeLink = null
  if (activeServer) {
    activeServer.service.stopScheduler()
    activeServer.perf.stop()
    activeServer.processWatchdog.stop()
    activeServer.stopRelay()
    activeServer.stopAccountDevices()
    activeServer.hub.close()
    activeServer.server.stop(true)
    activeServer = null
  }
  activeStore?.close()
  activeStore = null
  await activeProxy?.close()
  activeProxy = null
  activeNode?.stop()
  activeNode = null
  if (savedPublicHost === undefined) delete process.env.RELAY_PUBLIC_HOST
  else process.env.RELAY_PUBLIC_HOST = savedPublicHost
})

describe.skipIf(!hasMonorepoRelay)("relay weak-network and chaos integration", () => {
  test("300ms RTT proxy: Noise handshake and hello complete with <100ms server-side hello processing", async () => {
    const id = makeIdentity()
    const { keysJson, token } = await makeRelayAuth(id.slotId, "sub-rtt")
    activeNode = startRelayNode({ keys: keysJson, hostname: "127.0.0.1", port: 0 })
    const nodePort = Number(new URL(activeNode.url).port)
    const oneWayDelayMs = 150
    const injectedRttMs = oneWayDelayMs * 2
    activeProxy = await startTcpChaosProxy(nodePort, oneWayDelayMs)

    const store = new Store(":memory:")
    activeStore = store
    store.seedIfEmpty()
    const device = pairDevice(store, "Chaos iPhone")

    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      relay: { bases: [activeProxy.wsUrl], identity: id, minBackoffMs: 20, maxBackoffMs: 100 },
      adapter: createFakeAdapter(),
    })
    activeServer = started

    await until(() => started.relayLinks()[0]?.state === "connected", "daemon connected over 300ms RTT proxy")

    const phone = connectChaosPhone({
      relayUrl: activeNode.url,
      slotId: id.slotId,
      deviceId: device.deviceId,
      sessionKey: device.sessionKey,
      token,
    })
    activePhones.push(phone)
    await phone.ready

    activeProxy.markRequestWindow()
    const helloStart = performance.now()
    const reply = await phone.call("hello", { lastEventId: 0 })
    const helloElapsedMs = performance.now() - helloStart
    const timings = activeProxy.requestTimings()
    const daemonProcessingMs = timings.receivedFromDaemonMs - timings.deliveredToDaemonMs
    const actualWireDelayMs = (timings.deliveredToDaemonMs - helloStart) + (timings.forwardedToRelayMs - timings.receivedFromDaemonMs)

    expect(reply.type).toBe("result")
    // Confirm traffic genuinely traversed the 300 ms RTT proxy.
    expect(helloElapsedMs).toBeGreaterThanOrEqual(injectedRttMs - 25)
    expect(timings.deliveredToDaemonMs).toBeGreaterThan(0)
    expect(timings.receivedFromDaemonMs).toBeGreaterThanOrEqual(timings.deliveredToDaemonMs)
    expect(timings.forwardedToRelayMs).toBeGreaterThanOrEqual(timings.receivedFromDaemonMs)
    // Excluding actual wire RTT through the proxy, rudderd hello processing must stay under 100 ms.
    expect(daemonProcessingMs).toBeLessThan(100)
    expect(helloElapsedMs - actualWireDelayMs).toBeLessThan(100)
  }, 10_000)

  test("1.2s TCP drop/blackhole: RelayLink force-terminates stale dial, recovers cleanly, and serves phone with zero 4404", async () => {
    const id = makeIdentity()
    const { keysJson, token } = await makeRelayAuth(id.slotId, "sub-drop")
    activeNode = startRelayNode({ keys: keysJson, hostname: "127.0.0.1", port: 0 })
    const nodePort = Number(new URL(activeNode.url).port)
    activeProxy = await startTcpChaosProxy(nodePort, 0)

    const store = new Store(":memory:")
    activeStore = store
    store.seedIfEmpty()
    const device = pairDevice(store, "Recovery iPhone")

    activeServer = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      relay: { bases: [activeProxy.wsUrl], identity: id, minBackoffMs: 20, maxBackoffMs: 80 },
      adapter: createFakeAdapter(),
    })
    const link = activeServer.relayLinks()[0]!
    await until(() => link.state === "connected", "initial daemon connect")

    const beforePhone = connectChaosPhone({
      relayUrl: activeNode.url,
      slotId: id.slotId,
      deviceId: device.deviceId,
      sessionKey: device.sessionKey,
      token,
    })
    activePhones.push(beforePhone)
    await beforePhone.ready
    expect((await beforePhone.call("hello", { lastEventId: 0 })).type).toBe("result")

    // Simulate a 1.2 s transient TCP drop followed by a blackholed half-open CONNECTING attempt.
    activeProxy.setBlackhole(true)
    activeProxy.dropAll()
    const beforeClosed = await beforePhone.closed
    expect(beforeClosed.code).toBe(4502)

    // RelayLink backs off briefly (20 ms) and enters CONNECTING against the blackholed proxy.
    await until(() => link.state === "connecting", "daemon stuck in connecting during blackhole")

    // Wait past STALE_CONNECT_MS (1000 ms) so total outage is ~1.2 s, then lift the blackhole
    // WITHOUT closing the stalled socket — proving RelayLink force-terminates it instead of waiting 15 s.
    await Bun.sleep(1150)
    activeProxy.setBlackhole(false)

    const recoverStart = performance.now()
    link.probeOrReconnect(200)
    await until(() => link.state === "connected", "daemon fast recovery after blackhole", 2000)
    expect(performance.now() - recoverStart).toBeLessThan(1500)

    // Immediately after daemon returns, a phone connects with zero 4404 and completes Noise + hello.
    const afterPhone = connectChaosPhone({
      relayUrl: activeNode.url,
      slotId: id.slotId,
      deviceId: device.deviceId,
      sessionKey: device.sessionKey,
      token,
    })
    activePhones.push(afterPhone)
    await afterPhone.ready
    const hello = await afterPhone.call("hello", { lastEventId: 0 })
    expect(hello.type).toBe("result")
    expect(afterPhone.isClosed()).toBe(false)
    expect(activeNode.stats()).toMatchObject({ slots: 1, phones: 1 })
  }, 10_000)

  test("constrained uplink backpressure: heavy Phone A closes 4013 while light Phone B stays live with zero 4502 drop", async () => {
    const id = makeIdentity()
    const { keysJson, token } = await makeRelayAuth(id.slotId, "sub-bp")
    activeNode = startRelayNode({ keys: keysJson, hostname: "127.0.0.1", port: 0 })
    const nodePort = Number(new URL(activeNode.url).port)
    activeProxy = await startTcpChaosProxy(nodePort, 0)

    const keyA = randomBytes(32).toString("hex")
    const keyB = randomBytes(32).toString("hex")
    const keysByDevice = new Map<string, string>([
      ["phone-heavy", keyA],
      ["phone-light", keyB],
    ])
    const connsByDevice = new Map<string, RelayConn>()

    activeLink = new RelayLink({
      base: activeProxy.wsUrl,
      identity: id,
      minBackoffMs: 20,
      maxBackoffMs: 100,
      maxBufferedBytes: 256 * 1024,
      perConnBufferedShare: 64 * 1024,
      host: {
        deviceKey: (deviceId) => keysByDevice.get(deviceId) ?? null,
        pairingToken: () => "unused-pairing-token",
        ready: (conn) => {
          connsByDevice.set(conn.info.deviceId, conn)
        },
        text: (conn, raw) => {
          const parsed = JSON.parse(raw) as { id?: string; method?: string }
          if (parsed.method === "ping") {
            conn.send(JSON.stringify({ v: 1, id: parsed.id, type: "result", result: { pong: true, device: conn.info.deviceId } }))
          }
        },
        closed: () => {},
      },
    })
    activeLink.start()
    await until(() => activeLink!.state === "connected", "RelayLink connected to relay-node")

    const phoneA = connectChaosPhone({
      relayUrl: activeNode.url,
      slotId: id.slotId,
      deviceId: "phone-heavy",
      sessionKey: keyA,
      token,
    })
    const phoneB = connectChaosPhone({
      relayUrl: activeNode.url,
      slotId: id.slotId,
      deviceId: "phone-light",
      sessionKey: keyB,
      token,
    })
    activePhones.push(phoneA, phoneB)
    await Promise.all([phoneA.ready, phoneB.ready])
    // Confirm both Noise sessions with an initial transport message so RelayConn fires host.ready().
    await Promise.all([phoneA.call("ping"), phoneB.call("ping")])
    await until(() => connsByDevice.has("phone-heavy") && connsByDevice.has("phone-light"), "both RelayConns ready")

    const connA = connsByDevice.get("phone-heavy")!
    const connB = connsByDevice.get("phone-light")!

    // Pause daemon->relay TCP reads at the proxy to simulate a stalled/constrained uplink,
    // then flood heavy Phone A until RelayLink isolates and closes Phone A with 4013.
    activeProxy.pauseClientReads(true)
    const heavyPayload = JSON.stringify({ type: "event", event: "blob", data: "x".repeat(48 * 1024) })
    let sentChunks = 0
    const maxChunks = 512
    while (!connA.isClosed && sentChunks < maxChunks) {
      connA.send(heavyPayload)
      sentChunks += 1
    }
    expect(connA.isClosed).toBe(true)

    // Light Phone B must still be allowed to queue a small frame during/after shedding Phone A.
    connB.send(JSON.stringify({ type: "event", event: "keepalive", seq: 1 }))

    // Unpause the constrained uplink so queued frames + CLOSE(4013) drain to real relay-node.
    activeProxy.pauseClientReads(false)

    const closedA = await phoneA.closed
    expect(closedA.code).toBe(4013)

    const keepalive = await phoneB.nextEvent((frame) => frame.event === "keepalive")
    expect(keepalive).toMatchObject({ event: "keepalive", seq: 1 })

    const pongB = await phoneB.call("ping")
    expect(pongB).toMatchObject({ type: "result", result: { pong: true, device: "phone-light" } })
    expect(phoneB.isClosed()).toBe(false)

    // Daemon link stayed up the entire time — zero 4502 drop.
    expect(activeLink.state).toBe("connected")
    expect(activeLink.report().lastClose).toBeNull()
    expect(activeNode.stats()).toMatchObject({ slots: 1, phones: 1 })
  }, 10_000)
})
