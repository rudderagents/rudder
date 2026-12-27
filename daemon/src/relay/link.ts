import { APP_VERSION } from "../config"
import { RelayConn, type RelayConnHost } from "./conn"
import type { RelayIdentity } from "./identity"
import {
  createRelayLinkFsmState,
  type RelayCloseRecord,
  type RelayLinkEffect,
  type RelayLinkEvent,
  type RelayLinkFsmConfig,
  type RelayLinkFsmState,
  type RelayLinkState,
  stepRelayLinkFsm,
} from "./link-fsm"
import { closePayload, decodeMux, encodeMux, MuxType, parseClose, parseOpen, RelayClose } from "./mux"
import {
  parseWatchHttpFrame,
  parseWatchPairFrame,
  type WatchHttpFrame,
  type WatchHttpResult,
  type WatchPairFrame,
  type WatchPairResult,
} from "../watch/relay-envelope"

/** Phone connections one relay link multiplexes at once; further opens are refused with 4429. */
export const MAX_RELAY_CONNS = 256
/** Default relay socket send buffer cap (2 MiB): drains in < 8 s on 2–4 Mbps uplinks, beating Cloudflare's 12 s window stall. */
export const DEFAULT_MAX_BUFFERED_BYTES = 2 * 1024 * 1024
/** Default per-phone outbound burst share (1 MiB) before a heavy phone is isolated and closed 4013 under backpressure. */
export const DEFAULT_PER_CONN_BUFFERED_SHARE = 1 * 1024 * 1024

const DEFAULT_PING_INTERVAL_MS = 6_000
const DEFAULT_IDLE_PING_INTERVAL_MS = 45_000
const IDLE_PING_ALIGN_WINDOW_MS = 5_000
const PROBE_PING_COOLDOWN_MS = 3_000
const DEFAULT_PROBE_TIMEOUT_MS = 4_500
const BURST_WINDOW_MS = 10_000
const MAX_SHED_GRACE_BYTES = 256 * 1024
const PER_CONN_SHED_GRACE_BYTES = 64 * 1024
const MAX_SOCKET_ERROR_LOG_LEN = 200

type ConnBurst = {
  windowStartMs: number
  prevBytes: number
  currBytes: number
}

function sanitizeSocketError(event: Event): string {
  const record = event as Event & { message?: unknown; error?: unknown }
  let raw = ""
  if (typeof record.message === "string" && record.message.trim().length > 0) {
    raw = record.message
  } else if (record.error instanceof Error && record.error.message.trim().length > 0) {
    raw = record.error.message
  } else if (typeof record.error === "string" && record.error.trim().length > 0) {
    raw = record.error
  } else {
    raw = "unknown socket error"
  }
  const singleLine = raw.replace(/\s+/g, " ").trim()
  const redacted = singleLine
    .replace(/:\/\/[^\s/@]+@(?=\S)/g, "://[redacted]@")
    .replace(/([?&](?:token|pass|sig|signature|key|secret|auth)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/((?:proxy-)?authorization:\s*)\S+(?:\s+\S+)?/gi, "$1[redacted]")
    .replace(/(Bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/(x-rudder-[a-z0-9-]+[:=]\s*)\S+/gi, "$1[redacted]")
  return redacted.length > MAX_SOCKET_ERROR_LOG_LEN ? `${redacted.slice(0, MAX_SOCKET_ERROR_LOG_LEN)}…` : redacted
}

export type { RelayLinkState }

/** One node as `rudder relay status` shows it: where the link stands, its last ping round trip, and why it last closed. */
export type RelayLinkReport = {
  base: string
  state: RelayLinkState
  rttMs: number | null
  node?: string | null
  nodeRegion?: string | null
  peerCountry?: string | null
  tunnelActive?: boolean
  lastClose: { code: number; reason: string; at: number } | null
}

function parseRelayMeta(raw: string): { node: string | null; nodeRegion: string | null; peerCountry: string | null } | null {
  if (!raw.startsWith('{"type":"relay.meta"')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  if (record.type !== "relay.meta") return null
  const node = typeof record.node === "string" && record.node.length > 0 && record.node.length <= 32 ? record.node : null
  const nodeRegion =
    typeof record.nodeRegion === "string" && /^[A-Za-z0-9_-]{1,16}$/.test(record.nodeRegion)
      ? record.nodeRegion.toUpperCase()
      : null
  const peerCountry =
    typeof record.peerCountry === "string" && /^[A-Za-z]{2}$/.test(record.peerCountry)
      ? record.peerCountry.toUpperCase()
      : null
  return { node, nodeRegion, peerCountry }
}

function parseRelayPingId(raw: string): string | null {
  if (!raw.startsWith('{"type":"relay.ping"')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  if (record.type !== "relay.ping") return null
  return typeof record.id === "string" && record.id.length > 0 && record.id.length <= 128 ? record.id : null
}

export type RelayLinkOptions = {
  /** `wss://relay.example` (no path); `/v1/daemon?slot=` is appended. */
  base: string
  identity: RelayIdentity
  host: RelayConnHost
  minBackoffMs?: number
  maxBackoffMs?: number
  /** How long a socket must remain open before resetting backoff (defaults to 30 s). */
  minStableOpenMs?: number
  /** Fired when the relay closes with 4026 (upgrade_required); reconnect stops. */
  onUpgradeRequired?: () => void
  /** Aborts a stuck CONNECTING dial after this many milliseconds (defaults to 15 s). */
  connectTimeoutMs?: number
  /** Interval between WebSocket pings (defaults to 6 s). */
  pingIntervalMs?: number
  /** Silence (no pong, no message) after which the link counts as dead. Defaults to 2 × ping interval + 3 s (15 s). */
  silenceMs?: number
  /** Relaxed ping interval when zero phone/watch sessions are open on the link (defaults to 45 s unless pingIntervalMs is overridden). */
  idlePingIntervalMs?: number
  /** Relaxed silence deadline when zero phone/watch sessions are open on the link. */
  idleSilenceMs?: number
  /** Deadline for a network-change/wake probe pong before redialing (defaults to 4.5 s). */
  probeTimeoutMs?: number
  /** Monotonic millisecond clock driving FSM intervals and timeouts; injectable for tests. */
  monotonicNow?: () => number
  /** Wall-clock millisecond source for externally reported close timestamps; injectable for tests. */
  wallNow?: () => number
  /** Opens the socket. Tests pass a fake; the default is Bun's client `WebSocket`. */
  openSocket?: (url: string, headers: Record<string, string>) => WebSocket
  /** Bytes the relay socket may have queued before a phone's data frame is refused and that phone is closed (defaults to 2 MiB). */
  maxBufferedBytes?: number
  /** Recent outbound byte share for a single phone before it is isolated under backpressure (defaults to 1 MiB). */
  perConnBufferedShare?: number
  onState?: (state: RelayLinkState) => void
  onHealthChange?: () => void
  tunnelActive?: () => boolean
  log?: (line: string) => void
}

/**
 * Outbound connection to one relay, keeping transport I/O and timers behind `RelayLinkFsm`.
 */
export class RelayLink {
  private socket: WebSocket | null = null
  private socketGen = 0
  private readonly conns = new Map<number, RelayConn>()
  private readonly connBursts = new Map<number, ConnBurst>()
  private readonly shedGraceCap: number
  private shedGraceArmed = false
  private shedGraceRemaining = 0
  private readonly fsmConfig: RelayLinkFsmConfig
  private readonly fsm: RelayLinkFsmState
  private retry: ReturnType<typeof setTimeout> | null = null
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private probeTimer: ReturnType<typeof setTimeout> | null = null
  private pinger: ReturnType<typeof setTimeout> | null = null
  private readonly maxBufferedBytes: number
  private readonly perConnBufferedShare: number
  private readonly probeTimeoutMs: number
  private readonly monotonicNow: () => number
  private readonly wallNow: () => number
  private lastCloseWall: RelayCloseRecord | null = null
  private metaNode: string | null = null
  private metaNodeRegion: string | null = null
  private metaPeerCountry: string | null = null
  /** Aborts the watch requests the current socket still has in flight once that socket drops. */
  private watchAbort = new AbortController()
  private pingThrowReconnects = false
  private applyingEffects = false
  private readonly eventQueue: RelayLinkEvent[] = []

  constructor(private readonly options: RelayLinkOptions) {
    const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS
    const silenceMs = options.silenceMs ?? 2 * pingIntervalMs + 3_000
    const idlePingIntervalMs =
      options.idlePingIntervalMs ?? (options.pingIntervalMs === undefined ? DEFAULT_IDLE_PING_INTERVAL_MS : pingIntervalMs)
    const idleSilenceMs =
      options.idleSilenceMs ??
      (options.idlePingIntervalMs !== undefined || options.pingIntervalMs === undefined
        ? 2 * idlePingIntervalMs + 3_000
        : silenceMs)
    this.fsmConfig = {
      minBackoffMs: options.minBackoffMs ?? 1000,
      maxBackoffMs: options.maxBackoffMs ?? 60_000,
      minStableOpenMs: options.minStableOpenMs,
      connectTimeoutMs: options.connectTimeoutMs ?? 15_000,
      pingIntervalMs,
      silenceMs,
      idlePingIntervalMs,
      idleSilenceMs,
      ...(options.pingIntervalMs === undefined && options.monotonicNow === undefined ? { idleAlignWindowMs: IDLE_PING_ALIGN_WINDOW_MS } : {}),
    }
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    this.monotonicNow = options.monotonicNow ?? (() => Math.floor(performance.now()))
    this.wallNow = options.wallNow ?? (() => Date.now())
    this.fsm = createRelayLinkFsmState(this.fsmConfig)
    this.maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES
    this.perConnBufferedShare =
      options.perConnBufferedShare ?? Math.min(DEFAULT_PER_CONN_BUFFERED_SHARE, Math.max(1, Math.floor(this.maxBufferedBytes / 2)))
    this.shedGraceCap = Math.min(MAX_SHED_GRACE_BYTES, Math.floor(this.maxBufferedBytes / 4))
  }

  get state(): RelayLinkState {
    return this.fsm.state
  }

  get base(): string {
    return this.options.base
  }

  private get backoffMs(): number {
    return this.fsm.backoffMs
  }

  private set backoffMs(value: number) {
    this.fsm.backoffMs = value
  }

  private get pingIntervalMs(): number {
    return this.fsmConfig.pingIntervalMs
  }

  private get silenceMs(): number {
    return this.fsmConfig.silenceMs
  }

  report(): RelayLinkReport {
    return {
      base: this.options.base,
      state: this.fsm.state,
      rttMs: this.fsm.rttMs,
      node: this.metaNode,
      nodeRegion: this.metaNodeRegion,
      peerCountry: this.metaPeerCountry,
      ...(this.options.tunnelActive ? { tunnelActive: this.options.tunnelActive() } : {}),
      lastClose: this.lastCloseWall ? { ...this.lastCloseWall } : null,
    }
  }

  /** Fires an immediate WS ping when connected, no ping is in flight, and cooldown elapsed (`relay.probeHealth`). */
  triggerProbePing(): void {
    const socketOpen = Boolean(this.socket && this.socket.readyState === WebSocket.OPEN)
    this.step({ type: "probePing", nowMs: this.monotonicNow(), cooldownMs: PROBE_PING_COOLDOWN_MS, socketOpen })
  }

  /** Phones currently connected through this relay. */
  get connections(): RelayConn[] {
    return [...this.conns.values()]
  }

  start(): void {
    this.step({ type: "start", nowMs: this.monotonicNow() })
  }

  stop(): void {
    this.step({ type: "stop" })
  }

  private step(event: RelayLinkEvent): void {
    if (this.applyingEffects) {
      // Queue re-entrant transitions FIFO so outer stale effects never interleave with newer generations.
      this.eventQueue.push(event)
      return
    }
    this.applyingEffects = true
    try {
      let current: RelayLinkEvent | undefined = event
      while (current) {
        const prevClose = this.fsm.lastClose
        const effects = stepRelayLinkFsm(this.fsm, this.fsmConfig, current, Math.random())
        // Preserve Unix epoch wall-clock timestamps in external reports even though FSM intervals run on a monotonic clock.
        if (this.fsm.lastClose !== prevClose && this.fsm.lastClose !== null) {
          this.lastCloseWall = {
            code: this.fsm.lastClose.code,
            reason: this.fsm.lastClose.reason,
            at: this.wallNow(),
          }
        }
        this.applyEffects(effects)
        current = this.eventQueue.shift()
      }
    } finally {
      this.applyingEffects = false
    }
  }

  /** Revocation: every relayed connection of that device closes with 4001, as its direct sockets do. */
  closeDevice(key: string): void {
    for (const conn of this.conns.values()) if (conn.data.key === key) conn.close(RelayClose.revoked, "device revoked")
  }

  private url(): string {
    const base = this.options.base.replace(/\/+$/, "")
    return `${base}/v1/daemon?slot=${this.options.identity.slotId}`
  }

  private applyEffects(effects: RelayLinkEffect[]): void {
    for (const effect of effects) {
      switch (effect.type) {
        case "stateChanged":
          this.options.onState?.(effect.state)
          break
        case "log":
          this.options.log?.(`relay ${this.options.base}: ${effect.message}`)
          break
        case "clearRetryTimer":
          this.clearRetryTimer()
          break
        case "clearConnectTimer":
          this.clearConnectTimer()
          break
        case "clearProbeTimer":
          this.clearProbeTimer()
          break
        case "stopPinger":
          this.stopPinger()
          break
        case "dropConnections":
          this.dropConnections(effect.code, effect.reason)
          break
        case "openSocket":
          if (this.fsm.generation !== effect.gen || this.fsm.state === "stopped") break
          this.openSocketForGen(effect.gen, effect.connectTimeoutMs)
          break
        case "closeSocket": {
          const socket = this.socketGen === effect.gen ? this.socket : null
          if (socket) this.socket = null
          if (!socket) break
          const terminatable = socket as WebSocket & { terminate?: () => void }
          if (effect.force && typeof terminatable.terminate === "function") {
            if (effect.swallowError) {
              try { terminatable.terminate() } catch {}
            } else {
              terminatable.terminate()
            }
          } else if (effect.swallowError) {
            try { socket.close(effect.code, effect.reason) } catch {}
          } else {
            socket.close(effect.code, effect.reason)
          }
          break
        }
        case "startPinger":
          if (this.fsm.generation !== effect.gen || this.fsm.state === "stopped") break
          this.stopPinger()
          this.pinger = setTimeout(() => {
            this.pinger = null
            this.tick(effect.gen)
          }, effect.delayMs)
          this.pinger.unref?.()
          break
        case "sendPing":
          if (this.fsm.generation !== effect.gen || this.fsm.state === "stopped") break
          this.sendPingForGen(effect.gen)
          break
        case "armProbeTimer":
          if (this.fsm.generation !== effect.gen || !this.fsm.probeArmed) break
          this.clearProbeTimer()
          this.probeTimer = setTimeout(() => {
            this.probeTimer = null
            this.step({ type: "probeTimeout", nowMs: this.monotonicNow(), gen: effect.gen })
          }, effect.timeoutMs)
          this.probeTimer.unref?.()
          break
        case "scheduleRetry":
          if (this.fsm.generation !== effect.gen || this.fsm.state === "stopped") break
          this.retry = setTimeout(() => {
            this.retry = null
            this.step({ type: "retryTimerFired", gen: effect.gen, nowMs: this.monotonicNow() })
          }, effect.delayMs)
          this.retry.unref?.()
          break
      }
    }
  }

  private openSocketForGen(gen: number, connectTimeoutMs: number): void {
    let socket: WebSocket
    try {
      // `watch`: this daemon answers `watch.http` / `watch.pair` text frames; `meta`: accepts `relay.meta` and `relay.ping`.
      const targetUrl = this.url()
      const headers = {
        ...this.options.identity.sign(new URL(targetUrl).host),
        "x-rudder-relay-window": "1",
        "x-rudder-relay-features": "watch,meta",
        "x-rudder-client": `rudderd/${APP_VERSION}/0`,
      }
      // Noise frames are already incompressible ciphertext; disable RFC 7692 permessage-deflate to avoid wasted CPU/memory.
      socket = this.options.openSocket
        ? this.options.openSocket(targetUrl, headers)
        : new WebSocket(targetUrl, { headers, perMessageDeflate: false } as never)
    } catch (error) {
      this.step({ type: "openFailed", errorText: String(error) })
      return
    }
    socket.binaryType = "arraybuffer"
    this.socket = socket
    this.socketGen = gen
    this.metaNode = null
    this.metaNodeRegion = null
    this.metaPeerCountry = null
    this.shedGraceArmed = false
    this.shedGraceRemaining = 0
    this.watchAbort = new AbortController()
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null
      if (this.socket !== socket || socket.readyState === WebSocket.OPEN) return
      this.step({ type: "connectTimeout", nowMs: this.monotonicNow(), gen })
    }, connectTimeoutMs)
    this.connectTimer.unref?.()
    socket.addEventListener("open", () => {
      if (socket !== this.socket) return
      this.step({ type: "socketOpen", nowMs: this.monotonicNow(), gen })
    })
    socket.addEventListener("pong" as never, () => {
      if (socket !== this.socket) return
      const prevRtt = this.fsm.rttMs
      this.step({ type: "socketPong", nowMs: this.monotonicNow(), gen })
      if (this.fsm.rttMs !== prevRtt) this.options.onHealthChange?.()
    })
    socket.addEventListener("message", (event) => {
      if (socket !== this.socket) return
      this.step({ type: "socketActivity", nowMs: this.monotonicNow(), gen })
      if (typeof event.data === "string" && event.data.startsWith("rudder-window-checkpoint:")) {
        const nonce = event.data.slice("rudder-window-checkpoint:".length)
        if (/^[a-f0-9-]{36}$/.test(nonce)) {
          this.sendControl(`rudder-window-received:${nonce}`, socket)
        } else {
          try { socket.close(1002, "invalid relay receipt") } catch {}
        }
        return
      }
      if (typeof event.data === "string") {
        const meta = parseRelayMeta(event.data)
        if (meta) {
          this.metaNode = meta.node
          this.metaNodeRegion = meta.nodeRegion
          this.metaPeerCountry = meta.peerCountry
          this.options.onHealthChange?.()
          return
        }
        const pingId = parseRelayPingId(event.data)
        if (pingId) {
          this.sendControl(JSON.stringify({ type: "relay.pong", id: pingId }), socket)
          return
        }
      }
      const watch = typeof event.data === "string" ? parseWatchHttpFrame(event.data) : null
      if (watch) return this.watchHttp(socket, watch)
      const pair = typeof event.data === "string" ? parseWatchPairFrame(event.data) : null
      if (pair) return this.watchPair(socket, pair)
      this.handle(event.data)
    })
    socket.addEventListener("close", (event) => {
      if (socket !== this.socket) return
      this.socket = null
      this.metaNode = null
      this.metaNodeRegion = null
      this.metaPeerCountry = null
      this.step({ type: "socketClosed", nowMs: this.monotonicNow(), gen, code: event.code, reason: event.reason, stopReconnect: event.code === 4026 })
      if (event.code === 4026) this.options.onUpgradeRequired?.()
    })
    socket.addEventListener("error", (event) => {
      if (socket !== this.socket) return
      this.options.log?.(`relay ${this.options.base}: socket error (${sanitizeSocketError(event)})`)
    })
  }

  private tick(gen: number): void {
    const socket = this.socket
    if (!socket || this.socketGen !== gen) return
    this.pingThrowReconnects = false
    this.step({ type: "tick", nowMs: this.monotonicNow(), gen, socketOpen: socket.readyState === WebSocket.OPEN })
  }

  private sendPingForGen(gen: number): void {
    const socket = this.socket
    if (!socket || this.socketGen !== gen || socket.readyState !== WebSocket.OPEN) return
    try {
      socket.ping()
    } catch {
      if (this.pingThrowReconnects) {
        this.step({ type: "reconnectNow", nowMs: this.monotonicNow() })
      } else {
        this.step({ type: "pingFailed", nowMs: this.monotonicNow(), gen })
      }
    }
  }

  /**
   * Probes an apparently connected link after a network change; leaves healthy sockets up so brief glitches do
   * not storm every connected phone, and redials if silent past `timeoutMs` or already disconnected.
   */
  probeOrReconnect(timeoutMs = this.probeTimeoutMs): void {
    this.pingThrowReconnects = true
    const socketOpen = Boolean(this.socket && this.socket.readyState === WebSocket.OPEN)
    try {
      this.step({ type: "probeOrReconnect", nowMs: this.monotonicNow(), timeoutMs, socketOpen })
    } finally {
      this.pingThrowReconnects = false
    }
  }

  /**
   * The computer's network changed (Wi-Fi switch, proxy or VPN on or off): the current socket may be half-dead
   * on the old path, so drop it, start the backoff over and dial again at once. No-op once stopped.
   */
  reconnectNow(): void {
    this.step({ type: "reconnectNow", nowMs: this.monotonicNow() })
  }

  private watchHttp(socket: WebSocket, frame: WatchHttpFrame): void {
    const run = this.options.host.watchHttp
    if (run) this.answerWatch(socket, frame.reqId, "watch request", run.call(this.options.host, frame, this.watchAbort.signal))
  }

  private watchPair(socket: WebSocket, frame: WatchPairFrame): void {
    const run = this.options.host.watchPair
    if (run) this.answerWatch(socket, frame.reqId, "watch pair request", run.call(this.options.host, frame, this.watchAbort.signal))
  }

  /**
   * Answers on the socket that asked; a reply finished after that socket dropped is not sent anywhere. For
   * `watch.pair` that drop leaves the token spent and a watch row the watch never learned of; the iPhone can remove
   * an unknown watch row (Plans 4/5 add that recovery).
   */
  private answerWatch(socket: WebSocket, reqId: string, what: string, answer: Promise<WatchHttpResult | WatchPairResult>): void {
    answer.then(
      (result) => {
        this.sendControl(JSON.stringify(result), socket)
      },
      (error) => this.options.log?.(`relay ${this.options.base}: ${what} ${reqId} failed: ${String(error)}`),
    )
  }

  private handle(data: unknown): void {
    if (!(data instanceof ArrayBuffer)) return
    let frame: ReturnType<typeof decodeMux>
    try {
      frame = decodeMux(new Uint8Array(data))
    } catch (error) {
      this.options.log?.(`relay ${this.options.base}: ${String(error)}`)
      return
    }
    switch (frame.type) {
      case "open": {
        this.conns.get(frame.connId)?.remoteClosed()
        this.connBursts.delete(frame.connId)
        if (this.conns.size >= MAX_RELAY_CONNS && !this.conns.has(frame.connId)) {
          this.sendControl(encodeMux("close", frame.connId, closePayload(RelayClose.full, "too many connections")))
          return
        }
        let info: ReturnType<typeof parseOpen>
        try {
          info = parseOpen(frame.payload)
        } catch {
          this.sendControl(encodeMux("close", frame.connId, closePayload(RelayClose.protocol, "bad open")))
          return
        }
        // Relay is Pro only (simple connect rules 2026-11-27): a free-tier phone is turned away before any handshake.
        if (info.tier !== "pro") {
          this.sendControl(encodeMux("close", frame.connId, closePayload(RelayClose.protocol, "relay_pro_only")))
          return
        }
        const replayHighWaterBytes = Math.max(1, Math.min(this.perConnBufferedShare, Math.floor(this.maxBufferedBytes / 2)))
        const conn = new RelayConn(
          frame.connId,
          info,
          this.options.identity.slotId,
          (out) => this.sendRaw(out),
          this.options.host,
          () => this.socket?.bufferedAmount ?? 0,
          { replayHighWaterBytes, replayResumeBytes: Math.floor(replayHighWaterBytes / 2) },
        )
        conn.data.relayBase = this.options.base
        if (!conn.isClosed) {
          this.conns.set(frame.connId, conn)
          this.syncConnectionsCount()
        }
        return
      }
      case "data": {
        const conn = this.conns.get(frame.connId)
        conn?.receive(frame.payload)
        if (conn?.isClosed) {
          this.conns.delete(frame.connId)
          this.connBursts.delete(frame.connId)
          this.syncConnectionsCount()
        }
        return
      }
      case "close": {
        const { code, reason } = parseClose(frame.payload)
        this.conns.get(frame.connId)?.remoteClosed(code, reason)
        this.conns.delete(frame.connId)
        this.connBursts.delete(frame.connId)
        this.syncConnectionsCount()
        return
      }
      case "busy":
        // The relay closes it next; the app reconnects with its cursor.
        this.options.log?.(`relay ${this.options.base}: connection ${frame.connId} hit its tier limit (${frame.payload.toString("utf8")})`)
        return
    }
  }

  /** Dispatches mux frames: data frames go through per-phone backpressure isolation; control frames bypass it. */
  private sendRaw(frame: Buffer): boolean {
    if (frame.byteLength === 0) return true
    if (frame[0] === MuxType.data && frame.byteLength >= 5) {
      return this.sendData(frame.readUInt32BE(1), frame)
    }
    return this.sendControl(frame)
  }

  /**
   * Sends control frames (`OPEN`/`CLOSE`/`BUSY`), `rudder-window-received:` receipts, and watch results without
   * data-frame backpressure throttling. Synchronous socket throws trigger link recovery instead of aborting callers.
   */
  private sendControl(frame: Buffer | string, targetSocket?: WebSocket): boolean {
    if (typeof frame !== "string" && frame.byteLength === 0) return true
    const isClose = typeof frame !== "string" && frame[0] === MuxType.close && frame.byteLength >= 5
    if (isClose) {
      const closeConnId = frame.readUInt32BE(1)
      this.conns.delete(closeConnId)
      this.connBursts.delete(closeConnId)
      this.syncConnectionsCount()
    }
    const socket = targetSocket ?? this.socket
    const gen = this.socketGen
    if (!socket || socket !== this.socket || socket.readyState !== WebSocket.OPEN) {
      return isClose
    }
    try {
      socket.send(frame)
      return true
    } catch {
      this.handleSendError(socket, gen)
      return false
    }
  }

  /**
   * Sends one phone's `DATA` frame with per-connection backpressure isolation so one heavy phone cannot stall
   * light phones or starve control/window frames.
   */
  private sendData(connId: number, frame: Buffer): boolean {
    const frameBytes = frame.byteLength
    if (frameBytes === 0) return true
    const socket = this.socket
    const gen = this.socketGen
    if (!socket || socket.readyState !== WebSocket.OPEN) return false

    const now = this.monotonicNow()
    const buffered = socket.bufferedAmount
    const halfCap = this.maxBufferedBytes / 2
    if (buffered <= halfCap) {
      this.shedGraceArmed = false
      this.shedGraceRemaining = 0
    }
    const connBytes = this.connBurstBytes(connId, now)
    const projectedConnBytes = connBytes + frameBytes

    // Once bufferedAmount passes half capacity, isolate any phone exceeding its per-connection burst share.
    if (buffered > halfCap && projectedConnBytes > this.perConnBufferedShare) {
      this.armShedGrace()
      this.connBursts.delete(connId)
      this.options.log?.(
        `relay ${this.options.base}: phone connection ${connId} closed ${RelayClose.backpressure} (send buffer full, ${buffered} bytes buffered)`,
      )
      return false
    }

    // If sending would exceed maxBufferedBytes, shed the heaviest other active hog before blaming a light phone.
    // Any light phone allowed while raw bufferedAmount exceeds maxBufferedBytes draws from a fixed, non-refilling
    // post-shed grace budget capped by a hard raw ceiling so repeated reconnects cannot push bufferedAmount unbounded.
    const hadConn = this.conns.has(connId)
    let curBuffered = buffered
    while (
      this.exceedsSoftCap(curBuffered, frameBytes) &&
      !this.canUseShedGrace(curBuffered, frameBytes, projectedConnBytes)
    ) {
      const hog = this.findHeaviestOtherConn(connId, projectedConnBytes, now)
      if (!hog) {
        this.connBursts.delete(connId)
        this.options.log?.(
          `relay ${this.options.base}: phone connection ${connId} closed ${RelayClose.backpressure} (send buffer full, ${curBuffered} bytes buffered)`,
        )
        return false
      }
      this.armShedGrace()
      this.connBursts.delete(hog.connId)
      const hogConn = this.conns.get(hog.connId)
      this.conns.delete(hog.connId)
      this.syncConnectionsCount()
      this.options.log?.(
        `relay ${this.options.base}: phone connection ${hog.connId} closed ${RelayClose.backpressure} (send buffer full, ${curBuffered} bytes buffered)`,
      )
      hogConn?.close(RelayClose.backpressure, "send buffer full")
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return false
      if (hadConn && !this.conns.has(connId)) return false
      curBuffered = socket.bufferedAmount
    }

    const usedGrace = this.exceedsSoftCap(curBuffered, frameBytes)
    try {
      socket.send(frame)
    } catch {
      this.handleSendError(socket, gen)
      return false
    }
    if (usedGrace) {
      this.shedGraceRemaining = Math.max(0, this.shedGraceRemaining - frameBytes)
    }
    this.recordConnBurst(connId, frameBytes, now)
    return true
  }

  private handleSendError(socket: WebSocket, gen: number): void {
    if (this.socket !== socket || this.socketGen !== gen) return
    this.socket = null
    const terminatable = socket as WebSocket & { terminate?: () => void }
    if (typeof terminatable.terminate === "function") {
      try { terminatable.terminate() } catch {}
    } else {
      try { socket.close(RelayClose.protocol, "send failed") } catch {}
    }
    this.step({ type: "socketClosed", nowMs: this.monotonicNow(), gen, code: RelayClose.protocol, reason: "send failed" })
  }

  private connBurstBytes(connId: number, now: number): number {
    const entry = this.connBursts.get(connId)
    if (!entry) return 0
    const elapsed = now - entry.windowStartMs
    if (elapsed >= 2 * BURST_WINDOW_MS) {
      this.connBursts.delete(connId)
      return 0
    }
    if (elapsed >= BURST_WINDOW_MS) {
      entry.prevBytes = entry.currBytes
      entry.currBytes = 0
      entry.windowStartMs += BURST_WINDOW_MS
    }
    const inWindow = Math.max(0, now - entry.windowStartMs)
    const prevWeight = Math.max(0, 1 - inWindow / BURST_WINDOW_MS)
    return Math.floor(entry.prevBytes * prevWeight) + entry.currBytes
  }

  private recordConnBurst(connId: number, bytes: number, now: number): void {
    let entry = this.connBursts.get(connId)
    if (!entry) {
      entry = { windowStartMs: now, prevBytes: 0, currBytes: bytes }
      this.connBursts.set(connId, entry)
      return
    }
    const elapsed = now - entry.windowStartMs
    if (elapsed >= 2 * BURST_WINDOW_MS) {
      entry.windowStartMs = now
      entry.prevBytes = 0
      entry.currBytes = bytes
      return
    }
    if (elapsed >= BURST_WINDOW_MS) {
      entry.prevBytes = entry.currBytes
      entry.currBytes = bytes
      entry.windowStartMs += BURST_WINDOW_MS
      return
    }
    entry.currBytes += bytes
  }

  private findHeaviestOtherConn(excludeConnId: number, minBytes: number, now: number): { connId: number; bytes: number } | null {
    let heaviest: { connId: number; bytes: number } | null = null
    for (const connId of this.conns.keys()) {
      if (connId === excludeConnId) continue
      const bytes = this.connBurstBytes(connId, now)
      if (bytes > minBytes && (!heaviest || bytes > heaviest.bytes)) {
        heaviest = { connId, bytes }
      }
    }
    return heaviest
  }

  private exceedsSoftCap(rawBuffered: number, frameBytes: number): boolean {
    return rawBuffered > this.maxBufferedBytes || (rawBuffered > 0 && rawBuffered + frameBytes > this.maxBufferedBytes)
  }

  private armShedGrace(): void {
    if (this.shedGraceArmed) return
    this.shedGraceArmed = true
    this.shedGraceRemaining = this.shedGraceCap
  }

  private canUseShedGrace(rawBuffered: number, frameBytes: number, projectedConnBytes: number): boolean {
    if (!this.shedGraceArmed || this.shedGraceRemaining < frameBytes) return false
    const perConnGrace = Math.min(PER_CONN_SHED_GRACE_BYTES, this.shedGraceCap)
    if (projectedConnBytes > perConnGrace) return false
    return rawBuffered + frameBytes <= this.maxBufferedBytes + this.shedGraceCap
  }

  private dropConnections(code: number = RelayClose.daemonGone, reason = "relay link dropped"): void {
    this.watchAbort.abort()
    const conns = [...this.conns.values()]
    this.conns.clear()
    this.connBursts.clear()
    this.syncConnectionsCount()
    this.shedGraceArmed = false
    this.shedGraceRemaining = 0
    for (const conn of conns) conn.remoteClosed(code, reason)
  }

  private syncConnectionsCount(): void {
    const hasConnections = this.conns.size > 0
    if (hasConnections !== this.fsm.hasConnections) {
      this.step({ type: "connectionsChanged", count: this.conns.size, nowMs: this.monotonicNow() })
    }
  }

  private clearRetryTimer(): void {
    if (this.retry) clearTimeout(this.retry)
    this.retry = null
  }

  private stopPinger(): void {
    if (this.pinger) clearTimeout(this.pinger)
    this.pinger = null
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.connectTimer = null
  }

  private clearProbeTimer(): void {
    if (this.probeTimer) clearTimeout(this.probeTimer)
    this.probeTimer = null
  }
}
