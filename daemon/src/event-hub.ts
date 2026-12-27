import type { Frame } from "./protocol"
import { eventPriority } from "./relay/priority-queue"
import { serializeFrame } from "./rpc-response"
import type { Store } from "./store"
import {
  REPLAY_DRAIN_MAX_MS,
  closeForResync,
  compressibleEvent,
  markClosed,
  replayNeedsDrain,
  sendGuarded,
  sendReplaying,
  trySend,
  type ReplaySendOptions,
} from "./ws-send"

/** Features a client may ask for in `hello {features}`. */
export const HUB_FEATURES = ["delta", "markUnread", "ackCursor", "agentImages", "outline", "sendIdentity", "turnState", "chain", "sync", "bodyPages", "queueResume", "open", "deltaOpen", "tailPush", "liveOutline", "deflate", "turnScopedStop", "createReceipt", "watch", "directorySync", "directoryDeltaRebase", "turnLimitHandoff", "modelDraft", "gitWorktree", "interest", "steerImages", "binaryFrames", "relayBlob", "turn.activity.v1", "turn.continue.v1", "localPreview", "gitActions", "guideTour", "muxLanes", "viewportOpen"] as const
export type HubFeature = (typeof HUB_FEATURES)[number]

/** Sessions one socket may watch for `session.tail` (`session.watch`). */
export const WATCH_LIMIT = 10
/** Maximum unique watched session IDs queued for deferred `wantTail` push during replay. */
export const WANT_TAIL_CAP = 5

/** How long a broadcast event stays replayable by default (`HubOptions.maxAgeMs`). */
export const REPLAY_MAX_AGE_MS = 30 * 60 * 1000

export type HubOptions = {
  /** Events kept for replay. */
  capacity?: number
  /** Events older than this are dropped from the replay ring. */
  maxAgeMs?: number
  /**
   * Retained-byte budget for the ring. Counts the UTF-16 length of the JSON text actually kept.
   * It is a budget, not `process.memoryUsage()`.
   */
  maxBytes?: number
  /** A socket that sends no invoke by then goes live with what it missed since it opened. */
  holdMs?: number
  now?: () => number
  /** Replay drain wait; tests shorten it or drain the fake buffer inside. */
  replaySleep?: (ms: number) => Promise<void>
  replayMaxWaitMs?: number
}

/** What a hub needs from a transport socket. */
export type HubSocket = { send(raw: string): unknown }

type Entry = {
  eventId: number
  at: number
  // message.* events reach only sockets with that session open; null reaches every socket.
  scope: string | null
  name: string
  fullRaw?: string
  deltaRaw?: string
  /** UTF-16 bytes of the JSON text this entry keeps. */
  bytes: number
}

type SocketState = {
  phase: "held" | "hello" | "replaying" | "live"
  replay?: Promise<void>
  directorySync: boolean
  features?: HubFeature[]
  delta: boolean
  deflate: boolean
  openSession: string | null
  // Last event id when the socket opened: a socket that never says hello still gets what happened since.
  openedAt: number
  holdTimer: ReturnType<typeof setTimeout> | null
  // Event names this socket may receive; null is every event. A free relay phone gets the approval line only.
  only: ReadonlySet<string> | null
  // Largest replay this socket takes; null is any. Relay sockets only, so a long gap resyncs instead of flooding the link.
  replayCap: ReplayCap | null
  // May take `session.tail` (attach): false on the free relay line.
  tails: boolean
  // Negotiated `tailPush` in its hello: an old app or Android never gets a tail.
  tailPush: boolean
  // Sessions this socket shows outside its open chat (`session.watch`); tails of them reach it at a turn end.
  watching: ReadonlySet<string>
  // Highest `interest.set` seq applied; -1 before any. A lower or equal seq is stale and ignored.
  interestSeq: number
  // Last (generation:lastRev) session.tail payload pushed per watched session on this socket, pruned with `watching`.
  lastPushedTail: Map<string, string>
  // Watched session IDs whose `wantTail` arrived while `phase === "replaying"`, flushed on transition to `live`.
  pendingWantTail: string[]
  // Callback invoked with `pendingWantTail` once replay completes and the socket enters `live`.
  onLive?: (pendingWantTail: string[]) => void
  // From hello `profile`. A glance client (watch widget) never takes a focus.
  profile: ClientProfile
  // Active `events.replay` scope buffering live frames of the same session so yields never interleave out of order.
  replayingScope: { sessionId: string; buffered: Entry[]; bytes: number; overflowed: boolean } | null
}

export type ClientProfile = "full" | "companion" | "glance"

/** What a relay phone may be replayed on reconnect; past it the phone resyncs. Deltas flush up to 10 per second per stream, so 2000 events is a few minutes of one stream. Keeps a replay bounded for the relay link buffer. */
export const RELAY_REPLAY_CAP = { events: 2000, bytes: 1024 * 1024 }
/** Deflated UTF-16 replay ceiling for relay sockets that negotiated `deflate` (~2 MB JSON, ~400-600 KB on wire). */
export const RELAY_DEFLATE_REPLAY_BYTES = 4 * 1024 * 1024
/** Maximum replay accepted on direct sockets before asking the client to resync instead of hitting backpressure. */
export const DIRECT_REPLAY_CAP: ReplayCap = { events: 5000, bytes: 8 * 1024 * 1024 }
/** Maximum synchronous replay burst pushed onto a backpressured socket before yielding for RPCs. */
export const RELAY_SYNC_REPLAY_BURST_BYTES = 128 * 1024
export type ReplayCap = { events: number; bytes: number }

export type AttachOptions = {
  directorySync?: boolean
  /** A replay past this many events or UTF-16 bytes is refused (resume answers `resync`). Relay sockets only. */
  replayCap?: ReplayCap
  /** Only these event names reach the socket (live and replayed); the rest are skipped. */
  only?: ReadonlySet<string>
  /** May watch sessions for `session.tail`. Direct sockets and the Pro relay; never the free relay line. */
  tails?: boolean
  /** Called immediately when the socket transitions from `replaying` to `live` with any queued `wantTail` IDs. */
  onLive?: (pendingWantTail: string[]) => void
}

export type ResumeRequest = { lastEventId?: unknown; features?: unknown; sessionId?: unknown; profile?: unknown; visible?: unknown; wantTail?: unknown }
export type ResumeResult = { eventId: number; resync: boolean; features: HubFeature[] }
export type ReplayResult = { replayed: boolean; count: number }

// Ids are reserved in blocks so the counter survives restarts with one meta write per block.
const RESERVE_KEY = "event_id_reserved"
const RESERVE_BLOCK = 10_000
const MAX_TIMER_MS = 2_147_000_000
const FULL_ONLY_FEATURES: ReadonlySet<string> = new Set(["chain", "sync", "bodyPages", "queueResume", "open", "deltaOpen", "tailPush", "directorySync", "directoryDeltaRebase"])
const defaultReplaySleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Numbers every broadcast event, keeps the recent ones for replay, and fans them out per socket: message.* only to
 * sockets that opened that session, and the `message.delta` variant to sockets that negotiated `delta`.
 */
export class EventHub<S extends HubSocket = HubSocket> {
  private readonly ring: Entry[] = []
  private ringHead = 0
  private readonly sockets = new Map<S, SocketState>()
  private readonly capacity: number
  private readonly maxAgeMs: number
  private readonly maxBytes: number
  private readonly holdMs: number
  private readonly now: () => number
  private readonly replaySleep?: (ms: number) => Promise<void>
  private readonly replayMaxWaitMs?: number
  private last: number
  // Events with ids above floor are all still in the ring.
  private floor: number
  private reserved: number
  /** Sum of `bytes` for entries still in the ring. */
  private retained = 0
  /** Bumped whenever the whole ring is dropped, so a replay paused across it knows its place is gone. */
  private ringEpoch = 0
  private ageTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  /**
   * Last event id published per session scope. Each message.* frame carries the one before it as `prev`, and a
   * global frame naming a session carries that session's as `tip`, so a phone can tell a frame of its open chat is
   * missing although the ids it sees skip every other session's. In memory: after a restart every cursor resyncs.
   */
  private readonly lastByScope = new Map<string, number>()

  constructor(private readonly store: Store | null, options: HubOptions = {}) {
    this.capacity = options.capacity ?? 20_000
    this.maxAgeMs = options.maxAgeMs ?? REPLAY_MAX_AGE_MS
    this.maxBytes = options.maxBytes ?? 16 * 1024 * 1024
    this.holdMs = options.holdMs ?? 5000
    this.now = options.now ?? Date.now
    this.replaySleep = options.replaySleep
    this.replayMaxWaitMs = options.replayMaxWaitMs
    const base = Number(store?.getMeta(RESERVE_KEY) ?? 0) || 0
    // One id is burned at boot: anything a client saw before the restart is then below floor, so it resyncs
    // (the restart itself reset statuses without events).
    this.last = base + 1
    this.floor = this.last
    this.reserved = this.last + RESERVE_BLOCK
    store?.setMeta(RESERVE_KEY, String(this.reserved))
  }

  get lastEventId(): number {
    return this.last
  }

  attach(socket: S, options: AttachOptions = {}) {
    const existing = this.sockets.get(socket)
    if (existing?.holdTimer) clearTimeout(existing.holdTimer)
    const state: SocketState = {
      phase: "held",
      directorySync: options.directorySync ?? false,
      delta: false,
      deflate: false,
      openSession: null,
      openedAt: this.last,
      holdTimer: null,
      only: options.only ?? null,
      replayCap: options.replayCap ?? null,
      tails: options.tails ?? false,
      tailPush: false,
      watching: new Set(),
      interestSeq: -1,
      lastPushedTail: new Map(),
      pendingWantTail: [],
      onLive: options.onLive,
      profile: "full",
      replayingScope: null,
    }
    state.holdTimer = setTimeout(() => {
      state.holdTimer = null
      if (state.phase === "held") this.goLive(socket, state, state.openedAt)
    }, this.holdMs)
    state.holdTimer.unref?.()
    this.sockets.set(socket, state)
  }

  detach(socket: S) {
    const state = this.sockets.get(socket)
    if (state?.holdTimer) clearTimeout(state.holdTimer)
    if (state) state.replayingScope = null
    this.sockets.delete(socket)
    markClosed(socket)
  }

  /** Drops the age timer and every socket hold timer. Shutdown calls this so the process can exit. */
  close() {
    this.closed = true
    if (this.ageTimer) clearTimeout(this.ageTimer)
    this.ageTimer = null
    for (const state of this.sockets.values()) {
      if (state.holdTimer) clearTimeout(state.holdTimer)
      state.holdTimer = null
    }
  }

  /** The socket is about to read `sessionId` (session.get): its message.* events start now. */
  focus(socket: S, sessionId: string) {
    const state = this.sockets.get(socket)
    if (!state) return
    state.openSession = sessionId
    state.lastPushedTail.delete(sessionId)
  }

  /** True while this socket's initial/resume event replay is still draining before `live`. */
  isReplaying(socket: S): boolean {
    return this.sockets.get(socket)?.phase === "replaying"
  }

  /**
   * Queues explicit `wantTail` IDs that arrive while `phase === "replaying"` (capped at `WANT_TAIL_CAP`).
   * Returns `true` when queued for deferred flush on entering `live`, `false` if already live or detached.
   */
  queueWantTail(socket: S, allowedIds: string[], rawIds: unknown): boolean {
    const state = this.sockets.get(socket)
    if (!state || state.phase !== "replaying" || !Array.isArray(rawIds) || allowedIds.length === 0) return false
    const allowed = new Set(allowedIds)
    const seen = new Set(state.pendingWantTail)
    for (const id of rawIds) {
      if (typeof id !== "string" || !allowed.has(id) || id === state.openSession || seen.has(id)) continue
      seen.add(id)
      state.pendingWantTail.push(id)
      if (state.pendingWantTail.length >= WANT_TAIL_CAP) break
    }
    return true
  }

  /** The socket hears only some event names (a free relay phone), so `fullOnly` features are withheld from it. */
  filtered(socket: S): boolean {
    return this.sockets.get(socket)?.only != null
  }

  negotiated(socket: S, feature: HubFeature): boolean {
    return this.sockets.get(socket)?.features?.includes(feature) ?? false
  }

  /**
   * `session.watch`: replaces the sessions this socket watches with the first `WATCH_LIMIT` distinct ids and returns
   * them. A socket that may not take tails (free relay line) or did not negotiate `tailPush` watches nothing.
   */
  watch(socket: S, ids: string[]): string[] {
    const state = this.sockets.get(socket)
    if (!state) return []
    const accepted = state.tails && state.tailPush ? [...new Set(ids)].slice(0, WATCH_LIMIT) : []
    state.watching = new Set(accepted)
    this.pruneLastPushedTail(state)
    return accepted
  }

  /**
   * `interest.set`: declares the one chat this socket has in front of the user (`focus`, null for none) and the
   * sessions it shows elsewhere (`visible`). Replaces the implicit focus of session.open and the list of
   * `session.watch`. A `seq` not above the last applied one changes nothing. A glance profile never takes a focus.
   */
  setInterest(socket: S, seq: number, focus: string | null, visible: string[]): { applied: boolean; focus: string | null; visible: string[] } {
    const state = this.sockets.get(socket)
    if (!state) return { applied: false, focus: null, visible: [] }
    if (seq <= state.interestSeq) return { applied: false, focus: state.openSession, visible: [...state.watching] }
    state.interestSeq = seq
    state.openSession = state.profile === "glance" ? null : focus
    const accepted = state.tails && state.tailPush ? [...new Set(visible)].filter((id) => id !== state.openSession).slice(0, WATCH_LIMIT) : []
    state.watching = new Set(accepted)
    this.pruneLastPushedTail(state)
    return { applied: true, focus: state.openSession, visible: accepted }
  }

  /** True when some live socket would be sent a tail of `sessionId`, so building one is worth it. */
  watched(sessionId: string): boolean {
    for (const state of this.sockets.values()) if (this.takesTail(state, sessionId)) return true
    return false
  }

  /**
   * Sends `frame` (a `session.tail`) to every live socket watching `sessionId` that does not have it open: the open
   * chat already gets its message.* events. Not numbered or kept for replay; a missed tail is caught up on open.
   */
  sendTail(sessionId: string, frame: Frame): number {
    const versionKey = this.tailVersionKey(frame)
    let raw: string | undefined
    let count = 0
    for (const [socket, state] of this.sockets) {
      if (!this.takesTail(state, sessionId)) continue
      if (versionKey !== null && state.lastPushedTail.get(sessionId) === versionKey) continue
      raw ??= serializeFrame(frame)
      if (!sendGuarded(socket, raw, { compress: compressibleEvent(frame.name ?? ""), lane: 1 })) continue
      if (versionKey !== null) state.lastPushedTail.set(sessionId, versionKey)
      count += 1
    }
    return count
  }

  /**
   * Sends `frame` (a `session.tail`) directly to `socket` if it is live, allowed tails, watching `sessionId`, and
   * does not currently focus `sessionId`. Explicit `wantTail` pulls always reply and update `lastPushedTail` so
   * subsequent unsolicited `sendTail` pushes do not resend the same version.
   */
  sendTailTo(socket: S, sessionId: string, frame: Frame): boolean {
    const state = this.sockets.get(socket)
    if (!state || !this.takesTail(state, sessionId)) return false
    const versionKey = this.tailVersionKey(frame)
    if (!sendGuarded(socket, serializeFrame(frame), { compress: compressibleEvent(frame.name ?? ""), lane: 1 })) return false
    if (versionKey !== null) state.lastPushedTail.set(sessionId, versionKey)
    return true
  }

  private tailVersionKey(frame: Frame): string | null {
    const payload = frame.payload
    if (!payload || typeof payload !== "object") return null
    const record = payload as { generation?: unknown; lastRev?: unknown }
    if (!Number.isInteger(record.generation) || !Number.isInteger(record.lastRev)) return null
    return `${record.generation}:${record.lastRev}`
  }

  private pruneLastPushedTail(state: SocketState) {
    for (const id of state.lastPushedTail.keys()) {
      if (!state.watching.has(id) || id === state.openSession) state.lastPushedTail.delete(id)
    }
    if (state.pendingWantTail.length > 0) {
      state.pendingWantTail = state.pendingWantTail.filter((id) => state.watching.has(id) && id !== state.openSession)
    }
  }

  private takesTail(state: SocketState, sessionId: string): boolean {
    return state.phase === "live" && state.tails && state.tailPush && state.watching.has(sessionId) && state.openSession !== sessionId
  }

  /** Any invoke but hello: a socket still held goes live with what it missed since it opened. */
  invoked(socket: S) {
    const state = this.sockets.get(socket)
    if (state?.phase === "held") this.goLive(socket, state, state.openedAt)
  }

  /** A hello arrived: hold events until `resume` answers it. */
  helloStarted(socket: S) {
    const state = this.sockets.get(socket)
    if (state?.phase === "held") state.phase = "hello"
    return state?.replay
  }

  /**
   * Answers a hello: negotiates features, sets the open session, and decides replay. Returns the fields for the
   * hello result and a `flush` that must run right after that result is sent, with no await in between: it sends
   * the replay and makes the socket live.
   */
  resume(socket: S, request: ResumeRequest): { result: ResumeResult; flush: () => void | Promise<void> } {
    const state = this.sockets.get(socket)
    // A socket that hears only some event names cannot tell a filtered frame from a lost one; nor can it page
    // message.changes (r64 sync) or resume a queue (queue.resume), which the free relay line does not serve.
    const features = readFeatures(request.features).filter((feature) =>
      (!FULL_ONLY_FEATURES.has(feature) || !state?.only)
      && ((feature !== "directorySync" && feature !== "directoryDeltaRebase") || state?.directorySync))
    if (!state) return { result: { eventId: this.last, resync: false, features }, flush: () => {} }
    if (state.phase === "replaying") {
      return { result: { eventId: this.last, resync: true, features: state.features ?? [] }, flush: () => state.replay }
    }
    state.features = features
    state.delta = features.includes("delta")
    state.deflate = features.includes("deflate")
    state.tailPush = features.includes("tailPush")
    if (!state.tailPush) {
      state.watching = new Set()
      state.pendingWantTail = []
    }
    state.profile = request.profile === "companion" || request.profile === "glance" ? request.profile : "full"
    if (typeof request.sessionId === "string" && request.sessionId && state.profile !== "glance") state.openSession = request.sessionId
    const asked = typeof request.lastEventId === "number" && Number.isInteger(request.lastEventId) ? request.lastEventId : null
    // A cursor that is there but unreadable (a fraction, a string) names no point to replay from: resync, rather than
    // treat the phone as a fresh one that has nothing to catch up on.
    const garbled = asked === null && request.lastEventId !== undefined && request.lastEventId !== null
    // A socket that went live before its hello (another invoke or the hold timer got there first) cannot replay
    // without reordering what it already got, and it had no open session then, so it may also have missed message.*
    // for the session it now names. Unless the client is already at the tip, it must resync rather than be told it
    // is caught up.
    if (state.phase === "live") {
      return { result: { eventId: this.last, resync: garbled || (asked !== null && asked !== this.last), features }, flush: () => {} }
    }
    if (state.tails && state.tailPush && Array.isArray(request.visible)) {
      const visible = request.visible.filter((id): id is string => typeof id === "string" && id !== state.openSession)
      state.watching = new Set([...new Set(visible)].slice(0, WATCH_LIMIT))
      this.pruneLastPushedTail(state)
    }
    if (state.tails && state.tailPush && Array.isArray(request.wantTail) && state.watching.size > 0) {
      const seen = new Set(state.pendingWantTail)
      for (const id of request.wantTail) {
        if (typeof id !== "string" || !state.watching.has(id) || id === state.openSession || seen.has(id)) continue
        seen.add(id)
        state.pendingWantTail.push(id)
        if (state.pendingWantTail.length >= WANT_TAIL_CAP) break
      }
    }
    this.evict()
    // No cursor: what happened since the socket opened. That window gets the same checks as a cursor's, since a plain
    // socket in its hello did not stop deltas from dropping their full text (publish).
    const start = asked ?? state.openedAt
    const replayable = start >= this.floor && start <= this.last
    // A frame this socket would not be given (another session, a filtered name) is not a hole.
    // One it should see, with no text it can read, is: replaying part of the gap would skip ids.
    // A capped socket (relay) resyncs rather than take a replay that would fill its link buffer.
    const gap = replayable && (this.hasGap(state, start) || this.overCap(state, start))
    const from = replayable && !gap ? start : this.last
    return {
      result: { eventId: this.last, resync: garbled || !replayable || gap, features },
      flush: () => this.goLive(socket, state, from),
    }
  }

  /** Numbers `frame`, keeps it for replay, and sends it (or its `delta` variant) to every live socket it concerns. */
  publish(frame: Frame, delta?: Frame) {
    this.last += 1
    if (this.last > this.reserved) {
      this.reserved += RESERVE_BLOCK
      this.store?.setMeta(RESERVE_KEY, String(this.reserved))
    }
    const eventId = this.last
    const scope = scopeOf(frame)
    // Both variants carry the same link. The ring keeps the JSON text and lets the object go.
    const link = this.link(frame, scope, eventId)
    const full = { ...frame, eventId, ...link }
    const deltaFrame = delta ? { ...delta, eventId, ...link } : undefined
    // Only live sockets count. One still opening (held, or its hello being answered) has not negotiated delta yet;
    // counting it as a plain socket made every streamed delta keep its full text too while any phone connected. If it
    // turns out plain, its resume finds the frame it cannot read (hasGap) and tells it to resync.
    let everyoneDelta = true
    for (const socket of this.sockets.values()) {
      if (!socket.delta && socket.phase === "live") {
        everyoneDelta = false
        break
      }
    }
    // While every live socket takes deltas the ring keeps only the delta text (2026-11-12, perf-1112 R4): an
    // occasional full copy let a 1 MB reply fill the 16 MB budget in about 20 s, and a plain socket that resumes
    // across a delta-only frame resyncs anyway (hasGap).
    const fullRaw = !deltaFrame || !everyoneDelta ? JSON.stringify(full) : undefined
    const deltaRaw = deltaFrame ? JSON.stringify(deltaFrame) : undefined
    const entry: Entry = {
      eventId,
      at: this.now(),
      scope,
      name: frame.name ?? "",
      fullRaw,
      deltaRaw,
      bytes: (fullRaw?.length ?? 0) * 2 + (deltaRaw?.length ?? 0) * 2,
    }
    // A single frame larger than the budget is sent live and then forgotten. Keeping it would make
    // every older cursor replay a hole, so the floor jumps to this id and those cursors resync.
    if (entry.bytes > this.maxBytes) {
      this.discardRing(eventId)
      this.fanout(entry)
      return
    }
    this.retain(entry)
    this.evict()
    // Live sockets still receive this frame when eviction dropped it for capacity or age.
    this.fanout(entry)
  }

  /** `prev` for a message.* frame (0 for a session's first), `tip` for a global frame about a session that has any. */
  private link(frame: Frame, scope: string | null, eventId: number): { prev: number } | { tip: number } | undefined {
    if (scope !== null) {
      const prev = this.lastByScope.get(scope) ?? 0
      this.lastByScope.set(scope, eventId)
      return { prev }
    }
    const named = sessionNamed(frame)
    if (named === null) return undefined
    const tip = this.lastByScope.get(named)
    if (frame.name === "session.removed") this.lastByScope.delete(named)
    return tip === undefined ? undefined : { tip }
  }

  /**
   * `events.replay`: sends a live socket the retained message.* frames of `sessionId` after `after`, in order, right
   * away. The phone found a hole in that session's `prev` chain. Refused (the phone reloads instead) when the socket
   * is not live on that session, hears only some events, or the ring no longer reaches back to `after`.
   */
  private collectScopeEntries(state: SocketState, sessionId: string, after: unknown): Entry[] | null {
    if (state.phase !== "live" || state.openSession !== sessionId || state.only) return null
    this.evict()
    if (typeof after !== "number" || !Number.isInteger(after) || after < this.floor || after > this.last) {
      return null
    }
    const matched: Entry[] = []
    let bytes = 0
    const cap = state.replayCap ?? DIRECT_REPLAY_CAP
    const byteCap = state.replayCap && state.deflate ? Math.max(cap.bytes, RELAY_DEFLATE_REPLAY_BYTES) : cap.bytes
    for (let i = this.indexAfter(after); i < this.ring.length; i += 1) {
      const entry = this.ring[i]!
      if (entry.scope !== sessionId) continue
      if (!this.canServe(state, entry)) return null
      matched.push(entry)
      bytes += (this.rawFor(state, entry)?.length ?? 0) * 2
      if (matched.length > cap.events || bytes > byteCap) return null
    }
    return matched
  }

  replayScope(socket: S, sessionId: string, after: unknown): ReplayResult {
    const state = this.sockets.get(socket)
    if (!state) return { replayed: false, count: 0 }
    const matched = this.collectScopeEntries(state, sessionId, after)
    if (!matched) return { replayed: false, count: 0 }
    for (const entry of matched) this.deliver(socket, state, entry)
    return { replayed: true, count: matched.length }
  }

  /**
   * Async paced variant of `replayScope` for `events.replay` RPCs: drains in `RELAY_SYNC_REPLAY_BURST_BYTES`
   * chunks with backpressure waits so large scope replays never trigger `1013 backpressure`.
   */
  async replayScopeAsync(socket: S, sessionId: string, after: unknown): Promise<ReplayResult> {
    const state = this.sockets.get(socket)
    if (!state || state.replayingScope) return { replayed: false, count: 0 }
    const matched = this.collectScopeEntries(state, sessionId, after)
    if (!matched) return { replayed: false, count: 0 }
    const epoch = this.ringEpoch
    const scopeBuffer = { sessionId, buffered: [] as Entry[], bytes: 0, overflowed: false }
    state.replayingScope = scopeBuffer
    const options = this.replayOptions()
    const sleep = options.sleep ?? defaultReplaySleep
    const now = options.now ?? Date.now
    const maxWaitMs = options.maxWaitMs ?? REPLAY_DRAIN_MAX_MS
    const buffered = socket as unknown as { getBufferedAmount?: () => number }
    const stillValid = () =>
      this.sockets.has(socket) &&
      state.phase === "live" &&
      state.openSession === sessionId &&
      this.ringEpoch === epoch &&
      !scopeBuffer.overflowed
    let burstBytes = 0
    let sent = 0
    let lastEventId = typeof after === "number" ? after : 0
    try {
      for (const entry of matched) {
        if (!stillValid()) return { replayed: false, count: sent }
        const raw = this.rawFor(state, entry)
        if (raw === undefined) return { replayed: false, count: sent }
        if (burstBytes >= RELAY_SYNC_REPLAY_BURST_BYTES) {
          let drainStarted: number | null = null
          while (true) {
            const already = typeof buffered.getBufferedAmount === "function" ? buffered.getBufferedAmount() : 0
            if (already < RELAY_SYNC_REPLAY_BURST_BYTES) break
            drainStarted ??= now()
            if (now() - drainStarted >= maxWaitMs) {
              return { replayed: false, count: sent }
            }
            await sleep(20)
            if (!stillValid()) return { replayed: false, count: sent }
          }
          burstBytes = 0
          await sleep(0)
          if (!stillValid()) return { replayed: false, count: sent }
        }
        if (!this.deliver(socket, state, entry)) {
          return { replayed: false, count: sent }
        }
        lastEventId = entry.eventId
        burstBytes += raw.length * 2
        sent += 1
      }
      if (!stillValid()) return { replayed: false, count: sent }
      for (const entry of scopeBuffer.buffered) {
        if (entry.eventId <= lastEventId) continue
        if (!stillValid()) return { replayed: false, count: sent }
        if (!this.deliver(socket, state, entry)) {
          return { replayed: false, count: sent }
        }
        lastEventId = entry.eventId
        sent += 1
      }
      return { replayed: true, count: sent }
    } finally {
      if (state.replayingScope === scopeBuffer) state.replayingScope = null
    }
  }

  private retain(entry: Entry) {
    this.ring.push(entry)
    this.retained += entry.bytes
  }

  private fanout(entry: Entry) {
    for (const [socket, state] of this.sockets) {
      if (state.phase !== "live") continue
      const active = state.replayingScope
      if (active && entry.scope === active.sessionId) {
        const cap = state.replayCap ?? DIRECT_REPLAY_CAP
        const byteCap = state.replayCap && state.deflate ? Math.max(cap.bytes, RELAY_DEFLATE_REPLAY_BYTES) : cap.bytes
        active.buffered.push(entry)
        active.bytes += (this.rawFor(state, entry)?.length ?? 0) * 2
        if (active.buffered.length > cap.events || active.bytes > byteCap) {
          active.overflowed = true
          active.buffered.length = 0
        }
        continue
      }
      this.deliver(socket, state, entry)
    }
  }

  /** Forgets every retained id at or below `throughId`. */
  private discardRing(throughId: number) {
    this.ring.length = 0
    this.ringHead = 0
    this.retained = 0
    this.floor = throughId
    this.ringEpoch += 1
    this.armAgeTimer()
  }

  private goLive(socket: S, state: SocketState, after: number): void | Promise<void> {
    if (state.phase === "replaying" || state.phase === "live") return state.replay
    if (state.holdTimer) {
      clearTimeout(state.holdTimer)
      state.holdTimer = null
    }
    // Stay off `live` until the replay has finished, so a mid-replay drain cannot interleave new events.
    state.phase = "replaying"
    const replay = this.finishReplay(socket, state, after)
    if (replay) state.replay = replay.finally(() => { delete state.replay })
    return state.replay
  }

  private replayOptions(): ReplaySendOptions {
    return { sleep: this.replaySleep, now: this.now, maxWaitMs: this.replayMaxWaitMs }
  }

  private finishReplay(socket: S, state: SocketState, after: number): void | Promise<void> {
    let syncBytes = 0
    for (let i = this.indexAfter(after); i < this.ring.length; i += 1) {
      const entry = this.ring[i]!
      const pause = this.deliverReplay(socket, state, entry)
      if (pause === "closed") return
      // `queued` already sent that frame; `retry` has not (buffer was full, or the send was dropped).
      if (pause === "queued") return this.continueReplay(socket, state, entry.eventId)
      if (pause === "retry") return this.continueReplay(socket, state, entry.eventId - 1)
      if (state.replayCap !== null && this.concerns(state, entry)) {
        syncBytes += this.rawFor(state, entry)?.length ?? 0
        if (syncBytes >= RELAY_SYNC_REPLAY_BURST_BYTES) {
          const buffered = socket as unknown as { getBufferedAmount?: () => number }
          const already = typeof buffered.getBufferedAmount === "function" ? buffered.getBufferedAmount() : 0
          if (already > 0) return this.continueReplay(socket, state, entry.eventId, true)
        }
      }
    }
    state.phase = "live"
    if (state.pendingWantTail.length > 0) {
      const pending = state.pendingWantTail.splice(0)
      state.onLive?.(pending)
    }
  }

  /**
   * Replays from `after` with awaits between sends. Publishes may shift or drop the ring meanwhile, so each step looks
   * up the next entry by id; if what was not yet sent got evicted, or kept no text this socket reads, the socket is
   * closed so it resyncs.
   */
  private async continueReplay(socket: S, state: SocketState, after: number, yieldFirst = false): Promise<void> {
    const epoch = this.ringEpoch
    let cursor = after
    const options = this.replayOptions()
    const sleep = options.sleep ?? defaultReplaySleep
    const now = options.now ?? Date.now
    const maxWaitMs = options.maxWaitMs ?? REPLAY_DRAIN_MAX_MS
    const buffered = socket as unknown as { getBufferedAmount?: () => number }
    let chunkBytes = 0
    if (yieldFirst) {
      await sleep(20)
      if (!this.sockets.has(socket)) return
      if (this.ringEpoch !== epoch || this.floor > cursor) {
        closeForResync(socket, "replay fell behind the ring")
        return
      }
    }
    for (let entry = this.nextAfter(cursor); entry; entry = this.nextAfter(cursor)) {
      if (!this.concerns(state, entry)) {
        cursor = entry.eventId
        continue
      }
      const raw = this.rawFor(state, entry)
      // Resume checked the gap up front (hasGap); a frame without readable text now was published during a wait,
      // while this socket was not live and so did not keep the full text alive (publish's everyoneDelta).
      if (raw === undefined) {
        closeForResync(socket, "replay frame has no readable text")
        return
      }
      if (state.replayCap !== null) {
        let drainStarted: number | null = null
        while (true) {
          const already = typeof buffered.getBufferedAmount === "function" ? buffered.getBufferedAmount() : 0
          if (already < RELAY_SYNC_REPLAY_BURST_BYTES) {
            if (chunkBytes >= RELAY_SYNC_REPLAY_BURST_BYTES && already > 0) {
              chunkBytes = 0
              await sleep(20)
              if (!this.sockets.has(socket)) return
              if (this.ringEpoch !== epoch || this.floor > cursor) {
                closeForResync(socket, "replay fell behind the ring")
                return
              }
            }
            break
          }
          chunkBytes = 0
          drainStarted ??= now()
          if (now() - drainStarted >= maxWaitMs) {
            closeForResync(socket, `replay waited ${maxWaitMs} ms for the send buffer to drain`)
            return
          }
          await sleep(20)
          if (!this.sockets.has(socket)) return
          if (this.ringEpoch !== epoch || this.floor > cursor) {
            closeForResync(socket, "replay fell behind the ring")
            return
          }
        }
      }
      if (!(await sendReplaying(socket, raw, { ...options, compress: compressibleEvent(entry.name), lane: eventPriority(entry.name) }))) return
      chunkBytes += raw.length
      cursor = entry.eventId
      if (!this.sockets.has(socket)) return
      if (this.ringEpoch !== epoch || this.floor > cursor) {
        closeForResync(socket, "replay fell behind the ring")
        return
      }
    }
    // Frames published while we waited stayed in the ring (this socket was not live yet).
    const more = this.finishReplay(socket, state, cursor)
    if (more) await more
  }

  /** Index of the first retained entry with `eventId > cursor`; ids in the ring increase strictly. */
  private indexAfter(cursor: number): number {
    let low = this.ringHead
    let high = this.ring.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if ((this.ring[mid]?.eventId ?? Number.POSITIVE_INFINITY) <= cursor) low = mid + 1
      else high = mid
    }
    return low
  }

  /** The first retained entry after `cursor`; ids in the ring increase strictly. */
  private nextAfter(cursor: number): Entry | undefined {
    return this.ring[this.indexAfter(cursor)]
  }

  /** `ok` sent or skipped; `queued` already in the buffer; `retry` not sent; `closed` the socket is gone. */
  private deliverReplay(socket: S, state: SocketState, entry: Entry): "ok" | "queued" | "retry" | "closed" {
    if (!this.concerns(state, entry)) return "ok"
    const raw = this.rawFor(state, entry)
    if (raw === undefined) {
      console.warn(`rudderd: event ${entry.eventId} (${entry.name}) has no ${state.delta ? "delta or full" : "full"} text for a socket; skipped`)
      return "ok"
    }
    const buffered = socket as unknown as { getBufferedAmount?: () => number }
    const already = typeof buffered.getBufferedAmount === "function" ? buffered.getBufferedAmount() : 0
    if (replayNeedsDrain(socket, raw, already)) return "retry"
    const attempt = trySend(socket, raw, compressibleEvent(entry.name), eventPriority(entry.name))
    if (attempt.status === "ok") return "ok"
    if (attempt.status === "closed") return "closed"
    if (attempt.status === "buffered") return "queued"
    return "retry"
  }

  /** True when `entry` is not for this socket, or the text it would be sent is still in the ring. */
  private canServe(state: SocketState, entry: Entry): boolean {
    if (!this.concerns(state, entry)) return true
    return this.rawFor(state, entry) !== undefined
  }

  /** A retained frame this socket would be given. Another session, or a name outside `only`, is not one. */
  private concerns(state: SocketState, entry: Entry): boolean {
    if (entry.scope !== null && entry.scope !== state.openSession) return false
    if (state.only && !state.only.has(entry.name)) return false
    return true
  }

  private rawFor(state: SocketState, entry: Entry): string | undefined {
    return state.delta ? (entry.deltaRaw ?? entry.fullRaw) : entry.fullRaw
  }

  /** True when what this socket would be replayed after `after` exceeds its cap (events, or UTF-16 bytes as the ring counts them). */
  private overCap(state: SocketState, after: number): boolean {
    const cap = state.replayCap
    if (!cap) return false
    const byteCap = state.deflate ? Math.max(cap.bytes, RELAY_DEFLATE_REPLAY_BYTES) : cap.bytes
    let events = 0
    let bytes = 0
    for (let i = this.indexAfter(after); i < this.ring.length; i += 1) {
      const entry = this.ring[i]!
      if (!this.concerns(state, entry)) continue
      events += 1
      bytes += (this.rawFor(state, entry)?.length ?? 0) * 2
      if (events > cap.events || bytes > byteCap) return true
    }
    return false
  }

  /** Any frame after `after` that this socket should see and cannot. */
  private hasGap(state: SocketState, after: number): boolean {
    for (let i = this.indexAfter(after); i < this.ring.length; i += 1) {
      if (!this.canServe(state, this.ring[i]!)) return true
    }
    return false
  }

  private deliver(socket: S, state: SocketState, entry: Entry): boolean {
    if (!this.concerns(state, entry)) return true
    const raw = this.rawFor(state, entry)
    if (raw !== undefined) {
      return sendGuarded(socket, raw, { compress: compressibleEvent(entry.name), lane: eventPriority(entry.name) })
    }
    // canServe / hasGap keep replays away from entries without text this socket can read, and a live frame keeps
    // its full text whenever a non-delta socket is attached. Reaching here means the phone silently misses a frame.
    console.warn(`rudderd: event ${entry.eventId} (${entry.name}) has no ${state.delta ? "delta or full" : "full"} text for a socket; skipped`)
    return true
  }

  private dropFront() {
    const dropped = this.ring[this.ringHead]
    if (!dropped) return
    this.ring[this.ringHead] = undefined as unknown as Entry
    this.ringHead += 1
    this.retained -= dropped.bytes
    if (this.retained < 0) this.retained = 0
    this.floor = dropped.eventId
    if (this.ringHead === this.ring.length) {
      this.ring.length = 0
      this.ringHead = 0
    } else if (this.ringHead >= 1024 && this.ringHead * 2 >= this.ring.length) {
      this.ring.splice(0, this.ringHead)
      this.ringHead = 0
    }
  }

  private evict() {
    const oldest = this.now() - this.maxAgeMs
    while (this.ringHead < this.ring.length) {
      const head = this.ring[this.ringHead]
      if (!head) break
      const tooMany = this.ring.length - this.ringHead > this.capacity
      const tooOld = head.at < oldest
      const tooBig = this.retained > this.maxBytes
      if (!tooMany && !tooOld && !tooBig) break
      this.dropFront()
    }
    this.armAgeTimer()
  }

  /**
   * One timer, aimed at the oldest retained frame. A non-positive delay is not scheduled: publish and resume
   * already evict expired frames, and a zero delay would run under a frozen test clock.
   */
  private armAgeTimer() {
    if (this.ageTimer) clearTimeout(this.ageTimer)
    this.ageTimer = null
    if (this.closed) return
    const head = this.ring[this.ringHead]
    if (!head) return
    const delay = Math.min(head.at + this.maxAgeMs - this.now(), MAX_TIMER_MS)
    if (!(delay > 0)) return
    this.ageTimer = setTimeout(() => {
      this.ageTimer = null
      this.evict()
    }, delay)
    this.ageTimer.unref?.()
  }
}

function scopeOf(frame: Frame): string | null {
  if (!frame.name?.startsWith("message.")) return null
  const sessionId = (frame.payload as { sessionId?: unknown } | undefined)?.sessionId
  return typeof sessionId === "string" ? sessionId : null
}

/** The session a global frame is about, for its `tip`. */
function sessionNamed(frame: Frame): string | null {
  const payload = frame.payload as { id?: unknown; sessionId?: unknown; turn?: { sessionId?: unknown } } | undefined
  if (!payload || typeof payload !== "object") return null
  if (frame.name === "session.upsert" || frame.name === "session.removed") return typeof payload.id === "string" ? payload.id : null
  if (typeof payload.sessionId === "string") return payload.sessionId
  return typeof payload.turn?.sessionId === "string" ? payload.turn.sessionId : null
}

function readFeatures(value: unknown): HubFeature[] {
  if (!Array.isArray(value) || value.length === 0) return []
  const requested = new Set(value)
  return HUB_FEATURES.filter((feature) => requested.has(feature))
}
