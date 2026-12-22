import { generateKeyPairSync } from "node:crypto"
import { afterEach, describe, expect, test } from "bun:test"
import { createFakeAdapter } from "../adapter/fake"
import { pairDevice } from "../pair"
import { startServer } from "../server"
import { Store } from "../store"
import { type FakeRelay, type RelayPhone, relayPhone, startFakeRelay } from "./fake-relay"
import { identityFrom } from "./identity"
import { RelayLink } from "./link"

class MockMetaSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING
  binaryType = "arraybuffer"
  bufferedAmount = 0
  pings = 0
  constructor(private readonly sent: Array<string | Uint8Array>) {
    super()
    queueMicrotask(() => {
      this.readyState = WebSocket.OPEN
      this.dispatchEvent(new Event("open"))
    })
  }
  send(data: unknown) {
    this.sent.push(data as string | Uint8Array)
  }
  ping() {
    this.pings += 1
    queueMicrotask(() => this.dispatchEvent(new Event("pong")))
  }
  close() {
    this.readyState = WebSocket.CLOSED
    this.dispatchEvent(new CloseEvent("close", { code: 1000, reason: "test" }))
  }
}

let fakeRelay: FakeRelay | null = null
let started: ReturnType<typeof startServer> | null = null
let phone: RelayPhone | null = null
let store: Store | null = null

afterEach(() => {
  phone?.close()
  started?.stopRelay()
  started?.server.stop(true)
  fakeRelay?.stop()
  store?.db.close()
  phone = null
  started = null
  fakeRelay = null
  store = null
})

describe("relay.meta, relay.ping/pong, and triggerProbePing", () => {
  test("RelayLink advertises meta feature, parses relay.meta, answers relay.ping with relay.pong, and clears meta on close", async () => {
    const sent: Array<string | Uint8Array> = []
    let capturedHeaders: Record<string, string> = {}
    let socketRef: MockMetaSocket | null = null
    let healthChanges = 0
    const relay = new RelayLink({
      base: "wss://relay-hk.rudderagents.com",
      identity: identityFrom(generateKeyPairSync("ed25519").privateKey),
      host: {} as never,
      pingIntervalMs: 60_000,
      silenceMs: 120_000,
      onHealthChange: () => {
        healthChanges += 1
      },
      tunnelActive: () => true,
      openSocket: (_url, headers) => {
        capturedHeaders = headers
        socketRef = new MockMetaSocket(sent)
        return socketRef as unknown as WebSocket
      },
    })

    relay.start()
    await Bun.sleep(20)
    expect(capturedHeaders["x-rudder-relay-features"]).toBe("watch,meta")
    expect(socketRef!.pings).toBeGreaterThanOrEqual(1)

    socketRef!.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "relay.meta", node: "hk", nodeRegion: "HK", peerCountry: "us" }),
      }),
    )
    expect(relay.report().node).toBe("hk")
    expect(relay.report().nodeRegion).toBe("HK")
    expect(relay.report().peerCountry).toBe("US")
    expect(relay.report().tunnelActive).toBe(true)
    expect(healthChanges).toBeGreaterThanOrEqual(1)

    socketRef!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "relay.ping", id: "probe-1" }) }))
    expect(sent).toContain(JSON.stringify({ type: "relay.pong", id: "probe-1" }))

    const beforePings = socketRef!.pings
    relay.triggerProbePing()
    expect(socketRef!.pings).toBe(beforePings + 1)

    socketRef!.close()
    expect(relay.report().node).toBeNull()
    expect(relay.report().peerCountry).toBeNull()
    relay.stop()
  })

  test("hello.relay carries linkHealth and relay.probeHealth RPC answers cleanly over relay", async () => {
    store = new Store(":memory:")
    store.seedIfEmpty()
    fakeRelay = startFakeRelay()
    const id = identityFrom(generateKeyPairSync("ed25519").privateKey)
    started = startServer({
      store,
      adapter: createFakeAdapter(),
      host: "127.0.0.1",
      port: 0,
      relay: { identity: id, bases: [fakeRelay.url], minBackoffMs: 10, maxBackoffMs: 50 },
    })
    const deadline = Date.now() + 3_000
    while (started.relayLinks()[0]?.state !== "connected" && Date.now() < deadline) await Bun.sleep(10)
    expect(started.relayLinks()[0]?.state).toBe("connected")

    const paired = pairDevice(store, "iPhone")
    phone = relayPhone({
      relayUrl: fakeRelay.url,
      slotId: id.slotId,
      deviceId: paired.deviceId,
      sessionKey: paired.sessionKey,
    })
    await phone.ready
    const hello = (await phone.call("hello", { device: "iPhone" })) as { result: { relay: { linkHealth?: { base?: string; tunnelActive?: boolean } } } }
    expect(hello.result.relay.linkHealth?.base).toBe(fakeRelay.url)
    expect(typeof hello.result.relay.linkHealth?.tunnelActive).toBe("boolean")

    const probe = (await phone.call("relay.probeHealth", {})) as { result: { linkHealth?: { base?: string } } }
    expect(probe.result.linkHealth?.base).toBe(fakeRelay.url)
  })
})
