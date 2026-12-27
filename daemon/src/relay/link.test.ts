import { describe, expect, jest, test } from "bun:test"
import { APP_VERSION } from "../config"
import type { RelayConnHost } from "./conn"
import type { RelayIdentity } from "./identity"
import { MAX_RELAY_CONNS, RelayLink, type RelayLinkState } from "./link"
import { decodeMux, encodeMux, parseClose, RelayClose } from "./mux"
import type { WatchHttpFrame, WatchHttpResult, WatchPairFrame, WatchPairResult } from "../watch/relay-envelope"

/** A socket that opens and then hears nothing unless the test says so: the half-open path a NAT leaves behind. */
class SilentSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING
  binaryType = "arraybuffer"
  pings = 0
  closed: { code?: number; reason?: string } | null = null
  bufferedAmount = 0
  constructor(public answersPing: boolean) {
    super()
    queueMicrotask(() => {
      this.readyState = WebSocket.OPEN
      this.dispatchEvent(new Event("open"))
    })
  }
  ping() {
    this.pings += 1
    if (this.answersPing) queueMicrotask(() => this.dispatchEvent(new Event("pong")))
  }
  send(_frame?: unknown) {}
  close(code?: number, reason?: string) {
    // A dead peer never answers the close handshake, so no close event fires.
    this.closed = { code, reason }
    this.readyState = WebSocket.CLOSING
  }
}

const identity = { slotId: "slot", sign: () => ({}) } as unknown as RelayIdentity
const host = {} as RelayConnHost

function link(answersPing: boolean, sockets: SilentSocket[], states: RelayLinkState[], maxBackoffMs = 10, logs: string[] = [], minStableOpenMs?: number) {
  return new RelayLink({
    base: "wss://relay.test",
    identity,
    host,
    pingIntervalMs: 40,
    silenceMs: 400,
    minBackoffMs: 10,
    maxBackoffMs,
    minStableOpenMs,
    openSocket: () => {
      const socket = new SilentSocket(answersPing)
      sockets.push(socket)
      return socket as unknown as WebSocket
    },
    onState: (state) => states.push(state),
    log: (line) => logs.push(line),
  })
}

describe("relay link liveness", () => {
  test("a link that hears no pong is closed and redialed", async () => {
    const sockets: SilentSocket[] = []
    const states: RelayLinkState[] = []
    const logs: string[] = []
    const relay = link(false, sockets, states, 10, logs)
    relay.start()
    await Bun.sleep(1000)
    relay.stop()
    expect(sockets.length).toBeGreaterThanOrEqual(2)
    expect(sockets[0]?.pings).toBeGreaterThan(0)
    expect(sockets[0]?.closed).toEqual({ code: 4000, reason: "relay silent" })
    expect(logs.some((line) => /^relay wss:\/\/relay\.test: silent for \d+ ms, reconnecting \(closing 4000 relay silent\)$/.test(line))).toBe(true)
    expect(states.slice(0, 4)).toEqual(["connecting", "connected", "waiting", "connecting"])
  })

  test("pongs keep the link up", async () => {
    const sockets: SilentSocket[] = []
    const states: RelayLinkState[] = []
    const relay = link(true, sockets, states)
    relay.start()
    await Bun.sleep(700)
    expect(sockets.length).toBe(1)
    expect(sockets[0]?.closed).toBeNull()
    expect(relay.state).toBe("connected")
    relay.stop()
  })

  test("any inbound frame counts as heard", async () => {
    const sockets: SilentSocket[] = []
    const relay = link(false, sockets, [])
    relay.start()
    const feed = setInterval(() => {
      sockets[0]?.dispatchEvent(new MessageEvent("message", { data: "noise" }))
    }, 15)
    await Bun.sleep(700)
    clearInterval(feed)
    expect(sockets.length).toBe(1)
    expect(sockets[0]?.closed).toBeNull()
    relay.stop()
  })

  test("a relay that accepts and stays silent keeps backing off", async () => {
    const sockets: SilentSocket[] = []
    const relay = link(false, sockets, [], 10_000)
    relay.start()
    await Bun.sleep(1200)
    relay.stop()
    expect(sockets.length).toBeGreaterThanOrEqual(2)
    expect((relay as unknown as { backoffMs: number }).backoffMs).toBeGreaterThan(20)
  })

  test("an answered link starts the backoff over only after staying open past minStableOpenMs", async () => {
    const sockets: SilentSocket[] = []
    const relay = link(true, sockets, [], 10_000, [], 50)
    relay.start()
    await Bun.sleep(200)
    relay.stop()
    expect((relay as unknown as { backoffMs: number }).backoffMs).toBe(10)
  })
})

describe("relay link reconnectNow", () => {
  test("reconnectNow redials at once with backoff reset", async () => {
    const sockets: SilentSocket[] = []
    const relay = link(true, sockets, [], 10_000)
    relay.start()
    await Bun.sleep(20)
    expect(relay.state).toBe("connected")
    ;(relay as unknown as { backoffMs: number }).backoffMs = 8000
    relay.reconnectNow()
    expect(sockets.length).toBe(2)
    expect(sockets[0]?.closed).toEqual({ code: 4010, reason: "network changed" })
    expect(relay.report().lastClose).toEqual({ code: 4010, reason: "network changed", at: expect.any(Number) })
    expect((relay as unknown as { backoffMs: number }).backoffMs).toBe(10)
    await Bun.sleep(20)
    expect(relay.state).toBe("connected")
    relay.stop()
  })

  test("reconnectNow cuts a pending backoff wait short", async () => {
    const sockets: SilentSocket[] = []
    // Fail the dial: a socket that never opens leaves the link waiting after a throw.
    let fail = true
    const waiting = new RelayLink({
      base: "wss://relay.test",
      identity,
      host,
      minBackoffMs: 60_000,
      openSocket: () => {
        if (fail) throw new Error("no route")
        const socket = new SilentSocket(true)
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })
    waiting.start()
    expect(waiting.state).toBe("waiting")
    fail = false
    waiting.reconnectNow()
    await Bun.sleep(20)
    expect(sockets.length).toBe(1)
    expect(waiting.state).toBe("connected")
    waiting.stop()
  })

  test("reconnectNow does nothing when stopped", () => {
    const sockets: SilentSocket[] = []
    const relay = link(true, sockets, [])
    relay.reconnectNow()
    expect(sockets.length).toBe(0)
    expect(relay.state).toBe("stopped")
    expect(relay.report().lastClose).toBeNull()
  })

  test("defaults ping every 6 s, silence at 15 s, and probe timeout at 4.5 s", () => {
    const relay = new RelayLink({ base: "wss://relay.test", identity, host }) as unknown as {
      pingIntervalMs: number
      silenceMs: number
      probeTimeoutMs: number
    }
    expect(relay.pingIntervalMs).toBe(6_000)
    expect(relay.silenceMs).toBe(15_000)
    expect(relay.probeTimeoutMs).toBe(4_500)
  })

  test("force close prefers terminate() while graceful stop calls close(), and error events are logged sanitized", async () => {
    const logs: string[] = []
    const terminated: number[] = []
    const closed: Array<{ code?: number; reason?: string }> = []
    const sockets: Array<SilentSocket & { terminate: () => void }> = []
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host,
      pingIntervalMs: 50,
      silenceMs: 500,
      minBackoffMs: 10,
      maxBackoffMs: 50,
      openSocket: () => {
        const socket = new SilentSocket(true) as SilentSocket & { terminate: () => void }
        const index = sockets.length
        socket.terminate = () => {
          terminated.push(index)
          socket.readyState = WebSocket.CLOSED
        }
        const origClose = socket.close.bind(socket)
        socket.close = (code?: number, reason?: string) => {
          closed.push({ code, reason })
          origClose(code, reason)
        }
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
      log: (line) => logs.push(line),
    })
    relay.start()
    await Bun.sleep(20)
    // Error event logs sanitized message with secrets redacted (incl. v2 signature, auth header, URL userinfo) and length bounded.
    const errEvent = Object.assign(new Event("error"), {
      message:
        "TLS https://u:pwSecret@p.test ?token=secret123&pass=myPass Authorization: Basic cHJveHk6cGFzcw== Bearer supersecret x-rudder-signature-2: v2SigSecret99\n" +
        "x".repeat(300),
    })
    sockets[0]!.dispatchEvent(errEvent)
    const errLine = logs.find((line) => line.includes("socket error"))
    expect(errLine).toBeDefined()
    for (const secret of ["pwSecret", "secret123", "myPass", "cHJveHk6cGFzcw==", "supersecret", "v2SigSecret99"]) {
      expect(errLine).not.toContain(secret)
    }
    expect(errLine).toContain("https://[redacted]@p.test")
    expect(errLine).toContain("Authorization: [redacted]")
    expect(errLine).toContain("Bearer [redacted]")
    expect(errLine).toContain("x-rudder-signature-2: [redacted]")
    expect(errLine!.endsWith("…)")).toBe(true)

    // Forced reconnect terminates the dead socket instead of waiting on graceful close handshake.
    relay.reconnectNow()
    expect(terminated).toEqual([0])
    expect(closed).toEqual([])

    await Bun.sleep(20)
    // Graceful stop calls close(1000, "daemon stopping") and does not call terminate().
    relay.stop()
    expect(terminated).toEqual([0])
    expect(closed).toEqual([{ code: 1000, reason: "daemon stopping" }])
  })

  test("pingFailed during tick terminates the socket instead of leaking it", async () => {
    let terminated = 0
    const sockets: SilentSocket[] = []
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host,
      pingIntervalMs: 20,
      silenceMs: 500,
      minBackoffMs: 5_000,
      maxBackoffMs: 10_000,
      openSocket: () => {
        const socket = new SilentSocket(true) as SilentSocket & { terminate: () => void }
        socket.ping = () => {
          throw new Error("EPIPE")
        }
        socket.terminate = () => {
          terminated += 1
          socket.readyState = WebSocket.CLOSED
        }
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })
    relay.start()
    await Bun.sleep(60)
    expect(terminated).toBe(1)
    expect(relay.state).toBe("waiting")
    relay.stop()
  })
})

describe("relay link backpressure log", () => {
  test("a data frame past maxBufferedBytes is refused and logged", async () => {
    const sockets: SilentSocket[] = []
    const logs: string[] = []
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host,
      maxBufferedBytes: 100,
      openSocket: () => {
        const socket = new SilentSocket(true)
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
      log: (line) => logs.push(line),
    })
    relay.start()
    await Bun.sleep(20)
    sockets[0]!.bufferedAmount = 101
    const sendRaw = (relay as unknown as { sendRaw(frame: Buffer): boolean }).sendRaw.bind(relay)
    expect(sendRaw(encodeMux("data", 9, Buffer.from("x")))).toBe(false)
    expect(logs).toEqual(["relay wss://relay.test: phone connection 9 closed 4013 (send buffer full, 101 bytes buffered)"])
    // A close frame always goes, even when the buffer is full.
    expect(sendRaw(encodeMux("close", 9))).toBe(true)
    relay.stop()
  })

  test("connect timeout aborts a stuck CONNECTING socket and schedules retry", async () => {
    const created: Array<{ readyState: number; closed: { code?: number; reason?: string } | null }> = []
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host,
      connectTimeoutMs: 30,
      minBackoffMs: 15,
      maxBackoffMs: 30,
      openSocket: () => {
        const socket = new EventTarget() as unknown as SilentSocket
        socket.readyState = WebSocket.CONNECTING
        socket.binaryType = "arraybuffer"
        socket.closed = null
        socket.close = (code?: number, reason?: string) => {
          socket.closed = { code, reason }
          socket.readyState = WebSocket.CLOSED
        }
        created.push(socket)
        return socket as unknown as WebSocket
      },
    })
    relay.start()
    await Bun.sleep(50)
    expect(created.length).toBeGreaterThanOrEqual(1)
    expect(created[0]?.closed).toEqual({ code: 4000, reason: "connect timeout" })
    relay.stop()
  })

  test("probeOrReconnect keeps a healthy socket open and redials a silent one", async () => {
    const sockets: SilentSocket[] = []
    const relay = link(true, sockets, [])
    relay.start()
    await Bun.sleep(20)
    relay.probeOrReconnect(50)
    await Bun.sleep(80)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]?.closed).toBeNull()

    sockets[0]!.answersPing = false
    relay.probeOrReconnect(30)
    await Bun.sleep(60)
    expect(sockets.length).toBeGreaterThanOrEqual(2)
    expect(sockets[0]?.closed).toEqual({ code: 4010, reason: "network changed" })
    relay.stop()
  })

  test("a previously heard link that goes silent redials immediately without waiting for backoff", async () => {
    const sockets: SilentSocket[] = []
    const states: RelayLinkState[] = []
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host,
      pingIntervalMs: 25,
      silenceMs: 60,
      minBackoffMs: 5_000,
      maxBackoffMs: 10_000,
      openSocket: () => {
        const socket = new SilentSocket(sockets.length === 0)
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
      onState: (state) => states.push(state),
    })
    relay.start()
    await Bun.sleep(40)
    expect(sockets).toHaveLength(1)
    sockets[0]!.answersPing = false
    await Bun.sleep(100)
    expect(sockets.length).toBeGreaterThanOrEqual(2)
    relay.stop()
  })

  test("sendRaw returns false for a non-open socket on data frames", async () => {
    const sockets: SilentSocket[] = []
    const relay = link(true, sockets, [])
    relay.start()
    await Bun.sleep(20)
    sockets[0]!.readyState = WebSocket.CLOSED
    const sendRaw = (relay as unknown as { sendRaw(frame: Buffer): boolean }).sendRaw.bind(relay)
    expect(sendRaw(encodeMux("data", 9, Buffer.from("x")))).toBe(false)
    expect(sendRaw(encodeMux("close", 9))).toBe(true)
    relay.stop()
  })
})

describe("relay link connection cap", () => {
  test("opens beyond MAX_RELAY_CONNS are refused with 4429 and never constructed", async () => {
    const sockets: SilentSocket[] = []
    const sent: Buffer[] = []
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host,
      openSocket: () => {
        const socket = new SilentSocket(true)
        socket.send = (frame?: unknown) => void sent.push(Buffer.from(frame as Uint8Array))
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })
    relay.start()
    await Bun.sleep(20)
    const handle = (relay as unknown as { handle(data: ArrayBuffer): void }).handle.bind(relay)
    const open = (id: number) => {
      const frame = encodeMux("open", id, Buffer.from(JSON.stringify({ deviceId: "", tier: "pro" })))
      handle(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer)
    }
    sent.length = 0
    for (let id = 1; id <= MAX_RELAY_CONNS + 1; id++) open(id)
    const conns = (relay as unknown as { conns: Map<number, unknown> }).conns
    expect(conns.size).toBe(MAX_RELAY_CONNS)
    expect(sent.length).toBe(1)
    const refusal = decodeMux(sent[0]!)
    expect(refusal.type).toBe("close")
    expect(refusal.connId).toBe(MAX_RELAY_CONNS + 1)
    expect(parseClose(refusal.payload).code).toBe(RelayClose.full)
    relay.stop()
  })
})

describe("relay link watch.http", () => {
  test("a watch.http text frame goes to host.watchHttp and its result comes back with the same reqId", async () => {
    const sockets: SilentSocket[] = []
    const sent: unknown[] = []
    const calls: { frame: WatchHttpFrame; signal: AbortSignal }[] = []
    const watchHost = {
      watchHttp: async (frame: WatchHttpFrame, signal: AbortSignal): Promise<WatchHttpResult> => {
        calls.push({ frame, signal })
        return { type: "watch.http.result", reqId: frame.reqId, error: "busy" }
      },
    } as unknown as RelayConnHost
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host: watchHost,
      openSocket: () => {
        const socket = new SilentSocket(true)
        socket.send = (frame?: unknown) => void sent.push(frame)
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })
    relay.start()
    await Bun.sleep(20)
    const frame = { type: "watch.http", reqId: "req-1", device: "w1", n: 1, ct: "AAAA", tier: "pro" }
    sockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }))
    await Bun.sleep(10)
    expect(calls.length).toBe(1)
    expect(calls[0]!.frame).toEqual(frame as WatchHttpFrame)
    expect(sent).toEqual([JSON.stringify({ type: "watch.http.result", reqId: "req-1", error: "busy" })])
    // Checkpoints still get their receipt.
    const nonce = "0123abcd-0123-4567-89ab-0123456789ab"
    sockets[0]!.dispatchEvent(new MessageEvent("message", { data: `rudder-window-checkpoint:${nonce}` }))
    expect(sent.at(-1)).toBe(`rudder-window-received:${nonce}`)
    expect(calls[0]!.signal.aborted).toBe(false)
    // A dropped link aborts what it still has in flight.
    relay.stop()
    expect(calls[0]!.signal.aborted).toBe(true)
  })

  test("a host without watchHttp ignores the frame", async () => {
    const sockets: SilentSocket[] = []
    const sent: unknown[] = []
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host,
      openSocket: () => {
        const socket = new SilentSocket(true)
        socket.send = (frame?: unknown) => void sent.push(frame)
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })
    relay.start()
    await Bun.sleep(20)
    sockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "watch.http", reqId: "r", device: "w", n: 1, ct: "A" }) }))
    await Bun.sleep(10)
    expect(sent).toEqual([])
    expect(sockets[0]!.closed).toBeNull()
    relay.stop()
  })
})

describe("relay link watch lane", () => {
  test("the upgrade declares the watch lane next to the window header", async () => {
    const seen: Record<string, string>[] = []
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity: { slotId: "slot", sign: () => ({ "x-rudder-slot-sig": "s" }) } as unknown as RelayIdentity,
      host,
      openSocket: (_url, headers) => {
        seen.push(headers)
        return new SilentSocket(true) as unknown as WebSocket
      },
    })
    relay.start()
    expect(seen).toEqual([{ "x-rudder-slot-sig": "s", "x-rudder-relay-window": "1", "x-rudder-relay-features": "watch,meta", "x-rudder-client": `rudderd/${APP_VERSION}/0` }])
    relay.stop()
  })

  test("a watch.pair text frame goes to host.watchPair once and its result comes back with the same reqId", async () => {
    const sockets: SilentSocket[] = []
    const sent: unknown[] = []
    const calls: { frame: WatchPairFrame; signal: AbortSignal }[] = []
    let http = 0
    const watchHost = {
      watchHttp: async (frame: WatchHttpFrame): Promise<WatchHttpResult> => {
        http += 1
        return { type: "watch.http.result", reqId: frame.reqId, error: "busy" }
      },
      watchPair: async (frame: WatchPairFrame, signal: AbortSignal): Promise<WatchPairResult> => {
        calls.push({ frame, signal })
        return { type: "watch.pair.result", reqId: frame.reqId, ct: "AAAA" }
      },
    } as unknown as RelayConnHost
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host: watchHost,
      openSocket: () => {
        const socket = new SilentSocket(true)
        socket.send = (frame?: unknown) => void sent.push(frame)
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })
    relay.start()
    await Bun.sleep(20)
    const frame = { type: "watch.pair", reqId: "pair-1", ct: "AAAA", tier: "pro" }
    sockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }))
    await Bun.sleep(10)
    expect(http).toBe(0)
    expect(calls.length).toBe(1)
    expect(calls[0]!.frame).toEqual(frame as WatchPairFrame)
    expect(sent).toEqual([JSON.stringify({ type: "watch.pair.result", reqId: "pair-1", ct: "AAAA" })])
    // The relay routes text frames by this prefix.
    expect(String(sent[0]).startsWith('{"type":"watch.')).toBe(true)
    relay.stop()
    expect(calls[0]!.signal.aborted).toBe(true)
  })

  test("a watch.pair answer finished after its socket dropped is not sent on the next one", async () => {
    const sockets: SilentSocket[] = []
    const sent: unknown[][] = []
    let release: (() => void) | null = null
    const watchHost = {
      watchPair: (frame: WatchPairFrame) =>
        new Promise<WatchPairResult>((resolve) => {
          release = () => resolve({ type: "watch.pair.result", reqId: frame.reqId, error: "failed" })
        }),
    } as unknown as RelayConnHost
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host: watchHost,
      openSocket: () => {
        const socket = new SilentSocket(true)
        const out: unknown[] = []
        sent.push(out)
        socket.send = (frame?: unknown) => void out.push(frame)
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })
    relay.start()
    await Bun.sleep(20)
    sockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "watch.pair", reqId: "p", ct: "AAAA", tier: "pro" }) }))
    relay.reconnectNow()
    await Bun.sleep(20)
    release!()
    await Bun.sleep(10)
    expect(sent.flat()).toEqual([])
    relay.stop()
  })

  test("a host without watchPair ignores the frame", async () => {
    const sockets: SilentSocket[] = []
    const sent: unknown[] = []
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host,
      openSocket: () => {
        const socket = new SilentSocket(true)
        socket.send = (frame?: unknown) => void sent.push(frame)
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })
    relay.start()
    await Bun.sleep(20)
    sockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "watch.pair", reqId: "r", ct: "A", tier: "pro" }) }))
    await Bun.sleep(10)
    expect(sent).toEqual([])
    expect(sockets[0]!.closed).toBeNull()
    relay.stop()
  })

  test("probeOrReconnect redials cleanly with no leaked probeTimer when socket.ping() throws synchronously", async () => {
    const sockets: SilentSocket[] = []
    const states: RelayLinkState[] = []
    const relay = link(true, sockets, states)
    relay.start()
    await Bun.sleep(20)
    expect(relay.state).toBe("connected")
    sockets[0]!.ping = () => {
      throw new Error("EPIPE")
    }
    relay.probeOrReconnect(500)
    expect(sockets.length).toBe(2)
    expect(sockets[0]?.closed).toEqual({ code: 4010, reason: "network changed" })
    expect((relay as unknown as { probeTimer: unknown }).probeTimer).toBeNull()
    await Bun.sleep(20)
    expect(relay.state).toBe("connected")
    relay.stop()
    expect((relay as unknown as { probeTimer: unknown }).probeTimer).toBeNull()
  })

  test("RelayLink relaxes keepalive ping to 45s when idle and tightens to 6s immediately on session open", () => {
    jest.useFakeTimers()
    let monoMs = 1_000
    const sockets: SilentSocket[] = []
    const muxAb = (buf: Buffer) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
    const linkHost: RelayConnHost = {
      deviceKey: () => "11".repeat(32),
      pairingToken: () => null,
      ready() {},
      text() {},
      closed() {},
    }
    const relay = new RelayLink({
      base: "wss://relay.test",
      identity,
      host: linkHost,
      monotonicNow: () => monoMs,
      openSocket: () => {
        const socket = new SilentSocket(false)
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })
    try {
      relay.start()
      const socket = sockets[0]!
      socket.readyState = WebSocket.OPEN
      socket.dispatchEvent(new Event("open"))
      expect(relay.state).toBe("connected")

      // One initial RTT probe ping fires immediately on open.
      expect(socket.pings).toBe(1)

      // Idle (0 connections): advancing 30s does not fire another ping.
      monoMs += 30_000
      jest.advanceTimersByTime(30_000)
      expect(socket.pings).toBe(1)

      // Idle 45s deadline fires 1 ping.
      monoMs += 15_000
      jest.advanceTimersByTime(15_000)
      expect(socket.pings).toBe(2)

      // Opening a session switches pinger to 6s cadence immediately.
      socket.dispatchEvent(new MessageEvent("message", {
        data: muxAb(encodeMux("open", 1, Buffer.from(JSON.stringify({ deviceId: "d1", tier: "pro" })))),
      }))
      monoMs += 6_000
      jest.advanceTimersByTime(6_000)
      expect(socket.pings).toBe(3)

      // Closing the last session relaxes back to idle 45s backoff.
      socket.dispatchEvent(new MessageEvent("message", { data: muxAb(encodeMux("close", 1, Buffer.alloc(0))) }))
      const pingsAfterClose = socket.pings
      monoMs += 20_000
      jest.advanceTimersByTime(20_000)
      expect(socket.pings).toBe(pingsAfterClose)
    } finally {
      relay.stop()
      jest.useRealTimers()
    }
  })
})
