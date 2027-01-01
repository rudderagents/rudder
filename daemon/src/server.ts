import { isObject } from "./adapter/json"
import { encodeRawResultFrame, encodeRpcResponse, LEGACY_RESULT_BYTES } from "./rpc-response"
import { MAX_FRAME_BYTES } from "./relay/frame"
import { ACCOUNT_FILE, ACCOUNT_KEY_FILE, loadComputerKey, readAccountFileAsync, readAccountIdAsync, writeAccountFileAsync } from "./account/claim"
import { AccountClaimError, accountMemberId, cleanComputerName, currentMembership, joinUrl, leaveAccount, requestClaim, watchClaim } from "./account/computer-claim"
import { ACCOUNT_DEVICES_POLL_MS, AccountDevices, CACHE_KEY } from "./account/device-list"
import { deviceAddedPayload, deviceAppLocale, recoveryAlertPayload } from "./account/device-notice"
import { Introductions } from "./account/introductions"
import { approvalRequired } from "./account/approval"
import { PairEvents, printableName } from "./pair-events"
import type { Advertiser } from "./bonjour"
import { PairWindow } from "./pair-window"
import { CodePairing, type CodeFailure, isCodeFailure } from "./pair-code"
import type { Server } from "bun"
import { existsSync, watch, type FSWatcher } from "node:fs"
import { access } from "node:fs/promises"
import { hostname, networkInterfaces } from "node:os"
import { join } from "node:path"
import { ATTACHMENT_LIMIT_BYTES, tooLarge } from "./attachments"
import { openWorkspaceLanFile, type OpenedLanFile } from "./file-service"
import { readBodyCapped } from "./body"
import { ChangeFeed } from "./watch/changes"
import { WatchRefresher } from "./watch/refresh"
import { handleWatchHttp, handleWatchPair } from "./watch/relay-envelope"
import { WATCH_RPC_BODY_LIMIT, WatchApi, resolveOnBehalf, sanitizeWatchParams, toResponse, type WatchMethod } from "./watch/api"
import { ThumbCache, makeThumbnail, parseThumbWidth, thumbResponse, type ThumbOutcome } from "./watch/thumbs"
import { createAdapterRegistry, singleAdapterRegistry, type AdapterRegistry, type AgentAdapter } from "./adapter"
import { ProcessLifecycleLog, ProcessWatchdog } from "./adapter/process-supervisor"
import { APP_VERSION, DAEMON_HOST, DAEMON_PORT, DEFAULT_RELAY } from "./config"
import { copyOf, type PhoneCopy } from "./phone-copy"
import { PROTOCOL_MIN, PROTOCOL_VERSION, UnsupportedProtocolError, errorFrame, eventFrame, parseControlFrame, parseFrame, resultFrame, type Frame } from "./protocol"
import type { UpdateControl } from "./update/control"
import { cleanDeviceIdentity, cleanDeviceName, currentPairingToken, introductionTokens, mintIntroductionToken, mintPairingToken, pairingTokenIsCurrent, pairUrl, pruneIntroductionTokens, pairDevice, inviteWatch, redeemPairing, selfPair, watchIntroductionTokens, type PairingToken } from "./pair"
import { type ClientData, RelayConn } from "./relay/conn"
import { DEVICE_PASS_TTL_SECONDS, type RelayIdentity } from "./relay/identity"
import { RelayLink, type RelayLinkState } from "./relay/link"
import { hasNonTailscaleTunnel, startNetWatch, type NetWatchHandle } from "./relay/net-watch"
import type { LocalAccountStatus, RelayStatus } from "./local"
import { EventHub, type HubOptions, RELAY_REPLAY_CAP, RELAY_SYNC_REPLAY_BURST_BYTES, WANT_TAIL_CAP, type HubSocket } from "./event-hub"
import { DEFLATE } from "./relay/frame"
import { LANE_P0, LANE_P1, SocketPriorityQueue, rpcPriority, type Lane } from "./relay/priority-queue"
import { createPerfSampler, type MachineIdentity } from "./perf"
import { PerfHub, type PerfSource } from "./perf-hub"
import { LiveActivityNotifier } from "./live-activity"
import { LiveCardNotifier } from "./live-card"
import { startLocalControl } from "./local"
import type { PushNotifier } from "./push"
import { parseDirectorySyncParams } from "./directory-sync-contract"
import { EventLoopMonitor } from "./event-loop-monitor"
import { rustBridgeStatus } from "./native/rust-bridge"
import { closePools, workerPoolSnapshot } from "./worker-pool"
import { DomainBus } from "./events/domain-bus"
import { DaemonDiagnosticLog } from "./diagnostics-log"
import { NotifyPolicy } from "./notify-policy"
import { attachProjections, NotificationArbiter } from "./projections"
import { SessionService, type FileAccess } from "./session-service"
import type { HandoffOptions } from "./handoff"
import type { DeviceRow, LiveCardRow, Store } from "./store"
import { BACKPRESSURE_CLOSE, MAX_BUFFERED_BYTES, SYNC_COMPRESS_MAX_BYTES, compressibleResult, deflateFrame, deflateFrameAsync, markClosed, replayHighWater, replayNeedsDrain, sendBinaryGuarded, sendGuarded, sendPreparedGuarded, sendReplaying, sendReplayingBinary, shouldDeflateAsync } from "./ws-send"
import { warmProtectedRoots } from "./workspace"
import { decodeBinaryFrame, encodeBinaryFrame, isBinaryFrame, takeBinaryPayload } from "./binary-frame"
import { type HostCandidate, advertisedHost, helloHosts, hostCandidates, linkHosts, type TlsMaterial } from "./tls"

export type ServerOptions = {
  store: Store
  /** This computer joined a Rudder account (`rudder login`): poll its mailbox for join requests and its device list (`fetch` fakes the service in tests). */
  account?: { api: string; dataDir: string; fetch?: typeof globalThis.fetch }
  host?: string
  port?: number
  adapter?: AgentAdapter | AdapterRegistry
  /** Serve HTTPS/WSS with this certificate; omitted or null serves plain HTTP/WS. */
  tls?: TlsMaterial | null
  /** Bonjour advertiser run while the pairing window is open (TLS only); omitted or null advertises nothing. */
  advertise?: Advertiser | null
  /** First host of the pair link; defaults to the bind host, or the primary LAN IPv4 for 0.0.0.0. */
  advertiseHost?: string
  /** This machine's MagicDNS name right now (`TailnetName`); added to TLS pair links and accepted as a Host. */
  tailnetName?: () => string | null
  /** Called after a device pairs and the single-use token has rotated, so the new link can be shown. */
  onPairingRotated?: () => void
  /** Replay ring and hold settings (tests shrink them). */
  events?: HubOptions
  /** Performance panel: the sample source (default: this machine) and the shortest interval (tests lower it). */
  perf?: { source?: PerfSource; minIntervalMs?: number }
  /** Background process RSS/age supervisor (defaults to enabled with 60 s interval). */
  processWatchdog?: { enabled?: boolean; intervalMs?: number }
  /** Lock-screen pushes through the gateway; omitted or null leaves the app on local notifications. */
  push?: PushNotifier | null
  /** Outbound relay links (the relay design notes); omitted or null opens no outbound connection. */
  relay?: RelayOptions | null
  /**
   * The CLI's unix socket (`local.ts`): `rudder pair` and `rudder devices` use it. The pairing token is never served
   * over TCP. Omitted or null: no local channel (tests read `pairLink()` directly).
   */
  localSocket?: string | null
  /** `rudder relay on|off` over the local socket. Wired after start, same as the relay list callback. */
  setRelayMode?: (mode: "on" | "off") => { mode: "on" | "off"; bases: string[] }
  relayStatus?: () => RelayStatus
  /** Passed to SessionService (tests point it at their temp dir). */
  workspaceRoot?: string
  /** Session handoff with terminal Claude; main.ts passes Claude's folders. Omitted: off (tests never read ~/.claude). */
  handoff?: HandoffOptions | null
  /** Called whenever a host network interface change is observed by net-watch. */
  onNetworkChange?: () => void
  /** Test hook for net-watch polling interval and interface snapshot source. */
  netWatch?: { intervalMs?: number; read?: () => string }
  /** Closes direct WebSockets whose inbound frames/pongs stop for this long (defaults to 90 s). */
  directInboundIdleMs?: number
  /** An invited watch never seen after this long is removed (defaults to 24 h; tests shorten it). */
  watchUnusedTtlMs?: number
  /** How often that sweep runs (defaults to 10 min). */
  watchSweepMs?: number
  /** Periodic quota background warmup interval while at least one client socket is connected (defaults to 180 s). */
  quotaWarmupIntervalMs?: number
  /** Delay between staggered providers on a periodic quota warmup tick (defaults to 1500 ms). */
  quotaWarmupStaggerMs?: number
  /** Pause periodic quota warmup after this much idle time without turns or usage RPCs (defaults to 10 min). */
  quotaIdlePauseMs?: number
  /** Test hook overriding quota staleness window passed to SessionService. */
  quotaStaleMs?: number
  /** The clock of the pairing window and the six-digit code attempts (tests move it). */
  now?: () => number
}

export type RelayOptions = {
  /** `wss://…` bases, one link each; `setRelayBases` changes them later. */
  bases: string[]
  /**
   * The bases came from the official relay list (relay/directory.ts), not from RUDDER_RELAY: none of them is a
   * self-hosted relay, so none rides in the pair link as `relayUrl=` or in hello `relay.base`.
   */
  discovered?: boolean
  identity: RelayIdentity
  onState?: (base: string, state: RelayLinkState) => void
  onUpgradeRequired?: () => void
  /** Test hooks for the reconnect timing. */
  minBackoffMs?: number
  maxBackoffMs?: number
}

export type PairLink = {
  /** In the link's order: the phone tries them one after another. */
  hosts: string[]
  token: string
  expiresAt: number
  url: string
  /** The same link without its token, safe for logs. */
  redacted: string
}

type SocketData = ClientData

/** A phone's connection: a Bun WebSocket on /v1/ws, or a `RelayConn` behind the relay. Both carry `ClientData`. */
type Client = {
  readonly data: ClientData
  send(raw: string): unknown
  close(code?: number, reason?: string): void
  getBufferedAmount?(): number
}

// Closes a revoked device's sockets; 4001 tells the app it must pair again.
const REVOKED_CLOSE = 4001
// `POST /v1/pair` is unauthenticated: a token and a device name never need more.
const PAIR_BODY_LIMIT = 4096

// These broadcasts leave pending requests, reply cards, session visibility and the active turn unchanged.
const WATCH_COUNT_UNCHANGED = new Set(["queue.upsert", "steer.control", "agents.upsert", "config.upsert", "machine.upsert", "agent.status", "usage.limits.updated", "preview.ports.updated", "preview.push"])

export function startServer(options: ServerOptions) {
  const host = options.host ?? DAEMON_HOST
  const port = options.port ?? DAEMON_PORT
  const store = options.store
  // Every start gets a fresh token, so a link printed by an earlier run is dead.
  mintPairingToken(store)
  void warmProtectedRoots().catch(() => {})
  const tls = options.tls ?? null
  const fingerprint = tls?.fingerprint ?? null
  const currentPublicHost = () => options.advertiseHost ?? advertisedHost(host)
  const tailnetName = options.tailnetName ?? (() => null)
  const now = options.now ?? Date.now
  const sockets = new Set<Client>()
  const socketsByKey = new Map<string, Set<Client>>()
  const connVersions = new WeakMap<object, number>()
  // Keyed by base; reconciled in place by setRelayBases, so an unchanged base keeps its link and its phones.
  const relayLinks = new Map<string, RelayLink>()
  let cachedTunnelActive = false
  try {
    cachedTunnelActive = hasNonTailscaleTunnel(networkInterfaces())
  } catch {
    cachedTunnelActive = false
  }
  const lastRelayHealthEmit = new Map<string, { at: number; country: string | null; rttMs: number | null; tunnel: boolean }>()
  const RELAY_HEALTH_MIN_INTERVAL_MS = 30_000
  const RELAY_HEALTH_URGENT_DEBOUNCE_MS = 2_000
  const relayLinkHealthFor = (base: string) => {
    const link = relayLinks.get(base)
    if (!link) return null
    const report = link.report()
    return {
      base,
      node: report.node ?? null,
      nodeRegion: report.nodeRegion ?? null,
      daemonRttMs: typeof report.rttMs === "number" ? Math.round(report.rttMs) : null,
      daemonCountry: report.peerCountry ?? null,
      tunnelActive: cachedTunnelActive,
    }
  }
  const crossesHealthThreshold = (prev: number | null, next: number | null): boolean => {
    if (prev === next) return false
    if (prev === null || next === null) return true
    if ((prev >= 180) !== (next >= 180)) return true
    if ((prev < 120) !== (next < 120)) return true
    const delta = Math.abs(next - prev)
    return delta >= 60 && delta / Math.max(1, prev) >= 0.35
  }
  const maybeEmitRelayHealth = (base: string, force = false) => {
    const health = relayLinkHealthFor(base)
    if (!health) return
    const at = now()
    const prev = lastRelayHealthEmit.get(base)
    const countryChanged = prev !== undefined && prev.country !== health.daemonCountry
    const tunnelChanged = prev !== undefined && prev.tunnel !== health.tunnelActive
    const rttJump = prev === undefined || crossesHealthThreshold(prev.rttMs, health.daemonRttMs)
    const elapsed = prev ? at - prev.at : Number.POSITIVE_INFINITY
    const urgent = countryChanged || tunnelChanged || rttJump
    if (!force) {
      if (!prev) {
        if (health.daemonRttMs === null && health.daemonCountry === null) return
      } else if (urgent) {
        if (elapsed < RELAY_HEALTH_URGENT_DEBOUNCE_MS) return
      } else if (elapsed < RELAY_HEALTH_MIN_INTERVAL_MS) {
        return
      }
    }
    lastRelayHealthEmit.set(base, { at, country: health.daemonCountry, rttMs: health.daemonRttMs, tunnel: health.tunnelActive })
    // Live-only event: never enters EventHub replay ring or SQLite.
    sendLive(eventFrame("relay.health", health), (conn) => conn.data.via === "relay" && conn.data.relayBase === base)
  }

  const hub = new EventHub<Client>(store, options.events)
  const feed = new ChangeFeed(() => store.sessionVersion())
  const domainBus = new DomainBus()
  const serverStartedAt = Date.now()
  const diagnosticLog = new DaemonDiagnosticLog()
  const notifyPolicy = new NotifyPolicy()
  let watchRefresher: WatchRefresher | null = null
  let lastWatchDeviceRev = -1
  const broadcast = (frame: Frame, delta?: Frame) => {
    hub.publish(frame, delta)
    feed.poke()
    // A stream delta only changes text and revision; only publish to DomainBus when counts or device tickets may differ.
    const important = delta?.name !== "message.delta" && !WATCH_COUNT_UNCHANGED.has(frame.name ?? "")
    if (watchRefresher !== null && (important || lastWatchDeviceRev !== store.devicesRevision)) {
      lastWatchDeviceRev = store.devicesRevision
      domainBus.publish({ type: "watch.frame", important })
    }
  }

  // The update control plane is built after the server (it needs the session service), so main.ts binds it late.
  let updateControl: UpdateControl | null = null
  const setUpdateControl = (control: UpdateControl | null) => {
    updateControl = control
  }
  // Update events are live state, not history: they go straight to attached sockets and never enter the replay log.
  const sendLive = (frame: Frame, only?: (conn: Client) => boolean): number => {
    const raw = JSON.stringify(frame)
    let sent = 0
    for (const conn of sockets) {
      if (conn.data.pairing || (only && !only(conn))) continue
      void sendQueuedText(conn, raw)
      sent += 1
    }
    return sent
  }
  const sendUpdateEvent = (name: "update.state" | "update.restarting", payload: unknown) => {
    sendLive(eventFrame(name, payload))
  }
  /** Sends one update event to the connections of devices of this kind; the count says whether anyone was there. */
  const sendUpdateEventToKind = (kind: string, name: "update.requested", payload: unknown): number =>
    sendLive(eventFrame(name, payload), (conn) => store.deviceByKey(conn.data.key)?.kind === kind)

  const CONTROL_HTTP_STATUS: Record<string, number> = { forbidden: 403, rate_limited: 429, invalid: 400, unknown_method: 404, unavailable: 503 }
  const CONTROL_ACTIONS = new Set(["apply", "check", "setAuto", "cancel"])
  /** `GET /v1/update` is update.status; `POST /v1/update {action}` is the matching update.* call. Same handler as the socket. */
  async function handleUpdateHttp(request: Request): Promise<Response> {
    const device = store.deviceByKey(bearer(request) ?? "")
    if (!device) return new Response("unauthorized", { status: 401 })
    if (!updateControl) return Response.json({ error: "updates are not available", code: "unavailable" }, { status: 503 })
    let method = "update.status"
    let params: Record<string, unknown> = {}
    if (request.method === "POST") {
      const text = await readBodyCapped(request, 1024).catch(() => undefined)
      let body: unknown
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        body = null
      }
      const action = isObject(body) ? body.action : undefined
      if (typeof action !== "string" || !CONTROL_ACTIONS.has(action)) return Response.json({ error: "unknown action", code: "invalid" }, { status: 400 })
      method = `update.${action}`
      params = { enabled: (body as Record<string, unknown>).enabled }
    } else if (request.method !== "GET") {
      return new Response("method not allowed", { status: 405 })
    }
    try {
      const result = await updateControl.handle(method, params, { deviceId: device.id, kind: device.kind ?? "phone" })
      return Response.json(result)
    } catch (error) {
      const code = (error as { code?: unknown }).code
      const known = typeof code === "string" ? code : "failed"
      return Response.json({ error: error instanceof Error ? error.message : String(error), code: known }, { status: CONTROL_HTTP_STATUS[known] ?? 500 })
    }
  }

  /** WS `update.*`: answered for any frame version and before hello; the reply carries the current protocol version. */
  async function handleControlFrame(conn: Client, frame: Frame) {
    const method = frame.method!
    const device = store.deviceByKey(conn.data.key)
    if (!device) return
    if (!updateControl) {
      reply(conn, frame.id, "unavailable", "updates are not available", undefined, frame.v)
      return
    }
    try {
      const params = isObject(frame.params) ? frame.params : {}
      const result = await updateControl.handle(method, params, { deviceId: device.id, kind: device.kind ?? "phone" })
      sendRpc(conn, resultFrame(frame.id, result, frame.v))
    } catch (error) {
      const code = (error as { code?: unknown }).code
      reply(conn, frame.id, typeof code === "string" ? code : "failed", error instanceof Error ? error.message : String(error), undefined, frame.v)
    }
  }

  const fileControllers = new Map<string, { controller: AbortController; users: number }>()
  const activeLanStreamClosers = new Map<string, Set<() => void>>()
  const registerDeviceStream = (key: string, abort: () => void): (() => void) => {
    let set = activeLanStreamClosers.get(key)
    if (!set) {
      set = new Set()
      activeLanStreamClosers.set(key, set)
    }
    set.add(abort)
    return () => {
      const current = activeLanStreamClosers.get(key)
      if (!current) return
      current.delete(abort)
      if (current.size === 0) activeLanStreamClosers.delete(key)
    }
  }
  const cancelDeviceFiles = (key: string) => {
    fileControllers.get(key)?.controller.abort(revokedFileAccess())
    const closers = activeLanStreamClosers.get(key)
    if (!closers) return
    activeLanStreamClosers.delete(key)
    for (const abort of [...closers]) abort()
  }

  async function withFileAccess<T>(key: string, run: (access: FileAccess) => Promise<T>, requestSignal?: AbortSignal): Promise<T> {
    let entry = fileControllers.get(key)
    if (!entry) {
      entry = { controller: new AbortController(), users: 0 }
      fileControllers.set(key, entry)
    }
    const signal = requestSignal ? AbortSignal.any([entry.controller.signal, requestSignal]) : entry.controller.signal
    const check = () => {
      if (!store.deviceByKey(key)) throw revokedFileAccess()
      signal.throwIfAborted()
    }
    entry.users += 1
    try {
      check()
      return await run({ signal, check })
    } finally {
      entry.users -= 1
      if (entry.users === 0) fileControllers.delete(key)
    }
  }

  // A watch key opens only /v1/watch; `options.watch` names the one file route it may use, and only with `w`.
  async function fileHttp(
    request: Request,
    run: (access: FileAccess, key: string) => Promise<Response>,
    options?: {
      watch?: (device: DeviceRow, access: FileAccess) => Promise<Response>
      headers?: Record<string, string>
    },
  ): Promise<Response> {
    const key = bearer(request)
    const caller = key ? store.deviceByKey(key) : null
    if (!key || !caller) return Response.json({ error: "unauthorized" }, { status: 401, headers: options?.headers })
    try {
      if (caller.kind === "watch") {
        if (!options?.watch || !new URL(request.url).searchParams.has("w")) {
          return Response.json({ error: "forbidden" }, { status: 403, headers: options?.headers })
        }
        const watch = options.watch
        return await withFileAccess(caller.session_key, (access) => watch(caller, access), request.signal)
      }
      return await withFileAccess(key, (access) => run(access, key), request.signal)
    } catch (error) {
      if ((error as { code?: unknown })?.code === "unauthorized") {
        return Response.json({ error: "unauthorized" }, { status: 401, headers: options?.headers })
      }
      throw error
    }
  }

  /** Last throttled touch per watch session key (see `watchApi.touch`); pruned when the device closes. */
  const watchTouched = new Map<string, number>()
  const closeDevice = (key: string, liveCardRow?: LiveCardRow | null, ticketOverride?: string) => {
    watchTouched.delete(key)
    card.dropDeviceCard(key, liveCardRow, ticketOverride)
    cancelDeviceFiles(key)
    feed.cancelDevice(key)
    service.revokeFileTransfers(key)
    for (const socket of [...(socketsByKey.get(key) ?? [])]) socket.close(REVOKED_CLOSE, "device revoked")
    // Relayed connections still in their handshake are not in socketsByKey yet.
    for (const link of relayLinks.values()) link.closeDevice(key)
  }

  /**
   * The one way a pairing is revoked by this computer's own decision (the account dropped the device, or this
   * computer left the account; `POST /local/logout` reuses it): row, files, sockets, the terminal event, a log line.
   */
  const revokeDevice = (device: DeviceRow, why: "removed" | "left") => {
    const liveCardRow = store.liveCard(device.session_key)
    const removed = store.deleteDevice(device.id)
    cancelDeviceFiles(device.session_key)
    closeDevice(device.session_key, liveCardRow, (removed ?? device).push_token ?? undefined)
    for (const watch of removed?.cascaded ?? []) closeDevice(watch.session_key)
    pairLobby.events.emit({ kind: "revoked", device: printableName(device.name, "iPhone") })
    console.log(`rudderd: device "${printableName(device.name, "iPhone")}" revoked (${why === "left" ? "this computer left its account" : "removed from the account"})`)
  }

  const adapters: AdapterRegistry = !options.adapter
    ? createAdapterRegistry()
    : "reply" in options.adapter
      ? singleAdapterRegistry(options.adapter)
      : options.adapter
  // r68 0-2: the phone whose ticket the gateway refused hears it and registers again without a cold start. Other
  // phones ignore a `deviceId` that is not theirs (hello `senderId`).
  const ticketDropped = (device: DeviceRow, reason: string) =>
    broadcast(eventFrame("device.push", { deviceId: device.id, registered: false, reason }))
  if (options.push) {
    options.push.onTicketDropped = ticketDropped
    // An approval or question notice the gateway could not take goes again while it still waits for an answer.
    options.push.stillWaiting = (payload) => service.awaitsAnswer(payload.permissionId ?? payload.questionId ?? "")
  }
  const live = new LiveActivityNotifier(store, {
    gateway: options.push?.gateway ?? null,
    fetch: options.push?.fetch,
    onTicketDropped: ticketDropped,
  })
  const arbiter = new NotificationArbiter({ store, notifyPolicy })
  const card = new LiveCardNotifier(store, {
    gateway: options.push?.gateway ?? null,
    fetch: options.push?.fetch,
    agentLabel: (agentId) => adapters.get(agentId)?.spec.label,
    machineName: () => store.getMeta("machine_name") || hostname(),
    // The phone that owns the card hears it (hello `senderId`) and starts a new one; ActivityKit caps a card at 8 hours.
    onRotate: (deviceKey) => {
      const device = store.deviceByKey(deviceKey)
      if (device) broadcast(eventFrame("liveActivity.rotate", { scope: "computer", deviceId: device.id }))
    },
    onTicketDropped: ticketDropped,
    onLiveStartDropped: (device, reason) =>
      // Omit `registered: false` so older clients keep their valid push ticket.
      broadcast(eventFrame("device.push", { deviceId: device.id, liveStartRegistered: false, reason })),
    onEndpointResolved: options.push
      ? (deviceId, ticket, endpoint) => {
          options.push?.applyEndpoint?.(deviceId, ticket, endpoint, "backfill")
        }
      : undefined,
    shouldMuteDoneAlert: (deviceKey, sessionId) => arbiter.shouldMuteDoneAlert(deviceKey, sessionId),
    resolveEventId: (info) => arbiter.resolveEventId(info),
    onAlertDelivered: (info) => arbiter.recordCardAlertDelivered(info),
    onNoticeAbsorbed: (info) => arbiter.recordCardNoticeAbsorbed(info),
  })
  arbiter.attachCard(card)
  if (options.push) {
    options.push.onEndpointClaimed = (superseded) => card.dropDeviceCard(superseded.session_key, undefined, superseded.push_token ?? undefined)
  }
  // Rows left by a crash belong to a turn this process already marks idle.
  void live.abandonAll()
  // Cards are kept: a turn the restart cut short resumes a few seconds later and updates the same island.
  card.adoptAll()
  options.push?.reconcileEndpoints?.()
  const pushSender = options.push ? (payload: Parameters<PushNotifier["notify"]>[0], pushOptions?: Parameters<PushNotifier["notify"]>[1]) => void options.push?.notify(payload, pushOptions) : undefined
  const previewSelfPorts = new Set<number>([port])
  const service = new SessionService(store, adapters, broadcast, {
    // Deferred so the revoke result still reaches the device that revoked itself.
    deviceRevoked: (key) => {
      cancelDeviceFiles(key)
      setTimeout(() => {
        if (!stopped) closeDevice(key)
      }, 0)
    },
    eventCursor: () => hub.lastEventId,
    push: pushSender,
    notifyPolicy,
    domainBus,
    attachDefaultProjections: false,
    onPushRegistered: options.push
      ? (device) => {
          void options.push?.resolveEndpoint?.(device, "claim")
          card.pushRegistered(device.session_key)
        }
      : undefined,
    live,
    card,
    workspaceRoot: options.workspaceRoot,
    previewSelfPorts,
    ...(options.quotaStaleMs !== undefined ? { quotaStaleMs: options.quotaStaleMs } : {}),
    machineIdentity: () => knownIdentity,
    handoff: options.handoff ?? undefined,
    introductions: options.account ? { pending: () => introductions?.pending() ?? [], answer: (id, approve) => introductions!.answer(id, approve) } : undefined,
    // Built only when some socket watches the session.
    isWatched: (sessionId) => hub.watched(sessionId),
    tail: (sessionId, options) => {
      if (!hub.watched(sessionId)) return
      const frame = service.tailFrame(sessionId, options)
      if (frame) hub.sendTail(sessionId, frame)
    },
    diagnostics: {
      log: diagnosticLog,
      connectedClients: () => sockets.size,
      startedAt: serverStartedAt,
    },
  })
  const unlistenLifecycle = adapters.lifecycleLog?.addListener((entry) => {
    diagnosticLog.record(
      "process",
      entry.action === "poisoned" ? "error" : "warn",
      `${entry.agent} pid=${entry.pid} action=${entry.action} reason=${entry.reason} sessions=${entry.activeSessions}${entry.rssBytes ? ` rssMiB=${Math.round(entry.rssBytes / (1024 * 1024))}` : ""}${entry.detail ? ` ${entry.detail}` : ""}`,
    )
  })
  if (options.push) {
    watchRefresher = new WatchRefresher({ store, push: options.push, needsYou: () => service.needsYouCount(), version: () => store.sessionVersion() })
    void options.push.replayPendingOutbox?.({ ignoreBackoff: true }).catch((error) => {
      console.warn("rudderd: push outbox startup replay failed:", error)
      diagnosticLog.record("push", "warn", `push outbox startup replay failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  const projections = attachProjections({
    bus: domainBus,
    store,
    notifyPolicy,
    card,
    push: pushSender,
    arbiter,
    watchRefresher: watchRefresher ?? undefined,
  })
  let stopped = false
  const quotaWarmupIntervalMs = options.quotaWarmupIntervalMs ?? 180_000
  const quotaWarmupStaggerMs = options.quotaWarmupStaggerMs ?? 1_500
  const quotaIdlePauseMs = options.quotaIdlePauseMs ?? 10 * 60_000
  let quotaWarmupTimer: ReturnType<typeof setInterval> | null = null
  let lastQuotaActivityAt = 0
  const syncQuotaWarmup = () => {
    if (stopped || quotaWarmupIntervalMs <= 0 || sockets.size === 0) {
      if (quotaWarmupTimer) {
        clearInterval(quotaWarmupTimer)
        quotaWarmupTimer = null
      }
      return
    }
    const active = service.hasActiveWork() || (lastQuotaActivityAt > 0 && now() - lastQuotaActivityAt < quotaIdlePauseMs)
    if (!active) {
      if (quotaWarmupTimer) {
        clearInterval(quotaWarmupTimer)
        quotaWarmupTimer = null
      }
      return
    }
    if (quotaWarmupTimer) return
    quotaWarmupTimer = setInterval(() => {
      if (stopped || sockets.size === 0) {
        syncQuotaWarmup()
        return
      }
      if (!service.hasActiveWork() && now() - lastQuotaActivityAt >= quotaIdlePauseMs) {
        syncQuotaWarmup()
        return
      }
      service.refreshQuotaInBackground({ staggerMs: quotaWarmupStaggerMs, noSpawn: true })
    }, quotaWarmupIntervalMs)
    quotaWarmupTimer.unref?.()
  }
  const touchQuotaActivity = () => {
    lastQuotaActivityAt = now()
    syncQuotaWarmup()
  }
  /** This computer's account member id, read fresh (a `rudder login` / `logout` may have just changed it). */
  const member = () => (options.account ? accountMemberId(options.account.dataDir) : Promise.resolve(null))
  const pathExists = async (path: string): Promise<boolean> => {
    try {
      await access(path)
      return true
    } catch {
      return false
    }
  }
  const accountFilePath = options.account ? join(options.account.dataDir, ACCOUNT_FILE) : null
  // hotpath-lint: allow(no-sync-fs-hotpath) one-time startServer bootstrap read of account.json presence
  let accountFilePresent = Boolean(accountFilePath && existsSync(accountFilePath))
  const refreshAccountActive = async (): Promise<boolean> => {
    if (!accountFilePath) {
      accountFilePresent = false
      return false
    }
    const present = await pathExists(accountFilePath)
    accountFilePresent = present
    return present
  }
  let accountDirWatcher: FSWatcher | null = null
  if (options.account && accountFilePath) {
    try {
      accountDirWatcher = watch(options.account.dataDir, (_event, filename) => {
        if (!filename || String(filename) === ACCOUNT_FILE) {
          void refreshAccountActive().then((present) => {
            if (!present && !accountStopped) {
              syncAccountTimers()
              syncNetWatch()
            }
          })
        }
      })
      accountDirWatcher.unref?.()
    } catch {
      accountDirWatcher = null
    }
  }
  const accountActive = () => accountFilePresent
  const PENDING_ACCOUNT_LEAVE_KEY = "pending_account_leave"
  const readPendingLeave = (): string | null => {
    const raw = store.getMeta(PENDING_ACCOUNT_LEAVE_KEY)
    return raw && raw.length > 0 ? raw : null
  }
  /** For pairing, hello, directorySync, and pair preview: an unreadable account key leaves the account member out instead of failing them. */
  const memberIfReadable = () =>
    member().catch((error) => {
      console.error(`rudderd: the account key could not be read: ${error instanceof Error ? error.message : String(error)}`)
      return null
    })
  // One watcher for the whole daemon: a network change can leave every relay socket half-dead, so all redial.
  let stopNetWatch: NetWatchHandle | null = null
  let relayStopped = false
  const accountDevices = options.account
    ? new AccountDevices({
        ...options.account,
        store,
        revoke: revokeDevice,
        now: options.now,
        // Each device new to the account is announced once: an event for the phones online, a push in each phone's language.
        onAdded: (added) => {
          for (const device of added) {
            broadcast(eventFrame("account.deviceAdded", { memberId: device.memberId, name: printableName(device.name, "iPhone"), platform: device.platform }))
            void options.push?.notifyEach((target) => deviceAddedPayload(device, deviceAppLocale(target)), { collapseId: `device-${device.memberId}` })
          }
        },
        onCleared: () => {
          introductions?.clearPending()
          cutStalePairing()
          syncAccountTimers()
          syncNetWatch()
        },
        onMemberRevoked: (memberId) => {
          introductions?.clearPending(memberId)
          cutStalePairing()
        },
        onRecoveryAlert: (recovery, milestone) => {
          broadcast(
            eventFrame("account.recoveryPending", {
              id: recovery.id,
              initiatorProvider: recovery.initiatorProvider,
              unlockAt: recovery.unlockAt,
              expiresAt: recovery.expiresAt,
              milestone,
            }),
          )
          void options.push?.notifyEach(
            (target) => recoveryAlertPayload(recovery, deviceAppLocale(target), milestone),
            { collapseId: `recovery-${recovery.id}-${milestone}` },
          )
        },
      })
    : null
  // Declared after the service so a join request can be announced to every paired controller over its own link.
  const introductions = options.account && accountDevices
    ? new Introductions({
        ...options.account,
        store,
        mintPairLink: (expiresAt, memberId, kind) => pairLink(mintIntroductionToken(store, expiresAt, (options.now ?? Date.now)(), memberId, kind)).url,
        announce: (request) => broadcast(eventFrame("device.joinRequest", request)),
        devices: accountDevices,
        approvalRequired: () => approvalRequired(store),
        now: options.now,
      })
    : null
  const ACCOUNT_IDLE_POLL_MS = 5 * 60_000
  const INTRODUCTION_ACTIVE_POLL_MS = 30_000
  let accountStopped = false
  let accountStateGen = 0
  let lastAccountSyncAt = 0
  let introductionTimer: ReturnType<typeof setTimeout> | null = null
  let introductionTimerMs = 0
  let accountDevicesTimer: ReturnType<typeof setTimeout> | null = null
  let accountDevicesTimerMs = 0
  let idleAccountTimer: ReturnType<typeof setTimeout> | null = null
  let pendingLeaveTimer: ReturnType<typeof setTimeout> | null = null
  let pendingLeaveInflight: Promise<void> | null = null
  const pollIntroductions = () => {
    if (!introductions || accountStopped) return
    pruneIntroductionTokens(store, now())
    cutStalePairing()
    introductions.poll().catch((error) => {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`rudderd: account mailbox: ${msg}`)
      diagnosticLog.record("account", "warn", `account mailbox error: ${msg}`)
    })
  }
  const accountTimersEnabled = () => !accountStopped && !stopped && Boolean(options.account) && accountActive()
  const accountTimersBusy = () => sockets.size > 0 || service.hasActiveWork()
  const scheduleIntroductionTimer = (delayMs: number) => {
    if (introductionTimer) clearTimeout(introductionTimer)
    introductionTimerMs = delayMs
    introductionTimer = setTimeout(() => {
      introductionTimer = null
      introductionTimerMs = 0
      if (!accountTimersEnabled() || !introductions) return
      pollIntroductions()
      syncAccountTimers()
    }, delayMs)
    introductionTimer.unref?.()
  }
  const scheduleAccountDevicesTimer = (delayMs: number) => {
    if (accountDevicesTimer) clearTimeout(accountDevicesTimer)
    accountDevicesTimerMs = delayMs
    accountDevicesTimer = setTimeout(() => {
      accountDevicesTimer = null
      accountDevicesTimerMs = 0
      if (!accountTimersEnabled() || !accountDevices) return
      void accountDevices.sync()
      syncAccountTimers()
    }, delayMs)
    accountDevicesTimer.unref?.()
  }
  const clearActiveAccountTimers = () => {
    if (introductionTimer) clearTimeout(introductionTimer)
    introductionTimer = null
    introductionTimerMs = 0
    if (accountDevicesTimer) clearTimeout(accountDevicesTimer)
    accountDevicesTimer = null
    accountDevicesTimerMs = 0
  }
  const clearIdleAccountTimer = () => {
    if (idleAccountTimer) clearTimeout(idleAccountTimer)
    idleAccountTimer = null
  }
  const clearPendingLeaveTimer = () => {
    if (pendingLeaveTimer) clearTimeout(pendingLeaveTimer)
    pendingLeaveTimer = null
  }
  const schedulePendingLeaveTimer = (delayMs = ACCOUNT_IDLE_POLL_MS) => {
    if (pendingLeaveTimer || accountStopped || stopped || !options.account || !accountDevices) return
    pendingLeaveTimer = setTimeout(() => {
      pendingLeaveTimer = null
      if (accountStopped || stopped || !options.account || !accountDevices || !readPendingLeave()) return
      void retryPendingLeave(options.account, accountDevices).finally(() => {
        syncAccountTimers()
        syncNetWatch()
      })
    }, delayMs)
    pendingLeaveTimer.unref?.()
  }
  const scheduleIdleAccountTimer = () => {
    if (idleAccountTimer) return
    idleAccountTimer = setTimeout(() => {
      idleAccountTimer = null
      if (!accountTimersEnabled()) return
      pollIntroductions()
      void accountDevices?.sync()
      syncAccountTimers()
    }, ACCOUNT_IDLE_POLL_MS)
    idleAccountTimer.unref?.()
  }
  const syncAccountTimers = () => {
    if (readPendingLeave() && !accountActive() && !accountStopped && !stopped && options.account && accountDevices) {
      schedulePendingLeaveTimer()
    } else {
      clearPendingLeaveTimer()
    }
    if (!accountTimersEnabled()) {
      clearActiveAccountTimers()
      clearIdleAccountTimer()
      return
    }
    const busy = accountTimersBusy()
    if (!busy) {
      clearActiveAccountTimers()
      if (introductions || accountDevices) scheduleIdleAccountTimer()
      return
    }
    clearIdleAccountTimer()
    if (introductions && (!introductionTimer || introductionTimerMs !== INTRODUCTION_ACTIVE_POLL_MS)) {
      scheduleIntroductionTimer(INTRODUCTION_ACTIVE_POLL_MS)
    }
    if (accountDevices && (!accountDevicesTimer || accountDevicesTimerMs !== ACCOUNT_DEVICES_POLL_MS)) {
      scheduleAccountDevicesTimer(ACCOUNT_DEVICES_POLL_MS)
    }
  }
  const syncAccount = () => {
    if (!options.account || accountStopped || !accountActive()) {
      syncAccountTimers()
      syncNetWatch()
      return
    }
    lastAccountSyncAt = now()
    void accountDevices?.sync()
    pollIntroductions()
    syncAccountTimers()
    syncNetWatch()
  }
  // hello.machine carries the model and OS version once a perf sample has read them (no extra spawn for hello).
  let knownIdentity: MachineIdentity | undefined
  const sampler =
    options.perf?.source ??
    createPerfSampler({
      machineName: () => service.machine().name,
      processes: () =>
        adapters.list().flatMap((adapter) => (adapter.processes?.() ?? []).map((entry) => ({ ...entry, label: adapter.spec.label }))),
    })
  const perfSource = {
    async sample(needed?: () => boolean) {
      const sample = await sampler.sample(needed)
      const model = sample.machine?.model
      const osVersion = sample.machine?.osVersion
      if (model || osVersion) knownIdentity = { ...(model ? { model } : {}), ...(osVersion ? { osVersion } : {}) }
      return sample
    },
  }
  const perf = new PerfHub<Client>(perfSource, { minIntervalMs: options.perf?.minIntervalMs })
  const processWatchdog = new ProcessWatchdog({
    adapters: () => adapters.list(),
    log: adapters.lifecycleLog ?? new ProcessLifecycleLog(),
    ...(options.processWatchdog?.intervalMs !== undefined ? { intervalMs: options.processWatchdog.intervalMs } : {}),
  })
  if (options.processWatchdog?.enabled !== false) processWatchdog.start()
  const unsubWatchdogWake = domainBus.subscribe("process-watchdog-wake", (event) => {
    if (event.type === "turn.status" && event.status === "running") {
      processWatchdog.wake()
    }
  })
  service.startScheduler()

  const deviceLabel = (data: ClientData | undefined) => {
    const key = data?.key
    let device: DeviceRow | null | undefined
    try {
      device = key ? store.deviceByKey(key) : undefined
    } catch {
      // Only a log label: a busy database must not turn logging an error into another one.
    }
    return `device ${JSON.stringify(device?.name || "unknown")}${device?.id ? ` (${device.id.slice(0, 8)})` : ""}`
  }

  const allowedHost = hostGuard(host, currentPublicHost, tailnetName)
  const ACTIVITY_SAMPLE_WINDOW_MS = 60_000
  let activitySampleTimer: ReturnType<typeof setTimeout> | null = null
  const eventLoopMonitor = new EventLoopMonitor({ autoStart: false })
  const syncEventLoopMonitor = () => {
    if (stopped) {
      eventLoopMonitor.pause()
      return
    }
    if (perf.subscribers > 0 || service.hasActiveWork() || activitySampleTimer !== null) eventLoopMonitor.resume()
    else eventLoopMonitor.pause()
  }
  const triggerActivitySampling = () => {
    if (stopped) return
    if (activitySampleTimer) clearTimeout(activitySampleTimer)
    activitySampleTimer = setTimeout(() => {
      activitySampleTimer = null
      syncEventLoopMonitor()
    }, ACTIVITY_SAMPLE_WINDOW_MS)
    activitySampleTimer.unref?.()
    syncEventLoopMonitor()
  }
  const unsubLoopMonitor = domainBus.subscribe("event-loop-monitor", (event) => {
    if (event.type === "turn.started" || event.type === "turn.finished" || event.type === "turn.status") {
      if (event.type === "turn.started") {
        touchQuotaActivity()
        eventLoopMonitor.resume()
        syncAccountTimers()
        syncNetWatch()
      } else {
        if (event.type === "turn.finished") {
          touchQuotaActivity()
          if (quotaWarmupIntervalMs > 0) {
            service.refreshQuotaInBackground({ ...(event.agent ? { agent: event.agent } : {}), staggerMs: 0 })
          }
        }
        queueMicrotask(() => {
          syncEventLoopMonitor()
          syncQuotaWarmup()
          syncAccountTimers()
          syncNetWatch()
        })
      }
    }
  })
  const directLastInbound = new WeakMap<Client, number>()
  const pendingHello = new WeakMap<Client, Promise<void>>()

  const thumbCache = new ThumbCache()
  const thumbnail = async (sessionId: string, attachmentId: string, width: number, quality = 70): Promise<ThumbOutcome> => {
    const key = `${sessionId}/${attachmentId}/${width}/${quality}`
    return thumbCache.getOrMake(key, async () => {
      try {
        const file = await service.readAttachment(sessionId, attachmentId)
        if (!file) return "not_found"
        return makeThumbnail(file.data, width, { quality })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT" || code === "not_found") return "not_found"
        console.warn(`rudderd: reading thumbnail source ${sessionId}/${attachmentId} failed:`, error)
        return "read_failed"
      }
    })
  }
  const watchApi = new WatchApi({
    store,
    thumbnail,
    feed,
    invoke: (method, params, id, context) => service.invoke(method, params, id, { deviceKey: context.deviceKey, actor: context.actor }),
    touch: (device) => {
      const now = Date.now()
      if (now - (watchTouched.get(device.session_key) ?? 0) < 30_000) return
      watchTouched.set(device.session_key, now)
      store.touchDevice(device.session_key, now)
    },
  })

  async function handleWatchRpc(request: Request): Promise<Response> {
    const device = watchApi.authorize(bearer(request))
    if ("status" in device) return toResponse(device)
    const raw = await readBodyCapped(request, WATCH_RPC_BODY_LIMIT)
    if (raw === undefined) return Response.json({ error: { code: "too_large", message: "request body too large" } }, { status: 413 })
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      return Response.json({ error: { code: "invalid", message: "body must be JSON" } }, { status: 400 })
    }
    return toResponse(await watchApi.rpc(device, body))
  }

  const server: Server<SocketData> = Bun.serve<SocketData, never>({
    hostname: host,
    port,
    tls: tls ? { cert: tls.cert, key: tls.key } : undefined,
    // The largest legitimate body is one attachment; Bun's default would buffer 128 MB from anyone on the network.
    maxRequestBodySize: ATTACHMENT_LIMIT_BYTES + 64 * 1024,
    // Bun's development error page carries source and stack to whoever sent the request; anything that escapes a
    // route answers a bare 500 instead.
    development: false,
    error(error) {
      console.error(`rudderd: ${new Date().toISOString()} an HTTP request failed: ${error instanceof Error ? error.message : String(error)}`)
      return new Response("internal error", { status: 500 })
    },
    fetch(request, serverRef): Response | undefined | Promise<Response> {
      // DNS rebinding: a browser page on a hostile name that resolves here would otherwise pass the loopback check.
      if (!allowedHost(request.headers.get("host"))) return new Response("forbidden host", { status: 403 })
      const url = new URL(request.url)
      if (url.pathname === "/health") {
        return Response.json({ ok: true, version: APP_VERSION, protocol: PROTOCOL_VERSION, protocolMin: PROTOCOL_MIN, features: ["watch"], cards: { answerSpec: 1, replyCard: 1 } })
      }
      if (url.pathname === "/v1/pair" && request.method === "POST") {
        const rejected = rejectCrossOriginOrNonJson(request)
        if (rejected) return rejected
        return handlePair(request, store, pairingRotated, memberIfReadable, (name, via) => {
          if (via === "qr") {
            pairLobby.events.emit({ kind: "paired", device: printableName(name, "iPhone") })
            pairWindow.close("paired")
          }
        }, closeDevice, accountActive, refreshAccountActive)
      }
      if (url.pathname === "/v1/pair/preview" && request.method === "GET") {
        return previewPair(url)
      }
      if (url.pathname === "/v1/pair/window" && request.method === "GET") {
        // Closed, it says nothing more: anyone on the same Wi-Fi may ask.
        if (!pairWindow.state().open) return Response.json({ open: false })
        const machine = service.machine()
        return Response.json({
          open: true,
          machine: machine.name,
          platform: process.platform,
          ...(machine.model ? { model: machine.model } : {}),
        })
      }
      const codeRoute = /^\/v1\/pair\/code\/(start|exchange|finish|cancel)$/.exec(url.pathname)
      if (codeRoute && request.method === "POST") {
        const rejected = rejectCrossOriginOrNonJson(request)
        if (rejected) return rejected
        return handleCodeRoute(codeRoute[1] as CodeRoute, request)
      }
      const upload = /^\/v1\/sessions\/([^/]+)\/attachments$/.exec(url.pathname)
      if (upload && request.method === "POST") {
        return fileHttp(request, (access) => handleUpload(request, upload[1]!, url.searchParams.get("name") ?? "", service, access, diagnosticLog))
      }
      const download = /^\/v1\/sessions\/([^/]+)\/attachments\/([^/]+)$/.exec(url.pathname)
      if (download && request.method === "GET") {
        const query = url.searchParams
        return fileHttp(request, (access) => handleDownload(download[1]!, download[2]!, query, service, thumbnail, access), {
          watch: async (device, access) => {
            const ids = decodeSegments(download[1]!, download[2]!)
            if (!ids) return badPath()
            const response = await watchApi.thumbnailRoute(device, ids[0]!, ids[1]!, query, access.signal)
            if (response.status === 499 && store.deviceByKey(device.session_key)) return response
            access.check()
            return response
          },
        })
      }
      const preview = /^\/v1\/sessions\/([^/]+)\/turns\/([^/]+)\/preview$/.exec(url.pathname)
      if (preview && request.method === "GET") {
        return fileHttp(request, (access) => handleTurnPreview(preview[1]!, preview[2]!, url.searchParams, service, access))
      }
      const lanFile = /^\/v1\/sessions\/([^/]+)\/file$/.exec(url.pathname)
      if (lanFile) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return new Response(null, { status: 405, headers: { ...LAN_FILE_ROUTE_HEADER, allow: "GET, HEAD" } })
        }
        return fileHttp(
          request,
          (access, deviceKey) =>
            handleLanFile(request, lanFile[1]!, url.searchParams, service, access, {
              setTimeout: (seconds) => serverRef.timeout(request, seconds),
              registerStream: (abort) => registerDeviceStream(deviceKey, abort),
            }),
          { headers: LAN_FILE_ROUTE_HEADER },
        )
      }
      if (url.pathname === "/v1/fs/file") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return new Response(null, { status: 405, headers: { ...LAN_FILE_ROUTE_HEADER, allow: "GET, HEAD" } })
        }
        return fileHttp(
          request,
          (access, deviceKey) =>
            handleWorkspaceLanFile(request, url.searchParams, options.workspaceRoot, access, {
              setTimeout: (seconds) => serverRef.timeout(request, seconds),
              registerStream: (abort) => registerDeviceStream(deviceKey, abort),
            }),
          { headers: LAN_FILE_ROUTE_HEADER },
        )
      }
      if (url.pathname === "/v1/watch/rpc" && request.method === "POST") {
        return handleWatchRpc(request)
      }
      if (url.pathname === "/v1/watch/changes" && request.method === "GET") {
        const device = watchApi.authorize(bearer(request))
        if ("status" in device) return Promise.resolve(toResponse(device))
        // Bun's default idle timeout is 10 s; a poll may legitimately sit for 25.
        return watchApi.changes(device, url.searchParams, request.signal, (seconds) => serverRef.timeout(request, seconds)).then(toResponse)
      }
      if (url.pathname === "/v1/update" && (request.method === "GET" || request.method === "POST")) {
        return handleUpdateHttp(request)
      }
      if (url.pathname === "/v1/ws") {
        const key = bearer(request)
        const caller = key ? store.deviceByKey(key) : null
        if (!key || !caller) {
          return new Response("unauthorized", { status: 401 })
        }
        if (caller.kind === "watch") return new Response("watch devices use /v1/watch", { status: 403 })
        const upgraded = serverRef.upgrade(request, {
          data: {
            key,
            via: "direct",
            tier: null,
            pairing: false,
            chunked: request.headers.get("x-rudder-chunks") === "1",
          },
        })
        if (!upgraded) return new Response("upgrade failed", { status: 500 })
        return undefined
      }
      return new Response("not found", { status: 404 })
    },
    websocket: {
      idleTimeout: 60,
      sendPings: true,
      open(ws) {
        directLastInbound.set(ws, now())
        attach(ws)
      },
      close(ws, code, reason) {
        detach(ws, code, reason)
      },
      // Apple clients keep an idle link alive with their own pings; those also hold off Bun's pings, so without
      // this an idle phone or Mac was swept as "inbound idle" every ~100 s and reconnected with a replay.
      ping(ws) {
        directLastInbound.set(ws, now())
      },
      pong(ws) {
        directLastInbound.set(ws, now())
      },
      async message(ws, message) {
        directLastInbound.set(ws, now())
        if (typeof message !== "string") {
          const bytes = message instanceof Uint8Array ? message : new Uint8Array(message)
          if (isBinaryFrame(bytes)) {
            await handleBinary(ws, bytes)
            return
          }
          await handleText(ws, new TextDecoder().decode(bytes))
          return
        }
        await handleText(ws, message)
      },
    },
  })

  if (server.port) {
    previewSelfPorts.delete(0)
    previewSelfPorts.add(server.port)
  }
  const directInboundIdleMs = options.directInboundIdleMs ?? 90_000
  const directSweepMs = Math.min(15_000, Math.max(25, Math.floor(directInboundIdleMs / 3)))
  let directSweeper: ReturnType<typeof setInterval> | null = null
  const syncDirectSweeper = () => {
    if (stopped) {
      if (directSweeper) {
        clearInterval(directSweeper)
        directSweeper = null
      }
      return
    }
    let hasDirect = false
    for (const conn of sockets) {
      if (conn.data.via === "direct") {
        hasDirect = true
        break
      }
    }
    if (!hasDirect) {
      if (directSweeper) {
        clearInterval(directSweeper)
        directSweeper = null
      }
      return
    }
    if (directSweeper) return
    directSweeper = setInterval(() => {
      const cutoff = now() - directInboundIdleMs
      for (const conn of [...sockets]) {
        if (conn.data.via !== "direct") continue
        if ((directLastInbound.get(conn) ?? 0) < cutoff) conn.close(4000, "inbound idle")
      }
    }, directSweepMs)
    directSweeper.unref?.()
  }
  // A phone killed while `device.inviteWatch` was in flight never learns the watch's id and cannot revoke it.
  const watchUnusedTtlMs = options.watchUnusedTtlMs ?? 24 * 60 * 60_000
  let watchSweeper: ReturnType<typeof setTimeout> | null = null
  const runWatchSweep = () => {
    try {
      for (const watch of store.expireUnusedWatches(Date.now() - watchUnusedTtlMs)) {
        closeDevice(watch.session_key)
        console.log(`rudderd: watch ${JSON.stringify(watch.name)} expired unused`)
      }
    } catch (error) {
      console.error(`rudderd: unused watch sweep failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const syncWatchSweeper = () => {
    if (watchSweeper) {
      clearTimeout(watchSweeper)
      watchSweeper = null
    }
    if (stopped) return
    const oldestCreatedAt = store.nextUnusedWatchCreatedAt()
    if (oldestCreatedAt === null) return
    const minDelay = options.watchSweepMs ?? 1_000
    const remainingMs = oldestCreatedAt + watchUnusedTtlMs - Date.now()
    const delayMs = Math.max(minDelay, Math.min(0x7fffffff, remainingMs))
    watchSweeper = setTimeout(() => {
      watchSweeper = null
      if (stopped) return
      runWatchSweep()
      syncWatchSweeper()
    }, delayMs)
    watchSweeper.unref?.()
  }
  const unsubWatchExpiry = store.onUnusedWatchChange(syncWatchSweeper)
  syncWatchSweeper()
  const originalStop = server.stop.bind(server)
  try {
    server.stop = ((closeActiveConnections?: boolean) => {
      stopped = true
      if (directSweeper) {
        clearInterval(directSweeper)
        directSweeper = null
      }
      if (watchSweeper) {
        clearTimeout(watchSweeper)
        watchSweeper = null
      }
      unsubWatchExpiry()
      if (quotaWarmupTimer) {
        clearInterval(quotaWarmupTimer)
        quotaWarmupTimer = null
      }
      if (activitySampleTimer) {
        clearTimeout(activitySampleTimer)
        activitySampleTimer = null
      }
      stopAccountDevices()
      stopNetWatch?.()
      stopNetWatch = null
      for (const closers of activeLanStreamClosers.values()) {
        for (const abort of [...closers]) abort()
      }
      activeLanStreamClosers.clear()
      hub.close()
      feed.close()
      perf.close()
      unsubWatchdogWake()
      processWatchdog.stop()
      unlistenLifecycle?.()
      unsubLoopMonitor()
      watchRefresher?.stop()
      projections.detach()
      domainBus.close()
      live.close()
      card.close()
      options.push?.close?.()
      eventLoopMonitor.close()
      if (!service.hasPendingShutdownWork()) {
        closePools()
        store.closeReadLane()
      }
      advertise?.stop()
      return originalStop(closeActiveConnections)
    }) as typeof server.stop
  } catch {
    // Non-writable stop property on test/runtime server: stopRelay/unref still avoids leaks.
  }

  const openedAt = new WeakMap<Client, number>()
  type SocketSendQueue = { tail: Promise<void>; queuedBytes: number; depth: number; dropped: boolean }
  const socketSendQueues = new WeakMap<Client, SocketSendQueue>()
  const muxQueues = new WeakMap<Client, SocketPriorityQueue>()
  const inFlightRpcs = new WeakMap<Client, number>()
  const MAX_SOCKET_SEND_QUEUE_DEPTH = 128
  // Replay bursts can hold up to RELAY_REPLAY_CAP.events (2000) frames; bound memory via maxBytes.
  const MAX_MUX_QUEUE_DEPTH = 4096
  const MAX_IN_FLIGHT_RPCS_PER_SOCKET = 32
  const RELAY_PACED_RPC_BYTES = 32 * 1024
  // Relay connections keyed with the pairing token. They may only call pair.redeem, so they never join the event hub
  // or the device sockets (a stranger holding a pairing QR must not hear session events), and they are cut as soon as
  // that token stops being the current one (redeemed, rotated or expired).
  const pairingConns = new Set<RelayConn>()

  function relayReady(conn: RelayConn) {
    if (conn.data.pairing) {
      pairingConns.add(conn)
      return
    }
    // The key was looked up when the relay opened the connection; a revoke during the handshake must still cut it.
    // Never attached, so its close is not logged as a device disconnecting.
    if (!store.deviceByKey(conn.data.key)) {
      console.log(`rudderd: ${new Date().toISOString()} a relay connection for a revoked device was closed before it attached`)
      conn.close(REVOKED_CLOSE, "device revoked")
      return
    }
    attach(conn)
  }

  function relayClosed(conn: RelayConn) {
    if (conn.data.pairing) pairingConns.delete(conn)
    else if (sockets.has(conn)) detach(conn, conn.closeCode, conn.closeReason)
  }

  function cutStalePairing() {
    const cutIfStale = (conn: RelayConn) => {
      if (!conn.isClosed && conn.pairingToken && !pairingTokenIsCurrent(store, conn.pairingToken)) {
        conn.close(REVOKED_CLOSE, "pairing token replaced")
      }
    }
    for (const conn of pairingConns) cutIfStale(conn)
    // Pairing connections still waiting for the phone's first message are not in `pairingConns` yet; cut them too.
    for (const link of relayLinks.values()) {
      for (const conn of link.connections) {
        if (conn.data.pairing && !pairingConns.has(conn)) cutIfStale(conn)
      }
    }
  }

  /** The pair code's watchers (spec 2026-11-24 §5.1). */
  const pairLobby = { events: new PairEvents() }
  const pairWindow = new PairWindow({ events: pairLobby.events, now: options.now })
  const codePairing = new CodePairing({ fingerprint, window: pairWindow, events: pairLobby.events, now: options.now })
  const advertise = options.advertise ?? null
  if (advertise) {
    pairWindow.onChange((state) => {
      const txtId = pairWindow.txtId
      if (state.open && tls !== null && txtId) advertise.start({ name: service.machine().name, port: server.port ?? port, txtId })
      else if (!state.open) advertise.stop()
    })
  }
  const pairingRotated = () => {
    cutStalePairing()
    options.onPairingRotated?.()
    pairLobby.events.emit({ kind: "rotated", url: pairLink().url })
  }

  function attach(conn: Client) {
    const wasEmpty = sockets.size === 0
    sockets.add(conn)
    syncDirectSweeper()
    touchQuotaActivity()
    syncAccountTimers()
    syncNetWatch()
    if (wasEmpty) {
      if (quotaWarmupIntervalMs > 0) service.refreshQuotaInBackground({ staggerMs: quotaWarmupStaggerMs })
      if (accountActive() && now() - lastAccountSyncAt >= INTRODUCTION_ACTIVE_POLL_MS) syncAccount()
    }
    const relayed = conn.data.via === "relay"
    // Relay connections are Pro only (link.ts turns free ones away), so every socket may take tails.
    hub.attach(conn, {
      directorySync: !!service.directorySync,
      tails: true,
      ...(relayed ? { replayCap: RELAY_REPLAY_CAP } : {}),
      onLive: (pendingIds) => {
        if (!sockets.has(conn) || pendingIds.length === 0) return
        let pushed = 0
        for (const id of pendingIds) {
          const tail = service.tailFrame(id)
          if (tail && hub.sendTailTo(conn, id, tail)) {
            pushed += 1
            if (pushed >= WANT_TAIL_CAP) break
          }
        }
      },
    })
    let own = socketsByKey.get(conn.data.key)
    if (!own) {
      own = new Set()
      socketsByKey.set(conn.data.key, own)
    }
    own.add(conn)
    store.touchDevice(conn.data.key)
    const via = conn.data.via === "relay" ? `the relay (${conn.data.tier})${conn.data.relayBase ? ` via ${conn.data.relayBase}` : ""}` : tls ? "wss" : "ws"
    openedAt.set(conn, Date.now())
    console.log(`rudderd: ${new Date().toISOString()} ${deviceLabel(conn.data)} connected over ${via}`)
    diagnosticLog.record("ws", "info", `client connected via=${conn.data.via ?? (tls ? "wss" : "ws")}`)
  }

  function detach(conn: Client, code?: number, reason?: string) {
    sockets.delete(conn)
    const queue = socketSendQueues.get(conn)
    if (queue) {
      queue.dropped = true
      socketSendQueues.delete(conn)
    }
    const mux = muxQueues.get(conn)
    if (mux) {
      mux.drop()
      muxQueues.delete(conn)
    }
    if (conn instanceof RelayConn) conn.attachMuxQueue(null)
    hub.detach(conn)
    perf.detach(conn)
    syncDirectSweeper()
    syncQuotaWarmup()
    syncAccountTimers()
    syncNetWatch()
    syncEventLoopMonitor()
    const own = socketsByKey.get(conn.data.key)
    own?.delete(conn)
    if (own?.size === 0) {
      socketsByKey.delete(conn.data.key)
      service.revokePreviewOwner(conn.data.key)
    }
    store.touchDevice(conn.data.key)
    // Time, close code and socket age, so drops can be told apart (background, network switch, timeout).
    const age = Math.round((Date.now() - (openedAt.get(conn) ?? Date.now())) / 1000)
    const node = conn.data.via === "relay" && conn.data.relayBase ? ` via ${conn.data.relayBase}` : ""
    console.log(`rudderd: ${new Date().toISOString()} ${deviceLabel(conn.data)} disconnected (code ${code ?? "?"}${reason ? ` ${reason}` : ""}, after ${age} s)${node}`)
    const abnormal = code !== undefined && code !== 1000 && code !== 1001
    diagnosticLog.record("ws", abnormal ? "warn" : "info", `client disconnected via=${conn.data.via ?? "direct"} code=${code ?? "?"} ageSec=${age}${reason ? ` reason=${reason}` : ""}`)
  }

  function rpcLimit(conn: Client) {
    return conn.data.via === "relay" || conn.data.chunked ? MAX_FRAME_BYTES : LEGACY_RESULT_BYTES
  }

  function dropSocketForBackpressure(conn: Client, why: string): false {
    const queue = socketSendQueues.get(conn)
    if (queue) {
      queue.dropped = true
      queue.queuedBytes = 0
      queue.depth = 0
      socketSendQueues.delete(conn)
    }
    const mux = muxQueues.get(conn)
    if (mux) {
      mux.drop()
      muxQueues.delete(conn)
    }
    if (conn instanceof RelayConn) conn.attachMuxQueue(null)
    markClosed(conn)
    console.warn(`rudderd: closing a phone socket for backpressure (${why})`)
    conn.close(BACKPRESSURE_CLOSE, "backpressure")
    return false
  }

  function enqueueSocketSend(conn: Client, bytes: number, send: () => Promise<boolean>): Promise<boolean> {
    if (!sockets.has(conn)) return Promise.resolve(false)
    const byteSize = Math.max(0, bytes)
    const cap = Math.max(replayHighWater(conn), MAX_BUFFERED_BYTES)
    const buffered = conn.getBufferedAmount?.() ?? 0
    let queue = socketSendQueues.get(conn)
    if (queue) {
      if (queue.dropped) return Promise.resolve(false)
      if (queue.depth >= MAX_SOCKET_SEND_QUEUE_DEPTH) {
        return Promise.resolve(dropSocketForBackpressure(conn, `send queue depth ${queue.depth} >= ${MAX_SOCKET_SEND_QUEUE_DEPTH}`))
      }
      if (buffered + queue.queuedBytes > cap) {
        return Promise.resolve(dropSocketForBackpressure(conn, `${buffered + queue.queuedBytes} queued bytes exceed cap ${cap}`))
      }
    } else if (buffered > cap) {
      return Promise.resolve(dropSocketForBackpressure(conn, `${buffered} buffered bytes exceed cap ${cap}`))
    } else {
      queue = { tail: Promise.resolve(), queuedBytes: 0, depth: 0, dropped: false }
      socketSendQueues.set(conn, queue)
    }
    const entry = queue
    entry.queuedBytes += byteSize
    entry.depth += 1
    let ok = false
    const next = entry.tail
      .then(async () => {
        if (entry.dropped || !sockets.has(conn)) return
        ok = await send()
      })
      .catch(() => {
        ok = false
      })
      .finally(() => {
        entry.queuedBytes = Math.max(0, entry.queuedBytes - byteSize)
        entry.depth = Math.max(0, entry.depth - 1)
        if (entry.depth === 0 && socketSendQueues.get(conn) === entry) {
          socketSendQueues.delete(conn)
        }
      })
    entry.tail = next
    return next.then(() => ok)
  }

  function sendMuxPrepared(conn: Client, raw: string, compress: boolean, preparedDeflated: Buffer | null | undefined, lane: Lane, immediateIfIdle = false): boolean | Promise<boolean> {
    const mux = muxQueues.get(conn)
    if (!mux) return sendPreparedGuarded(conn, raw, compress, preparedDeflated, lane)
    if (compress && conn.data.deflate) {
      const deflated = preparedDeflated === undefined ? deflateFrame(raw, SYNC_COMPRESS_MAX_BYTES) : preparedDeflated
      if (deflated) return immediateIfIdle ? mux.sendImmediateIfIdle(deflated, DEFLATE) : mux.enqueue(deflated, DEFLATE, lane)
    }
    const bytes = Buffer.from(raw, "utf8")
    return immediateIfIdle ? mux.sendImmediateIfIdle(bytes, 0) : mux.enqueue(bytes, 0, lane)
  }

  function sendQueuedText(conn: Client, raw: string, compress = false, lane: Lane = LANE_P0): boolean | Promise<boolean> {
    if (conn.data.muxLanes && muxQueues.has(conn)) return sendMuxPrepared(conn, raw, compress, undefined, lane, lane === LANE_P0)
    if (!socketSendQueues.has(conn)) return sendGuarded(conn, raw, { compress, lane })
    return enqueueSocketSend(conn, Buffer.byteLength(raw, "utf8"), async () => sendGuarded(conn, raw, { compress, lane }))
  }

  function sendRpc(conn: Client, frame: Frame, compress = false, lane: Lane = LANE_P0, immediateIfIdle = false): boolean | Promise<boolean> {
    const raw = encodeRpcResponse(frame, rpcLimit(conn))
    if (conn.data.muxLanes && muxQueues.has(conn)) return sendMuxPrepared(conn, raw, compress, undefined, lane, immediateIfIdle)
    return sendQueuedText(conn, raw, compress, lane)
  }

  function sendRpcPaced(conn: Client, frame: Frame, compress = false, lane: Lane = LANE_P1): Promise<boolean> {
    const raw = encodeRpcResponse(frame, rpcLimit(conn))
    if (conn.data.muxLanes && muxQueues.has(conn)) {
      const needsAsyncDeflate = compress && shouldDeflateAsync(conn, raw)
      if (!needsAsyncDeflate) {
        return Promise.resolve(sendMuxPrepared(conn, raw, compress, undefined, lane))
      }
      return deflateFrameAsync(raw).then((prepared) => {
        if (!sockets.has(conn)) return false
        return sendMuxPrepared(conn, raw, compress, prepared, lane)
      })
    }
    const byteLength = Buffer.byteLength(raw, "utf8")
    const canReplay = conn.data.via === "relay" && hub.isReplaying(conn)
    const needsDrain = canReplay && replayNeedsDrain(conn, raw, conn.getBufferedAmount?.() ?? 0)
    const needsAsyncDeflate = compress && !needsDrain && shouldDeflateAsync(conn, raw)
    if (!socketSendQueues.has(conn) && !needsAsyncDeflate && !needsDrain) {
      return Promise.resolve(sendGuarded(conn, raw, { compress, lane }))
    }
    return enqueueSocketSend(conn, byteLength, async () => {
      if (conn.data.via === "relay" && hub.isReplaying(conn)) {
        const already = conn.getBufferedAmount?.() ?? 0
        if (replayNeedsDrain(conn, raw, already)) {
          return sendReplaying(conn, raw, { compress, lane })
        }
      }
      const prepared = compress && shouldDeflateAsync(conn, raw) ? await deflateFrameAsync(raw) : undefined
      if (!sockets.has(conn)) return false
      return sendPreparedGuarded(conn, raw, compress, prepared, lane)
    })
  }

  function sendFileRpc(conn: Client, frame: Frame, preferBinary = Boolean(conn.data.binaryFrames), lane: Lane = 2): Promise<boolean> {
    const payload = frame.type === "result" ? takeBinaryPayload(frame.result) : undefined
    const limit = rpcLimit(conn)
    if (payload && preferBinary && conn.data.binaryFrames) {
      const packet = encodeBinaryFrame(frame, payload)
      if (packet.byteLength > limit) {
        const err = encodeRpcResponse(
          errorFrame(frame.id, "response_too_large", "This response exceeds the transport limit. Open the original on the computer or request a smaller page."),
          limit,
        )
        if (conn.data.muxLanes && muxQueues.has(conn)) return Promise.resolve(sendMuxPrepared(conn, err, false, undefined, lane))
        if (!socketSendQueues.has(conn)) return Promise.resolve(sendGuarded(conn, err, { lane }))
        return enqueueSocketSend(conn, Buffer.byteLength(err, "utf8"), async () => sendGuarded(conn, err, { lane }))
      }
      const mux = muxQueues.get(conn)
      if (conn.data.muxLanes && mux) {
        return mux.enqueue(Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength), 0, lane)
      }
      if (conn.data.via !== "relay" || packet.byteLength <= RELAY_PACED_RPC_BYTES) {
        if (!socketSendQueues.has(conn)) return Promise.resolve(sendBinaryGuarded(conn, packet, lane))
        return enqueueSocketSend(conn, packet.byteLength, async () => sendBinaryGuarded(conn, packet, lane))
      }
      return enqueueSocketSend(conn, packet.byteLength, () => sendReplayingBinary(conn, packet, { lane }))
    }
    const fallbackFrame = payload && frame.type === "result" && isObject(frame.result)
      ? { ...frame, result: { ...frame.result, binary: false, data: Buffer.from(payload).toString("base64") } }
      : frame
    const raw = encodeRpcResponse(fallbackFrame, limit)
    if (conn.data.muxLanes && muxQueues.has(conn)) {
      return Promise.resolve(sendMuxPrepared(conn, raw, false, undefined, lane))
    }
    const rawBytes = Buffer.byteLength(raw, "utf8")
    if (conn.data.via !== "relay" || rawBytes <= RELAY_PACED_RPC_BYTES) {
      if (!socketSendQueues.has(conn)) return Promise.resolve(sendGuarded(conn, raw, { lane }))
      return enqueueSocketSend(conn, rawBytes, async () => sendGuarded(conn, raw, { lane }))
    }
    return enqueueSocketSend(conn, rawBytes, () => sendReplaying(conn, raw, { lane }))
  }

  function reply(conn: Client, id: string, code: string, message: string, copy?: PhoneCopy, versionOverride?: number) {
    const version = versionOverride ?? connVersions.get(conn) ?? PROTOCOL_VERSION
    return sendRpc(conn, errorFrame(id, code, message, copy, undefined, version))
  }

  function helloId(raw: string): string | undefined {
    if (!raw.includes('"hello"')) return undefined
    try {
      const frame = parseFrame(raw)
      return frame.type === "invoke" && frame.method === "hello" ? frame.id : undefined
    } catch {
      return undefined
    }
  }

  async function waitForPendingHello(conn: Client): Promise<void> {
    while (pendingHello.has(conn)) {
      await pendingHello.get(conn)
    }
  }

  async function handleBinary(conn: Client, raw: Uint8Array) {
    if (!conn.data.pairing && !store.deviceByKey(conn.data.key)) {
      conn.close(REVOKED_CLOSE, "device revoked")
      return
    }
    let decoded: { headerText: string; payload: Uint8Array }
    try {
      decoded = decodeBinaryFrame(raw)
    } catch (error) {
      reply(conn, "parse", "bad_frame", error instanceof Error ? error.message : String(error))
      return
    }
    const request: { id?: string; method?: string } = {}
    try {
      await waitForPendingHello(conn)
      await handleFrame(conn, decoded.headerText, request, undefined, decoded.payload)
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      console.error(`rudderd: ${deviceLabel(conn.data)} ${request.method ?? "frame"} binary failed outside the service: ${String(error)}`)
      diagnosticLog.record("ws", "error", `${request.method ?? "frame"} binary failed outside service: ${errMsg}`)
      if (request.id === undefined) return
      try {
        reply(conn, request.id, "failed", error instanceof Error ? error.message : "unknown error", copyOf(error))
      } catch (sendError) {
        console.error(`rudderd: ${deviceLabel(conn.data)} could not answer ${request.method ?? "frame"}: ${String(sendError)}`)
      }
    }
  }

  /**
   * One text frame from a phone, the same for /v1/ws and the relay. Never rejects: the relay calls it without awaiting,
   * and a throw here (a busy database, a send on a closing socket) must not take other sessions down with it.
   */
  async function handleText(conn: Client, raw: string) {
    const request: { id?: string; method?: string } = {}
    const id = helloId(raw)
    const started = id === undefined ? 0 : performance.now()
    const traceHello = id !== undefined && !conn.data.pairing ? (stage: string) => {
      const safeId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? id : "legacy"
      console.log(`rudderd: ${new Date().toISOString()} hello ${safeId} ${stage} via=${conn.data.via ?? "direct"} elapsedMs=${Math.round(performance.now() - started)}`)
    } : undefined
    traceHello?.("received")
    try {
      await waitForPendingHello(conn)
      let releaseHello: (() => void) | undefined
      let helloGate: Promise<void> | undefined
      let helloReleased = false
      const releaseHelloGate = () => {
        if (helloReleased) return
        helloReleased = true
        if (helloGate && pendingHello.get(conn) === helloGate) pendingHello.delete(conn)
        releaseHello?.()
      }
      if (id !== undefined) {
        helloGate = new Promise<void>((resolve) => {
          releaseHello = resolve
        })
        pendingHello.set(conn, helloGate)
      }
      try {
        await handleFrame(conn, raw, request, traceHello, undefined, releaseHelloGate)
      } finally {
        releaseHelloGate()
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      console.error(`rudderd: ${deviceLabel(conn.data)} ${request.method ?? "frame"} failed outside the service: ${String(error)}`)
      diagnosticLog.record("ws", "error", `${request.method ?? "frame"} failed outside service: ${errMsg}`)
      if (request.id === undefined) return
      try {
        const queued = reply(conn, request.id, "failed", error instanceof Error ? error.message : "unknown error", copyOf(error))
        const ok = queued instanceof Promise ? await queued : queued
        traceHello?.(ok ? "error-queued" : "send-failed")
      } catch (sendError) {
        traceHello?.("send-failed")
        console.error(`rudderd: ${deviceLabel(conn.data)} could not answer ${request.method ?? "frame"}: ${String(sendError)}`)
      }
    }
  }

  async function handleFrame(
    conn: Client,
    raw: string,
    request: { id?: string; method?: string },
    traceHello?: (stage: string) => void,
    binaryPayload?: Uint8Array,
    onHelloReady?: () => void,
  ) {
    // A device revoked while connected gets no further answers, even if its close is still in flight.
    if (!conn.data.pairing && !store.deviceByKey(conn.data.key)) {
      conn.close(REVOKED_CLOSE, "device revoked")
      return
    }
    // The update control plane answers any integer `v`, hello or not: an app too old (or new) for this protocol still has to be able to update.
    const control = conn.data.pairing ? null : parseControlFrame(raw)
    if (control) {
      request.id = control.id
      request.method = control.method
      await handleControlFrame(conn, control)
      return
    }
    let frame: Frame
    try {
      frame = parseFrame(raw)
    } catch (error) {
      if (error instanceof UnsupportedProtocolError) {
        const versionMeta = {
          ...(typeof error.version === "number" ? { version: error.version } : {}),
          protocol: PROTOCOL_VERSION,
          protocolMin: PROTOCOL_MIN,
        }
        sendRpc(conn, errorFrame(error.id ?? "parse", "unsupported_protocol", error.message, undefined, undefined, PROTOCOL_VERSION, versionMeta))
        return
      }
      reply(conn, "parse", "bad_frame", String(error))
      return
    }
    connVersions.set(conn, frame.v)
    if (frame.type !== "invoke" || !frame.method) {
      reply(conn, frame.id, "bad_frame", "expected invoke")
      return
    }
    request.id = frame.id
    request.method = frame.method
    const params = (frame.params ?? {}) as Record<string, unknown>
    // Revoked while this request awaited: drop the result and close. Only a device revoking itself still hears back.
    const ownId = conn.data.pairing ? null : (store.deviceByKey(conn.data.key)?.id ?? null)
    const stillPaired = () => {
      if (store.deviceByKey(conn.data.key)) return true
      if (frame.method === "device.revoke" && params.id === ownId) return true
      conn.close(REVOKED_CLOSE, "device revoked")
      return false
    }
    if (conn.data.pairing) {
      // Only a relay connection is ever a pairing one.
      if (!pairingTokenIsCurrent(store, (conn as RelayConn).pairingToken)) {
        conn.close(REVOKED_CLOSE, "pairing token replaced")
        return
      }
      void handlePairInvoke(conn, frame.id, frame.method, params)
      return
    }
    // `open` is a fullOnly feature: a filtered socket never negotiated it, so it hears what an old daemon would say.
    if (frame.method === "session.open" && hub.filtered(conn)) {
      reply(conn, frame.id, "unknown_method", "unknown method session.open")
      return
    }
    const validWantTail = () =>
      params.wantTail === undefined || (Array.isArray(params.wantTail) && params.wantTail.every((id) => typeof id === "string"))
    const pushWantedTails = (allowedIds: string[], rawWantTail: unknown) => {
      if (!Array.isArray(rawWantTail) || allowedIds.length === 0) return
      const allowed = new Set(allowedIds)
      let pushed = 0
      const seen = new Set<string>()
      for (const id of rawWantTail as string[]) {
        if (!allowed.has(id) || seen.has(id)) continue
        seen.add(id)
        const tail = service.tailFrame(id)
        if (tail && hub.sendTailTo(conn, id, tail)) {
          pushed += 1
          if (pushed >= WANT_TAIL_CAP) break
        }
      }
    }
    // Answered by the hub like events.replay. A socket that never negotiated tailPush is told it watches nothing.
    // Optional `wantTail` (capped at WANT_TAIL_CAP watched ids) pushes `session.tail` right away (or after replay finishes).
    if (frame.method === "session.watch") {
      hub.invoked(conn)
      if (!Array.isArray(params.ids) || params.ids.some((id) => typeof id !== "string")) {
        reply(conn, frame.id, "invalid", "ids must be an array of strings")
        return
      }
      if (!validWantTail()) {
        reply(conn, frame.id, "invalid", "wantTail must be an array of strings")
        return
      }
      const watching = hub.watch(conn, params.ids as string[])
      const sent = sendQueuedText(conn, JSON.stringify(resultFrame(frame.id, { watching })), false, LANE_P0)
      const ok = sent instanceof Promise ? await sent : sent
      if (!ok || !stillPaired()) return
      if (!hub.queueWantTail(conn, watching, params.wantTail)) {
        pushWantedTails(watching, params.wantTail)
      }
      return
    }
    if (frame.method === "interest.set") {
      hub.invoked(conn)
      const { seq, focus, visible } = params
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || !(focus === null || typeof focus === "string") ||
        !Array.isArray(visible) || visible.some((id) => typeof id !== "string")) {
        reply(conn, frame.id, "invalid", "interest.set needs seq (integer), focus (string or null) and visible (array of strings)")
        return
      }
      if (!validWantTail()) {
        reply(conn, frame.id, "invalid", "wantTail must be an array of strings")
        return
      }
      const result = hub.setInterest(conn, seq, focus, visible as string[])
      if (result.applied) service.noteInterest(Date.now())
      const sent = await sendRpcPaced(conn, resultFrame(frame.id, result), false, LANE_P0)
      if (sent && result.applied && !hub.queueWantTail(conn, result.visible, params.wantTail)) {
        pushWantedTails(result.visible, params.wantTail)
      }
      return
    }
    if (frame.method === "hello") {
      const inheritedReplay = hub.helloStarted(conn)
      if (inheritedReplay) await inheritedReplay
      const joined = await memberIfReadable()
      const result = await service.invoke(frame.method, params, frame.id, { deviceKey: conn.data.key, frameBytes: rpcLimit(conn) })
      while (socketSendQueues.has(conn) || muxQueues.get(conn)?.hasPending) {
        const legacy = socketSendQueues.get(conn)?.tail
        if (legacy) await legacy
        const mux = muxQueues.get(conn)
        if (mux?.hasPending) await mux.waitForDrain()
        if (!sockets.has(conn)) {
          traceHello?.("socket-gone")
          return
        }
      }
      if (!sockets.has(conn)) {
        traceHello?.("socket-gone")
        return
      }
      // From here to flush() nothing awaits: the replay lands right after the result and before live events.
      const resume = hub.resume(conn, params)
      // Every hello renegotiates: only a phone that asked for deflate (never Android or an older iPhone) gets DEFLATE frames.
      conn.data.deflate = resume.result.features.includes("deflate")
      conn.data.binaryFrames = resume.result.features.includes("binaryFrames") && (conn.data.via === "relay" || Boolean(conn.data.chunked))
      conn.data.muxLanes = resume.result.features.includes("muxLanes") && conn.data.via === "relay"
      if (conn instanceof RelayConn) {
        if (conn.data.muxLanes) {
          let mux = muxQueues.get(conn)
          if (!mux) {
            mux = new SocketPriorityQueue(conn, {
              maxDepth: MAX_MUX_QUEUE_DEPTH,
              maxBytes: Math.max(replayHighWater(conn), MAX_BUFFERED_BYTES),
              yieldHighWater: () => (hub.isReplaying(conn) ? RELAY_SYNC_REPLAY_BURST_BYTES : replayHighWater(conn)),
              onOverflow: (why) => {
                dropSocketForBackpressure(conn, why)
              },
            })
            muxQueues.set(conn, mux)
          }
          conn.attachMuxQueue(mux)
        } else {
          const prev = muxQueues.get(conn)
          if (prev) {
            prev.drop()
            muxQueues.delete(conn)
          }
          conn.attachMuxQueue(null)
        }
      }
      if (typeof params.lastEventId === "number") {
        const how = resume.result.resync ? "resync" : `replay to event ${resume.result.eventId}`
        console.log(`rudderd: ${new Date().toISOString()} ${deviceLabel(conn.data)} resumed after event ${params.lastEventId}: ${how}`)
        diagnosticLog.record("ws", resume.result.resync ? "warn" : "info", `hello resume via=${conn.data.via ?? "direct"} mode=${resume.result.resync ? "resync" : "replay"} after=${params.lastEventId} to=${resume.result.eventId}`)
      }
      if (!stillPaired()) return
      if (result.type === "result") {
        const body = result.result as Record<string, unknown>
        // Preserve service capability flags (e.g. effectiveSettings, compaction) alongside negotiated hub features;
        // opt-in wire features (deflate, delta, muxLanes) only come from resume.result.features.
        const bodyFeatures = Array.isArray(body.features) ? body.features.filter((f): f is string => typeof f === "string") : []
        const hubFeatures = Array.isArray(resume.result.features) ? resume.result.features : []
        result.result = {
          ...body,
          hosts: currentHosts(),
          relay: relayInfo(ownId, conn),
          ...(joined ? { accountMemberId: joined.memberId, ...(joined.maskedEmail !== null ? { accountMaskedEmail: joined.maskedEmail } : {}) } : {}),
          ...resume.result,
          features: [...new Set([...bodyFeatures, ...hubFeatures])],
          protocol: PROTOCOL_VERSION,
          protocolMin: PROTOCOL_MIN,
          ...(service.directorySync ? { directoryEpoch: store.directoryEpoch(), projectionEpoch: service.projectionEpoch } : {}),
          cards: isObject(body.cards) ? body.cards : { answerSpec: 1, replyCard: 1 },
        }
      }
      traceHello?.("reply-ready")
      const sent = sendRpc(conn, result, false, LANE_P0, true)
      const queued = sent instanceof Promise ? await sent : sent
      traceHello?.(!queued ? "send-failed" : result.type === "error" ? "error-queued" : "reply-queued")
      if (!queued) return
      if (result.type === "result" && conn.data.via === "relay" && !conn.data.pairing) {
        for (const other of [...(socketsByKey.get(conn.data.key) ?? [])]) {
          if (other === conn) break // Insertion order is the order the connections were attached.
          if (other.data.via === "relay" && !other.data.pairing) other.close(1000, "replaced")
        }
      }
      const flush = resume.flush()
      onHelloReady?.()
      if (flush) await flush
      return
    }
    hub.invoked(conn)
    if (frame.method.startsWith("usage.")) touchQuotaActivity()
    if (frame.method !== "hello" && frame.method !== "message.steer") {
      const currentInFlight = inFlightRpcs.get(conn) ?? 0
      if (currentInFlight >= MAX_IN_FLIGHT_RPCS_PER_SOCKET) {
        reply(conn, frame.id, "busy", "too many concurrent requests")
        return
      }
    }
    inFlightRpcs.set(conn, (inFlightRpcs.get(conn) ?? 0) + 1)
    try {
      if (params.onBehalfOf !== undefined) {
      // A phone carrying a call for its watch: the watch is the actor, under the same guards as its own key.
      const caller = store.deviceByKey(conn.data.key)
      if (!caller) return
      try {
        const watch = resolveOnBehalf(store, caller, frame.method, params.onBehalfOf)
        const { onBehalfOf: _target, ...rest } = params
        watchApi.touch(watch)
        const sanitized = sanitizeWatchParams(frame.method as WatchMethod, rest)
        console.log(`rudderd: ${deviceLabel(conn.data)} ${frame.method} for watch ${JSON.stringify(watch.name)}`)
        const result = await service.invoke(frame.method, sanitized, frame.id, {
          deviceKey: watch.session_key,
          actor: { deviceId: watch.id, kind: "watch", via: caller.id },
          frameBytes: rpcLimit(conn),
        })
        if (stillPaired()) await sendRpcPaced(conn, result)
      } catch (error) {
        const code = (error as { code?: unknown }).code
        reply(conn, frame.id, typeof code === "string" ? code : "failed", error instanceof Error ? error.message : String(error))
      }
      return
    }
    if (frame.method === "session.directorySync") {
      const sync = service.directorySync
      if (!sync || !hub.negotiated(conn, "directorySync")) {
        reply(conn, frame.id, "unknown_method", "unknown method session.directorySync")
        return
      }
      const owner = (accountMemberId: string | undefined) => {
        const device = store.deviceByKey(conn.data.key)
        if (!device || device.kind === "watch") return null
        return JSON.stringify([device.id, device.session_key, device.kind, device.account_member_id, accountMemberId])
      }
      try {
        const request = parseDirectorySyncParams(frame.params === undefined ? {} : frame.params)
        const scope = owner((await memberIfReadable())?.memberId)
        if (!scope) {
          conn.close(REVOKED_CLOSE, "device revoked")
          return
        }
        const budget = { id: frame.id, bytes: rpcLimit(conn) }
        const result =
          "cursor" in request
            ? Object.hasOwn(sync, "next")
              ? await sync.next(scope, request.cursor, budget).then((pageRes) => ({ pageJson: JSON.stringify(pageRes.page), admit: pageRes.admit }))
              : await sync.nextRaw(scope, request.cursor, budget)
            : {
                pageJson: Object.hasOwn(sync, "open")
                  ? JSON.stringify(await sync.open(scope, request.base, budget))
                  : await sync.openRaw(scope, request.base, budget),
              }
        const memberId = (await memberIfReadable())?.memberId
        if (!stillPaired()) return
        if (owner(memberId) !== scope) {
          reply(conn, frame.id, "directory_snapshot_expired", "Directory authorization changed")
          return
        }
        const { raw: rawPage, oversized } = encodeRawResultFrame(frame.id, result.pageJson, rpcLimit(conn))
        const compress = !oversized && compressibleResult("session.directorySync", resultFrame(frame.id, null))
        const preparedDeflated = compress && shouldDeflateAsync(conn, rawPage) ? await deflateFrameAsync(rawPage) : undefined
        if (!stillPaired()) return
        if (!conn.data.muxLanes) {
          while (socketSendQueues.has(conn)) {
            await socketSendQueues.get(conn)?.tail
            if (!stillPaired()) return
          }
        }
        const enqueue = (): boolean => {
          const mux = conn.data.muxLanes ? muxQueues.get(conn) : undefined
          if (mux) {
            const sent = sendMuxPrepared(conn, rawPage, compress, preparedDeflated, LANE_P1)
            return sent instanceof Promise ? !mux.isDropped : sent
          }
          return sendPreparedGuarded(conn, rawPage, compress, preparedDeflated, LANE_P1)
        }
        if ("admit" in result) result.admit(enqueue)
        else enqueue()
      } catch (error) {
        if (!stillPaired()) return
        const code = (error as { code?: unknown }).code
        reply(conn, frame.id, typeof code === "string" ? code : "failed", error instanceof Error ? error.message : String(error))
      }
      return
    }
    // Needs the advertised hosts and the TLS fingerprint, which the service does not know.
    if (frame.method === "device.inviteWatch") {
      // Re-read the live row: a phone revoked a moment ago must not invite.
      const caller = store.deviceByKey(conn.data.key)
      if (!caller) return
      if (typeof params.name !== "string") {
        reply(conn, frame.id, "invalid", "name must be a string")
        return
      }
      try {
        const invited = inviteWatch(store, caller, params.name)
        const name = store.deviceById(invited.deviceId)?.name ?? params.name
        console.log(`rudderd: ${new Date().toISOString()} device ${JSON.stringify(caller.name)} added watch ${JSON.stringify(name)}`)
        void options.push?.notifyEach((target) => deviceAddedPayload({ deviceId: invited.deviceId, name, platform: "watchos", inviterName: caller.name }, deviceAppLocale(target), "computer"), {
          collapseId: `device-${invited.deviceId}`,
          includeDevice: (key) => key !== caller.session_key,
        })
        if (stillPaired()) sendRpc(conn, resultFrame(frame.id, { ...invited, hosts: currentHosts(), fp: fingerprint ?? "", machine: service.machine().name }))
      } catch (error) {
        const code = (error as { code?: unknown }).code
        // Anything else (a storage error) goes to handleText, which answers `failed`.
        if (code !== "forbidden" && code !== "busy") throw error
        reply(conn, frame.id, code, error instanceof Error ? error.message : String(error))
      }
      return
    }
    if (frame.method === "events.replay") {
      // Sent on LANE_P1 so the replay result never overtakes the replayed message.* frames queued above.
      const replay = await hub.replayScopeAsync(conn, String(params.sessionId ?? ""), params.after)
      if (stillPaired()) sendRpc(conn, resultFrame(frame.id, { replayed: replay.replayed }), false, LANE_P1)
      return
    }
    if (frame.method === "relay.probeHealth") {
      const base = conn.data.via === "relay" ? conn.data.relayBase : undefined
      if (base) {
        relayLinks.get(base)?.triggerProbePing()
        const linkHealth = relayLinkHealthFor(base)
        if (stillPaired()) sendRpc(conn, resultFrame(frame.id, { linkHealth }), false, LANE_P0)
      } else if (stillPaired()) {
        sendRpc(conn, resultFrame(frame.id, { linkHealth: null }), false, LANE_P0)
      }
      return
    }
    if (PerfHub.handles(frame.method)) {
      const result = await perf.invoke(conn, frame.method, params, frame.id)
      syncEventLoopMonitor()
      if (stillPaired()) await sendRpcPaced(conn, result)
      return
    }
    // Set before the snapshot is read, so every message.* event after it reaches this socket.
    // A `session.open {peek}` prefetch leaves the open chat as it was.
    const focuses = frame.method === "session.get" || (frame.method === "session.open" && params.peek !== true)
    if (focuses && typeof params.id === "string" && !hub.negotiated(conn, "interest")) hub.focus(conn, params.id)
    const deviceKey = conn.data.key
    if (!stillPaired()) return
    if (frame.method.startsWith("file.") || frame.method.startsWith("attachment.") || frame.method === "turn.preview" || frame.method === "preview.fetch" || frame.method === "preview.fetch.chunk") {
      const preferBinary = Boolean(conn.data.binaryFrames)
      const lan = conn.data.via === "direct"
      const result = await withFileAccess(deviceKey, (fileAccess) =>
        service.invoke(frame.method!, params, frame.id, {
          deviceKey,
          fileAccess,
          frameBytes: rpcLimit(conn),
          binaryPayload,
          preferBinary,
          lan,
        }))
      if (stillPaired()) await sendFileRpc(conn, result, preferBinary, rpcPriority(frame.method))
      return
    }
    const result = await service.invoke(frame.method, params, frame.id, { deviceKey, frameBytes: rpcLimit(conn) })
    if (stillPaired()) await sendRpcPaced(conn, result, compressibleResult(frame.method, result), rpcPriority(frame.method))
    } finally {
      const remaining = (inFlightRpcs.get(conn) ?? 1) - 1
      if (remaining <= 0) inFlightRpcs.delete(conn)
      else inFlightRpcs.set(conn, remaining)
    }
  }

  /**
   * `watch.pair` over the relay: redeems a watch introduction token. Unlike a phone's `pair.redeem` it leaves the pair
   * window, the lobby and the QR token alone. Once `redeemPairing` committed it never rejects: the row exists, so the
   * one sealed success must still go out (`handleWatchPair`).
   */
  async function redeemWatchOverRelay(token: string, name: string): Promise<{ deviceId: string; sessionKey: string; accountMemberId?: string }> {
    const [joined] = await Promise.all([memberIfReadable(), refreshAccountActive()])
    const liveCardsBefore = new Map(store.listLiveCards().map((row) => [row.device_key, row]))
    const { replaced, via: _via, ...paired } = redeemPairing(store, token, name, undefined, { accountActive })
    try {
      for (const old of replaced) closeDevice(old.session_key, liveCardsBefore.get(old.session_key) ?? null, old.push_token ?? undefined)
      console.log(`rudderd: paired watch ${JSON.stringify(name)} over the relay`)
    } catch (error) {
      console.error(`rudderd: watch ${JSON.stringify(name)} paired over the relay, but cleaning up after it failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { ...paired, ...(joined ? { accountMemberId: joined.memberId } : {}) }
  }

  /** `pair.redeem {token, name}` on a relay connection keyed with the pairing token: `POST /v1/pair` over the relay. */
  async function handlePairInvoke(conn: Client, id: string, method: string, params: Record<string, unknown>) {
    if (method !== "pair.redeem") {
      reply(conn, id, "pair_only", "this connection can only pair")
      return
    }
    try {
      const [joined] = await Promise.all([memberIfReadable(), refreshAccountActive()])
      const token = String(params.token ?? "")
      if ((conn as RelayConn).pairingToken !== token) throw Object.assign(new Error("invalid pairing token"), { code: "pair_invalid" })
      const name = cleanDeviceName(params.name, "iPhone")
      const liveCardsBefore = new Map(store.listLiveCards().map((row) => [row.device_key, row]))
      const { replaced, via, ...paired } = redeemPairing(store, token, name, undefined, { accountActive, deviceIdentity: cleanDeviceIdentity(params.deviceIdentity) })
      for (const old of replaced) closeDevice(old.session_key, liveCardsBefore.get(old.session_key) ?? null, old.push_token ?? undefined)
      const result = { ...paired, ...(joined ? { accountMemberId: joined.memberId, ...(joined.maskedEmail !== null ? { accountMaskedEmail: joined.maskedEmail } : {}) } : {}) }
      const sentPair = sendQueuedText(conn, JSON.stringify({ v: PROTOCOL_VERSION, id, type: "result", result }))
      if (sentPair instanceof Promise) await sentPair
      if (via === "qr") {
        pairLobby.events.emit({ kind: "paired", device: printableName(name, "iPhone") })
        pairWindow.close("paired")
      }
      console.log(`rudderd: paired device ${JSON.stringify(name)} over the relay`)
      conn.close(1000, "paired")
      if (via === "qr") pairingRotated()
    } catch (error) {
      const code = (error as { code?: string }).code === "pair_invalid" ? "pair_invalid" : "pair_failed"
      reply(conn, id, code, error instanceof Error ? error.message : "pair failed")
    }
  }

  /**
   * `POST /v1/pair/code/*` (contract C3), unauthenticated like `POST /v1/pair`. A successful `finish` pairs the phone
   * the way a redeemed QR does, without rotating the QR token.
   */
  async function handleCodeRoute(route: CodeRoute, request: Request): Promise<Response> {
    const body = await readPairBody(request)
    if (body instanceof Response) return body
    if (route === "start") {
      const started = codePairing.start({ deviceName: body.deviceName })
      if ("error" in started) return codeFailure(started)
      return Response.json({ ...started, machine: service.machine().name, platform: process.platform })
    }
    if (route === "exchange") {
      const exchanged = codePairing.exchange({ attempt: body.attempt, Ya: body.Ya })
      return isCodeFailure(exchanged) ? codeFailure(exchanged) : Response.json(exchanged)
    }
    if (route === "cancel") {
      const cancelled = codePairing.cancel({ attempt: body.attempt })
      return cancelled === true ? new Response(null, { status: 204 }) : codeFailure(cancelled)
    }
    const joined = await memberIfReadable()
    const liveCardsBefore = new Map(store.listLiveCards().map((row) => [row.device_key, row]))
    const added: { device?: { deviceId: string; sessionKey: string }; replaced?: DeviceRow[] } = {}
    let finished: ReturnType<CodePairing["finish"]>
    try {
      finished = codePairing.finish({ attempt: body.attempt, tagP: body.tagP, deviceIdentity: body.deviceIdentity }, (name, identity) => {
        const { replaced, ...device } = pairDevice(store, name, undefined, null, "phone", identity)
        added.device = device
        added.replaced = replaced
      })
    } catch (error) {
      console.error(`rudderd: code pairing could not add the device: ${error instanceof Error ? error.message : String(error)}`)
      return Response.json({ error: "pair_failed" }, { status: 500 })
    }
    if ("error" in finished) return codeFailure(finished)
    for (const old of added.replaced ?? []) closeDevice(old.session_key, liveCardsBefore.get(old.session_key) ?? null, old.push_token ?? undefined)
    pairLobby.events.emit({ kind: "paired", device: finished.deviceName })
    pairWindow.close("paired")
    console.log(`rudderd: paired device "${finished.deviceName}" with a six-digit code`)
    return Response.json({ ...added.device!, ...(joined ? { accountMemberId: joined.memberId, ...(joined.maskedEmail !== null ? { accountMaskedEmail: joined.maskedEmail } : {}) } : {}) })
  }

  function makeLink(relay: RelayOptions, base: string): RelayLink {
    return new RelayLink({
          base,
          identity: relay.identity,
          minBackoffMs: relay.minBackoffMs,
          maxBackoffMs: relay.maxBackoffMs,
          onState: (state) => relay.onState?.(base, state),
          onUpgradeRequired: relay.onUpgradeRequired,
          onHealthChange: () => maybeEmitRelayHealth(base),
          tunnelActive: () => cachedTunnelActive,
          log: (line) => console.log(`rudderd: ${new Date().toISOString()} ${line}`),
          host: {
            // A watch never rides the relay: it talks to /v1/watch only.
            deviceKey: (deviceId) => {
              const row = store.deviceById(deviceId)
              return row && row.kind !== "watch" ? row.session_key : null
            },
            pairingToken: () => currentPairingToken(store).token,
            introductionTokens: () => introductionTokens(store),
            ready: (conn: RelayConn) => relayReady(conn),
            text: (conn: RelayConn, raw: string) => void handleText(conn, raw),
            binary: (conn: RelayConn, raw: Uint8Array) => void handleBinary(conn, raw),
            closed: (conn: RelayConn) => relayClosed(conn),
            watchHttp: (frame, signal) => handleWatchHttp(frame, { store, api: watchApi, signal }),
            watchPair: (frame) => handleWatchPair(frame, { tokens: () => watchIntroductionTokens(store), redeem: redeemWatchOverRelay }),
          },
        })
  }

  /**
   * The relay list changed: links to new bases start, links to removed bases stop (their phones
   * reconnect through another route), unchanged ones are left alone. Same slot and key on every base.
   */
  // Assigned before the first call. `rudder relay on` replaces it after startup, when the process began with the relay off.
  let relay: RelayOptions | null = options.relay ?? null

  function setRelayBases(bases: string[]): { added: string[]; removed: string[] } {
    if (!relay) return { added: [], removed: [] }
    const wanted = new Set(bases)
    const removed = [...relayLinks.keys()].filter((base) => !wanted.has(base))
    for (const base of removed) {
      relayLinks.get(base)?.stop()
      relayLinks.delete(base)
      lastRelayHealthEmit.delete(base)
    }
    const added = [...wanted].filter((base) => !relayLinks.has(base))
    for (const base of added) {
      const link = makeLink(relay, base)
      relayLinks.set(base, link)
      link.start()
    }
    syncNetWatch()
    return { added, removed }
  }

  const IDLE_NET_WATCH_MS = 45_000
  const ACTIVE_NET_WATCH_MS = 5_000
  function needsNetWatch(): boolean {
    if (stopped) return false
    if (!relayStopped && relayLinks.size > 0) return true
    if (accountActive()) return true
    if (options.account && !accountStopped && readPendingLeave() !== null) return true
    if (sockets.size > 0) return true
    if (options.netWatch && options.onNetworkChange) return true
    return false
  }
  function desiredNetWatchIntervalMs(): number {
    if (options.netWatch?.intervalMs !== undefined) return options.netWatch.intervalMs
    const hasActiveRelayConns = [...relayLinks.values()].some((link) => link.connections.length > 0)
    if (sockets.size > 0 || hasActiveRelayConns || service.hasActiveWork()) return ACTIVE_NET_WATCH_MS
    return IDLE_NET_WATCH_MS
  }
  function syncNetWatch() {
    if (!needsNetWatch()) {
      stopNetWatch?.()
      stopNetWatch = null
      return
    }
    const nextIntervalMs = desiredNetWatchIntervalMs()
    if (!stopNetWatch) {
      stopNetWatch = startNetWatch(() => {
        allowedHost.invalidate()
        try {
          const nextTunnel = hasNonTailscaleTunnel(networkInterfaces())
          if (nextTunnel !== cachedTunnelActive) {
            cachedTunnelActive = nextTunnel
            for (const base of relayLinks.keys()) maybeEmitRelayHealth(base)
          }
        } catch {
          // Keep previous cached tunnel state on transient OS interface read failure.
        }
        for (const link of relayLinks.values()) link.probeOrReconnect()
        syncAccount()
        if (options.account && accountDevices && readPendingLeave()) {
          void retryPendingLeave(options.account, accountDevices)
        }
        options.onNetworkChange?.()
      }, { ...options.netWatch, intervalMs: nextIntervalMs })
      return
    }
    stopNetWatch.setIntervalMs(nextIntervalMs)
  }

  if (relay) setRelayBases(relay.bases)
  syncNetWatch()

  function stopRelay() {
    relayStopped = true
    watchRefresher?.stop()
    if (directSweeper) {
      clearInterval(directSweeper)
      directSweeper = null
    }
    stopNetWatch?.()
    stopNetWatch = null
    for (const link of relayLinks.values()) link.stop()
  }

  function relaySlotNow(): string | null {
    return relay?.identity.slotId ?? null
  }

  // The phone already knows the default relay; any other one rides in the link (first non-default base).
  // A discovered list (official relays) is not a self-hosted base.
  function relayUrlNow(): string | null {
    if (!relay || relay.discovered) return null
    return relay.bases.find((base) => base !== DEFAULT_RELAY) ?? null
  }

  /** `rudder relay on|off` while this process is already running. Off drops every link; on installs the identity. */
  function setRelay(next: RelayOptions | null) {
    if (!next) {
      setRelayBases([])
      relay = null
      syncNetWatch()
      return
    }
    relayStopped = false
    relay = next
    setRelayBases(next.bases)
  }

  /**
   * hello `relay`: where this computer waits on the relay and this phone's device id there, so a phone paired before
   * the relay was on learns it without scanning again. `base` only for a self-hosted relay.
   * `bases`: every relay this computer holds its slot on right now, for phones that race them.
   * `pass`: a fresh 7-day slot pass for this device (the relay slot pass notes), renewed on every hello.
   * Null with the relay off: the app tells 「没开」 from 「太旧」 by hello `version`.
   */
  function relayInfo(deviceId: string | null, conn?: Client): {
    slot: string
    deviceId: string
    base?: string
    bases: string[]
    pass: string
    linkHealth?: ReturnType<typeof relayLinkHealthFor>
  } | null {
    const relaySlot = relaySlotNow()
    const relayUrl = relayUrlNow()
    if (!relay || !relaySlot || !deviceId) return null
    const pass = relay.identity.signPass(relaySlot, deviceId, Math.floor(Date.now() / 1000) + DEVICE_PASS_TTL_SECONDS)
    const linkHealth = conn?.data.via === "relay" && conn.data.relayBase ? relayLinkHealthFor(conn.data.relayBase) : null
    return {
      slot: relaySlot,
      deviceId,
      ...(relayUrl ? { base: relayUrl } : {}),
      bases: [...relayLinks.keys()],
      pass,
      ...(linkHealth ? { linkHealth } : {}),
    }
  }

  /** The pairing slot pass: it expires with the pairing token it rides beside in the link. */
  function pairingPass(expiresAt: number): string | null {
    const relaySlot = relaySlotNow()
    return relay && relaySlot ? relay.identity.signPass(relaySlot, "", Math.floor(expiresAt / 1000)) : null
  }

  /**
   * The addresses hello advertises as `host:port`, now: every LAN IPv4 plus the MagicDNS name, never a tailnet IP
   * (C9). A phone paired before Tailscale was set up, or on an older LAN address, learns the current ones.
   */
  function currentHosts(): string[] {
    const linkPort = server.port ?? port
    return helloHosts(host, hostCandidates(), tailnetName(), tls !== null).map((entry) => `${entry}:${linkPort}`)
  }

  function pairLink({ token, expiresAt }: PairingToken = currentPairingToken(store)): PairLink {
    const linkPort = server.port ?? port
    const hosts = linkHosts(host, currentPublicHost(), tailnetName(), tls !== null)
    return {
      hosts,
      token,
      expiresAt,
      url: pairUrl(hosts, linkPort, token, fingerprint, expiresAt, relaySlotNow(), relayUrlNow(), process.platform, pairingPass(expiresAt)),
      redacted: pairUrl(hosts, linkPort, null, fingerprint, expiresAt, relaySlotNow(), relayUrlNow(), process.platform),
    }
  }

  /**
   * `rudder login` over the local socket: a fresh claim from the account service, watched here until a device accepts it
   * (then `joined`, and account.json says which account) or it runs out (`expired`). A newer login replaces it. The
   * claim travels in an https join link, never in the pair link.
   */
  let loginWatch: { controller: AbortController; claimId: string | null } | null = null
  let accountMutation = Promise.resolve()

  // POST claim creation and logout change one identity on the service. Observe their responses in order.
  function enqueueAccountMutation<T>(work: () => Promise<T>): Promise<T> {
    const result = accountMutation.then(work)
    accountMutation = result.then(() => undefined, () => undefined)
    return result
  }

  const setPendingLeave = (accountId: string | null) => {
    if (accountId && accountId.length > 0) {
      store.setMeta(PENDING_ACCOUNT_LEAVE_KEY, accountId)
    } else {
      store.deleteMeta(PENDING_ACCOUNT_LEAVE_KEY)
    }
    syncAccountTimers()
    syncNetWatch()
  }

  async function queryLocalAccount(
    account: { api: string; dataDir: string; fetch?: typeof globalThis.fetch },
    opts?: { localOnly?: boolean },
  ): Promise<LocalAccountStatus> {
    const localAccountId = await readAccountIdAsync(account.dataDir)
    const pendingLeaveAccountId = readPendingLeave()
    if (opts?.localOnly) return { localAccountId, pendingLeaveAccountId }
    // Never call currentMembership without checking key presence, or loadComputerKey will mint account-key.json.
    if (!(await pathExists(join(account.dataDir, ACCOUNT_KEY_FILE)))) {
      return { account: null, localAccountId, pendingLeaveAccountId }
    }
    const membership = await currentMembership(account)
    if (membership && localAccountId === membership.accountId) {
      const record = await readAccountFileAsync(account.dataDir)
      if (!record?.hasMaskedEmail || record.maskedEmail !== membership.maskedEmail) {
        await writeAccountFileAsync(account.dataDir, membership.accountId, now(), membership.maskedEmail).catch(() => undefined)
      }
    }
    return { account: membership, localAccountId, pendingLeaveAccountId }
  }

  function retryPendingLeave(
    account: { api: string; dataDir: string; fetch?: typeof globalThis.fetch },
    devices: AccountDevices,
  ): Promise<void> {
    if (accountStopped || stopped || loginWatch !== null || !readPendingLeave()) return Promise.resolve()
    if (pendingLeaveInflight) return pendingLeaveInflight
    const startGen = accountStateGen
    const isStale = (pendingId: string) =>
      accountStopped || stopped || startGen !== accountStateGen || readPendingLeave() !== pendingId || loginWatch !== null
    const run = enqueueAccountMutation(async () => {
      const pendingId = readPendingLeave()
      if (!pendingId || isStale(pendingId)) return
      if (!(await pathExists(join(account.dataDir, ACCOUNT_KEY_FILE)))) {
        if (isStale(pendingId)) return
        setPendingLeave(null)
        return
      }
      if (isStale(pendingId)) return
      const active = await refreshAccountActive()
      if (isStale(pendingId)) return
      if (active) {
        syncAccountTimers()
        return
      }
      const membership = await currentMembership(account)
      if (isStale(pendingId)) return
      if (!membership || membership.accountId !== pendingId) {
        setPendingLeave(null)
        return
      }
      await leaveAccount(account)
      if (isStale(pendingId)) return
      devices.forgetAccount()
      accountFilePresent = false
      setPendingLeave(null)
      console.log("rudderd: completed pending account leave")
    })
      .catch((error) => {
        console.error(`rudderd: could not complete pending account leave: ${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => {
        if (pendingLeaveInflight === run) pendingLeaveInflight = null
      })
    pendingLeaveInflight = run
    return run
  }

  async function startLogin(account: { api: string; dataDir: string; fetch?: typeof globalThis.fetch }): Promise<{ url: string; expiresAt: number; claimId: string; eventsAfter: number }> {
    const name = cleanComputerName(service.machine().name)
    const previous = loginWatch
    if (previous) {
      previous.controller.abort()
      if (previous.claimId) pairLobby.events.emit({ kind: "replaced", claimId: previous.claimId })
    }
    const eventsAfter = pairLobby.events.latest
    accountStateGen += 1
    const watch = new AbortController()
    const entry: { controller: AbortController; claimId: string | null } = { controller: watch, claimId: null }
    loginWatch = entry
    const current = () => loginWatch === entry && !watch.signal.aborted
    const check = () => {
      if (!current()) throw new AccountClaimError("this login was replaced or stopped")
    }
    try {
      const ticket = await enqueueAccountMutation(async () => {
        check()
        return await requestClaim({ ...account, name })
      })
      check()
      entry.claimId = ticket.claimId
      const url = await joinUrl(ticket, { publicKey: (await loadComputerKey(account.dataDir)).publicKey, name })
      check()
      void watchClaim(
        ticket,
        {
          ...account,
          signal: watch.signal,
          onJoined: (previousAccountId, joinedAccountId) => {
            if (!current()) return
            accountFilePresent = true
            accountStateGen += 1
            store.deleteMeta(PENDING_ACCOUNT_LEAVE_KEY)
            lastAccountSyncAt = now()
            accountDevices?.onAccountJoined(previousAccountId, joinedAccountId)
            pollIntroductions()
            syncAccountTimers()
            syncNetWatch()
          },
        },
        () => {},
      )
        .then((joined) => {
          if (!current()) return
          console.log(`rudderd: joined the Rudder account ${joined.accountId}`)
          pairLobby.events.emit({ kind: "joined", claimId: ticket.claimId, maskedEmail: joined.maskedEmail })
        })
        .catch((error: unknown) => {
          if (!current()) return
          const reason = error instanceof Error ? error.message : String(error)
          console.log(`rudderd: rudder login ended: ${reason}`)
          if (error instanceof AccountClaimError && error.kind === "expired") {
            pairLobby.events.emit({ kind: "expired", claimId: ticket.claimId })
          } else {
            pairLobby.events.emit({ kind: "failed", claimId: ticket.claimId, reason })
          }
        })
        .finally(() => {
          if (loginWatch === entry) loginWatch = null
        })
      return { url, expiresAt: ticket.expiresAt, claimId: ticket.claimId, eventsAfter }
    } catch (error) {
      if (loginWatch === entry) loginWatch = null
      throw error
    }
  }

  function cancelLogin(claimId?: string): boolean {
    const active = loginWatch
    if (!active || active.controller.signal.aborted) return false
    if (claimId !== undefined && active.claimId !== claimId) return false
    loginWatch = null
    active.controller.abort()
    pairLobby.events.emit(active.claimId ? { kind: "failed", claimId: active.claimId, reason: "cancelled" } : { kind: "failed", reason: "cancelled" })
    return true
  }

  /**
   * `rudder logout` over the local socket (C12): stop the pending login, leave the account, then revoke
   * account-connected devices and clear local membership. A newer login creates its claim after this leave.
   */
  async function leaveThisAccount(account: { api: string; dataDir: string; fetch?: typeof globalThis.fetch }, devices: AccountDevices, opts?: { local?: boolean; pendingLeaveAccountId?: string }): Promise<{ left: boolean; revoked: number }> {
    const pending = loginWatch !== null
    accountStateGen += 1
    loginWatch?.controller.abort()
    loginWatch = null
    return enqueueAccountMutation(async () => {
      const hadAccountFile = await pathExists(join(account.dataDir, ACCOUNT_FILE))
      if (opts?.local) {
        const revoked = devices.forgetAccount()
        accountFilePresent = false
        if (opts.pendingLeaveAccountId) {
          setPendingLeave(opts.pendingLeaveAccountId)
        } else {
          syncAccountTimers()
          syncNetWatch()
        }
        const actuallyLeft = hadAccountFile || pending || revoked > 0
        if (actuallyLeft) console.log(`rudderd: this computer removed local Rudder account state; ${revoked} account device(s) revoked`)
        return { left: actuallyLeft, revoked }
      }
      const hasKey = await pathExists(join(account.dataDir, ACCOUNT_KEY_FILE))
      if (!hasKey) {
        const revoked = hadAccountFile || store.devicesWithAccountMember().length > 0 ? devices.forgetAccount() : 0
        accountFilePresent = false
        setPendingLeave(null)
        return { left: hadAccountFile, revoked }
      }
      const { left } = await leaveAccount(account)
      const revoked = devices.forgetAccount()
      accountFilePresent = false
      setPendingLeave(null)
      const actuallyLeft = left || hadAccountFile || pending
      if (actuallyLeft || revoked > 0) console.log(`rudderd: this computer left its Rudder account; ${revoked} account device(s) revoked`)
      return { left: actuallyLeft, revoked }
    })
  }

  /**
   * `GET /v1/pair/preview?token=`: which computer this code belongs to, before the phone spends it. Same answer
   * as `/v1/pair` for a wrong or old code. An account claim is never echoed (it lives in the join link).
   */
  async function previewPair(url: URL): Promise<Response> {
    const token = url.searchParams.get("token")
    if (!pairingTokenIsCurrent(store, token)) return Response.json({ error: "pairing code is invalid or expired" }, { status: 401 })
    const joined = await memberIfReadable()
    if (pairLobby.events.markScanned(token!)) pairLobby.events.emit({ kind: "scanned" })
    const machine = service.machine()
    return Response.json({
      machine: machine.name,
      platform: process.platform,
      ...(machine.model ? { model: machine.model } : {}),
      ...(joined ? { accountMemberId: joined.memberId, accountPublicKey: joined.publicKey } : {}),
    })
  }

  // Invalidates the current link and returns a new one (`rudder pair` over the local socket, or SIGUSR1 in main.ts).
  function rotatePairing(): PairLink {
    mintPairingToken(store)
    cutStalePairing()
    return pairLink()
  }

  const local = options.localSocket
    ? startLocalControl({
        path: options.localSocket,
        store,
        machine: () => service.machine().name,
        pairLink,
        rotatePairing,
        selfPair: (name) => ({ ...selfPair(store, name), port: server.port ?? port, fingerprint }),
        isConnected: (key) => (socketsByKey.get(key)?.size ?? 0) > 0,
        revoke: (id) => {
          const existing = store.deviceById(id)
          const liveCardRow = existing ? store.liveCard(existing.session_key) : null
          const removed = store.deleteDevice(id)
          if (removed) closeDevice(removed.session_key, liveCardRow, removed.push_token ?? undefined)
          if (removed?.account_member_id) store.deleteIntroductionTokensForMember(removed.account_member_id)
          for (const watch of removed?.cascaded ?? []) closeDevice(watch.session_key)
          return removed
        },
        attach: service.handoff ? (body) => service.attachLocal(body) : undefined,
        attachDone: service.handoff ? (body) => service.attachLocalDone(body) : undefined,
        setRelayMode: options.setRelayMode,
        relayStatus: options.relayStatus,
        activity: () => {
          const eventLoop = eventLoopMonitor.snapshot()
          triggerActivitySampling()
          return {
            ...service.activity(),
            readLaneActive: store.readLaneActive(),
            eventLoop,
            writeBatcher: service.writeBatcherMetrics(),
            sessionActors: service.actorMetrics(),
            domainBus: domainBus.metrics(),
            outbox: store.outbox.metrics(),
            workerPools: workerPoolSnapshot(),
            rustBridge: rustBridgeStatus(),
          }
        },
        updateDrainLease: (action, id) => service.updateDrainLease(action, id),
        events: pairLobby.events,
        pairWindow,
        login: options.account ? () => startLogin(options.account!) : undefined,
        loginCancel: options.account ? (claimId) => cancelLogin(claimId) : undefined,
        account: options.account ? (opts) => queryLocalAccount(options.account!, opts) : undefined,
        logout: options.account && accountDevices ? (opts) => leaveThisAccount(options.account!, accountDevices, opts) : undefined,
      })
    : null
  if (process.platform === "win32" && local?.server.port) {
    previewSelfPorts.add(local.server.port)
  }

  function stopAccountDevices() {
    accountStopped = true
    accountDevices?.stop()
    introductions?.clearPending()
    accountDirWatcher?.close()
    accountDirWatcher = null
    syncAccountTimers()
    syncNetWatch()
    loginWatch?.controller.abort()
    loginWatch = null
  }

  if (options.account && accountDevices) {
    const account = options.account
    const devices = accountDevices
    if (accountActive()) {
      syncAccount()
      const startGen = accountStateGen
      void (async () => {
        const record = await readAccountFileAsync(account.dataDir)
        if (!record || record.hasMaskedEmail) return
        if (!(await pathExists(join(account.dataDir, ACCOUNT_KEY_FILE)))) return
        const membership = await currentMembership(account)
        if (!membership || accountStopped || startGen !== accountStateGen || readPendingLeave()) return
        if ((await readAccountIdAsync(account.dataDir)) !== membership.accountId) return
        await writeAccountFileAsync(account.dataDir, membership.accountId, now(), membership.maskedEmail)
      })().catch(() => undefined)
    } else if (readPendingLeave()) {
      syncAccountTimers()
      syncNetWatch()
      void retryPendingLeave(account, devices)
    } else {
      const startGen = accountStateGen
      void (async () => {
        if (!(await pathExists(join(account.dataDir, ACCOUNT_KEY_FILE)))) return
        const membership = await currentMembership(account)
        if (!membership || accountStopped || startGen !== accountStateGen || (await refreshAccountActive()) || readPendingLeave()) return
        await writeAccountFileAsync(account.dataDir, membership.accountId, now(), membership.maskedEmail)
        accountFilePresent = true
        const cachedAccountId = (() => {
          try {
            const raw = store.getMeta(CACHE_KEY)
            return raw ? (JSON.parse(raw) as { accountId?: unknown }).accountId : null
          } catch {
            return null
          }
        })()
        if (typeof cachedAccountId === "string" && cachedAccountId !== membership.accountId) {
          devices.onAccountJoined(cachedAccountId, membership.accountId)
        } else {
          void devices.sync()
        }
        lastAccountSyncAt = now()
        pollIntroductions()
        syncAccountTimers()
        syncNetWatch()
      })().catch((error) => {
        console.error(`rudderd: could not check account membership on startup: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  return {
    server,
    service,
    adapters,
    fingerprint,
    pairLink,
    pairLobby,
    pairWindow,
    codePairing,
    rotatePairing,
    broadcast,
    diagnosticLog,
    sendUpdateEvent,
    sendUpdateEventToKind,
    setUpdateControl,
    hub,
    feed,
    watchApi,
    perf,
    processWatchdog,
    get relaySlot() {
      return relaySlotNow()
    },
    setRelay,
    relayLinks: () => [...relayLinks.values()],
    setRelayBases,
    setAllowedBlobBases: (bases: readonly string[]) => service.setAllowedBlobBases(bases),
    stopRelay,
    accountDevices,
    introductions,
    stopAccountDevices,
    local,
  }
}

type CodeRoute = "start" | "exchange" | "finish" | "cancel"

function codeFailure(failure: CodeFailure): Response {
  return Response.json({ error: failure.error, ...(failure.attemptsLeft !== undefined ? { attemptsLeft: failure.attemptsLeft } : {}) }, { status: failure.status })
}

function rejectCrossOriginOrNonJson(request: Request): Response | null {
  if (request.headers.get("origin") !== null) {
    return Response.json({ error: "cross-origin pairing request forbidden" }, { status: 403 })
  }
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase()
  if (fetchSite === "cross-site" || fetchSite === "same-site") {
    return Response.json({ error: "cross-origin pairing request forbidden" }, { status: 403 })
  }
  const contentType = request.headers.get("content-type")?.trim().toLowerCase() ?? ""
  if (!contentType.startsWith("application/json")) {
    return Response.json({ error: "content-type must be application/json" }, { status: 415 })
  }
  return null
}

/** A JSON object body of at most `PAIR_BODY_LIMIT` bytes, or the response that refuses it. */
async function readPairBody(request: Request): Promise<Record<string, unknown> | Response> {
  const tooBig = () => Response.json({ error: "pair request too large" }, { status: 413 })
  if (Number(request.headers.get("content-length") ?? 0) > PAIR_BODY_LIMIT) return tooBig()
  const text = await readBodyCapped(request, PAIR_BODY_LIMIT).catch(() => null)
  if (text === undefined) return tooBig()
  try {
    const body = text === null ? null : (JSON.parse(text) as unknown)
    if (body !== null && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>
  } catch {
    // Falls through to the same answer as a body that is not an object.
  }
  return Response.json({ error: "body" }, { status: 400 })
}

async function handlePair(
  request: Request,
  store: Store,
  onRotated: (() => void) | undefined,
  member: () => Promise<{ memberId: string; maskedEmail?: string | null } | null>,
  onPaired: (name: string, via: "qr" | "introduction") => void,
  closeReplaced: (sessionKey: string, liveCardRow?: LiveCardRow | null, ticketOverride?: string) => void,
  accountActive?: () => boolean,
  refreshAccountActive?: () => Promise<boolean>,
) {
  const tooBig = () => Response.json({ error: "pair request too large" }, { status: 413 })
  if (Number(request.headers.get("content-length") ?? 0) > PAIR_BODY_LIMIT) return tooBig()
  try {
    const text = await readBodyCapped(request, PAIR_BODY_LIMIT)
    if (text === undefined) return tooBig()
    const body = JSON.parse(text) as { token?: string; name?: string; deviceIdentity?: unknown }
    const [joined] = await Promise.all([member(), refreshAccountActive?.()])
    const name = cleanDeviceName(body.name, "iPhone")
    const liveCardsBefore = new Map(store.listLiveCards().map((row) => [row.device_key, row]))
    const { replaced, via, ...result } = redeemPairing(store, String(body.token ?? ""), name, undefined, {
      ...(accountActive ? { accountActive } : {}),
      deviceIdentity: cleanDeviceIdentity(body.deviceIdentity),
    })
    for (const old of replaced) closeReplaced(old.session_key, liveCardsBefore.get(old.session_key) ?? null, old.push_token ?? undefined)
    onPaired(name, via)
    if (via === "qr") onRotated?.()
    return Response.json({ ...result, ...(joined ? { accountMemberId: joined.memberId, ...(joined.maskedEmail != null ? { accountMaskedEmail: joined.maskedEmail } : {}) } : {}) })
  } catch (error) {
    const message = error instanceof Error ? error.message : "pair failed"
    const status = (error as { code?: string }).code === "pair_invalid" ? 401 : 400
    return Response.json({ error: message }, { status })
  }
}

/**
 * `POST /v1/sessions/:id/attachments?name=<file name>`, raw bytes as the body, the device key as bearer: a separate
 * short request, never a WebSocket frame. 201 with the attachment's `id` for `message.send {attachments}`.
 */
/** Path segments as the router matched them (still percent-encoded); null when one is not valid encoding. */
function decodeSegments(...raw: string[]): string[] | null {
  try {
    return raw.map((segment) => decodeURIComponent(segment))
  } catch {
    return null
  }
}

const badPath = () => Response.json({ error: "malformed path" }, { status: 400 })

// The session routes take their ids still encoded and decode only after the device key checks out, so a stranger's
// malformed path gets the same 401 as any other.
async function handleUpload(
  request: Request,
  rawSessionId: string,
  name: string,
  service: SessionService,
  access: FileAccess,
  diagnosticLog?: DaemonDiagnosticLog,
) {
  const [sessionId] = decodeSegments(rawSessionId) ?? []
  if (sessionId === undefined) return badPath()
  const declared = Number(request.headers.get("content-length") ?? 0)
  if (declared > ATTACHMENT_LIMIT_BYTES) return Response.json({ error: tooLarge().message, code: "too_large" }, { status: 413 })
  try {
    const data = await readFileUpload(request, access)
    const attachment = await service.uploadAttachment(sessionId, name, data, access)
    return Response.json({ attachment: { id: attachment.id, name: attachment.name, bytes: attachment.bytes } }, { status: 201 })
  } catch (error) {
    access.check()
    const code = (error as { code?: string }).code
    const status = code === "not_found" ? 404 : code === "too_large" ? 413 : code === "forbidden" ? 403 : 500
    const message = error instanceof Error ? error.message : "upload failed"
    if (status === 500) {
      console.error(`rudderd: attachment upload to ${sessionId} failed: ${message}`)
      diagnosticLog?.record("http", "error", `attachment upload 500: ${message}`)
    }
    return Response.json({ error: message, code: code ?? "internal" }, { status })
  }
}

const INLINE_SAFE_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/avif",
])

export function attachmentResponseHeaders(mediaType: string, byteLength: number): Record<string, string> {
  const mime = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  const headers: Record<string, string> = {
    "content-type": mediaType,
    "content-length": String(byteLength),
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox",
  }
  if (!INLINE_SAFE_IMAGE_TYPES.has(mime)) {
    headers["content-disposition"] = "attachment"
  }
  return headers
}

const LAN_FILE_ROUTE_HEADER = { "x-rudder-file-route": "1" } as const
const LAN_FILE_STREAM_CHUNK_BYTES = 256 * 1024

function lanFileJson(body: Record<string, unknown>, status: number, extra: Record<string, string> = {}): Response {
  const errorCode = typeof body.code === "string" ? { "x-rudder-error-code": body.code } : {}
  return Response.json(body, { status, headers: { ...LAN_FILE_ROUTE_HEADER, ...errorCode, ...extra } })
}

function ifMatchAllows(header: string | null, version: string): boolean {
  if (header === null) return true
  const trimmed = header.trim()
  if (!trimmed) return false
  if (trimmed === "*") return true
  const expected = `"${version}"`
  return trimmed.split(",").some((part) => {
    const candidate = part.trim()
    if (!candidate || candidate.startsWith("W/") || candidate.startsWith("w/")) return false
    return candidate === expected
  })
}

function parseSingleByteRange(raw: string, size: number): { start: number; end: number } | "invalid" {
  const trimmed = raw.trim()
  if (!trimmed.toLowerCase().startsWith("bytes=")) return "invalid"
  const spec = trimmed.slice(6).trim()
  if (!spec || spec.includes(",")) return "invalid"
  const dash = spec.indexOf("-")
  if (dash < 0) return "invalid"
  const startRaw = spec.slice(0, dash).trim()
  const endRaw = spec.slice(dash + 1).trim()
  if (!startRaw && !endRaw) return "invalid"
  if (size === 0) return "invalid"
  if (!startRaw) {
    if (!/^\d+$/.test(endRaw)) return "invalid"
    const suffix = Number(endRaw)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid"
    const start = Math.max(0, size - suffix)
    return { start, end: size - 1 }
  }
  if (!/^\d+$/.test(startRaw)) return "invalid"
  const start = Number(startRaw)
  if (!Number.isSafeInteger(start) || start >= size) return "invalid"
  if (!endRaw) return { start, end: size - 1 }
  if (!/^\d+$/.test(endRaw)) return "invalid"
  const end = Number(endRaw)
  if (!Number.isSafeInteger(end) || end < start) return "invalid"
  return { start, end: Math.min(end, size - 1) }
}

function lanFileErrorResponse(error: unknown): Response {
  const code = (error as { code?: unknown })?.code
  const message = error instanceof Error ? error.message : String(error)
  switch (code) {
    case "not_found":
      return lanFileJson({ error: message, code: "not_found" }, 404)
    case "forbidden":
    case "not_file":
    case "outside":
      return lanFileJson({ error: message, code: "forbidden" }, 403)
    case "invalid":
      return lanFileJson({ error: message, code: "invalid" }, 400)
    case "too_large":
      return lanFileJson({ error: message, code: "too_large" }, 413)
    case "file_changed":
      return lanFileJson({ error: message, code: "file_changed" }, 412)
    case "unauthorized":
      return lanFileJson({ error: message, code: "unauthorized" }, 401)
    default:
      throw error
  }
}

/** `GET`/`HEAD /v1/fs/file?path=...`: direct-connection authenticated HTTP Range streaming for workspace files. */
async function handleWorkspaceLanFile(
  request: Request,
  query: URLSearchParams,
  workspaceRoot: string | undefined,
  access: FileAccess,
  streamHooks: { setTimeout: (seconds: number) => void; registerStream: (abort: () => void) => () => void },
): Promise<Response> {
  streamHooks.setTimeout(120)
  const path = query.get("path")
  if (!path) {
    return lanFileJson({ error: "path required", code: "invalid" }, 400)
  }
  let opened: OpenedLanFile
  try {
    opened = await openWorkspaceLanFile(path, workspaceRoot)
  } catch (error) {
    return lanFileErrorResponse(error)
  }
  return streamOpenedLanFile(request, opened, access, streamHooks)
}

/** `GET`/`HEAD /v1/sessions/:id/file`: direct-connection authenticated HTTP Range streaming for large files and videos. */
async function handleLanFile(
  request: Request,
  rawSessionId: string,
  query: URLSearchParams,
  service: SessionService,
  access: FileAccess,
  streamHooks: { setTimeout: (seconds: number) => void; registerStream: (abort: () => void) => () => void },
): Promise<Response> {
  streamHooks.setTimeout(120)
  const [sessionId] = decodeSegments(rawSessionId) ?? []
  if (sessionId === undefined) {
    return lanFileJson({ error: "invalid path", code: "invalid" }, 400)
  }
  const variant = query.get("variant")
  if (variant !== null && variant !== "original") {
    return lanFileJson({ error: "only original variant is supported", code: "invalid" }, 400)
  }
  const params: Record<string, unknown> = {}
  const attachmentId = query.get("attachmentId")
  const path = query.get("path")
  const messageId = query.get("messageId")
  if (attachmentId) params.attachmentId = attachmentId
  if (path) params.path = path
  if (messageId) params.messageId = messageId
  if (!attachmentId && !path) {
    return lanFileJson({ error: "path or attachmentId required", code: "invalid" }, 400)
  }

  let opened: OpenedLanFile
  try {
    opened = await service.openLanFile(sessionId, params)
  } catch (error) {
    return lanFileErrorResponse(error)
  }

  return streamOpenedLanFile(request, opened, access, streamHooks)
}

function streamOpenedLanFile(
  request: Request,
  opened: OpenedLanFile,
  access: FileAccess,
  streamHooks: { setTimeout: (seconds: number) => void; registerStream: (abort: () => void) => () => void },
): Response {

  let handleClosed = false
  let abortListener: (() => void) | null = null
  let unregisterStream: (() => void) | null = null
  const closeHandleOnce = () => {
    if (unregisterStream) {
      unregisterStream()
      unregisterStream = null
    }
    if (abortListener) {
      access.signal.removeEventListener("abort", abortListener)
      abortListener = null
    }
    if (handleClosed) return
    handleClosed = true
    void opened.handle.close().catch(() => undefined)
  }

  try {
    access.check()
    const etag = `"${opened.version}"`
    const mime = opened.mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? ""
    const headers: Record<string, string> = {
      ...LAN_FILE_ROUTE_HEADER,
      "content-type": opened.mediaType,
      "accept-ranges": "bytes",
      etag,
      "x-rudder-file-version": opened.version,
      "x-rudder-file-size": String(opened.size),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
    }
    if (!INLINE_SAFE_IMAGE_TYPES.has(mime)) {
      headers["content-disposition"] = "attachment"
    }

    if (!ifMatchAllows(request.headers.get("if-match"), opened.version)) {
      closeHandleOnce()
      return lanFileJson({ error: "file changed", code: "file_changed" }, 412)
    }

    const rangeHeader = request.headers.get("range")
    const ifRange = request.headers.get("if-range")
    const useRange = Boolean(rangeHeader) && (!ifRange || ifMatchAllows(ifRange, opened.version))

    let status = 200
    let start = 0
    let end = opened.size - 1
    let length = opened.size

    if (useRange && rangeHeader) {
      const parsed = parseSingleByteRange(rangeHeader, opened.size)
      if (parsed === "invalid") {
        closeHandleOnce()
        return new Response(null, {
          status: 416,
          headers: { ...LAN_FILE_ROUTE_HEADER, "content-range": `bytes */${opened.size}` },
        })
      }
      status = 206
      start = parsed.start
      end = parsed.end
      length = end - start + 1
      headers["content-range"] = `bytes ${start}-${end}/${opened.size}`
    }
    headers["content-length"] = String(length)

    if (request.method === "HEAD" || length === 0) {
      closeHandleOnce()
      return new Response(null, { status, headers })
    }

    let cursor = start
    let remaining = length
    let aborted = false
    // Bun 1.4.3's HTTP writer can stall the TCP socket indefinitely when controller.error() fires on a
    // backpressured chunked ReadableStream; closeHandleOnce() + controller.close() stops reads and ends
    // the response immediately, while clients verify exact byte length and get 401/412 on the next call.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const abortStream = () => {
          aborted = true
          closeHandleOnce()
          try {
            controller.close()
          } catch {}
        }
        unregisterStream = streamHooks.registerStream(abortStream)
        abortListener = () => {
          aborted = true
          closeHandleOnce()
          try {
            controller.close()
          } catch {}
        }
        access.signal.addEventListener("abort", abortListener, { once: true })
        if (access.signal.aborted) {
          abortListener()
        } else {
          try {
            access.check()
          } catch {
            abortStream()
          }
        }
      },
      async pull(controller) {
        try {
          access.check()
          if (aborted || handleClosed || remaining <= 0) {
            closeHandleOnce()
            try {
              controller.close()
            } catch {}
            return
          }
          const toRead = Math.min(LAN_FILE_STREAM_CHUNK_BYTES, remaining)
          const buf = new Uint8Array(toRead)
          const { bytesRead } = await opened.handle.read(buf, 0, toRead, cursor)
          access.check()
          if (aborted || handleClosed) {
            closeHandleOnce()
            try {
              controller.close()
            } catch {}
            return
          }
          if (bytesRead === 0 || !(await opened.isUnchanged())) {
            closeHandleOnce()
            try {
              controller.close()
            } catch {}
            return
          }
          cursor += bytesRead
          remaining -= bytesRead
          controller.enqueue(bytesRead === toRead ? buf : buf.subarray(0, bytesRead))
          if (remaining <= 0) {
            closeHandleOnce()
            controller.close()
          }
        } catch {
          closeHandleOnce()
          try {
            controller.close()
          } catch {}
        }
      },
      cancel() {
        aborted = true
        closeHandleOnce()
      },
    })
    return new Response(body, { status, headers })
  } catch (error) {
    closeHandleOnce()
    if ((error as { code?: unknown })?.code === "unauthorized") {
      return lanFileJson({ error: "unauthorized", code: "unauthorized" }, 401)
    }
    throw error
  }
}

/** `GET /v1/sessions/:id/attachments/:attachmentId` with the device key. The body is the file; the path stays on this computer. */
async function handleDownload(
  rawSessionId: string,
  rawAttachmentId: string,
  query: URLSearchParams,
  service: SessionService,
  thumbnail: (sessionId: string, attachmentId: string, width: number) => Promise<ThumbOutcome>,
  access: FileAccess,
) {
  const [sessionId, attachmentId] = decodeSegments(rawSessionId, rawAttachmentId) ?? []
  if (sessionId === undefined || attachmentId === undefined) return badPath()
  // A phone may ask for a thumbnail too; without `w` it gets the original bytes.
  const width = parseThumbWidth(query.get("w"))
  if (width === "invalid") return Response.json({ error: "w must be an integer of at least 16" }, { status: 400 })
  if (width !== null) {
    const outcome = await thumbnail(sessionId, attachmentId, width)
    access.check()
    return thumbResponse(outcome)
  }
  const file = await service.readAttachment(sessionId, attachmentId).catch(() => null)
  access.check()
  if (!file) return Response.json({ error: "not found" }, { status: 404 })
  return new Response(file.data, { headers: attachmentResponseHeaders(file.mediaType, file.data.byteLength) })
}

/**
 * `GET /v1/sessions/:id/turns/:turnId/preview?path=<file>&side=before|after` with the device key: one side of a binary
 * image in the turn's changes, from the turn's start / end snapshot. 404 when there is no such picture.
 */
async function handleTurnPreview(rawSessionId: string, rawTurnId: string, query: URLSearchParams, service: SessionService, access: FileAccess) {
  const [sessionId, turnId] = decodeSegments(rawSessionId, rawTurnId) ?? []
  if (sessionId === undefined || turnId === undefined) return badPath()
  const file = await service.readTurnPreview(sessionId, turnId, query.get("path") ?? "", query.get("side") ?? "", access.signal).catch(() => null)
  access.check()
  if (!file) return Response.json({ error: "not found" }, { status: 404 })
  return new Response(file.data, { headers: attachmentResponseHeaders(file.mediaType, file.data.byteLength) })
}

function revokedFileAccess(): Error {
  return Object.assign(new Error("device revoked"), { code: "unauthorized" })
}

async function readFileUpload(request: Request, access: FileAccess): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  const chunks: Uint8Array[] = []
  let size = 0
  let complete = false
  access.signal.addEventListener("abort", cancel, { once: true })
  try {
    for (;;) {
      access.signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) {
        complete = true
        break
      }
      size += value.byteLength
      if (size > ATTACHMENT_LIMIT_BYTES) throw tooLarge()
      if (value.byteLength) chunks.push(value)
    }
    access.check()
    return Buffer.concat(chunks, size)
  } finally {
    access.signal.removeEventListener("abort", cancel)
    if (!complete) cancel()
    reader.releaseLock()
  }
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"]

const HOST_CANDIDATES_TTL_MS = 5_000

/**
 * Accepts loopback names, the bind and advertised hosts, this machine's name and MagicDNS name, and any current
 * LAN or Tailscale IPv4 (cached briefly and invalidated by net-watch, since interfaces come and go).
 */
function hostGuard(bindHost: string, publicHost: () => string, tailnetName: () => string | null) {
  const name = hostname().toLowerCase()
  const fixed = new Set([...LOOPBACK_HOSTS, bindHost, name, `${name.replace(/\.local$/, "")}.local`].map((h) => h.toLowerCase()))
  let cachedCandidates: HostCandidate[] | null = null
  let cachedAt = 0
  const check = (header: string | null): boolean => {
    if (!header) return false
    const requested = hostOnly(header)
    const currentTailnet = tailnetName()?.toLowerCase()
    if (fixed.has(requested) || requested === publicHost().toLowerCase() || (currentTailnet !== undefined && requested === currentTailnet)) return true
    const ts = Date.now()
    if (!cachedCandidates || ts - cachedAt >= HOST_CANDIDATES_TTL_MS) {
      cachedCandidates = hostCandidates()
      cachedAt = ts
    }
    return cachedCandidates.some((candidate) => candidate.address === requested)
  }
  return Object.assign(check, {
    invalidate: () => {
      cachedCandidates = null
      cachedAt = 0
    },
  })
}

function hostOnly(header: string): string {
  const value = header.trim().toLowerCase()
  if (value.startsWith("[")) {
    const match = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value)
    return match ? match[1]! : ""
  }
  const colon = value.lastIndexOf(":")
  // One colon is host:port; more is a bare IPv6 address.
  return colon !== -1 && value.indexOf(":") === colon ? value.slice(0, colon) : value
}

function bearer(request: Request): string | null {
  const header = request.headers.get("authorization") ?? ""
  const prefix = "Bearer "
  if (!header.startsWith(prefix)) return null
  return header.slice(prefix.length)
}
