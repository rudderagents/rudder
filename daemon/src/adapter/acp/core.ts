import type { TurnExecutionIdentity } from "../../turn-termination"
import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { normalizePlanEntries, normalizeToolEvent } from "../../cards/process-normalizer"
import { withCarryOver } from "../../carry-over"
import { mergeAgentCommands } from "../../commands"
import { copyError, copyOf, phoneCopy } from "../../phone-copy"
import { existsWithin } from "../../workspace"
import { AgentError, classifyAgentFailure, loginCommand } from "../agent-error"
import { BackgroundTracker } from "../background"
import { acpAcceptsImages, acpPrompt } from "../images"
import { arr, errorMessage, obj, str, type Json } from "../json"
import { RpcError, spawnRpc, type Rpc, type RpcRequestOptions, type RpcTimeoutError } from "../jsonrpc"
import { ACP_ASK_IDS, type AcpMode, acpModeInfo, acpRudderMode, acpShortId, withModeNotes } from "../modes"
import {
  canStartReplacement,
  evaluateProcessReuse,
  mustKeepServing,
  reclaimableProcess,
  freshHostMemoryPressure,
  type HostMemoryPressure,
  lastTurnProgress,
  REPLACEMENT_CAPACITY_TIMEOUT_MESSAGE,
  resolveRuntimePolicy,
  shouldRetryControlTimeout,
  trackTurnProgress,
  waitForProcessRelease,
} from "../process-supervisor"
import type {
  AdapterContext,
  AgentAdapter,
  AgentCommand,
  AgentModel,
  ContinuationOffer,
  ExternalSession,
  LateAgentEvent,
  ManagedProcessStats,
  PermissionModeInfo,
  PermissionOption,
  PermissionOptionKind,
  ProcessRecycleReason,
  RudderPermissionMode,
  TurnUsage,
  WarmContext,
} from "../types"
import { BackgroundListSkipped, HandoffUnsupported, unavailable, unlessAborted } from "../types"
import type { UpstreamAttachment } from "../upstream-interaction"
import { binaryFingerprintCached } from "../version"
import { hasCarried, hasRecentCarried } from "./background-hold"
import { type AcpDialect, type AcpDialectHost, DEFAULT_ACP_DIALECT } from "./dialect"
import { resolveExecutableAsync } from "./quota"
import { acpReplayEntries } from "./replay"
import {
  ACP_IDLE_CLOSE_MS,
  CONTROL_IDLE_MS,
  MAX_IDLE_SESSION_PROCESSES,
  TURN_SETTLE_MS,
  type AcpAdapterOptions,
  acpCallMatch,
  acpScope,
  availableCommand,
  blankSession,
  emitToolEvent,
  breakBlocks,
  CANCELLED_PERMISSION,
  checkInitShape,
  chunkText,
  type Connection,
  diffUsage,
  ELICITATION_CLIENT_INFO,
  elicitAnswer,
  endTurn,
  identity,
  isAuthError,
  type LiveSession,
  mergeTool,
  type ModelMeta,
  onPlan,
  onText,
  onThought,
  onTool,
  onceAborted,
  parseModes,
  PERMISSION_KINDS,
  pickUsage,
  type PoolName,
  QUIET_UPDATES,
  type ReplayFrame,
  resolvedPath,
  selectValues,
  settles,
  STOP_FAILURES,
  toolEvent,
  type Turn,
  untilCancelled,
  USAGE_FIELDS,
  usdCost,
  wantedMode,
} from "./types"

// The `/` list's probe: how long to wait for the agent's available_commands_update, and how soon an agent that
// advertised none is asked again.
const CONTINUATION_QUIET_MS = 3_000
const CONTINUATION_DEADLINE_MS = 120_000
// A normal session/prompt answers within milliseconds of the agent's last usage_update.
const UNANSWERED_PROMPT_CHECK_MS = 15_000
const HANDOFF_PAGES = 5

/** Pure standard ACP v1 engine; any vendor-specific protocol deviations enter only through `options.dialect`. */
// A retiring process that waits for background work no turn holds is looked at again this often.
const DRAIN_RECHECK_MS = 30_000
/** Words kept for a continuation turn nobody opened hold the process this long after the last of them. */
const WAKE_KEEP_MS = 10 * 60_000

export function createAcpCoreAdapter(options: AcpAdapterOptions): AgentAdapter {
  let trailingContext: Parameters<NonNullable<AgentAdapter["setTrailingContextSink"]>>[0] | undefined
  let lateSink: ((event: LateAgentEvent) => Promise<void>) | undefined
  let continuationSink: ((offer: ContinuationOffer) => boolean) | undefined
  let lateTask: ((agentId: string, nativeSessionId: string, taskId: string) => boolean) | undefined
  const { spec, command } = options
  const dialect: AcpDialect = options.dialect ?? DEFAULT_ACP_DIALECT
  const label = spec.label
  const executable = command[0] ?? ""
  const initTimeoutMs = options.initTimeoutMs ?? 20_000
  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000
  const cancelGraceMs = options.cancelGraceMs ?? 5_000
  const continuationQuietMs = options.continuationQuietMs ?? CONTINUATION_QUIET_MS
  const continuationDeadlineMs = options.continuationDeadlineMs ?? CONTINUATION_DEADLINE_MS
  const unansweredPromptCheckMs = options.unansweredPromptCheckMs ?? UNANSWERED_PROMPT_CHECK_MS
  const authRetryMs = options.authRetryMs ?? 60_000
  const idleCloseMs = options.idleCloseMs ?? ACP_IDLE_CLOSE_MS
  const listTimeoutMs = options.listTimeoutMs ?? requestTimeoutMs
  const turnSettleMs = options.turnSettleMs ?? TURN_SETTLE_MS
  const policy = resolveRuntimePolicy(options.runtimePolicy)
  const lifecycleLog = options.lifecycleLog
  let observedHostPressure: { value: HostMemoryPressure; at: number } | undefined
  const currentHostPressure = () => freshHostMemoryPressure(observedHostPressure)
  const closesOnCancel = Boolean(options.workspaceProcess && dialect.isolateSessionProcess)
  const isolateSessionProcess = options.sessionProcess || closesOnCancel
  const ownsProcess = (name: PoolName) => name.startsWith("session:") || name.startsWith("cwd:") || Boolean(dialect.isDedicatedPool?.(name))
  const askModeIds = options.askModeIds ?? dialect.defaultAskModeIds ?? ACP_ASK_IDS
  const idleTimers = new Map<LiveSession, ReturnType<typeof setTimeout>>()

  const runsTurns = (name: PoolName) => name !== "discovery" && !name.startsWith("history:")
  type Pool = { connection?: Connection; connecting?: Promise<Connection> }
  const pools = new Map<PoolName, Pool>()
  const drainingConnections = new Set<Connection>()
  const connectionOfRpc = new WeakMap<Rpc, Connection>()
  let disposing = false
  let disposalEpoch = 0
  const poolOf = new Map<string, PoolName>()
  let authFailure: { reason: string; at: number } | undefined
  // Outlives `authFailure`: every process started before it may still hold the old sign-in.
  let signedOutAt = 0
  // A usage limit may belong to the account the process started with: an idle process from before it is replaced, so
  // a sign-in Rudder cannot see (another account, a new key in the environment) is picked up on the next turn.
  let limitedAt = 0
  let lastConfig: Json[] = []
  let defaultModelId: string | undefined
  let lastModes: AcpMode[] = []
  let sawModelConfigOption = false
  let catalogStamp = ""
  const modelMeta = new Map<string, ModelMeta>()
  const knownEfforts = new Set<string>()
  const KNOWN_EFFORTS_MAX = 64
  const inFlightOptionCategories = new WeakMap<LiveSession, Set<string>>()
  const effortRefused = new Set<string>()
  const processes = new Set<Rpc>()
  const sessionOf = new Map<string, string>()
  const commandsByConnection = new WeakMap<Map<string, LiveSession>, Map<string, AgentCommand[]>>()
  const COMMANDS_BY_CWD_MAX = 64
  const commandsByCwd = new Map<string, AgentCommand[]>()
  let commandsSink: ((commands: AgentCommand[], cwd?: string) => void) | undefined
  type ReplayCapture = { frames: ReplayFrame[]; bytes: number }
  const REPLAY_CAPTURE_MAX_FRAMES = 5_000
  const REPLAY_CAPTURE_MAX_BYTES = 16 * 1024 * 1024
  const captures = new Map<string, ReplayCapture>()
  let cachedInitCaps: { fingerprint: string; caps: Json } | undefined
  let resolvedExecutablePath: string | undefined

  function hasSelectableOption(config: readonly Json[], category: string): boolean {
    const entry = config.find((item) => item.category === category)
    return Boolean(entry && selectValues(entry).length > 0)
  }

  function catalogEpoch(): string {
    // Key catalog invalidation solely on binary fingerprint so async Keychain cold-probe settles
    // (0 -> mtime) and routine OAuth token refreshes do not spuriously wipe live catalog state.
    return currentFingerprint()
  }

  function clearCatalogState() {
    lastConfig = []
    defaultModelId = undefined
    lastModes = []
    modelMeta.clear()
    knownEfforts.clear()
    effortRefused.clear()
    sawModelConfigOption = false
  }

  function resetCatalogIfStale(): boolean {
    const stamp = catalogEpoch()
    if (catalogStamp && stamp && catalogStamp !== stamp) {
      clearCatalogState()
      catalogStamp = stamp
      return true
    }
    if (!catalogStamp && stamp) catalogStamp = stamp
    return false
  }

  const host: AcpDialectHost = {
    spec,
    label,
    command,
    continuationDeadlineMs,
    unansweredPromptCheckMs,
    listTimeoutMs,
    ...(options.geminiProjectsDir ? { geminiProjectsDir: options.geminiProjectsDir } : {}),
    connect,
    call,
    setOption,
    absorbModels,
    dispatchUpdate: (sessions, params, meta) => onUpdate(sessions, params, meta),
    emitTool: (turn, entry, callId) => emitToolEvent(turn, normalizeToolEvent(toolEvent(entry, turn.rejected.has(callId), dialect))),
    findLiveConnection: () =>
      pools.get("plain")?.connection ?? [...pools.values()].find((item) => item.connection && !item.connection.rpc.closed)?.connection,
    poisonConnection,
    credentialsChangedAt,
    settleControl(conn: Connection) {
      if (!maybeCloseDraining(conn) && !busy(conn)) scheduleProcessIdle(conn)
    },
  }
  const instance = dialect.createInstance?.(host)

  async function missingRequiredAsync(): Promise<string | undefined> {
    for (const name of options.requires ?? []) {
      if (!(await resolveExecutableAsync([name]))) return name
    }
    return undefined
  }

  function poolName(mode: RudderPermissionMode | undefined, cwd?: string, sessionId?: string): PoolName {
    if (isolateSessionProcess && cwd && sessionId) return `session:${JSON.stringify([cwd, sessionId])}`
    if (options.workspaceProcess && cwd) return `cwd:${cwd}`
    return dialect.poolName?.(mode) ?? "plain"
  }

  function commandFor(name: PoolName): string[] {
    return dialect.commandForPool ? dialect.commandForPool(name, command) : command
  }

  function poolState(name: PoolName): Pool {
    let pool = pools.get(name)
    if (!pool) {
      pool = {}
      pools.set(name, pool)
    }
    return pool
  }

  function noteLimit(message: string) {
    if (classifyAgentFailure(spec.id, message)?.code === "usage_limit") limitedAt = Date.now()
  }

  let credentialMtimeCached = 0
  let credentialMtimeAt = 0
  let credentialMtimeInflight: Promise<void> | undefined
  const CREDENTIAL_MTIME_TTL_MS = 5_000

  function refreshCredentialMtimeAsync(force = false): Promise<void> {
    const files = options.credentialFiles ?? []
    if (files.length === 0) return Promise.resolve()
    if (credentialMtimeInflight) return credentialMtimeInflight
    if (!force && Date.now() - credentialMtimeAt < CREDENTIAL_MTIME_TTL_MS) return Promise.resolve()
    credentialMtimeAt = Date.now()
    const run = Promise.all(
      files.map((path) => stat(path).then((info) => info.mtimeMs, () => 0)),
    )
      .then((mtimes) => {
        let newest = 0
        for (const mtime of mtimes) if (mtime > newest) newest = mtime
        credentialMtimeCached = newest
      })
      .finally(() => {
        if (credentialMtimeInflight === run) credentialMtimeInflight = undefined
      })
    credentialMtimeInflight = run
    return run
  }

  function refreshCredentialMtime() {
    void refreshCredentialMtimeAsync(false)
  }

  function credentialsChangedAt(): number {
    if ((options.credentialFiles?.length ?? 0) > 0 && Date.now() - credentialMtimeAt >= CREDENTIAL_MTIME_TTL_MS) {
      refreshCredentialMtime()
    }
    return Math.max(credentialMtimeCached, options.credentialStamp?.() ?? 0)
  }

  function busy(conn: Connection): boolean {
    if (conn.opening > 0 || conn.reopening.size > 0 || conn.preparing.size > 0) return true
    for (const live of conn.sessions.values()) if (live.turn || live.inflight) return true
    return false
  }

  function currentFingerprint(): string {
    if (!executable) return ""
    const resolved = resolvedExecutablePath ?? executable
    return binaryFingerprintCached(resolved, options.watchedBinaryFiles?.())
  }

  async function attachUpstream(ctx: WarmContext): Promise<UpstreamAttachment | undefined> {
    if (!options.upstreamInteraction) return undefined
    return options.upstreamInteraction.attach({ agentId: spec.id, sessionId: ctx.sessionId, cwd: ctx.cwd })
  }

  function disposeUpstreamAttachment(attachment: UpstreamAttachment | undefined): Promise<void> {
    if (!attachment) return Promise.resolve()
    return Promise.resolve()
      .then(() => attachment.dispose())
      .catch((error) => console.warn(`rudderd: ${label} upstream interaction dispose failed: ${errorMessage(error)}`))
  }

  function disposeSessionUpstream(session: LiveSession): Promise<void> {
    const attachment = session.upstreamAttachment
    if (!attachment) return Promise.resolve()
    session.upstreamAttachment = undefined
    return disposeUpstreamAttachment(attachment)
  }

  function recordLifecycle(
    conn: Connection,
    reason: ProcessRecycleReason,
    action: "closed" | "draining" | "poisoned",
    detail?: string,
    rssBytes?: number,
  ) {
    lifecycleLog?.record({
      at: Date.now(),
      agent: spec.id,
      pid: conn.rpc.pid,
      reason,
      action,
      ...(conn.runningVersion ? { runningVersion: conn.runningVersion } : {}),
      ...(options.diskVersion ? { diskVersion: options.diskVersion() } : {}),
      binaryChanged: conn.fingerprint !== "" && conn.fingerprint !== currentFingerprint(),
      ...(rssBytes !== undefined ? { rssBytes } : {}),
      uptimeSec: Math.max(0, Math.round((Date.now() - conn.startedAt) / 1000)),
      controlTimeouts: conn.controlTimeouts,
      activeSessions: conn.sessions.size,
      ...(detail ? { detail } : {}),
    })
  }

  function touchConnection(conn: Connection) {
    conn.lastActivityAt = Date.now()
    clearTimeout(conn.idleTimer)
    conn.idleTimer = undefined
  }

  /** Work no turn holds: a replay, words kept for a continuation, background tasks an earlier turn left running. */
  function sessionHasOpenWork(live: LiveSession): boolean {
    // The agent's own record first: it lets go of carried tasks that have ended.
    return instance?.hasOpenWork?.(live) === true || live.loading || Boolean(live.wake?.length) || hasCarried(live)
  }

  /** Work or words closing the process would lose; a task nobody ended and words nobody took do not count for good. */
  function runsOn(live: LiveSession): boolean {
    const spoke = Boolean(live.wake?.length) && Date.now() - (live.wakeAt ?? 0) < WAKE_KEEP_MS
    return instance?.hasOpenWork?.(live) === true || live.loading || spoke || hasRecentCarried(live)
  }

  const keepsProcess = (conn: Connection): boolean => [...conn.sessions.values()].some(runsOn)

  /**
   * A session's own process waits for its background work before it retires for age, memory or an upgrade. A new
   * sign-in, a control timeout or a host memory emergency does not wait.
   */
  function outlastsRetirement(conn: Connection, reason: ProcessRecycleReason): boolean {
    return (
      conn.poolName.startsWith("session:") && !conn.poisoned && !conn.rpc.closed && !conn.closing &&
      reason !== "credential_changed" && reason !== "control_timeout" &&
      currentHostPressure() !== "emergency" && keepsProcess(conn)
    )
  }

  function hasOpenWork(conn: Connection): boolean {
    return [...conn.sessions.values()].some(sessionHasOpenWork)
  }

  /** A session process that ended up without its session would otherwise stay: nothing else closes it. */
  function dropEmptyProcess(conn: Connection) {
    if (!options.sessionProcess || !conn.poolName.startsWith("session:") || conn.sessions.size > 0 || busy(conn) || conn.closing || conn.rpc.closed) return
    void closeRetiredConnection(conn, "idle_retired", "no session opened")
  }

  function scheduleProcessIdle(conn: Connection) {
    const isCwdOrDedicated = conn.poolName.startsWith("cwd:") || Boolean(dialect.isDedicatedPool?.(conn.poolName))
    const isSharedControl = conn.poolName === "plain" || conn.poolName === "discovery"
    if (!isSharedControl && !isCwdOrDedicated) return
    const idleMs = isSharedControl && options.sessionProcess ? (options.controlIdleMs ?? CONTROL_IDLE_MS) : policy.processIdleMs
    if (conn.rpc.closed || conn.draining || conn.poisoned || conn.closing || busy(conn) || idleMs <= 0) return
    if (conn.sessions.size > 0 && !canReopen(conn)) return
    clearTimeout(conn.idleTimer)
    const remainingMs = Math.max(1, idleMs - (Date.now() - conn.lastActivityAt))
    const timer = setTimeout(() => {
      conn.idleTimer = undefined
      if (conn.rpc.closed || conn.draining || conn.poisoned || conn.closing || busy(conn)) return
      if (conn.sessions.size > 0 && !canReopen(conn)) return
      if (Date.now() - conn.lastActivityAt < idleMs || hasOpenWork(conn)) {
        scheduleProcessIdle(conn)
        return
      }
      void retireConnection(conn, "idle_retired", "shared pool process exceeded processIdleMs")
    }, remainingMs)
    timer.unref?.()
    conn.idleTimer = timer
  }

  let idleCapTimer: ReturnType<typeof setTimeout> | undefined

  /** Closes idle session processes beyond the `keep` most recent, except one whose last turn or tasks may still be working. */
  async function closeIdleSessionProcesses(keep: number, opts?: { onlyReopenable?: boolean }): Promise<void> {
    clearTimeout(idleCapTimer)
    const idle = [...pools.values()]
      .flatMap(({ connection }) => connection ?? [])
      .filter((conn) =>
        conn.poolName.startsWith("session:") &&
        !conn.rpc.closed &&
        !conn.closing &&
        !busy(conn) &&
        (opts?.onlyReopenable === false || canReopen(conn)) &&
        !hasOpenWork(conn))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(keep)
    const waitOf = (conn: Connection) => (conn.turnEndedAt === undefined ? 0 : conn.turnEndedAt + turnSettleMs - Date.now())
    const settling = idle.map(waitOf).filter((ms) => ms > 0)
    if (settling.length > 0) {
      idleCapTimer = setTimeout(() => void closeIdleSessionProcesses(MAX_IDLE_SESSION_PROCESSES), Math.min(...settling))
      idleCapTimer.unref?.()
    }
    await Promise.all(idle.filter((conn) => waitOf(conn) <= 0).map((conn) => closeRetiredConnection(conn, "idle_retired", "idle session process over the limit")))
  }

  function closeRetiredConnection(
    conn: Connection,
    reason: ProcessRecycleReason,
    detail?: string,
    opts?: { rssBytes?: number; logClose?: boolean },
  ): Promise<void> {
    clearTimeout(conn.idleTimer)
    conn.idleTimer = undefined
    const pool = pools.get(conn.poolName)
    if (pool?.connection === conn) pool.connection = undefined
    if (conn.closing) return conn.closing
    drainingConnections.add(conn)
    if (opts?.logClose !== false) recordLifecycle(conn, reason, "closed", detail, opts?.rssBytes)
    conn.closing = conn.rpc
      .close()
      .catch((error: unknown) => console.warn(`rudderd: ${label} ${reason} process did not close:`, error))
      .finally(() => {
        drainingConnections.delete(conn)
        const currentPool = pools.get(conn.poolName)
        if (currentPool && (options.workspaceProcess || conn.poolName.startsWith("session:")) && !currentPool.connection && !currentPool.connecting) {
          pools.delete(conn.poolName)
        }
      })
    return conn.closing
  }

  async function retireConnection(
    conn: Connection,
    reason: ProcessRecycleReason,
    detail?: string,
    opts?: { force?: boolean; rssBytes?: number },
  ): Promise<"closed" | "draining" | "missing"> {
    if (conn.rpc.closed && !conn.closing) return "missing"
    clearTimeout(conn.idleTimer)
    conn.idleTimer = undefined
    const pool = pools.get(conn.poolName)
    if (pool?.connection === conn) pool.connection = undefined
    if (reason === "control_timeout") conn.poisoned = true
    // Asked again here: a turn may have ended on running background work since the caller looked.
    if ((busy(conn) || outlastsRetirement(conn, reason)) && !opts?.force) {
      if (!conn.draining) {
        conn.draining = reason
        drainingConnections.add(conn)
        recordLifecycle(conn, reason, "draining", detail, opts?.rssBytes)
      }
      releaseIdleSessions(conn)
      maybeCloseDraining(conn)
      return "draining"
    }
    await closeRetiredConnection(conn, reason, detail, { rssBytes: opts?.rssBytes })
    return "closed"
  }

  function reclaim(conn: Connection, why = "no replacement may start"): Connection {
    console.warn(`rudderd: ${label} pid=${conn.rpc.pid} back in service: ${why} (${conn.draining})`)
    clearTimeout(drainRechecks.get(conn))
    drainRechecks.delete(conn)
    conn.draining = undefined
    drainingConnections.delete(conn)
    poolState(conn.poolName).connection = conn
    conn.reused = true
    touchConnection(conn)
    return conn
  }

  /** The retiring process still runs this session's background work: its next turn belongs there too. */
  function reclaimWorking(name: PoolName): Connection | undefined {
    const pool = poolState(name)
    if (pool.connecting || (pool.connection && !pool.connection.rpc.closed)) return undefined
    const working = [...drainingConnections].find((conn) => conn.poolName === name && conn.draining && outlastsRetirement(conn, conn.draining))
    return working && reclaim(working, "its background work runs on")
  }

  const drainRechecks = new Map<Connection, ReturnType<typeof setTimeout>>()

  /** True once the draining process is dealt with: closed, or left to its background work and looked at again later. */
  function maybeCloseDraining(conn: Connection): boolean {
    clearTimeout(drainRechecks.get(conn))
    drainRechecks.delete(conn)
    if (!conn.draining || busy(conn) || conn.closing) return false
    if (outlastsRetirement(conn, conn.draining)) {
      const timer = setTimeout(() => void maybeCloseDraining(conn), DRAIN_RECHECK_MS)
      timer.unref?.()
      drainRechecks.set(conn, timer)
      return true
    }
    void closeRetiredConnection(conn, conn.draining, "drained connection became idle")
    return true
  }

  function poisonConnection(conn: Connection, detail: string) {
    conn.poisoned = true
    const pool = pools.get(conn.poolName)
    if (pool?.connection === conn) pool.connection = undefined
    clearTimeout(conn.idleTimer)
    conn.idleTimer = undefined
    recordLifecycle(conn, "process_exited", "poisoned", detail)
    if (busy(conn)) {
      if (!conn.draining) {
        conn.draining = "process_exited"
        drainingConnections.add(conn)
        recordLifecycle(conn, "process_exited", "draining", detail)
      }
      releaseIdleSessions(conn)
      return
    }
    void closeRetiredConnection(conn, "process_exited", detail, { logClose: false })
  }

  function isDegradedModelSession(session: LiveSession): boolean {
    return Boolean(
      dialect.modelOptionsAuthoritative &&
        session.reportedConfigOptions === true &&
        !hasSelectableOption(session.config, "model") &&
        (session.config.length > 0 || sawModelConfigOption || modelMeta.size > 0),
    )
  }

  function isKnownEffortElsewhere(effort: string): boolean {
    return knownEfforts.has(effort)
  }

  function poisonRpc(rpc: Rpc, error: RpcTimeoutError) {
    if (error.method === "session/prompt" || dialect.nonPoisoningRpcMethods?.includes(error.method)) return
    const conn = connectionOfRpc.get(rpc)
    if (!conn) return
    conn.controlTimeouts += 1
    conn.poisoned = true
    recordLifecycle(conn, "control_timeout", "poisoned", `${error.method}: ${errorMessage(error)}`)
    const pool = pools.get(conn.poolName)
    if (pool?.connection === conn) pool.connection = undefined
    clearTimeout(conn.idleTimer)
    conn.idleTimer = undefined
    if (busy(conn)) {
      if (!conn.draining) {
        conn.draining = "control_timeout"
        drainingConnections.add(conn)
        recordLifecycle(conn, "control_timeout", "draining", `${error.method} timed out while busy`)
      }
      releaseIdleSessions(conn)
      return
    }
    void closeRetiredConnection(conn, "control_timeout", `${error.method} timed out`, { logClose: false })
  }

  function evaluateReuseDecision(conn: Connection) {
    return evaluateProcessReuse(
      {
        startedAt: conn.startedAt,
        binaryFingerprint: conn.fingerprint,
        launchDiskVersion: conn.launchDiskVersion,
        runningVersion: conn.runningVersion,
        draining: conn.draining,
        poisoned: conn.poisoned,
      },
      {
        binaryFingerprint: currentFingerprint(),
        diskVersion: options.diskVersion?.(),
        credentialMtime: credentialsChangedAt(),
        maxAgeMs: policy.maxAgeMs,
      },
    )
  }

  async function connect(name: PoolName = "plain", cwd?: string, opts?: { touchIdle?: boolean; noSpawn?: boolean }): Promise<Connection> {
    if (!opts?.noSpawn) await refreshCredentialMtimeAsync(true)
    if (opts?.noSpawn) {
      const open = pools.get(name)?.connection
      if (!open || open.rpc.closed || open.closing || open.poisoned || open.draining || evaluateReuseDecision(open) !== "reuse") {
        return Promise.reject(new BackgroundListSkipped(`${label} has no warm process to answer a background request`))
      }
      open.reused = true
      if (opts.touchIdle !== false) touchConnection(open)
      return Promise.resolve(open)
    }
    const pool = poolState(name)
    const retiring = () => [...drainingConnections].filter((conn) => conn.poolName === name)
    const open = pool.connection && !pool.connection.rpc.closed ? pool.connection : undefined
    if (open) {
      // Fast auth retries need a fresh CLI to see terminal login, including credentials held in the OS keyring.
      const retryAuth = authRetryMs === 0 && (authFailure !== undefined || open.startedAt <= signedOutAt)
      if ((retryAuth || open.startedAt < limitedAt) && !busy(open)) {
        authFailure = undefined
        void retireConnection(open, "credential_changed", retryAuth ? "fast auth retry" : "usage limit retry")
      } else {
        const decision = evaluateReuseDecision(open)
        if (
          decision === "reuse" ||
          outlastsRetirement(open, decision.reason) ||
          (busy(open) && mustKeepServing(open, decision.reason, retiring(), currentHostPressure(), credentialsChangedAt()))
        ) {
          open.reused = true
          if (opts?.touchIdle !== false) touchConnection(open)
          return Promise.resolve(open)
        }
        if (decision.reason === "credential_changed") authFailure = undefined
        void retireConnection(open, decision.reason, decision.detail)
      }
    }
    const working = reclaimWorking(name)
    if (working) return Promise.resolve(working)
    const epoch = disposalEpoch
    pool.connecting ??= (async () => {
      if (name.startsWith("session:")) {
        // The process that had this session keeps it until it has exited.
        await Promise.all(retiring().map((conn) => conn.closing))
        if (currentHostPressure() === "emergency") await closeIdleSessionProcesses(0, { onlyReopenable: false })
      }
      if (!canStartReplacement(retiring(), currentHostPressure())) {
        await waitForProcessRelease(
          () =>
            disposalEpoch !== epoch ||
            canStartReplacement(retiring(), currentHostPressure()) ||
            reclaimableProcess(retiring(), credentialsChangedAt()) !== undefined,
          undefined,
          REPLACEMENT_CAPACITY_TIMEOUT_MESSAGE,
        )
      }
      if (disposing || disposalEpoch !== epoch) throw new Error(`${label} adapter is stopping`)
      if (!canStartReplacement(retiring(), currentHostPressure())) {
        const kept = reclaimableProcess(retiring(), credentialsChangedAt())
        if (kept) return reclaim(kept)
      }
      return start(name, cwd)
    })().finally(() => {
      pool.connecting = undefined
      if ((options.workspaceProcess || name.startsWith("session:")) && !pool.connection) pools.delete(name)
    })
    return pool.connecting
  }

  async function start(name: PoolName, cwd?: string): Promise<Connection> {
    const pool = poolState(name)
    const found = executable ? await resolveExecutableAsync([executable]) : undefined
    resolvedExecutablePath = found
    if (!found) throw copyError(phoneCopy.commandMissing(executable ?? ""))
    const missing = await missingRequiredAsync()
    if (missing) throw copyError(phoneCopy.commandMissing(missing))
    const sessions = new Map<string, LiveSession>()
    let notifiedPoolClose = false
    const notifyPoolClose = () => {
      if (notifiedPoolClose) return
      notifiedPoolClose = true
      instance?.onPoolClose?.(name, runsTurns(name))
    }
    const startedAt = Date.now()
    const fingerprint = currentFingerprint()
    const initialDiskVersion = options.diskVersion?.()
    let rpc: Rpc
    try {
      rpc = spawnRpc(
        commandFor(name),
        {
          onNotification: (method, params, meta) => {
            if (method === "session/update") {
              onUpdate(sessions, obj(params), obj(meta))
            }
            instance?.onNotification?.(sessions, method, obj(params), obj(meta))
          },
          onRequest: (method, params) => onRequest(sessions, method, obj(params)),
          onClose: (error) => {
            processes.delete(rpc)
            const conn = connectionOfRpc.get(rpc)
            if (conn) {
              clearTimeout(conn.idleTimer)
              conn.idleTimer = undefined
              clearTimeout(drainRechecks.get(conn))
              drainRechecks.delete(conn)
              drainingConnections.delete(conn)
              if (!disposing && !conn.closing) recordLifecycle(conn, "process_exited", "closed", errorMessage(error))
            }
            for (const live of sessions.values()) {
              wake(live)
              void disposeSessionUpstream(live)
              if (!live.turn) continue
              live.turn.closed ??= error
              live.turn.releaseHold?.()
            }
            if (pool.connection?.sessions === sessions) {
              pool.connection = undefined
            }
            notifyPoolClose()
            if ((options.workspaceProcess || name.startsWith("session:")) && !pool.connection && !pool.connecting) {
              pools.delete(name)
            }
          },
        },
        {
          cwd: (options.workspaceProcess ? cwd : options.cwd) ?? homedir(),
          ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
          onTimeout: (error) => poisonRpc(rpc, error),
        },
      )
    } catch (error) {
      throw copyError(phoneCopy.agentStartFailed(label, errorMessage(error)))
    }
    processes.add(rpc)
    try {
      const initParams = dialect.initializeParams?.() ?? ELICITATION_CLIENT_INFO
      const init = obj(await rpc.request("initialize", initParams, initTimeoutMs))
      checkInitShape(init)
      cachedInitCaps = { fingerprint, caps: obj(init.agentCapabilities) }
      if (options.expectAgent) {
        const who = identity(init)
        if (!options.expectAgent.test(who)) {
          throw copyError(phoneCopy.agentMismatch(executable ?? "", label, who))
        }
      }
      const method = options.authMethod?.()
      if (method && arr(init.authMethods).some((entry) => str(obj(entry).id) === method)) {
        await rpc.request("authenticate", { methodId: method }, initTimeoutMs)
      }
      if (runsTurns(name)) {
        resetCatalogIfStale()
        const modelState = obj(obj(init._meta).modelState)
        absorbModels(modelState)
        recordDefaultModel(undefined, modelState)
      }
      const launchDiskVersion = initialDiskVersion ?? (currentFingerprint() === fingerprint ? options.diskVersion?.() : undefined)
      const conn: Connection = {
        poolName: name,
        rpc,
        init,
        sessions,
        opening: 0,
        reopening: new Map(),
        closingSessions: new Map(),
        preparing: new Map(),
        startedAt,
        lastActivityAt: Date.now(),
        fingerprint,
        launchDiskVersion,
        runningVersion: str(obj(init.agentInfo).version) || launchDiskVersion || undefined,
        controlTimeouts: 0,
      }
      connectionOfRpc.set(rpc, conn)
      pool.connection = conn
      return conn
    } catch (error) {
      await rpc.close()
      const real = resolvedPath(found)
      const detail = copyOf(error) ?? errorMessage(error)
      throw copyError(real ? phoneCopy.agentStartFailedAt(label, executable ?? "", real, detail) : phoneCopy.agentStartFailed(label, detail))
    }
  }

  async function call<T = unknown>(
    rpc: Rpc,
    method: string,
    params: unknown,
    timeoutOrOptions: number | RpcRequestOptions = requestTimeoutMs,
    touchIdle = true,
  ): Promise<T> {
    try {
      const value = await rpc.request<T>(method, params, timeoutOrOptions)
      const conn = connectionOfRpc.get(rpc)
      if (conn && touchIdle) conn.lastActivityAt = Date.now()
      return value
    } catch (error) {
      const message = `${label} ${method} failed: ${errorMessage(error)}`
      noteLimit(message)
      if (isAuthError(error)) {
        signedOutAt = Date.now()
        authFailure = { reason: error.message.trim(), at: signedOutAt }
        const command = loginCommand(spec.id, error.message)
        throw new AgentError(message, { code: "auth_required", ...(command ? { command } : {}) }, { cause: error })
      }
      throw new Error(message, { cause: error })
    }
  }

  async function runWithReusedControlRetry<T>(
    name: PoolName,
    cwd: string | undefined,
    signal: AbortSignal | undefined,
    fn: (conn: Connection) => Promise<T>,
    opts?: { touchIdle?: boolean; noSpawn?: boolean },
  ): Promise<T> {
    if (opts?.noSpawn) {
      // Background polls answer from a healthy open process only: connect() could retire it (age, version,
      // credentials) and start another, and a control-timeout retry would start one too.
      const open = pools.get(name)?.connection
      if (!open || open.rpc.closed || open.closing || open.poisoned || open.draining || evaluateReuseDecision(open) !== "reuse") {
        throw new BackgroundListSkipped(`${label} has no warm process to answer a background poll`)
      }
      open.reused = true
      return fn(open)
    }
    const conn = signal ? await unlessAborted(connect(name, cwd, opts), signal) : await connect(name, cwd, opts)
    signal?.throwIfAborted()
    if (!conn) throw new Error(`${label} turn cancelled while waiting for process`)
    try {
      return await fn(conn)
    } catch (error) {
      if (conn.poisoned && !busy(conn)) await conn.closing
      if (!shouldRetryControlTimeout(error, Boolean(conn.reused), signal) || error.method === "session/new" || error.method === "session/fork") throw error
      const fresh = signal ? await unlessAborted(connect(name, cwd, opts), signal) : await connect(name, cwd, opts)
      signal?.throwIfAborted()
      if (!fresh) throw new Error(`${label} turn cancelled while waiting for process`)
      return await fn(fresh)
    }
  }

  async function openSession(conn: Connection, ctx: WarmContext): Promise<LiveSession> {
    const nativeId = ctx.nativeId
    if (!nativeId) {
      conn.opening++
      try {
        return await establishSession(conn, ctx)
      } finally {
        conn.opening--
        if (!busy(conn) && !maybeCloseDraining(conn)) dropEmptyProcess(conn)
      }
    }
    const pending = conn.reopening.get(nativeId)
    if (pending) {
      const live = await pending
      if (ctx.executionIdentity && !live.turn) live.owner = { ...ctx.executionIdentity, nativeSessionId: live.id }
      return live
    }
    const opening = establishSession(conn, ctx)
    conn.reopening.set(nativeId, opening)
    try {
      return await opening
    } finally {
      conn.reopening.delete(nativeId)
      if (!busy(conn) && !maybeCloseDraining(conn)) dropEmptyProcess(conn)
    }
  }

  async function establishSession(conn: Connection, ctx: WarmContext): Promise<LiveSession> {
    if (ctx.nativeId) await conn.closingSessions.get(ctx.nativeId)
    const live = ctx.nativeId ? conn.sessions.get(ctx.nativeId) : undefined
    if (live) {
      if (!live.cwd) live.cwd = ctx.cwd
      if (ctx.executionIdentity && !live.turn) live.owner = { ...ctx.executionIdentity, nativeSessionId: live.id }
      return live
    }
    const caps = obj(conn.init.agentCapabilities)
    let method = obj(caps.sessionCapabilities).resume ? "session/resume" : caps.loadSession === true ? "session/load" : undefined
    if (ctx.nativeId && options.preserveNativeIdentity && !method) {
      throw new Error(`${label} cannot reopen native session ${ctx.nativeId}: session/resume and session/load are unavailable`)
    }
    if (ctx.requireNativeSession && (!ctx.nativeId || !method)) {
      throw new Error(`${label} cannot resume the original session. Reopen it on the computer and try again.`)
    }
    const attachment = await attachUpstream(ctx)
    let committed = false
    try {
      if (attachment && (disposing || conn.rpc.closed)) {
        throw new Error(`${label} adapter is stopping`)
      }
      const mcpServers = attachment?.acpMcpServer ? [attachment.acpMcpServer] : []
      if (ctx.nativeId && method) {
        const session = blankSession(ctx.nativeId, true)
        session.cwd = ctx.cwd
        session.reopened = true
        session.owner = ctx.executionIdentity ? { ...ctx.executionIdentity, nativeSessionId: session.id } : undefined
          conn.sessions.set(session.id, session)
          const early = commandsByConnection.get(conn.sessions)?.get(session.id)
          if (early) noteCommands(early, ctx.cwd)
          try {
          const params = { sessionId: session.id, cwd: ctx.cwd, mcpServers }
          let result: Json
          try {
            result = obj(await call(conn.rpc, method, params))
          } catch (error) {
            const cause = (error as Error).cause
            const loadable =
              method === "session/resume" && caps.loadSession === true && cause instanceof RpcError &&
              (options.sessionProcess ? !isAuthError(cause) : Boolean(options.preserveNativeIdentity) && cause.code === -32601)
            if (!loadable) throw error
            method = "session/load"
            result = obj(await call(conn.rpc, method, params))
          }
          if (result.sessionId !== session.id && (typeof result.sessionId === "string" || (ctx.requireNativeSession && result.sessionId !== undefined))) {
            if (ctx.requireNativeSession) {
              throw new Error(`${label} returned a different session while resuming the original. Reopen the original on the computer and try again.`)
            }
            throw new Error(`${label} ${method} returned ${result.sessionId} for session ${session.id}`)
          }
          absorbSession(session, result)
          if (attachment) session.upstreamAttachment = attachment
          committed = true
          return session
        } catch (error) {
          conn.sessions.delete(session.id)
          if (ctx.requireNativeSession || options.preserveNativeIdentity || isAuthError((error as Error).cause)) throw error
          const cause = (error as Error).cause
          if (!(cause instanceof RpcError)) throw error
          // Session processes reopen often: only a session the agent says is gone may be replaced by a new one.
          if (options.sessionProcess && cause.code !== -32002 && !/not found|unknown session/i.test(`${cause.message} ${String(cause.data ?? "")}`)) throw error
        } finally {
          session.loading = false
        }
      }
      if (ctx.requireNativeSession) throw new Error(`${label} cannot resume the original session. Reopen it on the computer and try again.`)
      if (!ctx.nativeId && ctx.forkFrom && obj(caps.sessionCapabilities).fork) {
        try {
          const forked = obj(await call(conn.rpc, "session/fork", { sessionId: ctx.forkFrom, cwd: ctx.cwd, mcpServers }))
          const id = str(forked.sessionId)
          if (id) {
            const session = blankSession(id, false)
            session.cwd = ctx.cwd
            session.forked = true
            absorbSession(session, forked)
            if (attachment) session.upstreamAttachment = attachment
            committed = true
            conn.sessions.set(id, session)
            const early = commandsByConnection.get(conn.sessions)?.get(id)
            if (early) noteCommands(early, ctx.cwd)
            return session
          }
        } catch (error) {
          if (!((error as Error).cause instanceof RpcError) || isAuthError((error as Error).cause)) throw error
        }
      }
      const result = obj(await call(conn.rpc, "session/new", { cwd: ctx.cwd, mcpServers }))
      const id = str(result.sessionId)
      if (!id) throw new Error(`${label} session/new returned no sessionId`)
      const session = blankSession(id, false)
      session.cwd = ctx.cwd
      absorbSession(session, result)
      recordDefaultModel(Array.isArray(result.configOptions) ? result.configOptions : undefined, obj(result.models))
      if (attachment) session.upstreamAttachment = attachment
      committed = true
      conn.sessions.set(id, session)
      const early = commandsByConnection.get(conn.sessions)?.get(id)
      if (early) noteCommands(early, ctx.cwd)
      return session
    } finally {
      if (!committed) await disposeUpstreamAttachment(attachment)
    }
  }

  function recordOpenValues(session: LiveSession, skipCategory?: string) {
    const inFlight = inFlightOptionCategories.get(session)
    session.openValues ??= {}
    for (const category of ["model", "thought_level"]) {
      if (
        category === skipCategory ||
        inFlight?.has(category) ||
        session.openValues[category] !== undefined ||
        session.overridden?.has(category)
      ) continue
      const value = session.config.find((entry) => entry.category === category)?.currentValue
      if (typeof value === "string" && value) session.openValues[category] = value
    }
    if (
      skipCategory !== "model" &&
      !inFlight?.has("model") &&
      session.openValues.model === undefined &&
      !session.overridden?.has("model") &&
      !dialect.modelOptionsAuthoritative &&
      !sawModelConfigOption &&
      session.currentModelId
    ) {
      session.openValues.model = session.currentModelId
    }
  }

  function absorbSession(session: LiveSession, result: Json) {
    const modes = obj(result.modes)
    if (Array.isArray(modes.availableModes)) {
      const available = parseModes(modes.availableModes)
      session.modes = available.map((mode) => mode.id)
      if (available.length) lastModes = available
    }
    if (typeof modes.currentModeId === "string") session.modeId = modes.currentModeId
    if (Array.isArray(result.configOptions)) setConfig(session, result.configOptions)
    const currentModelId = str(obj(result.models).currentModelId)
    if (currentModelId) session.currentModelId = currentModelId
    recordOpenValues(session)
    absorbModels(obj(result.models))
    const selection = obj(result._meta).context_window_selection
    if (typeof selection === "number") session.contextWindow = selection
    instance?.onSessionAbsorb?.(session, result)
  }

  function mergeLastConfig(previous: Json[], incoming: Json[]): Json[] {
    const incomingHasModel = hasSelectableOption(incoming, "model")
    if (incomingHasModel) {
      if (!hasSelectableOption(incoming, "thought_level")) {
        const prevEffort = previous.find((entry) => entry.category === "thought_level")
        if (prevEffort && selectValues(prevEffort).length > 0) {
          // Preserve shared effort choices when one session switches to a no-effort model,
          // stripping currentValue and replacing any empty incoming thought_level entry.
          const { currentValue: _drop, ...effortChoices } = prevEffort
          return [...incoming.filter((entry) => entry.category !== "thought_level"), effortChoices]
        }
      }
      return incoming
    }
    if (!hasSelectableOption(previous, "model")) return incoming
    // Degraded or partial configOptions (e.g. `[mode]` during network failure): keep known model/thought_level.
    const preserved = previous.filter((entry) => entry.category === "model" || entry.category === "thought_level")
    const incomingOther = incoming.filter((entry) => entry.category !== "model" && entry.category !== "thought_level")
    return [...preserved, ...incomingOther]
  }

  function setConfig(session: LiveSession, configOptions: unknown[], skipCategory?: string) {
    const incoming = configOptions.map(obj)
    session.reportedConfigOptions = true
    session.config = incoming
    if (hasSelectableOption(incoming, "model")) sawModelConfigOption = true
    const effortOption = incoming.find((entry) => entry.category === "thought_level")
    if (effortOption) {
      for (const entry of selectValues(effortOption)) {
        if (entry.value && knownEfforts.size < KNOWN_EFFORTS_MAX) knownEfforts.add(entry.value)
      }
    }
    lastConfig = mergeLastConfig(lastConfig, incoming)
    recordOpenValues(session, skipCategory)
  }

  function recordDefaultModel(configOptions: unknown[] | undefined, models: Json | undefined) {
    const parsedOptions = configOptions?.map(obj) ?? []
    const hasModelOption = hasSelectableOption(parsedOptions, "model")
    const option = parsedOptions.find((entry) => entry.category === "model")
    const fromConfig = typeof option?.currentValue === "string" ? option.currentValue : ""
    if (hasModelOption) {
      defaultModelId = fromConfig || undefined
      return
    }
    const fromModels = dialect.modelOptionsAuthoritative || sawModelConfigOption ? "" : str(models?.currentModelId)
    const value = fromConfig || fromModels
    if (value) defaultModelId = value
  }

  function absorbModels(models: Json) {
    const next = new Map<string, ModelMeta>()
    for (const item of arr(models.availableModels)) {
      const model = obj(item)
      const id = str(model.modelId)
      if (!id) continue
      const listed = obj(model._meta).reasoningEfforts
      const efforts = arr(listed).map(obj)
      const contextWindows = arr(obj(model._meta).contextWindows)
      const fallback = efforts.find((effort) => effort.default === true)
      const extraMeta = dialect.parseModelMeta?.(model)
      next.set(id, {
        label: str(model.name) || id,
        ...(Array.isArray(listed) ? { efforts: efforts.map((effort) => str(effort.value)).filter(Boolean) } : {}),
        ...(fallback ? { defaultEffort: str(fallback.value) } : {}),
        ...(contextWindows.length > 1 && contextWindows.every((value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0)
          ? { contextWindows: contextWindows as number[] }
          : {}),
        ...extraMeta,
      })
    }
    if (next.size === 0) return
    modelMeta.clear()
    for (const [id, meta] of next) {
      modelMeta.set(id, meta)
      for (const effort of meta.efforts ?? []) {
        if (effort && knownEfforts.size < KNOWN_EFFORTS_MAX) knownEfforts.add(effort)
      }
    }
  }

  async function applySettings(conn: Connection, session: LiveSession, ctx: AdapterContext) {
    const mode = wantedMode(session, ctx.permissionMode)
    if (mode) {
      await call(conn.rpc, "session/set_mode", { sessionId: session.id, modeId: mode })
      session.modeId = mode
    }
    await instance?.applyModeExtras?.(conn, session, ctx.permissionMode)
    let requestedModel = ctx.model
    let requestedEffort = ctx.effort
    if (requestedModel && dialect.normalizeModelSelection) {
      const sessionCatalog = modelsFrom(session.config)
      const activeCatalog = sessionCatalog.length ? sessionCatalog : modelsFrom(lastConfig)
      const normalized = dialect.normalizeModelSelection(requestedModel, requestedEffort, activeCatalog)
      if (normalized?.changed) {
        requestedModel = normalized.model
        requestedEffort = normalized.effort
        const emitEffort = normalized.effort !== undefined && !effortRefused.has(normalized.model)
        await ctx.emit({
          type: "selectionNormalized",
          model: normalized.model,
          ...(emitEffort ? { effort: normalized.effort } : {}),
        })
      }
    }
    const skipModelOption =
      ctx.contextWindow !== undefined &&
      !session.config.some((entry) => entry.category === "model") &&
      !lastConfig.some((entry) => entry.category === "model")
    if (!skipModelOption) {
      await setOption(conn, session, "model", requestedModel ?? revertValue(session, "model"))
      if (!requestedModel) session.overridden?.delete("model")
    }
    if (ctx.contextWindow !== undefined) await setContextWindow(conn, session, ctx, requestedModel, ctx.contextWindow)
    const modelId = requestedModel ?? currentModel(session)
    if (modelId && effortRefused.has(modelId)) return
    const effortOption = session.config.find((entry) => entry.category === "thought_level")
    if (requestedEffort && effortOption) {
      const offeredEfforts = selectValues(effortOption)
      if (offeredEfforts.length > 0 && !offeredEfforts.some((entry) => entry.value === requestedEffort) && isKnownEffortElsewhere(requestedEffort)) {
        console.warn(`rudderd: ${label} model ${modelId ?? "(default)"} does not offer thought_level "${requestedEffort}"; falling back to default`)
        requestedEffort = undefined
        await ctx.emit({ type: "selectionNormalized", effort: "" })
      }
    }
    try {
      const effort = session.config.find((entry) => entry.category === "thought_level")
      const restoresDefault = Boolean(
        dialect.emptyRestoresDefaultCategories?.includes("thought_level") &&
          effort &&
          selectValues(effort).some(({ value }) => value === ""),
      )
      await setOption(conn, session, "thought_level", requestedEffort ?? (restoresDefault ? "" : revertValue(session, "thought_level")))
      if (!requestedEffort) session.overridden?.delete("thought_level")
    } catch (error) {
      if (!/does not support reasoning_effort/i.test(errorMessage(error))) throw error
      console.warn(`rudderd: ${label} model ${modelId ?? "(default)"} takes no reasoning effort; running without "${requestedEffort}"`)
      if (modelId) {
        effortRefused.add(modelId)
        await ctx.emit({ type: "effortRefused", model: modelId })
      }
    }
  }

  async function setContextWindow(conn: Connection, session: LiveSession, ctx: AdapterContext, modelId: string | undefined, value: number) {
    const id = modelId ?? str(obj(obj(conn.init._meta).modelState).currentModelId)
    const meta = modelMeta.get(id)
    if (!meta?.contextWindows?.includes(value)) {
      throw Object.assign(new Error(`${label} model "${id}" does not offer context window ${value}`), { code: "invalid" })
    }
    if (session.contextWindow === value) return
    await call(conn.rpc, "session/set_model", { sessionId: session.id, modelId: id, _meta: { contextWindow: value } })
    if (session.contextWindow !== value) throw new Error(`${label} did not confirm context window ${value} for model "${id}"`)
    // session/set_model switched the model too: report it, not the one the session opened with (review L4).
    if (id) session.currentModelId = id
    ctx.emit({ type: "contextWindow", value })
  }

  // A category Rudder set on this session and the user now leaves unset goes back to the value the session opened with.
  function revertValue(session: LiveSession, category: string): string | undefined {
    if (!session.overridden?.has(category)) return undefined
    const value = session.openValues?.[category] ?? (category === "model" ? defaultModelId || undefined : undefined)
    const option = session.config.find((entry) => entry.category === category)
    if (option) {
      // Only a value the option still offers; anything else stays as it is rather than failing the turn.
      return value && selectValues(option).some((entry) => entry.value === value) ? value : undefined
    }
    if (category === "model" && !dialect.modelOptionsAuthoritative && !sawModelConfigOption) {
      return value && modelMeta.has(value) ? value : undefined
    }
    return undefined
  }

  // The model option's (or models.currentModelId's) value and the thought_level option's, as the agent last said them.
  function reportEffective(session: LiveSession, ctx: AdapterContext) {
    const option = session.config.find((entry) => entry.category === "model")
    const model = currentModel(session) ?? (dialect.modelOptionsAuthoritative || sawModelConfigOption ? undefined : session.currentModelId)
    const level = session.config.find((entry) => entry.category === "thought_level")?.currentValue
    const effort = typeof level === "string" && level ? level : undefined
    if (!model && !effort) return
    const label = model ? ((option ? selectValues(option).find((entry) => entry.value === model)?.name : undefined) || modelMeta.get(model)?.label) : undefined
    void ctx.emit({ type: "effective", ...(model ? { model } : {}), ...(label && label !== model ? { modelLabel: label } : {}), ...(effort ? { effort } : {}) })
  }

  function currentModel(session: LiveSession): string | undefined {
    const value = session.config.find((entry) => entry.category === "model")?.currentValue
    return typeof value === "string" && value ? value : undefined
  }

  async function setOption(conn: Connection, session: LiveSession, category: string, value: string | undefined) {
    if (value === undefined) return
    const option = session.config.find((entry) => entry.category === category)
    if (option?.currentValue === value) return
    const sessionHasModel = hasSelectableOption(session.config, "model")
    const allowEffortFallback = Boolean((dialect.modelOptionsAuthoritative || sawModelConfigOption) && !sessionHasModel)
    const target = option ?? (category === "model" || (category === "thought_level" && allowEffortFallback) ? lastConfig.find((entry) => entry.category === category) : undefined)
    if (!target) {
      if (category === "model" && !dialect.modelOptionsAuthoritative && !sawModelConfigOption && modelMeta.size > 0) {
        if (value === "" || session.currentModelId === value) return
        if (!modelMeta.has(value)) {
          throw new Error(`${label} does not offer model "${value}" (available: ${[...modelMeta.keys()].join(", ")})`)
        }
        await call(conn.rpc, "session/set_model", { sessionId: session.id, modelId: value })
        session.currentModelId = value
        session.overridden ??= new Set()
        session.overridden.add("model")
      }
      return
    }
    const values = selectValues(target)
    if (value === "" && !dialect.emptyRestoresDefaultCategories?.includes(category)) return
    if (!values.some((entry) => entry.value === value)) {
      throw new Error(`${label} does not offer ${category} "${value}" (available: ${values.map((entry) => entry.value).join(", ")})`)
    }
    let inFlight = inFlightOptionCategories.get(session)
    if (!inFlight) {
      inFlight = new Set()
      inFlightOptionCategories.set(session, inFlight)
    }
    inFlight.add(category)
    let result: Json
    try {
      result = obj(await call(conn.rpc, "session/set_config_option", { sessionId: session.id, configId: target.id, value }))
    } catch (error) {
      const benign =
        (category === "thought_level" && /does not support reasoning_effort/i.test(errorMessage(error))) ||
        isAuthError((error as Error).cause)
      if (!option && !benign) poisonConnection(conn, `degraded ${category} recovery failed: ${errorMessage(error)}`)
      throw error
    } finally {
      inFlight.delete(category)
    }
    if (Array.isArray(result.configOptions)) setConfig(session, result.configOptions, category)
    else if (option) option.currentValue = value
    if (value !== "") {
      session.overridden ??= new Set()
      session.overridden.add(category)
    }
  }

  function noteCommands(list: AgentCommand[], cwd: string | undefined) {
    if (cwd) {
      const cwdKey = resolve(cwd)
      commandsByCwd.delete(cwdKey)
      commandsByCwd.set(cwdKey, list)
      if (commandsByCwd.size > COMMANDS_BY_CWD_MAX) {
        const oldest = commandsByCwd.keys().next().value
        if (oldest !== undefined) commandsByCwd.delete(oldest)
      }
    }
    commandsSink?.(list, cwd)
  }

  function onUpdate(sessions: Map<string, LiveSession>, params: Json, meta: Json = {}) {
    meta = { ...obj(params._meta), ...meta }
    const update = obj(params.update)
    const kind = update.sessionUpdate
    if (kind === "available_commands_update") {
      if (Array.isArray(update.availableCommands)) {
        const parseCommand = dialect.availableCommand ?? availableCommand
        const id = str(params.sessionId)
        if (!id) return
        const commands = commandsByConnection.get(sessions) ?? new Map<string, AgentCommand[]>()
        commandsByConnection.set(sessions, commands)
        if (commands.size >= 256 && !commands.has(id)) {
          const oldest = commands.keys().next().value
          if (oldest !== undefined) commands.delete(oldest)
        }
        const deduped = new Map<string, AgentCommand>()
        for (const cmd of update.availableCommands.flatMap(parseCommand)) {
          if (!deduped.has(cmd.name)) deduped.set(cmd.name, cmd)
        }
        const list = [...deduped.values()]
        commands.set(id, list)
        noteCommands(list, sessions.get(id)?.cwd)
      }
      return
    }
    const session = sessions.get(str(params.sessionId))
    if (!session) return
    const capture = captures.get(session.id)
    if (capture && session.loading) {
      if (capture.frames.length < REPLAY_CAPTURE_MAX_FRAMES && capture.bytes < REPLAY_CAPTURE_MAX_BYTES) {
        const size = JSON.stringify(update).length
        if (capture.bytes + size <= REPLAY_CAPTURE_MAX_BYTES) {
          capture.frames.push({ update, meta })
          capture.bytes += size
        }
      }
      return
    }
    if (meta.isReplay === true || obj(update._meta).isReplay === true) return
    if (kind === "usage_update" && (session.loading || !session.turn)) {
      const marks = obj(update._meta)
      if (!session.loading && session.owner && !dialect.isSubagentMeta?.(marks) && typeof update.used === "number" && typeof update.size === "number")
        trailingContext?.(session.owner, update.used, update.size)
      const amount = usdCost(update)
      if (amount !== undefined) session.costTotal = amount
      return
    }
    if (kind === "model_changed" && typeof update.context_window_selection === "number") {
      session.contextWindow = update.context_window_selection
      session.turn?.ctx.emit({ type: "contextWindow", value: update.context_window_selection })
      return
    }
    if (kind === "current_mode_update") {
      if (typeof update.currentModeId === "string") {
        const turn = session.loading ? undefined : session.turn
        if (turn) turn.heard = true
        const mapped = acpRudderMode(update.currentModeId, askModeIds)
        const mode = spec.capabilities.autoApproval && mapped === "ask" ? "autoApproval" : mapped
        if (turn && update.currentModeId !== session.modeId && mode !== turn.ctx.permissionMode) turn.ctx.emit({ type: "mode", mode })
        session.modeId = update.currentModeId
      }
      return
    }
    if (kind === "config_option_update") {
      if (Array.isArray(update.configOptions)) setConfig(session, update.configOptions)
      if (session.turn && !session.loading) reportEffective(session, session.turn.ctx)
      return
    }
    instance?.onSessionUpdate?.(session, update, meta)
    const promptId = str(meta.promptId)
    const wake = kind === "agent_message_chunk" ? instance?.parseWakePrompt?.(meta) : undefined
    const taskId = wake?.taskId ?? ""
    const ownWake = wake !== undefined && Boolean(session.turn?.continuation || session.turn?.absorbed || session.turn?.background.knows(taskId))
    if (ownWake && session.turn && !session.loading) instance?.onOwnWake?.(session.turn)
    const tracked = taskId !== "" && (session.pastTasks?.has(taskId) || Boolean(session.owner && lateTask?.(session.owner.agentId, session.id, taskId)))
    if (!session.loading && !session.turn && !tracked) return collectWake(session, params, meta, update, kind)
    if (!session.loading && kind === "agent_message_chunk" && session.owner && lateSink) {
      if (!session.turn || (wake && !ownWake)) {
        const event: LateAgentEvent = {
          identity: { ...session.owner, turnId: "" },
          eventId: str(meta.eventId),
          nativePromptId: promptId,
          ...(wake ? { nativeTaskId: wake.taskId } : {}),
          text: chunkText(update),
          complete: true,
          mode: "delta",
          ...(Number.isSafeInteger(meta.chunkId) ? { sequence: meta.chunkId as number } : {}),
        }
        void lateSink(event).catch((error) => console.warn("Late ACP reply persistence failed", error))
        return
      }
    }
    const turn = session.loading ? undefined : session.turn
    if (!turn) return
    turn.activity?.()
    if (options.chunkUsage && (kind === "agent_message_chunk" || kind === "agent_thought_chunk")) {
      addChunkUsage(turn, obj(obj(update._meta).usage))
    }
    if (!QUIET_UPDATES.has(str(kind)) && !(kind === "agent_message_chunk" && dialect.isSilentBannerChunk?.(session, chunkText(update), update))) {
      turn.heard = true
    }
    if (instance?.absorbSubagentUpdate?.(turn, update)) return
    switch (kind) {
      case "auto_compact_started": {
        if (turn.compactionId) return
        turn.compactionId = crypto.randomUUID()
        turn.compactionTrigger = "auto"
        const startedAt = typeof meta.agentTimestampMs === "number" ? meta.agentTimestampMs : Date.now()
        const used = typeof update.tokens_used === "number" ? update.tokens_used : undefined
        const size = typeof update.context_window === "number" ? update.context_window : undefined
        if (used !== undefined && size !== undefined) {
          turn.context = { used, size }
          turn.ctx.emit({ type: "contextSnapshot", used, size, observedAt: Date.now() })
        }
        turn.ctx.emit({
          type: "compaction",
          id: turn.compactionId,
          state: "running",
          trigger: "auto",
          startedAt,
          ...(used !== undefined ? { tokensBefore: used } : {}),
          ...(size !== undefined ? { contextSize: size } : {}),
        })
        return
      }
      case "auto_compact_completed": {
        const id = turn.compactionId ?? crypto.randomUUID()
        const before = typeof update.tokens_before === "number" ? update.tokens_before : undefined
        const after = typeof update.tokens_after === "number" ? update.tokens_after : undefined
        if (after !== undefined && turn.context) turn.context = { used: after, size: turn.context.size }
        turn.ctx.emit({
          type: "compaction",
          id,
          state: "done",
          trigger: "auto",
          ...(before !== undefined ? { tokensBefore: before } : {}),
          ...(after !== undefined ? { tokensAfter: after } : {}),
          ...(turn.context ? { contextSize: turn.context.size } : {}),
        })
        turn.compactionId = undefined
        turn.compactionTrigger = undefined
        return
      }
      case "model_changed":
        if (typeof update.context_window_selection === "number") {
          session.contextWindow = update.context_window_selection
          turn.ctx.emit({ type: "contextWindow", value: update.context_window_selection })
        }
        return
      case "agent_message_chunk": {
        const text = chunkText(update)
        const classification = dialect.classifyMessageChunk?.(update, text, { session, turn }) ?? "normal"
        if (classification === "ignore") return
        if (classification === "notice") {
          breakBlocks(turn)
          turn.ctx.emit({ type: "text", id: crypto.randomUUID(), text, notice: true })
          return
        }
        return onText(turn, text)
      }
      case "agent_thought_chunk":
        return onThought(turn, chunkText(update))
      case "tool_call":
      case "tool_call_update": {
        const callId = str(update.toolCallId)
        if (dialect.shouldHideToolCall?.(kind, update)) turn.hiddenCalls.add(callId)
        if (turn.hiddenCalls.has(callId)) return
        onTool(turn, update, dialect)
        instance?.afterToolUpdate?.(session, turn, kind, update)
        return
      }
      case "plan":
        return onPlan(turn, update)
      case "usage_update":
        if (dialect.isSubagentMeta?.(obj(update._meta))) return
        turn.usageHeard = true
        turn.usageWaiter?.()
        if (typeof update.used === "number" && typeof update.size === "number") {
          turn.context = { used: update.used, size: update.size }
          turn.ctx.emit({ type: "contextSnapshot", ...turn.context, observedAt: Date.now() })
        }
        {
          const amount = usdCost(update)
          if (amount !== undefined) turn.costTotalUsd = amount
        }
        return
      case "session_info_update":
        if (typeof update.title === "string" && update.title.trim()) turn.ctx.emit({ type: "title", title: update.title.trim() })
        return
      default:
        instance?.onTurnUpdate?.(session, turn, kind, update)
        return
    }
  }

  const MAX_WAKE_FRAMES = 512
  const MAX_WAKE_BYTES = 512 * 1024
  const wakeFrameSizes = new WeakMap<object, number>()

  function clearWakeFrames(session: LiveSession) {
    session.wake = []
    session.wakeBytes = 0
    session.wakeOffered = false
  }

  /** No turn holds this session: keep what the agent says for a continuation turn, offered on real evidence (D2). */
  function collectWake(session: LiveSession, params: Json, meta: Json, update: Json, kind: unknown) {
    const marks = obj(update._meta)
    if (session.quiet || !session.owner || !continuationSink || QUIET_UPDATES.has(str(kind)) || dialect.isSubagentMeta?.(marks)) return
    instance?.onCollectWake?.(session)
    const entry = { params, meta }
    const frameBytes = Buffer.byteLength(JSON.stringify(params))
    wakeFrameSizes.set(entry, frameBytes)
    session.wake ??= []
    session.wake.push(entry)
    session.wakeBytes = (session.wakeBytes ?? 0) + frameBytes
    while (session.wake.length > 1 && (session.wake.length > MAX_WAKE_FRAMES || session.wakeBytes > MAX_WAKE_BYTES)) {
      const dropped = session.wake.shift()!
      session.wakeBytes = Math.max(0, session.wakeBytes - (wakeFrameSizes.get(dropped) ?? 0))
    }
    session.wakeAt = Date.now()
    if (session.wakeOffered) return
    const text = kind === "agent_message_chunk" ? chunkText(update) : ""
    const spoke = text.trim() !== "" && !dialect.isSilentBannerChunk?.(session, text, update)
    const finished = kind === "tool_call_update" && (update.status === "completed" || update.status === "failed")
    if (!spoke && !finished) return
    session.wakeOffered = true
    const wake = instance?.parseWakePrompt?.(meta)
    const key = wake ? wake.key : str(meta.eventId) || crypto.randomUUID()
    if (!continuationSink({ identity: { ...session.owner, nativeSessionId: session.id }, key, detail: "", delivery: "buffered" })) {
      clearWakeFrames(session)
    }
  }

  function replayWake(session: LiveSession, turn: Turn, conn: Connection): Promise<Json> {
    const sessions = conn.sessions
    turn.continuation = true
    const ended = new Promise<Json>((resolve) => {
      let deadline: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        clearTimeout(deadline)
        clearTimeout(turn.quietTimer)
        resolve({ stopReason: "end_turn" })
      }
      turn.releaseHold = finish
      const expire = () => {
        const record = instance?.continuationAtDeadline?.(session, turn)
        if (record === "working") {
          deadline = setTimeout(expire, continuationDeadlineMs)
          return
        }
        if (record === "done") return finish()
        turn.inferred = { trigger: "long" }
        conn.rpc.notify("session/cancel", { sessionId: session.id })
        session.quiet = true
        finish()
      }
      deadline = setTimeout(expire, continuationDeadlineMs)
      turn.ctx.signal.addEventListener("abort", finish, { once: true })
      const useQuiet = instance?.useContinuationQuietTimer ? instance.useContinuationQuietTimer(session) : true
      if (useQuiet) {
        turn.activity = () => {
          clearTimeout(turn.quietTimer)
          turn.quietTimer = setTimeout(() => {
            turn.inferred = { trigger: "short", quietMs: continuationQuietMs }
            finish()
          }, continuationQuietMs)
        }
        turn.activity()
      }
    })
    if (!foldWake(session, sessions)) turn.releaseHold?.()
    else instance?.afterContinuationFold?.(session, turn)
    return ended
  }

  function foldWake(session: LiveSession, sessions: Map<string, LiveSession>): boolean {
    const frames = session.wake ?? []
    clearWakeFrames(session)
    if (session.turn && frames.length) session.turn.absorbed = true
    for (const frame of frames) onUpdate(sessions, frame.params, frame.meta)
    return frames.length > 0
  }

  async function onRequest(sessions: Map<string, LiveSession>, method: string, params: Json): Promise<unknown> {
    const session = sessions.get(str(params.sessionId))
    const next = session?.loading ? undefined : session?.nextTurn
    const turn = next ? await next.turn : session?.loading ? undefined : session?.turn
    if (turn) turn.heard = true
    if (instance?.onServerRequest) {
      const handled = await instance.onServerRequest(turn, method, params)
      if (handled.handled) return handled.result
    }
    if (options.upstreamInteraction && (method === "tools/call" || method === "mcp/tool_call")) {
      if (!turn) return { ok: false, outcome: "cancelled" }
      const signal = AbortSignal.any([turn.withdraw.signal, turn.ctx.signal])
      return options.upstreamInteraction.handleToolCall(
        { name: str(params.name) || str(params.tool), args: params.arguments ?? params.args },
        { askQuestion: turn.ctx.askQuestion, askPermission: turn.ctx.askPermission },
        signal,
      )
    }
    switch (method) {
      case "session/request_permission":
        return turn ? permission(turn, params) : CANCELLED_PERMISSION
      case "elicitation/create":
        return standardElicit(turn, label, params, dialect.schemaGrouper)
      case "session/elicitation":
      case "_session/elicitation":
        return { action: await standardElicit(turn, label, params, dialect.schemaGrouper) }
    }
    throw new RpcError(method, -32601, `rudderd does not implement ${method}`)
  }

  function awaitNextTurn(session: LiveSession) {
    let resolve!: (turn: Turn | undefined) => void
    const turn = new Promise<Turn | undefined>((done) => {
      resolve = done
    })
    const attach = (next: Turn | undefined) => {
      clearTimeout(timer)
      session.nextTurn = undefined
      resolve(next)
    }
    const timer = setTimeout(() => attach(undefined), requestTimeoutMs)
    timer.unref?.()
    session.nextTurn = { turn, attach }
  }

  async function permission(turn: Turn, params: Json) {
    breakBlocks(turn)
    const toolCall = obj(params.toolCall)
    const callId = str(toolCall.toolCallId)
    const card = turn.tools.get(callId)
    const raw = { ...(card?.raw ?? {}) }
    mergeTool(raw, toolCall, dialect)
    const view = toolEvent({ id: callId, raw }, false, dialect)
    const optionsList: PermissionOption[] = arr(params.options)
      .map(obj)
      .filter((option) => typeof option.optionId === "string" && PERMISSION_KINDS.includes(option.kind as PermissionOptionKind))
      .map((option) => ({
        id: option.optionId as string,
        label: str(option.name) || (option.optionId as string),
        kind: option.kind as PermissionOptionKind,
      }))
    if (instance?.interceptPermission) {
      const intercepted = await instance.interceptPermission(turn, toolCall, optionsList)
      if (intercepted !== undefined) return intercepted
    }
    const choice = await turn.ctx.askPermission(
      {
        tool: view.tool,
        title: view.title,
        detail: view.detail,
        kind: view.kind,
        options: optionsList,
        ...(view.diffs ? { diffs: view.diffs } : {}),
        ...(card ? { toolId: card.id } : {}),
        match: acpCallMatch(view.tool, raw),
        ...acpScope(view.kind, raw, view.diffs),
      },
      turn.withdraw.signal,
    )
    const option = optionsList.find((entry) => entry.id === choice)
    if (!option) return CANCELLED_PERMISSION
    if (option.kind === "reject_once" || option.kind === "reject_always") turn.rejected.add(callId)
    return { outcome: { outcome: "selected", optionId: option.id } }
  }

  async function standardElicit(
    turn: Turn | undefined,
    agentLabel: string,
    params: Json,
    grouper?: import("../elicitation").SchemaGrouper,
  ): Promise<{ action: "accept" | "decline" | "cancel"; content?: Json }> {
    return turn ? elicitAnswer(turn, str(params.serverName) || agentLabel, params, grouper) : { action: "cancel" }
  }

  function advertisesClose(conn: Connection): boolean {
    return Boolean(obj(obj(conn.init.agentCapabilities).sessionCapabilities).close)
  }

  function canReopen(conn: Connection): boolean {
    const caps = obj(conn.init.agentCapabilities)
    return Boolean(obj(caps.sessionCapabilities).resume) || caps.loadSession === true
  }

  function wake(session: LiveSession) {
    clearTimeout(idleTimers.get(session))
    idleTimers.delete(session)
  }

  function canCloseSession(conn: Connection): boolean {
    return advertisesClose(conn) && canReopen(conn)
  }

  function isSessionIdle(conn: Connection, nativeId: string, live: LiveSession): boolean {
    return !live.turn && !live.loading && !live.inflight && !conn.reopening.has(nativeId) && !conn.preparing.has(nativeId)
  }

  function drainingOwnersOf(nativeId: string): Connection[] {
    return [...drainingConnections].filter(
      (conn) => !conn.rpc.closed && (conn.sessions.has(nativeId) || conn.reopening.has(nativeId) || conn.closingSessions.has(nativeId)),
    )
  }

  function holdPreparing(conn: Connection, nativeId: string): () => void {
    conn.preparing.set(nativeId, (conn.preparing.get(nativeId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (conn.preparing.get(nativeId) ?? 0) - 1
      if (next > 0) conn.preparing.set(nativeId, next)
      else conn.preparing.delete(nativeId)
    }
  }

  function closeIdleSession(conn: Connection, nativeId: string, opts?: { timeoutMs?: number }): Promise<boolean> {
    if (conn.rpc.closed) {
      const live = conn.sessions.get(nativeId)
      conn.sessions.delete(nativeId)
      if (live) void disposeSessionUpstream(live)
      return Promise.resolve(true)
    }
    if (conn.closing) return Promise.resolve(false)
    const pending = conn.closingSessions.get(nativeId)
    if (pending) return pending
    const live = conn.sessions.get(nativeId)
    if (!live) return Promise.resolve(!conn.reopening.has(nativeId))
    if (!isSessionIdle(conn, nativeId, live) || !canCloseSession(conn)) return Promise.resolve(false)
    wake(live)
    let promise!: Promise<boolean>
    promise = (async () => {
      try {
        await call(conn.rpc, "session/close", { sessionId: nativeId }, opts?.timeoutMs ?? Math.min(requestTimeoutMs, 10_000))
        if (conn.sessions.get(nativeId) === live) {
          conn.sessions.delete(nativeId)
          void disposeSessionUpstream(live)
        }
        live.wake = []
        live.wakeOffered = false
        return true
      } catch (error) {
        if (conn.rpc.closed) {
          if (conn.sessions.get(nativeId) === live) {
            conn.sessions.delete(nativeId)
            void disposeSessionUpstream(live)
          }
          return true
        }
        console.warn(`rudderd: ${label} session/close failed for ${nativeId}: ${errorMessage(error)}`)
        return false
      } finally {
        if (conn.closingSessions.get(nativeId) === promise) conn.closingSessions.delete(nativeId)
      }
    })()
    conn.closingSessions.set(nativeId, promise)
    return promise
  }

  function releaseIdleSessions(conn: Connection) {
    if (!canCloseSession(conn) || conn.rpc.closed || conn.closing) return
    if (conn.draining && outlastsRetirement(conn, conn.draining)) return
    for (const [nativeId, live] of [...conn.sessions.entries()]) {
      if (isSessionIdle(conn, nativeId, live)) void closeIdleSession(conn, nativeId)
    }
  }

  function settleIdleSession(conn: Connection, session: LiveSession) {
    if (maybeCloseDraining(conn)) return
    if (conn.draining) {
      if (!session.inflight) void closeIdleSession(conn, session.id)
      return
    }
    rest(conn, session)
    if (!busy(conn)) scheduleProcessIdle(conn)
  }

  function rest(conn: Connection, session: LiveSession) {
    wake(session)
    if (options.sessionProcess) void closeIdleSessionProcesses(MAX_IDLE_SESSION_PROCESSES)
    if (!canReopen(conn) || (!advertisesClose(conn) && !isolateSessionProcess)) return
    const timer = setTimeout(() => {
      idleTimers.delete(session)
      if (conn.rpc.closed || conn.sessions.get(session.id) !== session || !isSessionIdle(conn, session.id, session)) return
      if (runsOn(session)) return rest(conn, session)
      if (isolateSessionProcess) {
        void closeRetiredConnection(conn, "idle_retired", "idle session process")
        return
      }
      void closeIdleSession(conn, session.id).then((closed) => {
        if (!closed) return
        if (dialect.isDedicatedPool?.(conn.poolName) && conn.sessions.size === 0 && !conn.rpc.closed) {
          const poolConn = pools.get(conn.poolName)?.connection
          if (poolConn === conn) {
            conn.rpc.close().catch((error: unknown) => console.warn(`rudderd: ${label} ${conn.poolName} process did not close:`, error))
          }
        }
      })
    }, idleCloseMs)
    timer.unref?.()
    idleTimers.set(session, timer)
  }

  async function releaseSession(ctx: AdapterContext, target: PoolName) {
    const nativeId = sessionOf.get(ctx.sessionId) ?? ctx.nativeId
    const owner = poolOf.get(ctx.sessionId)
    for (const [name, pool] of pools) {
      if (name === target || (options.workspaceProcess && name !== owner)) continue
      const conn = pool.connection
      if (!conn || conn.rpc.closed || !nativeId || !conn.sessions.has(nativeId)) continue
      const live = conn.sessions.get(nativeId)
      if (live) wake(live)
      if (advertisesClose(conn)) {
        const pending = conn.closingSessions.get(nativeId)
        if (pending) {
          const closed = await pending
          if (!closed && !conn.rpc.closed) throw new Error(`${label} session/close failed while switching pools`)
        } else {
          let closing!: Promise<boolean>
          closing = (async () => {
            try {
              await call(conn.rpc, "session/close", { sessionId: nativeId })
              if (conn.sessions.get(nativeId) === live) {
                conn.sessions.delete(nativeId)
                if (live) void disposeSessionUpstream(live)
              }
              if (live) {
                live.wake = []
                live.wakeOffered = false
              }
              return true
            } catch (error) {
              if (conn.rpc.closed) {
                if (conn.sessions.get(nativeId) === live) {
                  conn.sessions.delete(nativeId)
                  if (live) void disposeSessionUpstream(live)
                }
                return true
              }
              throw error
            } finally {
              if (conn.closingSessions.get(nativeId) === closing) conn.closingSessions.delete(nativeId)
            }
          })()
          conn.closingSessions.set(nativeId, closing)
          await closing
        }
      } else {
        conn.sessions.delete(nativeId)
        if (live) void disposeSessionUpstream(live)
      }
      if (ownsProcess(name) && conn.sessions.size === 0 && !conn.rpc.closed) await conn.rpc.close()
    }
    if (poolOf.get(ctx.sessionId) !== target) poolOf.delete(ctx.sessionId)
  }

  async function waitForDrainingRelease(ctx: AdapterContext, nativeId: string, targetPid?: number): Promise<boolean> {
    const initial = drainingOwnersOf(nativeId)
    if (initial.length === 0) return false
    lifecycleLog?.recordHandoff(spec.id, ctx.sessionId, "waiting", initial[0]?.rpc.pid)
    const attempted = new WeakSet<Connection>()
    const kickIdleCloses = (): Promise<boolean>[] => {
      const pending: Promise<boolean>[] = []
      for (const old of drainingOwnersOf(nativeId)) {
        const live = old.sessions.get(nativeId)
        if (!old.closing && live && isSessionIdle(old, nativeId, live) && canCloseSession(old) && !attempted.has(old)) {
          attempted.add(old)
          pending.push(closeIdleSession(old, nativeId))
        } else {
          const inFlight = old.closingSessions.get(nativeId)
          if (inFlight) pending.push(inFlight)
        }
      }
      return pending
    }
    const initialPending = kickIdleCloses()
    if (initialPending.length > 0 && initialPending.length >= initial.length) {
      await unlessAborted(Promise.allSettled(initialPending), ctx.signal)
      ctx.signal.throwIfAborted()
    }
    if (drainingOwnersOf(nativeId).length > 0) {
      await waitForProcessRelease(() => {
        kickIdleCloses()
        return drainingOwnersOf(nativeId).length === 0
      }, ctx.signal)
    }
    lifecycleLog?.recordHandoff(spec.id, ctx.sessionId, "released", targetPid)
    return true
  }

  async function prepare(ctx: AdapterContext): Promise<{ conn: Connection; session: LiveSession; releasePreparing: () => void }> {
    const name = poolName(ctx.permissionMode, ctx.cwd, ctx.sessionId)
    await releaseSession(ctx, name)
    const nativeId = sessionOf.get(ctx.sessionId) ?? ctx.nativeId
    // Before the wait below, which closes the session on a retiring process and its background work with it.
    reclaimWorking(name)
    const currentOwner = nativeId ? [...pools.values()].find(({ connection }) => connection?.sessions.has(nativeId))?.connection : undefined
    if (nativeId && await waitForDrainingRelease(ctx, nativeId)) {
      ctx = { ...ctx, nativeId, requireNativeSession: true }
    }
    return runWithReusedControlRetry(name, ctx.cwd, ctx.signal, async (initialConn) => {
      let conn = initialConn
      if (nativeId && currentOwner && currentOwner !== conn) {
        ctx = { ...ctx, nativeId, requireNativeSession: true }
      }
      if (nativeId && await waitForDrainingRelease(ctx, nativeId, conn.rpc.pid)) {
        ctx = { ...ctx, nativeId, requireNativeSession: true }
      }
      if (conn.draining || conn.closing || conn.rpc.closed) {
        const fresh = await unlessAborted(connect(name, ctx.cwd), ctx.signal)
        ctx.signal.throwIfAborted()
        if (!fresh) throw new Error(`${label} turn cancelled while waiting for process`)
        conn = fresh
        if (nativeId && await waitForDrainingRelease(ctx, nativeId, conn.rpc.pid)) {
          ctx = { ...ctx, nativeId, requireNativeSession: true }
        }
      }
      ctx.signal.throwIfAborted()
      const openAndHold = async (target: Connection): Promise<{ session: LiveSession; releasePreparing: () => void }> => {
        target.opening++
        try {
          const opened = await openSession(target, ctx)
          return { session: opened, releasePreparing: holdPreparing(target, opened.id) }
        } finally {
          target.opening--
          if (!busy(target) && !maybeCloseDraining(target)) dropEmptyProcess(target)
        }
      }
      let { session, releasePreparing } = await openAndHold(conn)
      try {
        if (isolateSessionProcess) wake(session)
        if (session.inflight && !(await settles(session.inflight, cancelGraceMs)) && !(await outlast(conn, session, ctx.signal))) {
          releasePreparing()
          await retireConnection(conn, "process_exited", "abandoned prompt still running", { force: true })
          const nextConn = await unlessAborted(connect(name, ctx.cwd), ctx.signal)
          ctx.signal.throwIfAborted()
          if (!nextConn) throw new Error(`${label} turn cancelled while waiting for process`)
          const nextOpened = await openAndHold(nextConn)
          conn = nextConn
          session = nextOpened.session
          releasePreparing = nextOpened.releasePreparing
        }
        if (!ctx.continuation && isDegradedModelSession(session)) {
          releasePreparing()
          const otherBusy = conn.opening > 0 || conn.reopening.size > 0 || conn.preparing.size > 0 ||
            [...conn.sessions.values()].some((other) => other !== session && Boolean(other.turn || other.inflight))
          if (otherBusy) {
            if (!canCloseSession(conn) || !(await closeIdleSession(conn, session.id))) {
              conn.sessions.delete(session.id)
              void disposeSessionUpstream(session)
            }
            throw new Error(`${label} could not load its model list (network or upstream API unavailable). Check connectivity and try again.`)
          }
          conn.poisoned = true
          await retireConnection(conn, "process_exited", "degraded model catalog; reconnecting once", { force: true })
          const retryConn = await unlessAborted(connect(name, ctx.cwd), ctx.signal)
          ctx.signal.throwIfAborted()
          if (!retryConn) throw new Error(`${label} turn cancelled while waiting for process`)
          const reopened = await openAndHold(retryConn)
          conn = retryConn
          session = reopened.session
          releasePreparing = reopened.releasePreparing
          if (isDegradedModelSession(session)) {
            releasePreparing()
            const retryOtherBusy = conn.opening > 0 || conn.reopening.size > 0 || conn.preparing.size > 0 ||
              [...conn.sessions.values()].some((other) => other !== session && Boolean(other.turn || other.inflight))
            if (!retryOtherBusy) {
              conn.poisoned = true
              await retireConnection(conn, "process_exited", "degraded model catalog after reconnect", { force: true })
            } else if (!canCloseSession(conn) || !(await closeIdleSession(conn, session.id))) {
              conn.sessions.delete(session.id)
              void disposeSessionUpstream(session)
            }
            throw new Error(`${label} could not load its model list (network or upstream API unavailable). Check connectivity and try again.`)
          }
        }
        if (session.turn) throw new Error(`${label} session ${session.id} already has a turn running`)
        await applySettings(conn, session, ctx)
        ctx.signal.throwIfAborted()
        reportEffective(session, ctx)
        authFailure = undefined
        sessionOf.set(ctx.sessionId, session.id)
        poolOf.set(ctx.sessionId, name)
        ctx.emit({ type: "native", nativeId: session.id })
        ctx.signal.throwIfAborted()
        return { conn, session, releasePreparing }
      } catch (error) {
        releasePreparing()
        if (conn.sessions.get(session.id) === session) settleIdleSession(conn, session)
        throw error
      }
    })
  }

  async function outlast(conn: Connection, session: LiveSession, signal: AbortSignal): Promise<boolean> {
    while (session.inflight) {
      const busySignals = [...conn.sessions.values()].flatMap((other) => (other !== session && other.turn ? [other.turn.withdraw.signal] : []))
      if (busySignals.length === 0 || conn.rpc.closed) return false
      await Promise.race([session.inflight, ...[...busySignals, signal].map(onceAborted)])
      if (signal.aborted) throw new Error(`${label} turn cancelled while an earlier prompt was still stopping`)
    }
    return true
  }

  function abandon(conn: Connection, session: LiveSession, prompt: Promise<Json>) {
    const inflight: Promise<void> = prompt
      .then((late) => {
        const usage = obj(obj(late).usage)
        if (options.cumulativeUsage && Object.keys(usage).length) session.usageTotal = pickUsage(usage, USAGE_FIELDS)
      })
      .catch(() => {})
      .finally(() => {
        if (session.inflight === inflight) session.inflight = undefined
        if (!maybeCloseDraining(conn)) {
          if (conn.draining) void closeIdleSession(conn, session.id)
          else if (!busy(conn)) scheduleProcessIdle(conn)
        }
      })
    session.inflight = inflight
  }

  function addChunkUsage(turn: Turn, usage: Json) {
    const callUsage = pickUsage(usage, USAGE_FIELDS)
    const sum: TurnUsage = turn.chunkUsage ?? {}
    turn.chunkUsage = sum
    for (const [key, value] of Object.entries(callUsage) as [keyof TurnUsage, number][]) sum[key] = (sum[key] ?? 0) + value
  }

  function turnUsage(result: Json | undefined, session: LiveSession, turn: Turn): TurnUsage | undefined {
    const usage: TurnUsage = {}
    const standard = obj(result?.usage)
    if (Object.keys(standard).length) {
      let tokens = pickUsage(standard, USAGE_FIELDS)
      if (options.cumulativeUsage) {
        const previous = session.usageTotal ?? {}
        session.usageTotal = tokens
        tokens = diffUsage(tokens, previous)
      }
      Object.assign(usage, tokens)
    } else if (dialect && instance?.extraPromptUsage) {
      const extra = instance.extraPromptUsage(result)
      if (extra) Object.assign(usage, extra)
    }
    if (options.chunkUsage && !Object.keys(standard).length && turn.chunkUsage) Object.assign(usage, turn.chunkUsage)
    if (turn.costTotalUsd !== undefined) {
      if (session.costTotal !== undefined || !session.reopened) {
        const before = session.costTotal ?? 0
        usage.costUsd = turn.costTotalUsd >= before ? turn.costTotalUsd - before : turn.costTotalUsd
      }
      session.costTotal = turn.costTotalUsd
    }
    if (turn.context) {
      usage.contextUsed = turn.context.used
      usage.contextSize = turn.context.size
    }
    return Object.keys(usage).length ? usage : undefined
  }

  function modelsFrom(config: Json[]): AgentModel[] {
    const modelOption = config.find((entry) => entry.category === "model")
    const optionValues = modelOption ? selectValues(modelOption) : []
    const effortOption = config.find((entry) => entry.category === "thought_level")
    const shared = effortOption ? selectValues(effortOption).map((entry) => entry.value).filter(Boolean) : []
    const allowMetaFallback = !dialect.modelOptionsAuthoritative && !sawModelConfigOption
    const listed = optionValues.length > 0
      ? optionValues.map((entry) => ({ id: entry.value, label: entry.name || entry.value }))
      : allowMetaFallback
        ? [...modelMeta].map(([id, meta]) => ({ id, label: meta.label }))
        : []
    const optionCurrent = typeof modelOption?.currentValue === "string" ? modelOption.currentValue : ""
    // Do not synthesize a 1-item BYOK list from an older defaultModelId when this config lacks a model option.
    if (!listed.length && !optionCurrent) return []
    const current = defaultModelId || optionCurrent
    const byok = current && !listed.some((entry) => entry.id === current) ? [{ id: current, label: current, isDefault: true }] : []
    const inPlace = Boolean(dialect.keepDefaultModelInPlace)
    const leads =
      current && !byok.length && !inPlace ? listed.filter((entry) => entry.id === current).map((entry) => ({ ...entry, isDefault: true })) : []
    const base =
      inPlace && !byok.length && current ? listed.map((entry) => (entry.id === current ? { ...entry, isDefault: true } : entry)) : listed
    const all = [...byok, ...leads, ...base] as { id: string; label: string; isDefault?: boolean }[]
    const unique = all.filter((entry, index) => all.findIndex((other) => other.id === entry.id) === index)
    return unique.map(({ id, label: name, isDefault }) => {
      const meta = modelMeta.get(id)
      const currentEffort =
        modelOption?.currentValue === id && typeof effortOption?.currentValue === "string" ? effortOption.currentValue : undefined
      const refused = effortRefused.has(id)
      const defaultEffort = refused ? undefined : (meta?.defaultEffort ?? currentEffort)
      const model: AgentModel = {
        id,
        label: name,
        ...(isDefault ? { isDefault } : {}),
        efforts: refused ? [] : (meta?.efforts ?? shared),
        ...(defaultEffort ? { defaultEffort } : {}),
        ...(meta?.contextWindows ? { contextWindows: meta.contextWindows } : {}),
        ...(meta?.multiplier !== undefined ? { multiplier: meta.multiplier } : {}),
        ...(meta?.priceTier ? { priceTier: meta.priceTier } : {}),
      }
      const enriched = dialect.enrichModel ? dialect.enrichModel(model, unique, modelMeta) : model
      if (enriched.efforts.length === 0 && enriched.defaultEffort !== undefined) {
        const { defaultEffort: _drop, ...rest } = enriched
        return rest
      }
      return enriched
    })
  }

  function awaitTrailingUsage(turn: Turn, ms: number): Promise<void> {
    const signal = turn.ctx.signal
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        signal.removeEventListener("abort", finish)
        turn.usageWaiter = undefined
        resolve()
      }
      const timer = setTimeout(finish, ms)
      turn.usageWaiter = finish
      signal.addEventListener("abort", finish, { once: true })
    })
  }

  async function replyTurn(userText: string, ctx: AdapterContext): Promise<void> {
    ctx.emit({ type: "status", status: "running" })
    const ready = ctx.signal.aborted ? undefined : await unlessAborted(prepare(ctx), ctx.signal)
    if (!ready || ctx.signal.aborted) {
      if (ready) {
        ready.releasePreparing()
        settleIdleSession(ready.conn, ready.session)
      }
      ctx.emit({ type: "text", id: crypto.randomUUID(), text: "Cancelled.", notice: true })
      ctx.emit({ type: "status", status: "idle" })
      return
    }
    const { conn, session, releasePreparing } = ready
    ctx = trackTurnProgress(conn, ctx)
    let turn!: Turn
    let turnSet = false
    try {
      wake(session)
      if (instance?.beforeTurn) await unlessAborted(instance.beforeTurn(conn, session, ctx).then(() => ({ ok: true })), ctx.signal)
      if (ctx.signal.aborted) {
        ctx.emit({ type: "text", id: crypto.randomUUID(), text: "Cancelled.", notice: true })
        ctx.emit({ type: "status", status: "idle" })
        return
      }
      const asked = async <T>(answer: Promise<T>) => {
        turn.asking += 1
        return answer.finally(() => {
          turn.asking -= 1
        })
      }
      turn = {
        ctx: {
          ...ctx,
          emit: (event) => {
            if (event.type === "tool") return ctx.emit(normalizeToolEvent(event))
            if (event.type === "plan") return ctx.emit({ ...event, entries: normalizePlanEntries(event.entries) })
            return ctx.emit(event)
          },
          askPermission: (request, signal) => asked(ctx.askPermission(request, signal)),
          askQuestion: (request, signal) => asked(ctx.askQuestion(request, signal)),
        },
        asking: 0,
        wrote: false,
        tools: new Map(),
        rejected: new Set(),
        withdraw: new AbortController(),
        background: new BackgroundTracker(ctx.emit, () => turn.paused),
        paused: false,
        followupSettled: false,
        childCalls: new Set(),
        hiddenCalls: new Set(),
      }
      session.owner = ctx.executionIdentity ? { ...ctx.executionIdentity, nativeSessionId: session.id } : undefined
      session.turn = turn
      session.nextTurn?.attach(turn)
      turnSet = true
    } finally {
      releasePreparing()
      if (!turnSet) settleIdleSession(conn, session)
    }
    const cancel = () => conn.rpc.notify("session/cancel", { sessionId: session.id })
    let result: Json | undefined
    let prompt: Promise<Json> | undefined
    let answered = false
    try {
      ctx.signal.addEventListener("abort", cancel, { once: true })
      const reportedImages = acpAcceptsImages(conn.init)
      const acceptsImages = dialect.modelAcceptsImages ? dialect.modelAcceptsImages(currentModel(session) ?? ctx.model ?? "", reportedImages) : reportedImages
      const text = ctx.forkFrom && !ctx.nativeId && !session.forked ? withCarryOver(userText, ctx.carryOver) : userText
      const blocks = ctx.continuation ? [] : await acpPrompt(text, ctx.images ?? [], acceptsImages)
      if (!ctx.continuation) {
        session.quiet = false
        instance?.onPromptStart?.(session)
        foldWake(session, conn.sessions)
      }
      // Emit once at turn start so health.transport reflects a live channel without clobbering later "writing" stage.
      ctx.emit({ type: "lifecycle", phase: "working", transport: "open", pendingFinalization: false })
      prompt = ctx.continuation
        ? replayWake(session, turn, conn)
        : Promise.resolve().then(() => {
            ctx.assertLaunchCurrent?.()
            return call<Json>(conn.rpc, "session/prompt", { sessionId: session.id, prompt: blocks }, 0)
          })
      const settle = () => {
        answered = true
      }
      prompt.then(settle, settle)
      const yielded = new Promise<undefined>((resolve) => {
        turn.yieldPrompt = () => {
          settle()
          resolve(undefined)
        }
      })
      try {
        result = await Promise.race([untilCancelled(prompt, ctx.signal, cancelGraceMs), yielded])
      } catch (error) {
        await instance?.onPromptError?.(conn, session, turn, error)
        throw error
      }
      await instance?.afterPromptReturn?.(conn, session, turn, result, cancelGraceMs)
      if (options.trailingUsageMs && !ctx.continuation && !ctx.signal.aborted && !turn.closed && !turn.usageHeard) {
        await awaitTrailingUsage(turn, options.trailingUsageMs)
      }
      if (turn.closed && !ctx.signal.aborted) throw turn.closed
    } catch (error) {
      if (turn.closed && !ctx.signal.aborted) {
        ctx.emit({ type: "lifecycle", phase: "working", transport: "closed", pendingFinalization: false, detail: errorMessage(error) })
      }
      throw error
    } finally {
      ctx.signal.removeEventListener("abort", cancel)
      clearTimeout(turn.quietTimer)
      instance?.cleanupTurn?.(turn)
      session.pastTasks ??= new Set()
      for (const id of turn.background.ids()) session.pastTasks.add(id)
      session.turn = undefined
      turn.withdraw.abort()
      endTurn(turn, dialect)
      if (!answered && prompt) abandon(conn, session, prompt)
      touchConnection(conn)
      conn.turnEndedAt = Date.now()
      if (closesOnCancel && ctx.signal.aborted) {
        await conn.rpc.close()
      } else if (turn.closeSession && canCloseSession(conn)) {
        void closeIdleSession(conn, session.id).then(() => settleIdleSession(conn, session))
      } else {
        settleIdleSession(conn, session)
      }
    }
    const usage = turnUsage(result ? obj(result) : undefined, session, turn)
    if (usage) ctx.emit({ type: "usage", usage })
    if (ctx.signal.aborted && !turn.wrote) ctx.emit({ type: "text", id: crypto.randomUUID(), text: "Cancelled.", notice: true })
    const stopReason = str(result?.stopReason)
    try {
      instance?.validateTurnResult?.(stopReason, turn, label)
    } catch (error) {
      const message = errorMessage(error)
      noteLimit(message)
      if (classifyAgentFailure(spec.id, message)?.code === "auth_required") {
        signedOutAt = Date.now()
        authFailure = { reason: message.trim(), at: signedOutAt }
      }
      throw error
    }
    if (STOP_FAILURES[stopReason] && !ctx.signal.aborted) {
      const reason = str(obj(result?.error).message)
      const message = `${label} ${STOP_FAILURES[stopReason]}${reason ? `: ${reason}` : ""} (stopReason ${stopReason})`
      noteLimit(message)
      throw new Error(message)
    }
    ctx.emit({ type: "replyDisposition", value: turn.wrote ? "unknown" : "absent", nativeMessageIds: [] })
    ctx.emit({ type: "status", status: "idle" })
    ctx.emit({
      type: "lifecycle",
      phase: "terminal",
      terminalStatus: ctx.signal.aborted ? "interrupted" : "completed",
      pendingFinalization: false,
      ...(turn.inferred && !ctx.signal.aborted ? { inferred: turn.inferred } : {}),
    })
  }

  return {
    setTrailingContextSink(sink) {
      trailingContext = sink
    },
    setLateEventSink(sink) {
      lateSink = sink
    },
    setContinuationSink(sink) {
      continuationSink = sink
    },
    setLateTaskLookup(lookup) {
      lateTask = lookup
    },
    yieldHeldTurn(sessionId) {
      for (const conn of [...[...pools.values()].map((pool) => pool.connection), ...drainingConnections]) {
        for (const session of conn?.sessions.values() ?? []) {
          const { turn } = session
          if (turn?.ctx.sessionId !== sessionId || !turn.paused || !turn.yieldHold) continue
          awaitNextTurn(session)
          turn.yieldHold()
          return true
        }
      }
      return false
    },
    cancelContinuation(sessionId) {
      const clear = (conn: Connection | undefined) => {
        for (const live of conn?.sessions.values() ?? []) {
          if (live.owner?.sessionId !== sessionId) continue
          live.nextTurn?.attach(undefined)
          live.wake = []
          live.wakeOffered = false
          live.quiet = true
        }
      }
      for (const pool of pools.values()) clear(pool.connection)
      for (const conn of drainingConnections) clear(conn)
    },
    spec,
    // listModels marks the model session/new opened with (defaultModelId) and its effort: the live agent's default.
    catalogDefaultSource: "agent",
    tracksGenerationSubmission: true,
    forks: true,
    setCommandsSink(sink) {
      commandsSink = sink
    },
    async listCommands(cwd, nativeId, ctx) {
      const lexCwd = resolve(cwd)
      const realCwd = await realpath(cwd).catch(() => lexCwd)
      const local = await instance?.listLocalCommands?.(realCwd)
      if (nativeId) {
        const name = poolName(ctx?.permissionMode, cwd, ctx?.sessionId)
        const sessions = pools.get(name)?.connection?.sessions
        const live = sessions?.has(nativeId) ? commandsByConnection.get(sessions)?.get(nativeId) : undefined
        if (live) {
          if (!local?.length) return live
          const localByName = new Map(local.map((cmd) => [cmd.name, cmd]))
          return live.map((cmd) => {
            const meta = localByName.get(cmd.name)
            if (!meta) return cmd
            return {
              ...cmd,
              kind: meta.kind,
              source: cmd.source !== "agent" ? cmd.source : meta.source,
              ...(cmd.description || !meta.description ? {} : { description: meta.description }),
            }
          })
        }
        const cached = commandsByCwd.get(realCwd) ?? commandsByCwd.get(lexCwd)
        if (local?.length) return cached?.length ? mergeAgentCommands(local, cached, { dropSecondaryProject: false }) : local
        return cached
      }
      let fromLive: AgentCommand[] | undefined
      for (const pool of pools.values()) {
        const conn = pool.connection
        if (!conn || conn.rpc.closed) continue
        const map = commandsByConnection.get(conn.sessions)
        if (!map) continue
        for (const live of conn.sessions.values()) {
          if (!live.cwd) continue
          const liveLex = resolve(live.cwd)
          if (live.cwd === cwd || liveLex === lexCwd || liveLex === realCwd) {
            const found = map.get(live.id)
            if (found) {
              fromLive = found
              break
            }
          }
        }
        if (fromLive) break
      }
      const fromLiveOrCwd = fromLive ?? commandsByCwd.get(realCwd) ?? commandsByCwd.get(lexCwd)
      if (local?.length) {
        return fromLiveOrCwd?.length ? mergeAgentCommands(local, fromLiveOrCwd, { dropSecondaryProject: false }) : local
      }
      return fromLiveOrCwd
    },
    async detect() {
      const found = executable ? await resolveExecutableAsync([executable]) : undefined
      resolvedExecutablePath = found
      if (!executable || !found) return unavailable(phoneCopy.commandMissing(executable ?? ""))
      const missing = await missingRequiredAsync()
      if (missing) return unavailable(phoneCopy.commandMissing(missing))
      await refreshCredentialMtimeAsync(true)
      if (authFailure && credentialsChangedAt() > authFailure.at) authFailure = undefined
      if (authFailure && Date.now() - authFailure.at < authRetryMs) return { available: false, reason: authFailure.reason }
      const lock = await options.permissionLock?.()
      const ok = lock ? { available: true, permissionLock: lock } : { available: true }
      if (!options.expectAgent || options.workspaceProcess) return ok
      try {
        const conn = await connect()
        if (!maybeCloseDraining(conn) && !busy(conn)) scheduleProcessIdle(conn)
        return ok
      } catch (error) {
        if (isAuthError((error as Error).cause) && authFailure) return { available: false, reason: authFailure.reason }
        const copy = copyOf(error)
        return copy ? unavailable(copy) : { available: false, reason: errorMessage(error) }
      }
    },
    listPermissionModes(): PermissionModeInfo[] | undefined {
      const shown = lastModes.filter((mode) => !options.hiddenModes?.includes(acpShortId(mode.id)))
      return shown.length ? withModeNotes(acpModeInfo(shown, askModeIds), options.modeNotes) : undefined
    },
    async listModels() {
      if (resolvedExecutablePath || catalogStamp) resetCatalogIfStale()
      if (!lastConfig.length && !modelMeta.size && !options.workspaceProcess && !options.sessionModelCatalog) {
        const conn = await connect()
        if (!maybeCloseDraining(conn) && !busy(conn)) scheduleProcessIdle(conn)
      }
      return modelsFrom(lastConfig)
    },
    ...(options.sessionModelCatalog ? {
      async prepareModels(ctx: WarmContext) {
        const conn = await connect(poolName(ctx.permissionMode, ctx.cwd, ctx.sessionId), ctx.cwd)
        const session = await openSession(conn, ctx)
        authFailure = undefined
        const models = modelsFrom(session.config)
        if (isDegradedModelSession(session) && !busy(conn)) {
          conn.poisoned = true
          await retireConnection(conn, "process_exited", "degraded model catalog in prepareModels", { force: true })
        } else {
          settleIdleSession(conn, session)
        }
        return { nativeId: session.id, models: models.length ? models : modelsFrom(lastConfig) }
      },
    } : {}),
    ...(dialect.sanitizeSavedCatalog ? { sanitizeSavedCatalog: dialect.sanitizeSavedCatalog } : {}),
    ...(dialect.normalizeModelSelection ? {
      normalizeModelSelection(model: string, effort: string | undefined, catalog?: readonly AgentModel[]) {
        const active = catalog && catalog.length > 0 ? catalog : modelsFrom(lastConfig)
        return dialect.normalizeModelSelection!(model, effort, active)
      },
    } : {}),
    forgetDetect() {
      authFailure = undefined
      clearCatalogState()
      catalogStamp = ""
      commandsByCwd.clear()
      instance?.clearLocalCommandCache?.()
    },
    ...(instance?.limits ? { limits: instance.limits } : {}),
    credentialsChangedAt,
    async setMode(sessionId, mode) {
      const pool = poolOf.get(sessionId)
      if (!pool || (!options.workspaceProcess && !isolateSessionProcess && pool !== poolName(mode))) return false
      const nativeId = sessionOf.get(sessionId)
      if (!nativeId) return false
      const activeConn = pools.get(pool)?.connection
      const activeSession = activeConn && !activeConn.rpc.closed ? activeConn.sessions.get(nativeId) : undefined
      let conn = activeSession?.turn ? activeConn : undefined
      let session = activeSession?.turn ? activeSession : undefined
      if (!conn || !session) {
        for (const draining of drainingConnections) {
          if (draining.poolName !== pool || draining.rpc.closed) continue
          const candidate = draining.sessions.get(nativeId)
          if (candidate?.turn) {
            conn = draining
            session = candidate
            break
          }
        }
      }
      if (!conn || conn.rpc.closed || !session?.turn) return false
      const target = wantedMode(session, mode)
      if (target) {
        await call(conn.rpc, "session/set_mode", { sessionId: session.id, modeId: target })
        session.modeId = target
      }
      await instance?.applyModeExtras?.(conn, session, mode)
      return true
    },
    async probeSteer() {
      if (!instance?.probeSteer) return "unavailable" as const
      return instance.probeSteer()
    },
    warm(ctx) {
      if (closesOnCancel) return
      const name = poolName(ctx.permissionMode, ctx.cwd, ctx.sessionId)
      const { nativeId } = ctx
      // A process without its session saves nothing, and one session must not be open in two.
      if (options.sessionProcess && (!nativeId || [...pools].some(([other, pool]) => other !== name && pool.connection?.sessions.has(nativeId)))) return
      void (async () => {
        if (ctx.nativeId) {
          for (const old of drainingOwnersOf(ctx.nativeId)) {
            const live = old.sessions.get(ctx.nativeId)
            // One that waits for its background work keeps the session until the next message.
            if (old.draining && outlastsRetirement(old, old.draining)) return
            if (!old.closing && live && isSessionIdle(old, ctx.nativeId, live) && canCloseSession(old)) {
              await closeIdleSession(old, ctx.nativeId)
            }
          }
          if (drainingOwnersOf(ctx.nativeId).length > 0) return
        }
        const pool = pools.get(name)
        const open = pool?.connection && !pool.connection.rpc.closed ? pool.connection : undefined
        const canReuseOpen = open && !((open.startedAt < limitedAt || (authRetryMs === 0 && (authFailure !== undefined || open.startedAt <= signedOutAt))) && !busy(open)) && evaluateReuseDecision(open) === "reuse"
        if (!canReuseOpen && !pool?.connecting) {
          if (currentHostPressure() === "emergency") return
          const retiring = [...drainingConnections].filter((conn) => conn.poolName === name)
          if (!canStartReplacement(retiring, currentHostPressure())) return
        }
        const conn = await connect(name, ctx.cwd)
        if (ctx.nativeId) {
          for (const old of drainingOwnersOf(ctx.nativeId)) {
            const live = old.sessions.get(ctx.nativeId)
            // One that waits for its background work keeps the session until the next message.
            if (old.draining && outlastsRetirement(old, old.draining)) return
            if (!old.closing && live && isSessionIdle(old, ctx.nativeId, live) && canCloseSession(old)) {
              await closeIdleSession(old, ctx.nativeId)
            }
          }
          if (drainingOwnersOf(ctx.nativeId).length > 0) return
        }
        const owner = poolOf.get(ctx.sessionId)
        if (ctx.nativeId && !conn.sessions.has(ctx.nativeId) && (!owner || owner === name)) {
          const session = await openSession(conn, { ...ctx, requireNativeSession: true })
          settleIdleSession(conn, session)
        } else if (!maybeCloseDraining(conn) && !busy(conn)) {
          scheduleProcessIdle(conn)
        }
      })().catch((error) => console.warn(`rudderd: ${label} warm failed: ${errorMessage(error)}`))
    },
    async reply(userText, ctx) {
      try {
        await replyTurn(userText, ctx)
      } catch (error) {
        const lost = (error as { lostSession?: { nativeId: string; heard: boolean } }).lostSession
        if (!lost || lost.heard || ctx.signal.aborted || (ctx.requireNativeSession && lost.nativeId !== ctx.nativeId)) throw error
        await replyTurn(userText, { ...ctx, nativeId: lost.nativeId })
      }
    },
    canListExternalWithoutProcess() {
      return Boolean(
        instance?.listExternalWithoutProcess &&
        (!cachedInitCaps ||
          cachedInitCaps.fingerprint !== currentFingerprint() ||
          (cachedInitCaps.caps.loadSession === true && !obj(cachedInitCaps.caps.sessionCapabilities).list)),
      )
    },
    hasLiveProcess() {
      const poolKey: PoolName = dialect.listPoolName ?? "plain"
      const open = pools.get(poolKey)?.connection
      return Boolean(open && !open.rpc.closed && !open.closing && !open.poisoned && !open.draining)
    },
    async listExternal({ since, limit, cwd, signal, background }) {
      if (options.externalHistory === false) throw new HandoffUnsupported("no_session_list", `${label} external history is unverified`)
      const found = executable ? await resolveExecutableAsync([executable]) : undefined
      resolvedExecutablePath = found
      if (!executable || !found || (await missingRequiredAsync())) {
        throw new HandoffUnsupported("not_installed", `${executable || label} is not installed`)
      }
      if (instance?.listExternalWithoutProcess) {
        const cachedMatches = cachedInitCaps && cachedInitCaps.fingerprint === currentFingerprint()
        const cachedLoadOnly = cachedMatches && cachedInitCaps!.caps.loadSession === true && !obj(cachedInitCaps!.caps.sessionCapabilities).list
        if (background || cachedLoadOnly) {
          const custom = await instance.listExternalWithoutProcess({ since, limit, cwd, signal })
          if (custom !== undefined) return custom
        }
      }
      const poolKey: PoolName = dialect.listPoolName ?? "plain"
      return runWithReusedControlRetry(poolKey, undefined, signal, async (conn) => {
        try {
          const caps = obj(conn.init.agentCapabilities)
          if (instance?.listExternalFallback) {
            const custom = await instance.listExternalFallback(conn, caps, { since, limit, cwd, signal })
            if (custom !== undefined) return custom
          }
          if (!obj(caps.sessionCapabilities).list || caps.loadSession !== true) {
            throw new HandoffUnsupported("no_session_list", `${label} cannot list and reload its sessions`)
          }
          const kept: ExternalSession[] = []
          let cursor: string | undefined
          for (let page = 0; page < HANDOFF_PAGES && kept.length < limit; page += 1) {
            const result = obj(
              await call(
                conn.rpc,
                "session/list",
                { ...(cwd && !closesOnCancel ? { cwd } : {}), ...(cursor ? { cursor } : {}) },
                { timeoutMs: listTimeoutMs, signal },
                !background,
              ).catch((error: unknown) => {
                if (isAuthError(error instanceof Error ? error.cause : error)) throw new HandoffUnsupported("login_required", `${label} needs sign-in`)
                throw error
              }),
            )
            let older = false
            const candidates: ExternalSession[] = []
            for (const raw of arr(result.sessions)) {
              const entry = obj(raw)
              const nativeId = str(entry.sessionId)
              const directory = str(entry.cwd)
              const updatedAt = Date.parse(str(entry.updatedAt))
              if (!nativeId || !directory || (cwd && directory !== cwd)) continue
              if (!Number.isFinite(updatedAt) || updatedAt < since) {
                older = true
                continue
              }
              const messageCount = obj(entry._meta).messageCount
              candidates.push({
                nativeId,
                title: str(entry.title).trim(),
                cwd: directory,
                updatedAt,
                ...(typeof messageCount === "number" && messageCount > 0 ? { hasHistory: true } : {}),
              })
            }
            const folders = [...new Set(candidates.map((candidate) => candidate.cwd))]
            const found = new Map(await Promise.all(folders.map(async (folder) => [folder, await existsWithin(folder)] as const)))
            for (const candidate of candidates) {
              if (!found.get(candidate.cwd)) continue
              kept.push(candidate)
              if (kept.length >= limit) break
            }
            cursor = str(result.nextCursor) || undefined
            if (older || !cursor) break
          }
          return kept
        } finally {
          if (!conn.closing && !maybeCloseDraining(conn) && !busy(conn)) scheduleProcessIdle(conn)
        }
      }, { touchIdle: !background, noSpawn: background })
    },
    externalReadInWorkspace: options.workspaceProcess,
    async readExternal(nativeId, cwd) {
      if (options.externalHistory === false) throw new HandoffUnsupported("no_session_list", `${label} external history is unverified`)
      const hasOpenSession = (conn: Connection | undefined) =>
        Boolean(conn && !conn.rpc.closed && (conn.sessions.has(nativeId) || conn.reopening.has(nativeId) || conn.closingSessions.has(nativeId)))
      if (
        captures.has(nativeId) ||
        [...pools.values()].some((pool) => hasOpenSession(pool.connection)) ||
        [...drainingConnections].some((conn) => hasOpenSession(conn))
      ) {
        throw Object.assign(new Error(`${label} session ${nativeId} is open in Rudder`), { code: "in_use" })
      }
      const name = `history:${crypto.randomUUID()}` as const
      const capture: ReplayCapture = { frames: [], bytes: 0 }
      captures.set(nativeId, capture)
      let conn: Connection | undefined
      try {
        conn = await connect(name, cwd)
        const caps = obj(conn.init.agentCapabilities)
        if (caps.loadSession !== true) {
          if (instance?.readExternalFallback) {
            const custom = await instance.readExternalFallback(conn, caps, nativeId, cwd)
            if (custom !== undefined) return custom
          }
          throw new HandoffUnsupported("no_session_list", `${label} cannot reload its sessions`)
        }
        const session = blankSession(nativeId, true)
        conn.sessions.set(nativeId, session)
        const loaded = obj(await call(conn.rpc, "session/load", { sessionId: nativeId, cwd, mcpServers: [] }))
        if (loaded.sessionId !== undefined && loaded.sessionId !== nativeId) {
          throw new Error(`${label} returned a different session while loading history`)
        }
        if (advertisesClose(conn)) {
          await call(conn.rpc, "session/close", { sessionId: nativeId }).catch((error: unknown) =>
            console.warn(`rudderd: ${label} session/close after an import read failed: ${errorMessage(error)}`),
          )
        }
        const config = arr(loaded.configOptions).map(obj)
        const selected = (category: string) => str(config.find((entry) => entry.category === category)?.currentValue) || undefined
        const nativeMode = str(obj(loaded.modes).currentModeId) || selected("mode")
        const permissionMode = nativeMode ? acpRudderMode(nativeMode, askModeIds) : undefined
        const contextWindow = obj(loaded._meta).context_window_selection
        return {
          entries: acpReplayEntries(spec.id, nativeId, capture.frames, dialect),
          settings: {
            model: selected("model") ?? (dialect.modelOptionsAuthoritative ? undefined : (str(obj(loaded.models).currentModelId) || undefined)),
            effort: selected("thought_level"),
            contextWindow: typeof contextWindow === "number" && contextWindow > 0 ? contextWindow : undefined,
            permissionMode: permissionMode === "native" ? undefined : permissionMode,
          },
        }
      } finally {
        captures.delete(nativeId)
        await conn?.rpc.close()
        pools.delete(name)
      }
    },
    runtimePolicy: options.runtimePolicy,
    processes() {
      return [...processes].map((rpc) => {
        const conn = connectionOfRpc.get(rpc)
        const name = conn?.poolName ?? [...pools].find(([, pool]) => pool.connection?.rpc === rpc)?.[0]
        const live = conn?.sessions ?? (name ? pools.get(name)?.connection?.sessions : undefined)
        const sessionIds = [...sessionOf]
          .filter(([sessionId, id]) => poolOf.get(sessionId) === name && live?.has(id) && !conn?.closingSessions.has(id))
          .map(([sessionId]) => sessionId)
        return { agent: spec.id, pid: rpc.pid, sessionIds, shared: true }
      })
    },
    ...(instance?.progressedAt ? {
      async progressedAt(identity: TurnExecutionIdentity) {
        const nativeId = sessionOf.get(identity.sessionId) ?? identity.nativeSessionId
        return nativeId ? instance.progressedAt!(nativeId) : undefined
      },
    } : {}),
    processStats(): ManagedProcessStats[] {
      const result: ManagedProcessStats[] = []
      for (const rpc of processes) {
        const conn = connectionOfRpc.get(rpc)
        if (!conn) continue
        result.push({
          agent: spec.id,
          pid: rpc.pid,
          startedAt: conn.startedAt,
          lastActivityAt: conn.lastActivityAt,
          lastTurnProgress: lastTurnProgress(conn),
          ...(conn.runningVersion ? { runningVersion: conn.runningVersion } : {}),
          busy: busy(conn),
          draining: conn.draining !== undefined,
          poisoned: conn.poisoned === true,
          controlTimeouts: conn.controlTimeouts,
          activeSessions: conn.sessions.size,
          reopenable: conn.sessions.size === 0 || canReopen(conn),
          openWork: keepsProcess(conn),
        })
      }
      return result
    },
    observeProcessMemory(pid, aboveHard, hostPressure) {
      if (hostPressure !== undefined) observedHostPressure = { value: hostPressure, at: Date.now() }
      const rpc = [...processes].find((candidate) => candidate.pid === pid)
      const conn = rpc && connectionOfRpc.get(rpc)
      if (conn) conn.aboveHard = aboveHard
    },
    async recycleProcess(pid, reason, info) {
      const rpc = [...processes].find((item) => item.pid === pid)
      if (!rpc) return "missing"
      const conn = connectionOfRpc.get(rpc)
      if (!conn) {
        await rpc.close().catch(() => {})
        return "closed"
      }
      return retireConnection(conn, reason, info?.detail, { force: info?.force, rssBytes: info?.rssBytes })
    },
    release(sessionId) {
      const id = sessionOf.get(sessionId)
      if (!id) return
      const owner = poolOf.get(sessionId)
      const targets: Array<[PoolName, Connection]> = []
      for (const [name, pool] of pools) {
        if (owner && name !== owner) continue
        if (pool.connection) targets.push([name, pool.connection])
      }
      for (const conn of drainingConnections) {
        if (owner && conn.poolName !== owner) continue
        targets.push([conn.poolName, conn])
      }
      for (const [name, conn] of targets) {
        const live = conn.sessions.get(id)
        if (!live || !isSessionIdle(conn, id, live) || !canReopen(conn)) continue
        if (sessionHasOpenWork(live)) continue
        wake(live)
        if (ownsProcess(name) && conn.sessions.size <= 1 && !hasOpenWork(conn)) {
          void closeRetiredConnection(conn, "idle_retired", "session released")
          continue
        }
        if (canCloseSession(conn)) {
          void closeIdleSession(conn, id)
        }
      }
    },
    forget(sessionId) {
      const id = sessionOf.get(sessionId)
      const owner = poolOf.get(sessionId)
      sessionOf.delete(sessionId)
      poolOf.delete(sessionId)
      if (!id) return
      const targets: Array<[PoolName, Connection]> = []
      for (const [name, pool] of pools) {
        if (owner && name !== owner) continue
        if (pool.connection) targets.push([name, pool.connection])
      }
      for (const conn of drainingConnections) {
        if (owner && conn.poolName !== owner) continue
        targets.push([conn.poolName, conn])
      }
      for (const [name, conn] of targets) {
        const live = conn.sessions.get(id)
        if (!live) continue
        wake(live)
        conn.sessions.delete(id)
        void disposeSessionUpstream(live)
        if (conn.draining && !busy(conn)) {
          maybeCloseDraining(conn)
          continue
        }
        if (ownsProcess(name) && conn.sessions.size === 0 && !conn.rpc.closed) {
          conn.rpc.close().catch((error: unknown) => console.warn(`rudderd: ${label} idle process did not close:`, error))
          continue
        }
        if (!live.turn && !live.inflight && !conn.rpc.closed && !conn.closing && advertisesClose(conn)) {
          call(conn.rpc, "session/close", { sessionId: id }).catch((error: unknown) =>
            console.warn(`rudderd: ${label} forget session/close failed: ${errorMessage(error)}`),
          )
        }
      }
    },
    async dispose() {
      disposing = true
      disposalEpoch++
      commandsByCwd.clear()
      instance?.clearLocalCommandCache?.()
      clearTimeout(idleCapTimer)
      for (const timer of idleTimers.values()) clearTimeout(timer)
      idleTimers.clear()
      for (const timer of drainRechecks.values()) clearTimeout(timer)
      drainRechecks.clear()
      const upstreamDisposals: Promise<void>[] = []
      for (const pool of pools.values()) {
        clearTimeout(pool.connection?.idleTimer)
        for (const live of pool.connection?.sessions.values() ?? []) upstreamDisposals.push(disposeSessionUpstream(live))
        pool.connection = undefined
      }
      for (const conn of drainingConnections) {
        clearTimeout(conn.idleTimer)
        for (const live of conn.sessions.values()) upstreamDisposals.push(disposeSessionUpstream(live))
      }
      drainingConnections.clear()
      try {
        await Promise.all([...[...processes].map((rpc) => rpc.close()), ...upstreamDisposals])
      } finally {
        disposing = false
      }
    },
  }
}
