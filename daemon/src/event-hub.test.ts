import { describe, expect, test } from "bun:test"
import { type AttachOptions, EventHub, type HubSocket, RELAY_REPLAY_CAP, RELAY_SYNC_REPLAY_BURST_BYTES, WATCH_LIMIT } from "./event-hub"
import { eventFrame, type Frame } from "./protocol"
import { MAX_BUFFERED_BYTES } from "./ws-send"

function sample(frame: Frame): number {
  // The first id a hub with no store publishes is 2, one digit, so every frame in the budget test is this long.
  return JSON.stringify({ ...frame, eventId: 2 }).length * 2
}

function ask(hub: EventHub, lastEventId: number, sessionId?: string) {
  const socket = { send() {} }
  hub.attach(socket)
  hub.helloStarted(socket)
  const result = hub.resume(socket, { lastEventId, sessionId }).result
  hub.detach(socket)
  return result
}

function open(hub: EventHub, options: { delta?: boolean; sessionId?: string } = {}) {
  const sent: Frame[] = []
  const socket: HubSocket & { sent: Frame[] } = {
    sent,
    send(raw: string) {
      sent.push(JSON.parse(raw) as Frame)
    },
  }
  hub.attach(socket)
  hub.helloStarted(socket)
  const resumed = hub.resume(socket, {
    features: options.delta ? ["delta"] : [],
    lastEventId: hub.lastEventId,
    sessionId: options.sessionId,
  })
  resumed.flush()
  sent.length = 0
  return socket
}

describe("replay byte budget", () => {
  test("by default the ring reaches back 20,000 events and 30 minutes", () => {
    let now = 1_000_000
    const hub = new EventHub(null, { now: () => now })
    const cursor = hub.lastEventId
    const frame = eventFrame("session.upsert", { id: "s" })
    for (let i = 0; i < 20_000; i++) hub.publish(frame)
    expect(ask(hub, cursor).resync).toBe(false)
    hub.publish(frame)
    expect(ask(hub, cursor).resync).toBe(true)
    expect(ask(hub, cursor + 1).resync).toBe(false)
    now += 29 * 60 * 1000
    hub.publish(frame)
    expect(ask(hub, cursor + 2).resync).toBe(false)
    now += 2 * 60 * 1000
    hub.publish(frame)
    expect(ask(hub, cursor + 2).resync).toBe(true)
    hub.close()
  })

  test("a budget that fits two frames drops the oldest and resyncs an older cursor", () => {
    const frame = eventFrame("session.upsert", { id: "s" })
    const hub = new EventHub(null, { maxBytes: sample(frame) * 2 })
    const cursor = hub.lastEventId
    hub.publish(frame)
    hub.publish(frame)
    expect(ask(hub, cursor).resync).toBe(false)
    hub.publish(frame)
    expect(ask(hub, cursor).resync).toBe(true)
    expect(ask(hub, cursor + 1).resync).toBe(false)
    const replay = { sent: [] as Frame[], send(raw: string) { this.sent.push(JSON.parse(raw) as Frame) } }
    hub.attach(replay)
    hub.helloStarted(replay)
    const resumed = hub.resume(replay, { lastEventId: cursor + 1 })
    expect(resumed.result.resync).toBe(false)
    resumed.flush()
    expect(replay.sent.map((item) => item.eventId)).toEqual([cursor + 2, cursor + 3])
    hub.close()
  })

  test("one oversized frame is delivered live and is not replayed", () => {
    const payload = "x".repeat(10_000)
    const frame = eventFrame("session.upsert", { id: payload })
    const hub = new EventHub(null, { maxBytes: sample(frame) - 1 })
    const live = open(hub)
    const before = hub.lastEventId
    hub.publish(frame)
    expect(live.sent).toHaveLength(1)
    const delivered = live.sent[0]
    expect(delivered).toBeDefined()
    expect((delivered!.payload as { id: string }).id).toBe(payload)
    expect(ask(hub, before).resync).toBe(true)
    const again = open(hub)
    expect(again.sent).toEqual([])
    expect(hub.lastEventId).toBe(before + 1)
    hub.close()
  })

  test("full and delta stay ordered, and a message stays inside its session", () => {
    const hub = new EventHub(null, { maxBytes: 16 * 1024 * 1024 })
    const deltaSocket = open(hub, { delta: true, sessionId: "a" })
    const fullSocket = open(hub, { sessionId: "b" })
    const full = eventFrame("message.append", { sessionId: "a", id: "m", text: "hello" })
    const delta = eventFrame("message.delta", { sessionId: "a", id: "m", text: "h" })
    hub.publish(full, delta)
    hub.publish(eventFrame("session.upsert", { id: "a" }))
    expect(deltaSocket.sent.map((item) => item.name)).toEqual(["message.delta", "session.upsert"])
    expect(fullSocket.sent.map((item) => item.name)).toEqual(["session.upsert"])
    const deltaId = deltaSocket.sent[0]?.eventId
    const upsertId = deltaSocket.sent[1]?.eventId
    expect(typeof deltaId).toBe("number")
    expect(upsertId).toBeGreaterThan(deltaId ?? 0)
    hub.close()
  })

  test("close leaves a fresh frame replayable and does not keep an age timer", () => {
    const hub = new EventHub(null, { maxAgeMs: 60_000 })
    const cursor = hub.lastEventId
    hub.publish(eventFrame("session.upsert", { id: "s" }))
    hub.close()
    expect(ask(hub, cursor).resync).toBe(false)
  })

  // 2026-11-12 (perf-1112 R4): a full copy every 50 deltas let one long reply fill the byte budget in seconds.
  test("delta-only retention keeps no full text, and a non-message always keeps its text", () => {
    const hub = new EventHub(null)
    const delta = open(hub, { delta: true, sessionId: "s" })
    const cursor = hub.lastEventId
    const full = eventFrame("message.append", { sessionId: "s", id: "m", text: "x".repeat(10_000) })
    const variant = eventFrame("message.delta", { sessionId: "s", id: "m", offset: 0, append: "x" })
    for (let i = 0; i < 200; i++) hub.publish(full, variant)
    expect(ask(hub, cursor, "s").resync).toBe(true)
    expect(hub.replayScope(delta, "s", cursor)).toEqual({ replayed: true, count: 200 })
    // Every retained entry is the small delta text: 200 full copies would be 4 MB.
    expect((hub as unknown as { retained: number }).retained).toBeLessThan(200 * 500)
    const beforeConfig = hub.lastEventId
    hub.publish(eventFrame("config.upsert", { permissionMode: "ask" }))
    expect(ask(hub, beforeConfig).resync).toBe(false)
    const beforeDelta = hub.lastEventId
    hub.publish(full, variant)
    expect(ask(hub, beforeDelta, "s").resync).toBe(true)
    hub.close()
  })
})

// Audit 2026-11-10 (P3): a phone still opening counted as a plain socket, so every streamed delta kept its full
// text as well; and an unreadable cursor was taken as a fresh phone with nothing to catch up on.
describe("sockets still opening", () => {
  test("do not make streamed deltas keep full text; a plain one that then resumes across them resyncs", () => {
    const hub = new EventHub(null)
    open(hub, { delta: true, sessionId: "s" })
    const opening = { send() {} }
    hub.attach(opening)
    hub.helloStarted(opening)
    const cursor = hub.lastEventId
    const full = eventFrame("message.append", { sessionId: "s", id: "m", text: "x".repeat(2000) })
    const variant = eventFrame("message.delta", { sessionId: "s", id: "m", offset: 0, append: "x" })
    hub.publish(full, variant)
    const resumed = hub.resume(opening, { lastEventId: cursor, sessionId: "s" })
    expect(resumed.result.resync).toBe(true)
    resumed.flush()
    // The plain socket is live now: from here deltas keep their full text again.
    const next = hub.lastEventId
    hub.publish(full, variant)
    expect(ask(hub, next, "s").resync).toBe(false)
    hub.close()
  })

  // Review 2026-11-11 (P3): a plain socket whose hello carries no cursor replayed from when it opened without the
  // gap check, and silently skipped the delta-only frames streamed during its hello.
  test("a plain socket with no cursor resyncs across deltas streamed during its hello", () => {
    const hub = new EventHub(null)
    open(hub, { delta: true, sessionId: "s" })
    const sent: string[] = []
    const opening = { send: (raw: string) => sent.push(raw) }
    hub.attach(opening)
    hub.helloStarted(opening)
    const full = eventFrame("message.append", { sessionId: "s", id: "m", text: "x".repeat(2000) })
    hub.publish(full, eventFrame("message.delta", { sessionId: "s", id: "m", offset: 0, append: "x" }))
    const resumed = hub.resume(opening, { sessionId: "s" })
    expect(resumed.result.resync).toBe(true)
    resumed.flush()
    expect(sent).toEqual([])

    // With nothing it cannot read in the window, a socket without a cursor still gets what it missed, no resync.
    const replayed: string[] = []
    const plain = { send: (raw: string) => replayed.push(raw) }
    hub.attach(plain)
    hub.helloStarted(plain)
    hub.publish(eventFrame("session.upsert", { id: "s" }))
    const caughtUp = hub.resume(plain, { sessionId: "s" })
    expect(caughtUp.result.resync).toBe(false)
    caughtUp.flush()
    expect(replayed.map((raw) => (JSON.parse(raw) as Frame).name)).toEqual(["session.upsert"])
    hub.close()
  })

  test("a cursor that is present but not an integer resyncs", () => {
    const hub = new EventHub(null)
    hub.publish(eventFrame("session.upsert", { id: "s" }))
    const socket = { send() {} }
    hub.attach(socket)
    hub.helloStarted(socket)
    expect(hub.resume(socket, { lastEventId: "12" }).result.resync).toBe(true)
    expect(ask(hub, hub.lastEventId).resync).toBe(false)
    hub.close()
  })
})

describe("a socket live before its hello", () => {
  test("an invoke before hello makes an older cursor resync instead of claiming a replay", () => {
    const hub = new EventHub(null)
    const cursor = hub.lastEventId
    hub.publish(eventFrame("message.append", { sessionId: "s", message: { id: "m" } }))
    hub.publish(eventFrame("agent.status", { sessionId: "s", status: "idle" }))
    const socket = { send() {} }
    hub.attach(socket)
    hub.invoked(socket)
    hub.helloStarted(socket)
    expect(hub.resume(socket, { lastEventId: cursor, sessionId: "s" }).result.resync).toBe(true)
    hub.close()
  })

  test("a client already at the tip stays resumed", () => {
    const hub = new EventHub(null)
    hub.publish(eventFrame("session.upsert", { id: "s" }))
    const socket = { send() {} }
    hub.attach(socket)
    hub.invoked(socket)
    hub.helloStarted(socket)
    expect(hub.resume(socket, { lastEventId: hub.lastEventId }).result.resync).toBe(false)
    hub.close()
  })
})

type Linked = Frame & { prev?: number; tip?: number }
const linked = (frame: Frame | undefined) => (frame ?? {}) as Linked
const named = (frame: Frame) => (frame.payload ?? {}) as Record<string, unknown>

describe("per-session chain", () => {
  test("prev links each session's frames across interleaving, on full and delta alike, and globals carry tip", () => {
    const hub = new EventHub(null)
    const a = open(hub, { delta: true, sessionId: "a" })
    const b = open(hub, { sessionId: "b" })
    const order = ["a", "b", "b", "a", "a", "b", "a"]
    for (const sessionId of order) {
      hub.publish(
        eventFrame("message.append", { sessionId, id: "m", text: "x" }),
        eventFrame("message.delta", { sessionId, id: "m", offset: 0, append: "x" }),
      )
      hub.publish(eventFrame("session.upsert", { id: sessionId }))
    }
    for (const [socket, sessionId] of [[a, "a"], [b, "b"]] as const) {
      const messages = socket.sent.filter((frame) => frame.name?.startsWith("message."))
      expect(messages).toHaveLength(order.filter((id) => id === sessionId).length)
      let last = 0
      for (const frame of messages) {
        expect(linked(frame).prev).toBe(last)
        last = frame.eventId ?? -1
      }
      // A row update right after a frame names that frame as its session's tip.
      const upserts = socket.sent.filter((frame) => frame.name === "session.upsert" && named(frame).id === sessionId)
      expect(upserts.map((frame) => linked(frame).tip)).toEqual(messages.map((frame) => frame.eventId))
    }
    expect(a.sent.filter((frame) => frame.name?.startsWith("message.")).every((frame) => frame.name === "message.delta")).toBe(true)
    // A global frame about no session, or about one with nothing published yet, has no tip.
    hub.publish(eventFrame("config.upsert", { permissionMode: "ask" }))
    expect(linked(a.sent.at(-1)).tip).toBeUndefined()
    hub.publish(eventFrame("agent.status", { sessionId: "c", status: "idle" }))
    expect(linked(a.sent.at(-1)).tip).toBeUndefined()
    hub.publish(eventFrame("agent.status", { sessionId: "a", status: "idle" }))
    expect(linked(a.sent.at(-1)).tip).toBe(a.sent.filter((frame) => frame.name === "message.delta").at(-1)?.eventId)
    hub.close()
  })

  test("turn.state names its session through turn.sessionId", () => {
    const hub = new EventHub(null)
    const socket = open(hub, { sessionId: "s" })
    hub.publish(eventFrame("message.append", { sessionId: "s", id: "m" }))
    hub.publish(eventFrame("turn.state", { turn: { sessionId: "s", phase: "done" } }))
    expect(linked(socket.sent[1]).tip).toBe(socket.sent[0]?.eventId)
    hub.close()
  })

  test("prev still points at a frame the ring dropped; replay from before the floor is refused", () => {
    const hub = new EventHub(null, { capacity: 2 })
    const socket = open(hub, { sessionId: "s" })
    for (let i = 0; i < 5; i++) hub.publish(eventFrame("message.append", { sessionId: "s", id: `m${i}` }))
    const ids = socket.sent.map((frame) => frame.eventId ?? 0)
    expect(socket.sent.map((frame) => linked(frame).prev)).toEqual([0, ...ids.slice(0, 4)])
    expect(hub.replayScope(socket, "s", ids[0])).toEqual({ replayed: false, count: 0 })
    socket.sent.length = 0
    expect(hub.replayScope(socket, "s", ids[2])).toEqual({ replayed: true, count: 2 })
    expect(socket.sent.map((frame) => frame.eventId)).toEqual(ids.slice(3))
    hub.close()
  })

  test("replay sends only the asked session's frames, as the socket's variant, and only to a socket on it", () => {
    const hub = new EventHub(null)
    const socket = open(hub, { delta: true, sessionId: "s" })
    const cursor = hub.lastEventId
    hub.publish(eventFrame("message.append", { sessionId: "s", id: "m" }), eventFrame("message.delta", { sessionId: "s", id: "m" }))
    hub.publish(eventFrame("message.append", { sessionId: "t", id: "n" }))
    hub.publish(eventFrame("session.upsert", { id: "s" }))
    hub.publish(eventFrame("message.append", { sessionId: "s", id: "m2" }))
    socket.sent.length = 0
    expect(hub.replayScope(socket, "s", cursor)).toEqual({ replayed: true, count: 2 })
    expect(socket.sent.map((frame) => frame.name)).toEqual(["message.delta", "message.append"])
    expect(hub.replayScope(socket, "t", cursor).replayed).toBe(false)
    expect(hub.replayScope(socket, "s", hub.lastEventId + 1).replayed).toBe(false)
    expect(hub.replayScope(socket, "s", "1").replayed).toBe(false)
    hub.close()
  })

  test("a socket that hears only some events is not offered the chain and cannot replay", () => {
    const hub = new EventHub(null)
    const restricted = { send() {} }
    hub.attach(restricted, { only: new Set(["session.upsert"]) })
    hub.helloStarted(restricted)
    const resumed = hub.resume(restricted, { features: ["delta", "chain"], sessionId: "s" })
    expect(resumed.result.features).toEqual(["delta"])
    resumed.flush()
    expect(hub.replayScope(restricted, "s", hub.lastEventId).replayed).toBe(false)
    const full = { send() {} }
    hub.attach(full)
    hub.helloStarted(full)
    expect(hub.resume(full, { features: ["chain"] }).result.features).toEqual(["chain"])
    hub.close()
  })
})


test("bodyPages is negotiated only for full clients that request it", () => {
  const hub = new EventHub(null)
  const full = { send() {} }
  hub.attach(full)
  hub.helloStarted(full)
  expect(hub.resume(full, { features: ["bodyPages"] }).result.features).toEqual(["bodyPages"])
  const restricted = { send() {} }
  hub.attach(restricted, { only: new Set(["session.upsert"]) })
  hub.helloStarted(restricted)
  expect(hub.resume(restricted, { features: ["outline", "bodyPages"] }).result.features).toEqual(["outline"])
  const legacy = { send() {} }
  hub.attach(legacy)
  hub.helloStarted(legacy)
  expect(hub.resume(legacy, { features: ["outline"] }).result.features).toEqual(["outline"])
  hub.close()
})

test("creation receipts, limit handoff, model drafts and gitWorktree are negotiated together", () => {
  const hub = new EventHub(null)
  const socket = { send() {} }
  hub.attach(socket)
  hub.helloStarted(socket)
  expect(hub.resume(socket, { features: ["createReceipt", "turnLimitHandoff", "modelDraft", "gitWorktree"] }).result.features).toEqual(["createReceipt", "turnLimitHandoff", "modelDraft", "gitWorktree"])
  hub.close()
})

test("steerImages feature is negotiated by hello", () => {
  const hub = new EventHub(null)
  const socket = { send() {} }
  hub.attach(socket)
  hub.helloStarted(socket)
  expect(hub.resume(socket, { features: ["steerImages"] }).result.features).toEqual(["steerImages"])
  hub.close()
})

test("hello without new features keeps legacy frames", () => {
  const hub = new EventHub(null)
  const full = { send() {} }
  hub.attach(full)
  hub.helloStarted(full)
  expect(hub.resume(full, { features: ["sync", "chain"] }).result.features).toEqual(["chain", "sync"])
  const modern = { send() {} }
  hub.attach(modern)
  hub.helloStarted(modern)
  expect(hub.resume(modern, { features: ["open", "tailPush", "liveOutline"] }).result.features).toEqual(["open", "tailPush", "liveOutline"])
  const restricted = { send() {} }
  hub.attach(restricted, { only: new Set(["session.upsert"]) })
  hub.helloStarted(restricted)
  expect(hub.resume(restricted, { features: ["open", "tailPush", "liveOutline"] }).result.features).toEqual(["liveOutline"])
  hub.close()
})

describe("capped relay replay", () => {
  function capped(hub: EventHub, cursor: number, options: { sessionId?: string; only?: ReadonlySet<string>; features?: string[] } = {}) {
    const sent: Frame[] = []
    const socket: HubSocket = { send: (raw: string) => void sent.push(JSON.parse(raw) as Frame) }
    hub.attach(socket, { replayCap: RELAY_REPLAY_CAP, only: options.only })
    hub.helloStarted(socket)
    const resumed = hub.resume(socket, { lastEventId: cursor, sessionId: options.sessionId, features: options.features })
    resumed.flush()
    return { socket, sent, result: resumed.result }
  }

  test("a capped socket resyncs instead of replaying more than 2000 events", () => {
    const hub = new EventHub(null)
    const frame = eventFrame("session.upsert", { id: "s" })
    const cursor = hub.lastEventId
    for (let i = 0; i < 2000; i++) hub.publish(frame)
    const exact = capped(hub, cursor)
    expect(exact.result.resync).toBe(false)
    expect(exact.sent.length).toBe(2000)
    hub.publish(frame)
    const over = capped(hub, cursor)
    expect(over.result.resync).toBe(true)
    expect(over.sent.length).toBe(0)
    hub.close()
  })

  test("a capped socket resyncs past 1 MB of replay, while deflate-enabled raises the cap to 4 MB", () => {
    const hub = new EventHub(null)
    const cursor = hub.lastEventId
    for (let i = 0; i < 3; i++) hub.publish(eventFrame("session.upsert", { id: "s", text: "x".repeat(400_000) }))
    const plain = capped(hub, cursor)
    expect(plain.result.resync).toBe(true)
    expect(plain.sent.length).toBe(0)
    const deflated = capped(hub, cursor, { features: ["deflate"] })
    expect(deflated.result.resync).toBe(false)
    expect(deflated.sent.length).toBe(3)
    for (let i = 0; i < 5; i++) hub.publish(eventFrame("session.upsert", { id: "s", text: "x".repeat(400_000) }))
    const tooBigEvenDeflated = capped(hub, cursor, { features: ["deflate"] })
    expect(tooBigEvenDeflated.result.resync).toBe(true)
    expect(tooBigEvenDeflated.sent.length).toBe(0)
    hub.close()
  })

  test("events the socket would not be sent do not count toward the cap", () => {
    const hub = new EventHub(null)
    const cursor = hub.lastEventId
    for (let i = 0; i < 400; i++) hub.publish(eventFrame("session.upsert", { id: "s" }))
    const free = capped(hub, cursor, { only: new Set(["approval.request"]) })
    expect(free.result.resync).toBe(false)
    hub.close()
  })

  test("replayScope refuses past the cap", () => {
    const hub = new EventHub(null)
    const socket = capped(hub, hub.lastEventId, { sessionId: "s" })
    const cursor = hub.lastEventId
    for (let i = 0; i < 2001; i++) hub.publish(eventFrame("message.upsert", { sessionId: "s", id: String(i) }))
    expect(hub.replayScope(socket.socket, "s", cursor)).toEqual({ replayed: false, count: 0 })
    hub.close()
  })

  test("an uncapped socket still replays everything", () => {
    const hub = new EventHub(null)
    const sent: Frame[] = []
    const socket: HubSocket = { send: (raw: string) => void sent.push(JSON.parse(raw) as Frame) }
    hub.attach(socket)
    hub.helloStarted(socket)
    const cursor = hub.lastEventId
    for (let i = 0; i < 4000; i++) hub.publish(eventFrame("session.upsert", { id: "s" }))
    sent.length = 0
    const resumed = hub.resume(socket, { lastEventId: cursor })
    resumed.flush()
    expect(resumed.result.resync).toBe(false)
    expect(sent.length).toBe(4000)
    hub.close()
  })
})

describe("tail push", () => {
  function watcher(hub: EventHub, attach: AttachOptions, features: string[] = ["tailPush"], sessionId?: string) {
    const sent: Frame[] = []
    const socket: HubSocket & { sent: Frame[] } = { sent, send: (raw: string) => void sent.push(JSON.parse(raw) as Frame) }
    hub.attach(socket, attach)
    hub.helloStarted(socket)
    hub.resume(socket, { features, lastEventId: hub.lastEventId, sessionId }).flush()
    sent.length = 0
    return socket
  }
  const tail = (sessionId: string) => eventFrame("session.tail", { sessionId, generation: 0, lastRev: 1, rows: [], complete: true })

  test("a tail reaches a watching socket that is not focused on it", () => {
    const hub = new EventHub(null)
    const away = watcher(hub, { tails: true })
    const focused = watcher(hub, { tails: true }, ["tailPush"], "s")
    const old = watcher(hub, { tails: true }, [])
    const other = watcher(hub, { tails: true })
    expect(hub.watch(away, ["s"])).toEqual(["s"])
    expect(hub.watch(focused, ["s"])).toEqual(["s"])
    // A socket that did not negotiate tailPush (an old app, Android) accepts nothing and never hears a tail.
    expect(hub.watch(old, ["s"])).toEqual([])
    expect(hub.watch(other, ["t"])).toEqual(["t"])
    const before = hub.lastEventId
    expect(hub.sendTail("s", tail("s"))).toBe(1)
    expect(away.sent.map((frame) => frame.name)).toEqual(["session.tail"])
    // Not numbered or kept for replay.
    expect(away.sent[0]?.eventId).toBeUndefined()
    expect(hub.lastEventId).toBe(before)
    expect(focused.sent).toEqual([])
    expect(old.sent).toEqual([])
    expect(other.sent).toEqual([])
    // An empty set stops the tails.
    expect(hub.watch(away, [])).toEqual([])
    expect(hub.sendTail("s", tail("s"))).toBe(0)
    hub.close()
  })

  test("a free relay socket cannot watch", () => {
    const hub = new EventHub(null)
    const free = watcher(hub, { tails: false, replayCap: RELAY_REPLAY_CAP, only: new Set(["approval.request"]) })
    expect(hub.watch(free, ["s"])).toEqual([])
    expect(hub.sendTail("s", tail("s"))).toBe(0)
    expect(free.sent).toEqual([])
    hub.close()
  })

  test("a Pro relay socket can watch", () => {
    const hub = new EventHub(null)
    const pro = watcher(hub, { tails: true, replayCap: RELAY_REPLAY_CAP })
    expect(hub.watch(pro, ["s"])).toEqual(["s"])
    expect(hub.sendTail("s", tail("s"))).toBe(1)
    expect(pro.sent.map((frame) => frame.name)).toEqual(["session.tail"])
    hub.close()
  })

  test("watch keeps at most ten ids", () => {
    const hub = new EventHub(null)
    const socket = watcher(hub, { tails: true })
    expect(WATCH_LIMIT).toBe(10)
    expect(hub.watch(socket, ["a", "b", "a", "c", "d", "e", "f", "g", "h", "i", "j", "k"])).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"])
    expect(hub.sendTail("k", tail("k"))).toBe(0)
    // The new set replaces the old one.
    expect(hub.watch(socket, ["k"])).toEqual(["k"])
    expect(hub.sendTail("a", tail("a"))).toBe(0)
    expect(hub.sendTail("k", tail("k"))).toBe(1)
    hub.close()
  })

  test("sendTail deduplicates identical generation/lastRev until rev advances or focus resets", () => {
    const hub = new EventHub(null)
    const socket = watcher(hub, { tails: true, replayCap: RELAY_REPLAY_CAP }, ["tailPush", "interest"])
    const tailRev = (rev: number, generation = 1) =>
      eventFrame("session.tail", { sessionId: "s", generation, lastRev: rev, rows: [], complete: true })

    expect(hub.setInterest(socket, 1, null, ["s"])).toEqual({ applied: true, focus: null, visible: ["s"] })
    // Explicit pull via sendTailTo records the delivered version so redundant unsolicited sendTail pushes are skipped.
    expect(hub.sendTailTo(socket, "s", tailRev(5))).toBe(true)
    expect(hub.sendTail("s", tailRev(5))).toBe(0)
    expect(hub.sendTailTo(socket, "s", tailRev(5))).toBe(true)
    expect(socket.sent).toHaveLength(2)

    // Advancing rev pushes once, then suppresses repeats at the new version.
    expect(hub.sendTail("s", tailRev(6))).toBe(1)
    expect(hub.sendTail("s", tailRev(6))).toBe(0)
    expect(socket.sent).toHaveLength(3)

    // Focusing the session clears its cached pushed tail so leaving focus allows a fresh unsolicited tail push.
    expect(hub.setInterest(socket, 2, "s", [])).toEqual({ applied: true, focus: "s", visible: [] })
    expect(hub.setInterest(socket, 3, null, ["s"])).toEqual({ applied: true, focus: null, visible: ["s"] })
    expect(hub.sendTail("s", tailRev(6))).toBe(1)
    expect(socket.sent).toHaveLength(4)
    hub.close()
  })
})

describe("deflate", () => {
  /** A chunked direct socket; `deflate` is set from the negotiated features the way the server sets it after hello. */
  function binary(hub: EventHub, features: string[], attach: AttachOptions = { tails: true }) {
    const data: { chunked: boolean; deflate?: boolean } = { chunked: true }
    const socket = {
      data,
      text: [] as string[],
      binary: [] as Uint8Array[],
      send(raw: string) {
        socket.text.push(raw)
        return raw.length
      },
      sendBinary(bytes: Uint8Array) {
        socket.binary.push(bytes)
        return bytes.byteLength
      },
    }
    hub.attach(socket, attach)
    hub.helloStarted(socket)
    const resumed = hub.resume(socket, { features, lastEventId: hub.lastEventId, sessionId: "s" })
    data.deflate = resumed.result.features.includes("deflate")
    resumed.flush()
    return { socket, features: resumed.result.features }
  }
  const big = (seed: string) => Array.from({ length: 400 }, (_, index) => `${seed} row ${index}`).join("\n")

  test("directorySync requires an installed service and full event replay", () => {
    const hub = new EventHub(null)
    expect(binary(hub, ["directorySync"], { directorySync: true }).features).toContain("directorySync")
    expect(binary(hub, ["directorySync"], { directorySync: true, only: new Set(["session.upsert"]) }).features).toEqual([])
    expect(binary(hub, ["directorySync"]).features).toEqual([])
    hub.close()
  })

  test("deflate is a hub feature, negotiated on every route including the free relay line", () => {
    const hub = new EventHub(null)
    expect(binary(hub, ["deflate"]).features).toContain("deflate")
    expect(binary(hub, ["deflate"], { tails: false, only: new Set(["session.upsert"]) }).features).toContain("deflate")
    expect(binary(hub, []).features).not.toContain("deflate")
    hub.close()
  })

  test("large message.*, session.upsert and session.tail frames go deflated; other events stay plain", () => {
    const hub = new EventHub(null)
    const { socket } = binary(hub, ["deflate", "tailPush"])
    const { socket: android } = binary(hub, ["tailPush"])
    hub.publish(eventFrame("message.upsert", { sessionId: "s", message: { id: "m", text: big("m") } }))
    hub.publish(eventFrame("session.upsert", { id: "s", title: big("t") }))
    hub.publish(eventFrame("machine.upsert", { name: big("x") }))
    expect(socket.binary.map((chunk) => chunk[0])).toEqual([0x03, 0x03])
    expect(socket.text.map((raw) => (JSON.parse(raw) as Frame).name)).toEqual(["machine.upsert"])
    // The phone without deflate (Android, older iPhones) never sees flag 0x02.
    expect(android.binary).toEqual([])
    expect(android.text.map((raw) => (JSON.parse(raw) as Frame).name)).toEqual(["message.upsert", "session.upsert", "machine.upsert"])
    expect(hub.watch(socket, ["t"])).toEqual(["t"])
    expect(hub.sendTail("t", eventFrame("session.tail", { sessionId: "t", rows: [big("tail")] }))).toBe(1)
    expect(socket.binary.at(-1)?.[0]).toBe(0x03)
    hub.close()
  })
})

describe("replay backpressure", () => {
  test("hello replay waits for the buffer to drain instead of closing with 1013", async () => {
    const { EventHub } = await import("./event-hub")
    const { eventFrame } = await import("./protocol")
    const { BACKPRESSURE_CLOSE, MAX_BUFFERED_BYTES } = await import("./ws-send")
    const sent: string[] = []
    const closes: Array<{ code?: number; reason?: string }> = []
    const socket = {
      sent,
      closes,
      buffered: 0,
      send(raw: string) {
        sent.push(raw)
        this.buffered = MAX_BUFFERED_BYTES + 1
        return -1
      },
      close(code?: number, reason?: string) {
        closes.push({ code, reason })
      },
      getBufferedAmount() {
        return this.buffered
      },
    }
    const hub = new EventHub(null, {
      replaySleep: async () => {
        socket.buffered = 0
      },
      replayMaxWaitMs: 1_000,
    })
    const frame = eventFrame("session.upsert", { id: "s" })
    const cursor = hub.lastEventId
    hub.publish(frame)
    hub.publish(frame)
    hub.attach(socket)
    hub.helloStarted(socket)
    const resumed = hub.resume(socket, { lastEventId: cursor })
    expect(resumed.result.resync).toBe(false)
    await resumed.flush()
    expect(closes).toEqual([])
    expect(sent).toHaveLength(2)
    hub.close()
  })

  test("relayed replay yields after RELAY_SYNC_REPLAY_BURST_BYTES when socket buffer has queued bytes", async () => {
    const sent: number[] = []
    let sleepGate = Promise.withResolvers<void>()
    const socket = {
      buffered: 0,
      send(raw: string) {
        const frame = JSON.parse(raw) as { eventId: number }
        sent.push(frame.eventId)
        this.buffered += raw.length
        return raw.length
      },
      getBufferedAmount() {
        return this.buffered
      },
    }
    let sleeps = 0
    const hub = new EventHub(null, {
      replaySleep: async () => {
        sleeps += 1
        await sleepGate.promise
        socket.buffered = 0
        sleepGate = Promise.withResolvers<void>()
      },
      replayMaxWaitMs: 5_000,
    })
    const cursor = hub.lastEventId
    const chunkText = "x".repeat(48 * 1024)
    for (let i = 0; i < 6; i += 1) {
      hub.publish(eventFrame("session.upsert", { id: `s${i}`, title: chunkText }))
    }
    hub.attach(socket, { replayCap: RELAY_REPLAY_CAP })
    hub.helloStarted(socket)
    const resumed = hub.resume(socket, { lastEventId: cursor })
    expect(resumed.result.resync).toBe(false)
    const flushing = resumed.flush()

    // Synchronous phase stops after the first ~128 KiB burst instead of dumping all ~288 KiB at once.
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.length).toBeLessThan(6)
    expect(socket.buffered).toBeGreaterThanOrEqual(RELAY_SYNC_REPLAY_BURST_BYTES)
    expect(hub.isReplaying(socket)).toBe(true)

    for (let i = 0; i < 10 && sent.length < 6; i += 1) {
      sleepGate.resolve()
      await Bun.sleep(5)
    }
    sleepGate.resolve()
    await flushing
    expect(sleeps).toBeGreaterThanOrEqual(1)
    expect(sent).toHaveLength(6)
    expect(hub.isReplaying(socket)).toBe(false)
    hub.close()
  })
})

describe("replay across ring changes", () => {

  function isContiguousFrom(first: number, ids: number[]): boolean {
    return ids.length > 0 && ids.every((id, index) => id === first + index)
  }

  /** A socket whose every send queues it past the 8 MB cap; the hub's replaySleep drains it. */
  function pausingSocket() {
    return {
      delivered: [] as number[],
      closedWith: undefined as number | undefined,
      buffered: 0,
      send(raw: string) {
        this.delivered.push((JSON.parse(raw) as { eventId: number }).eventId)
        this.buffered = MAX_BUFFERED_BYTES + 1
        return -1
      },
      close(code?: number) {
        this.closedWith ??= code
      },
      getBufferedAmount() {
        return this.buffered
      },
    }
  }

  function replayFromStart(onPause: (hub: EventHub, pauses: number) => void, options: { maxBytes?: number } = {}) {
    const socket = pausingSocket()
    let pauses = 0
    const hub: EventHub = new EventHub(null, {
      capacity: 6,
      maxBytes: options.maxBytes,
      replaySleep: async () => {
        pauses += 1
        socket.buffered = 0
        onPause(hub, pauses)
      },
      replayMaxWaitMs: 60_000,
    })
    const cursor = hub.lastEventId
    for (let i = 0; i < 6; i += 1) hub.publish(eventFrame("session.upsert", { id: `s${i}` }))
    hub.attach(socket)
    hub.helloStarted(socket)
    const resumed = hub.resume(socket, { lastEventId: cursor })
    expect(resumed.result.resync).toBe(false)
    return { hub, socket, flush: async () => await resumed.flush() }
  }

  test("replayAcrossEvictionClosesForResyncInsteadOfSkipping", async () => {
    // Ring holds 2…7; the first pause publishes 8…12, which evicts 2…6 while only 2 has been sent.
    const { hub, socket, flush } = replayFromStart((hub, pauses) => {
      if (pauses === 1) for (let i = 0; i < 5; i += 1) hub.publish(eventFrame("session.upsert", { id: `t${i}` }))
    })
    await flush()
    expect(isContiguousFrom(2, socket.delivered)).toBe(true)
    expect(socket.closedWith).toBe(1013)
    const fresh = { send() {} }
    hub.attach(fresh)
    hub.helloStarted(fresh)
    expect(hub.resume(fresh, { lastEventId: socket.delivered.at(-1) }).result.resync).toBe(true)
    hub.close()
  })

  test("replayAcrossHeadShiftOfSentEntriesSkipsNothing", async () => {
    // Each pause publishes one frame, which evicts only the oldest id, already sent.
    const { hub, socket, flush } = replayFromStart((hub) => {
      if (hub.lastEventId < 12) hub.publish(eventFrame("session.upsert", { id: `t${hub.lastEventId}` }))
    })
    await flush()
    expect(socket.delivered).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(socket.closedWith).toBeUndefined()
    hub.close()
  })

  test("oversizedFrameDuringReplayClosesForResync", async () => {
    const { hub, socket, flush } = replayFromStart(
      (hub, pauses) => {
        if (pauses === 1) hub.publish(eventFrame("session.upsert", { id: "big", text: "x".repeat(20_000) }))
      },
      { maxBytes: 10_000 },
    )
    await flush()
    expect(socket.closedWith).toBe(1013)
    expect(socket.delivered).not.toContain(8)
    const before = socket.delivered.length
    hub.publish(eventFrame("session.upsert", { id: "after" }))
    expect(socket.delivered).toHaveLength(before)
    hub.close()
  })

  test("aPlainReplayMeetingADeltaOnlyFrameClosesForResync", async () => {
    // A live delta socket makes the hub keep only delta text for frame 8, published while the plain socket waits.
    const { hub, socket, flush } = replayFromStart((hub, pauses) => {
      if (pauses !== 1) return
      open(hub, { delta: true })
      hub.publish(eventFrame("session.upsert", { id: "full" }), eventFrame("session.upsert", { id: "delta" }))
    })
    await flush()
    expect(socket.delivered).toEqual([2, 3, 4, 5, 6, 7])
    expect(socket.closedWith).toBe(1013)
    hub.close()
  })

  test("detachStopsAPausedReplayWithinOneTick", async () => {
    const warnings: string[] = []
    const warn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.join(" "))
    }
    try {
      let detach = () => {}
      const { hub, socket, flush } = replayFromStart((_, pauses) => {
        if (pauses === 1) detach()
      })
      detach = () => hub.detach(socket)
      await flush()
      expect(socket.delivered).toEqual([2])
      expect(socket.closedWith).toBeUndefined()
      expect(warnings.filter((line) => line.includes("backpressure"))).toEqual([])
      hub.close()
    } finally {
      console.warn = warn
    }
  })
})

test("concurrent legacy invokes share the replay paused for backpressure", async () => {
  const resume = Promise.withResolvers<void>()
  let waits = 0
  const hub = new EventHub(null, {
    replaySleep: () => { waits += 1; return resume.promise },
  })
  const received: Frame[] = []
  let buffered = MAX_BUFFERED_BYTES + 1
  const socket = {
    getBufferedAmount: () => buffered,
    send: (raw: string) => { received.push(JSON.parse(raw) as Frame); return raw.length },
  }
  hub.attach(socket)
  hub.publish(eventFrame("session.upsert", { id: "one" }))
  hub.invoked(socket)
  hub.invoked(socket)
  expect(waits).toBe(1)
  const replay = hub.helloStarted(socket)
  buffered = 0
  resume.resolve()
  await replay
  expect(received).toHaveLength(1)
  hub.close()
})

describe("interest", () => {
  function client(hub: EventHub, profile?: string) {
    const sent: Frame[] = []
    const socket: HubSocket & { sent: Frame[] } = { sent, send: (raw: string) => void sent.push(JSON.parse(raw) as Frame) }
    hub.attach(socket, { tails: true })
    hub.helloStarted(socket)
    hub.resume(socket, { features: ["tailPush", "interest"], lastEventId: hub.lastEventId, profile }).flush()
    sent.length = 0
    return socket
  }
  const append = (sessionId: string) => eventFrame("message.append", { sessionId, id: "m", text: "x" })

  test("interest.set moves and clears the focus that gates message.*", () => {
    const hub = new EventHub(null)
    const s = client(hub)
    expect(hub.setInterest(s, 1, "s1", [])).toEqual({ applied: true, focus: "s1", visible: [] })
    hub.publish(append("s1"))
    expect(s.sent.map((frame) => frame.name)).toEqual(["message.append"])
    hub.setInterest(s, 2, null, [])
    hub.publish(append("s1"))
    expect(s.sent).toHaveLength(1)
    hub.close()
  })

  test("a stale seq is refused and leaves the interest unchanged", () => {
    const hub = new EventHub(null)
    const s = client(hub)
    hub.setInterest(s, 5, "s1", [])
    expect(hub.setInterest(s, 4, "s2", [])).toMatchObject({ applied: false, focus: "s1" })
    expect(hub.setInterest(s, 5, "s2", [])).toMatchObject({ applied: false, focus: "s1" })
    hub.close()
  })

  test("visible ids feed tail push, capped at WATCH_LIMIT and never the focus", () => {
    const hub = new EventHub(null)
    const s = client(hub)
    const result = hub.setInterest(s, 1, "s1", ["s1", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"])
    expect(result.visible).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"])
    expect(result.visible).toHaveLength(WATCH_LIMIT)
    hub.close()
  })

  test("a glance profile never takes a focus", () => {
    const hub = new EventHub(null)
    const s = client(hub, "glance")
    expect(hub.setInterest(s, 1, "s1", [])).toMatchObject({ applied: true, focus: null })
    hub.publish(append("s1"))
    expect(s.sent).toEqual([])
    hub.close()
  })
})
