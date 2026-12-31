// opencode 1.x on its native protocol: one `opencode serve` per working directory (opencode-server.ts), shared by every
// Rudder session in that directory; a turn is `prompt_async` and ends on the session going idle. The SSE stream is
// routed by `sessionID` to the session's active turn. Contract: t3code provider-opencode adapter, recordings in
// fixtures/opencode/recorded (opencode 1.19.6).
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { classifyPathSource, COMMAND_LIMITS, commandNamesIn, projectDirs } from "../commands"
import { copyOf } from "../phone-copy"
import { AgentError, classifyAgentFailure } from "./agent-error"
import { opencodePromptParts } from "./images"
import { arr, errorMessage, num, obj, str, type Json } from "./json"
import type { RpcTimeoutError } from "./jsonrpc"
import { OPENCODE_MODES } from "./modes"
import { opencodeAnswers, opencodePlan, opencodeQuestions } from "./opencode-events"
import { OpencodeServer, REQUEST_TIMEOUT_MS, type OpencodeEvent } from "./opencode-server"
import {
  canStartReplacement,
  evaluateProcessReuse,
  mustKeepServing,
  reclaimableProcess,
  freshHostMemoryPressure,
  type HostMemoryPressure,
  lastTurnProgress,
  type ProcessLifecycleLog,
  REPLACEMENT_CAPACITY_TIMEOUT_MESSAGE,
  resolveRuntimePolicy,
  shouldRetryControlTimeout,
  trackTurnProgress,
  waitForProcessRelease,
} from "./process-supervisor"
import { redactSecrets } from "./redact"
import {
  BackgroundListSkipped,
  HandoffUnsupported,
  ToolOutputThrottle,
  unavailable,
  unlessAborted,
  type AdapterContext,
  type AgentAdapter,
  type AgentCommand,
  type AgentEvent,
  type AgentModel,
  type AgentSpec,
  type Availability,
  type HistoryEntry,
  type ManagedProcessStats,
  type PermissionOption,
  type ProcessRecycleReason,
  type ProcessRuntimePolicy,
  type RudderPermissionMode,
  type ToolKind,
  type ToolStatus,
} from "./types"
import { binaryFingerprintCached, resolvedBinaryCached } from "./version"

type Options = {
  spec: AgentSpec
  command: string[]
  // Tests shorten how long an idle that /session/status cannot confirm is waited on (STATUS_GIVE_UP_MS).
  statusGiveUpMs?: number
  requestTimeoutMs?: number
  listTimeoutMs?: number
  watchedBinaryFiles?: () => readonly string[]
  diskVersion?: () => string | undefined
  runtimePolicy?: Partial<ProcessRuntimePolicy>
  lifecycleLog?: ProcessLifecycleLog
}
type Rule = { permission: string; pattern: string; action: "allow" | "ask" | "deny" }
type ToolEvent = Extract<AgentEvent, { type: "tool" }>

const IDLE_MS = 15 * 60_000
const CONNECT_MS = 10_000
// After our abort, how long to wait for opencode's own idle before ending the turn anyway.
const STOP_MS = 5_000
// An idle we cannot trust yet: how often to ask /session/status, and for how long an idle session whose prompts were
// never answered is waited for before the turn ends anyway.
const STATUS_POLL_MS = 250
const STATUS_GIVE_UP_MS = 10_000
const KNOWN_COMMANDS_TTL_MS = 30_000
const COMMAND_HTTP_GRACE_MS = 300

function isGenerationEndpoint(method: string): boolean {
  return method.includes("/prompt_async") || /\/session\/[^/]+\/command$/.test(method)
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const clock = { ms: 0, counter: 0 }

/** opencode's ascending message id: `msg_` + 12 hex of (epoch ms * 0x1000 + counter) + 28 random base62. */
export function opencodeMessageId(): string {
  const now = Date.now()
  clock.counter = clock.ms === now ? clock.counter + 1 : 1
  clock.ms = now
  const time = BigInt.asUintN(48, BigInt(now) * 0x1000n + BigInt(clock.counter)).toString(16).padStart(12, "0")
  const random = Array.from(crypto.getRandomValues(new Uint8Array(28)), (byte) => BASE62[byte % 62]).join("")
  return `msg_${time}${random}`
}

// Tools that change things or reach out; the rest follows opencode's own agent rules and the user's opencode.json.
const RESTRICTED = ["edit", "bash", "webfetch", "websearch", "codesearch", "external_directory", "doom_loop"]

/**
 * The session permission ruleset for a Rudder mode (later rules win). Controller ruling P3-R7: no allow-all prefix
 * outside bypassPermissions, so the agent's own rules (plan's edit deny) and opencode.json (`*.env` reads) still apply;
 * plan ends with an edit deny so it can never edit.
 */
export function opencodeRules(mode: RudderPermissionMode): Rule[] {
  if (mode === "bypassPermissions") return [{ permission: "*", pattern: "*", action: "allow" }]
  const rules: Rule[] = RESTRICTED.filter((permission) => !(permission === "edit" && mode === "acceptEdits"))
    .map((permission) => ({ permission, pattern: "*", action: "ask" }))
  if (mode === "plan") rules.push({ permission: "edit", pattern: "*", action: "deny" })
  return rules
}

function agentFor(mode: RudderPermissionMode): string {
  return OPENCODE_MODES.find((m) => m.id === mode)?.native ?? "build"
}

const OPTIONS: PermissionOption[] = [
  { id: "once", label: "Allow once", kind: "allow_once" },
  { id: "always", label: "Always allow", kind: "allow_always" },
  { id: "reject", label: "Reject", kind: "reject_once" },
]

const TOOL_STATUS: Record<string, ToolStatus> = { pending: "pending", running: "running", completed: "completed", error: "failed" }

function toolKind(tool: string): ToolKind {
  if (/write|edit|patch/i.test(tool)) return "edit"
  if (/bash|shell/i.test(tool)) return "execute"
  if (/read|list/i.test(tool)) return "read"
  if (/grep|glob|search/i.test(tool)) return "search"
  if (/fetch/i.test(tool)) return "fetch"
  return "other"
}

function toolDetail(input: Json): string {
  const named = str(input.command) || str(input.filePath) || str(input.pattern) || str(input.url) || str(input.description)
  if (named) return named
  return Object.keys(input).length ? JSON.stringify(input) : ""
}

function failure(message: string): Error {
  const safe = redactSecrets(message)
  const info = classifyAgentFailure("opencode", safe)
  return info ? new AgentError(safe, info) : new Error(safe)
}

/** A `session.error` / assistant `error` payload: APIError 429 is a usage limit. */
function errorFrom(error: Json): Error {
  const data = obj(error.data)
  const message = `opencode: ${str(data.message) || str(error.name) || "the session failed"}`
  if (error.name === "APIError" && data.statusCode === 429) return new AgentError(redactSecrets(message), { code: "usage_limit" })
  return failure(message)
}

function splitModel(model: string | undefined): { providerID: string; modelID: string } | undefined {
  const at = model?.indexOf("/") ?? -1
  if (!model || at <= 0 || at === model.length - 1) return undefined
  return { providerID: model.slice(0, at), modelID: model.slice(at + 1) }
}

type Step = { observedAt: number; messageId: string; tokens: Json; cost: number }

type PromptOptions = { model?: { providerID: string; modelID: string }; agent: string; variant?: string }

// One prompt and everything until opencode goes idle. A steer is another prompt in the same turn (its id joins
// `messageIds`). Admission: `accepted` (prompt_async answered) and `admitted` (our own user message was seen; a busy
// may be a previous turn's late steer). Only assistant messages answering one of `messageIds` are this turn's output.
type Turn = {
  ctx: AdapterContext
  session: OcSession
  prompt: PromptOptions
  messageIds: Set<string>
  // Steers sent whose user message has not been seen yet: an idle now may come before opencode took them.
  steering: Set<string>
  // Our user message ids that an assistant message answers.
  answered: Set<string>
  accepted: boolean
  admitted: boolean
  // An idle arrived before admission: once accepted, /session/status decides.
  idleEarly: boolean
  // A session.error before admission: ours only if our prompt never lands (reconcile gives up still unadmitted).
  earlyError?: Error
  reconciling: boolean
  planId?: string
  parts: Map<string, { type: string; text: string; done: boolean }>
  tools: Map<string, ToolEvent>
  toolThrottle: ToolOutputThrottle
  messages: Map<string, Json>
  contextStep?: Step
  steps: Map<string, Step>
  // Open permission and question cards by request id; aborting one withdraws its card.
  requests: Map<string, AbortController>
  replied: Set<string>
  declined: Set<string>
  interrupted: boolean
  error?: Error
  ended: boolean
  done: Promise<void>
  finish: () => void
  commandPending?: boolean
  commandAbort?: AbortController
}

type OcSession = { sessionId: string; nativeId: string; cwd: string; mode: RudderPermissionMode; pool?: Pool; turn?: Turn }

class Pool {
  readonly sessions = new Map<string, OcSession>()
  readonly parents = new Map<string, string>()
  // Subagent sessions of our sessions and the rules opencode gave them of their own (the general agent's task deny).
  readonly children = new Map<string, Rule[]>()
  readonly startedAt = Date.now()
  lastActivityAt = Date.now()
  aboveHard?: boolean
  fingerprint = ""
  launchDiskVersion?: string
  runningVersion?: string
  draining?: ProcessRecycleReason
  poisoned = false
  controlTimeouts = 0
  reused = false
  closing?: Promise<void>
  timer?: ReturnType<typeof setTimeout>
  failure?: Error
  closed = false
  knownCommands?: { at: number; names: Set<string> }
  private catalog?: Promise<Json>
  private connected!: () => void
  private readonly ready = new Promise<void>((resolve) => {
    this.connected = resolve
  })

  constructor(
    readonly server: OpencodeServer,
    readonly cwd: string,
    private readonly onEvent: (pool: Pool, event: OpencodeEvent) => void,
    private readonly onEnd: (pool: Pool, error: Error) => void,
  ) {
    this.runningVersion = server.version || undefined
  }

  static async open(
    command: string[],
    cwd: string,
    onEvent: Pool["onEvent"],
    onEnd: Pool["onEnd"],
    options: { requestTimeoutMs?: number; fingerprint?: string; launchDiskVersion?: string; runningVersion?: string; onTimeout?: (pool: Pool, error: RpcTimeoutError) => void } = {},
  ): Promise<Pool> {
    const server = await OpencodeServer.start({ cwd, env: {}, command, requestTimeoutMs: options.requestTimeoutMs })
    const pool = new Pool(server, cwd, onEvent, onEnd)
    pool.fingerprint = options.fingerprint ?? ""
    pool.launchDiskVersion = options.launchDiskVersion
    if (!pool.runningVersion) pool.runningVersion = options.runningVersion
    if (options.onTimeout) server.onTimeout = (err) => options.onTimeout!(pool, err)
    void pool.pump()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`opencode did not open its event stream within ${CONNECT_MS / 1000} s`)), CONNECT_MS)
    })
    try {
      await Promise.race([pool.ready, timeout])
    } catch (error) {
      await pool.close()
      throw error
    } finally {
      clearTimeout(timer)
    }
    return pool
  }

  private async pump() {
    let error: Error
    try {
      for await (const event of this.server.events()) {
        if (event.type === "server.connected") this.connected()
        else this.onEvent(this, event)
      }
      error = new Error("opencode closed its event stream")
    } catch (caught) {
      error = new Error(`opencode event stream failed: ${errorMessage(caught)}`)
    }
    if (this.closed) return
    this.failure = error
    this.onEnd(this, error)
  }

  /** The session (root of `nativeId`'s subagent tree) that owns events of `nativeId`. */
  owner(nativeId: string): OcSession | undefined {
    let id = nativeId
    for (let hops = 0; hops < 32; hops++) {
      for (const session of this.sessions.values()) if (session.nativeId === id) return session
      const parent = this.parents.get(id)
      if (!parent) return undefined
      id = parent
    }
    return undefined
  }

  busy(): boolean {
    return Array.from(this.sessions.values()).some((s) => s.turn)
  }

  async contextSize(providerID: string, modelID: string): Promise<number | undefined> {
    let catalog: Json
    try {
      this.catalog ??= this.server.request<Json>("GET", "/provider").catch((error) => {
        this.catalog = undefined
        throw error
      })
      catalog = await this.catalog
    } catch {
      return undefined
    }
    const provider = arr(catalog.all).map(obj).find((p) => p.id === providerID)
    const limit = obj(obj(obj(provider?.models)[modelID]).limit)
    const size = num(limit.input) ?? num(limit.context)
    return size && size > 0 ? size : undefined
  }

  clearCatalog(): void {
    this.catalog = undefined
    this.knownCommands = undefined
  }

  close(): Promise<void> {
    this.closed = true
    this.knownCommands = undefined
    clearTimeout(this.timer)
    // pump() stops reporting once closed: end the turns still running here as a closed transport.
    for (const session of this.sessions.values()) {
      if (!session.turn || session.turn.ended) continue
      this.failure ??= new Error("opencode server was closed")
      session.turn.error ??= this.failure
      session.turn.finish()
    }
    return this.server.close()
  }
}

function modelsFrom(reply: Json): AgentModel[] {
  const connected = new Set(arr(reply.connected).map(str))
  return arr(reply.all).map(obj).filter((p) => connected.has(str(p.id))).flatMap((provider) =>
    Object.values(obj(provider.models)).map(obj).flatMap((model) => {
      const id = str(model.id)
      if (!id || model.status === "deprecated") return []
      const limit = obj(model.limit)
      const window = num(limit.input) ?? num(limit.context)
      return [{
        id: `${str(provider.id)}/${id}`,
        label: str(model.name) || id,
        vendor: str(provider.name) || undefined,
        efforts: Object.keys(obj(model.variants)),
        ...(window ? { contextWindows: [window] } : {}),
      }]
    }),
  )
}

function historyEntries(messages: unknown[]): HistoryEntry[] {
  const entries: HistoryEntry[] = []
  for (const message of messages.map(obj)) {
    const info = obj(message.info)
    const at = num(obj(info.time).created)
    const parts = arr(message.parts).map(obj)
    if (info.role === "user") {
      const text = parts.filter((p) => p.type === "text" && !p.synthetic && !p.ignored).map((p) => str(p.text)).join("\n")
      if (text) entries.push({ type: "user", id: `opencode:${str(info.id)}`, text, at })
      continue
    }
    for (const part of parts) {
      const id = `opencode:${str(part.id)}`
      const text = str(part.text)
      if (part.type === "text" && text && !part.synthetic && !part.ignored) entries.push({ type: "text", id, text, at })
      else if (part.type === "reasoning" && text) entries.push({ type: "reasoning", id, text, done: true, at })
      else if (part.type === "tool") {
        const state = obj(part.state)
        const tool = str(part.tool)
        const status = state.status === "completed" ? "completed" : state.status === "error" ? "failed" : "cancelled"
        const output = state.status === "error" ? str(state.error) : str(state.output)
        entries.push({ type: "tool", id, tool, title: str(state.title) || tool, kind: toolKind(tool), status,
          detail: toolDetail(obj(state.input)), ...(output ? { output } : {}), at })
      }
    }
  }
  return entries
}

/** A subagent session's ruleset: its root session's current rules, then the child's own rules not already in them. */
export function opencodeChildRules(mode: RudderPermissionMode, own: Rule[]): Rule[] {
  const parent = opencodeRules(mode)
  const same = (a: Rule, b: Rule) => a.permission === b.permission && a.pattern === b.pattern && a.action === b.action
  return [...parent, ...own.filter((rule) => !parent.some((p) => same(p, rule)))]
}

function rulesOf(value: unknown): Rule[] {
  return arr(value).map(obj).flatMap((rule) => {
    const action = rule.action
    if (action !== "allow" && action !== "ask" && action !== "deny") return []
    return [{ permission: str(rule.permission), pattern: str(rule.pattern), action }]
  })
}

export function createOpencodeAdapter(options: Options): AgentAdapter {
  const { spec, command, statusGiveUpMs = STATUS_GIVE_UP_MS } = options
  const executable = command[0] ?? "opencode"
  const policy = resolveRuntimePolicy(options.runtimePolicy)
  const lifecycleLog = options.lifecycleLog
  let observedHostPressure: { value: HostMemoryPressure; at: number } | undefined
  const currentHostPressure = () => freshHostMemoryPressure(observedHostPressure)
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
  const listTimeoutMs = options.listTimeoutMs ?? requestTimeoutMs
  const idleMs = options.runtimePolicy?.processIdleMs !== undefined ? policy.processIdleMs : IDLE_MS
  const pools = new Map<string, Promise<Pool>>()
  const livePools = new Set<Pool>()
  const drainingPools = new Set<Pool>()
  const sessions = new Map<string, OcSession>()
  const active = new Map<string, { signal: AbortSignal; done: Promise<object> }>()
  let disposing = false

  function currentFingerprint(): string {
    const resolved = resolvedBinaryCached(executable) ?? executable
    return resolved ? binaryFingerprintCached(resolved, options.watchedBinaryFiles?.()) : ""
  }

  function recordLifecycle(
    pool: Pool,
    reason: ProcessRecycleReason,
    action: "closed" | "draining" | "poisoned",
    detail?: string,
    rssBytes?: number,
  ) {
    lifecycleLog?.record({
      at: Date.now(),
      agent: spec.id,
      pid: pool.server.pid,
      reason,
      action,
      ...(pool.runningVersion ? { runningVersion: pool.runningVersion } : {}),
      ...(options.diskVersion ? { diskVersion: options.diskVersion() } : {}),
      binaryChanged: pool.fingerprint !== "" && pool.fingerprint !== currentFingerprint(),
      ...(rssBytes !== undefined ? { rssBytes } : {}),
      uptimeSec: Math.max(0, Math.round((Date.now() - pool.startedAt) / 1000)),
      controlTimeouts: pool.controlTimeouts,
      activeSessions: pool.sessions.size,
      ...(detail ? { detail } : {}),
    })
  }

  const closePool = async (pool: Pool) => {
    // Closing first (synchronously) ends the pool's live turns before anything detaches them.
    clearTimeout(pool.timer)
    livePools.delete(pool)
    drainingPools.add(pool)
    if (!pool.closing) pool.closing = pool.close()
    const closing = pool.closing
    if (pools.get(pool.cwd) && (await pools.get(pool.cwd)?.catch(() => undefined)) === pool) pools.delete(pool.cwd)
    try { await closing } finally { drainingPools.delete(pool) }
  }

  const closeRetiredPool = (
    pool: Pool,
    reason: ProcessRecycleReason,
    detail?: string,
    opts?: { rssBytes?: number; logClose?: boolean },
  ): Promise<void> => {
    clearTimeout(pool.timer)
    livePools.delete(pool)
    if (pool.closing) return pool.closing
    drainingPools.add(pool)
    if (opts?.logClose !== false) recordLifecycle(pool, reason, "closed", detail, opts?.rssBytes)
    pool.closing = closePool(pool).catch((error: unknown) => console.warn(`rudderd: opencode ${reason} process did not close:`, error))
    return pool.closing
  }

  const retirePool = async (
    pool: Pool,
    reason: ProcessRecycleReason,
    detail?: string,
    opts?: { force?: boolean; rssBytes?: number },
  ): Promise<"closed" | "draining" | "missing"> => {
    if (pool.closed && !pool.closing) return "missing"
    clearTimeout(pool.timer)
    livePools.delete(pool)
    if (pools.get(pool.cwd)) {
      const current = await pools.get(pool.cwd)?.catch(() => undefined)
      if (current === pool) pools.delete(pool.cwd)
    }
    if (reason === "control_timeout") pool.poisoned = true
    if (pool.busy() && !opts?.force) {
      if (!pool.draining) {
        pool.draining = reason
        drainingPools.add(pool)
        recordLifecycle(pool, reason, "draining", detail, opts?.rssBytes)
      }
      return "draining"
    }
    await closeRetiredPool(pool, reason, detail, { rssBytes: opts?.rssBytes })
    return "closed"
  }

  const reclaim = (pool: Pool): Pool => {
    console.warn(`rudderd: opencode pid=${pool.server.pid} back in service: no replacement may start (${pool.draining})`)
    pool.draining = undefined
    drainingPools.delete(pool)
    livePools.add(pool)
    pools.set(pool.cwd, Promise.resolve(pool))
    pool.reused = true
    pool.lastActivityAt = Date.now()
    return pool
  }

  const maybeCloseDrainingPool = (pool: Pool): boolean => {
    if (!pool.draining || pool.busy() || pool.closing) return false
    void closeRetiredPool(pool, pool.draining, "drained opencode server became idle")
    return true
  }

  const poisonPool = (pool: Pool, error: RpcTimeoutError) => {
    if (error.callerAborted || isGenerationEndpoint(error.method)) return
    pool.controlTimeouts += 1
    pool.poisoned = true
    recordLifecycle(pool, "control_timeout", "poisoned", `${error.method}: ${errorMessage(error)}`)
    clearTimeout(pool.timer)
    livePools.delete(pool)
    void pools.get(pool.cwd)?.then((resolved) => {
      if (resolved === pool) pools.delete(pool.cwd)
    }, () => {})
    if (pool.busy()) {
      if (!pool.draining) {
        pool.draining = "control_timeout"
        drainingPools.add(pool)
        recordLifecycle(pool, "control_timeout", "draining", `${error.method} timed out while busy`)
      }
      return
    }
    void closeRetiredPool(pool, "control_timeout", `${error.method} timed out`, { logClose: false })
  }

  const evaluatePoolReuse = (pool: Pool) =>
    evaluateProcessReuse(
      {
        startedAt: pool.startedAt,
        binaryFingerprint: pool.fingerprint,
        launchDiskVersion: pool.launchDiskVersion,
        runningVersion: pool.runningVersion,
        draining: pool.draining,
        poisoned: pool.poisoned,
      },
      {
        binaryFingerprint: currentFingerprint(),
        diskVersion: options.diskVersion?.(),
        maxAgeMs: policy.maxAgeMs,
      },
    )

  const poolFor = async (cwd: string, signal?: AbortSignal): Promise<Pool> => {
    const retiring = () => [...drainingPools].filter((pool) => pool.cwd === cwd)
    const existingPending = pools.get(cwd)
    if (existingPending) {
      const existing = await existingPending.catch(() => undefined)
      if (existing && !existing.closed && pools.get(cwd) === existingPending) {
        const decision = evaluatePoolReuse(existing)
        if (decision === "reuse" || (existing.busy() && mustKeepServing(existing, decision.reason, retiring(), currentHostPressure()))) {
          existing.reused = true
          existing.lastActivityAt = Date.now()
          clearTimeout(existing.timer)
          return existing
        }
        pools.delete(cwd)
        if (existing.busy()) {
          void retirePool(existing, decision.reason, decision.detail)
        } else {
          await retirePool(existing, decision.reason, decision.detail)
        }
      }
    }
    if (!pools.has(cwd) && !canStartReplacement(retiring(), currentHostPressure())) {
      const kept = reclaimableProcess(retiring())
      if (kept) return reclaim(kept)
      await waitForProcessRelease(
        () =>
          disposing ||
          pools.has(cwd) ||
          canStartReplacement(retiring(), currentHostPressure()) ||
          reclaimableProcess(retiring()) !== undefined,
        signal,
        REPLACEMENT_CAPACITY_TIMEOUT_MESSAGE,
      )
      if (disposing) throw new Error("OpenCode adapter is stopping")
      return poolFor(cwd, signal)
    }
    let pending = pools.get(cwd)
    if (!pending) {
      const fingerprint = currentFingerprint()
      const launchDiskVersion = options.diskVersion?.()
      pending = Pool.open(
        command,
        cwd,
        (pool, event) => {
          pool.lastActivityAt = Date.now()
          route(pool, event)
        },
        (pool, error) => {
          if (!disposing && !pool.closing) recordLifecycle(pool, "process_exited", "closed", errorMessage(error))
          for (const session of pool.sessions.values()) {
            if (!session.turn) continue
            session.turn.error ??= error
            session.turn.finish()
          }
          void closePool(pool)
        },
        {
          requestTimeoutMs,
          fingerprint,
          launchDiskVersion,
          runningVersion: launchDiskVersion,
          onTimeout: poisonPool,
        },
      ).then((pool) => {
        if (!pool.launchDiskVersion && currentFingerprint() === fingerprint) {
          pool.launchDiskVersion = options.diskVersion?.()
        }
        if (!pool.runningVersion && pool.launchDiskVersion) {
          pool.runningVersion = pool.launchDiskVersion
        }
        if (pools.get(cwd) === pending) livePools.add(pool)
        return pool
      })
      pools.set(cwd, pending)
      pending.catch(() => {
        if (pools.get(cwd) === pending) pools.delete(cwd)
      })
    }
    return pending
  }

  const idle = (pool: Pool) => {
    clearTimeout(pool.timer)
    if (pool.closed || pool.draining || pool.poisoned || pool.closing || pool.busy() || idleMs <= 0) return
    const remainingMs = Math.max(1, idleMs - (Date.now() - pool.lastActivityAt))
    pool.timer = setTimeout(() => {
      if (pool.closed || pool.draining || pool.poisoned || pool.closing || pool.busy()) return
      if (Date.now() - pool.lastActivityAt < idleMs) {
        idle(pool)
        return
      }
      void closeRetiredPool(pool, "idle_retired", "opencode server exceeded processIdleMs")
    }, remainingMs)
    pool.timer.unref?.()
  }

  const detach = (session: OcSession) => {
    const pool = session.pool
    session.pool = undefined
    if (!pool || pool.sessions.get(session.sessionId) !== session) return
    if (pool.sessions.size === 1) void closePool(pool)
    else if (session.turn && !session.turn.ended) {
      // Other sessions keep the server; this turn can no longer hear it.
      session.turn.error ??= new Error("opencode session was released")
      session.turn.finish()
    }
    pool.sessions.delete(session.sessionId)
    for (const childId of [...pool.parents.keys()]) {
      if (pool.owner(childId) === undefined) {
        pool.parents.delete(childId)
        pool.children.delete(childId)
      }
    }
    for (const childId of [...pool.children.keys()]) {
      if (pool.owner(childId) === undefined) pool.children.delete(childId)
    }
  }

  // A pooled server when one is running and healthy (for `cwd`, or any unless `anyPool` is false), else a short-lived
  // one (in an empty temp folder when no cwd is given). If a reused pool fails on control timeout, retry once.
  const withServer = async <T>(
    cwd: string | undefined,
    use: (server: OpencodeServer) => Promise<T>,
    anyPool = true,
    signal?: AbortSignal,
  ): Promise<T> => {
    const pending = cwd ? pools.get(cwd) : anyPool ? pools.values().next().value : undefined
    let pooled = await pending?.catch(() => undefined)
    if (pooled && !pooled.closed) {
      const decision = evaluatePoolReuse(pooled)
      if (decision !== "reuse") {
        await retirePool(pooled, decision.reason, decision.detail)
        pooled = undefined
      }
    }
    if (pooled && !pooled.closed) {
      pooled.reused = true
      pooled.lastActivityAt = Date.now()
      clearTimeout(pooled.timer)
      try {
        const result = await use(pooled.server)
        pooled.lastActivityAt = Date.now()
        return result
      } catch (error) {
        if (pooled.poisoned && !pooled.busy()) await pooled.closing
        if (!shouldRetryControlTimeout(error, true, signal)) throw error
        return withServer(cwd, use, anyPool, signal)
      } finally {
        if (!maybeCloseDrainingPool(pooled)) idle(pooled)
      }
    }
    const tmp = cwd ? undefined : await mkdtemp(join(tmpdir(), "rudder-opencode-"))
    try {
      const server = await OpencodeServer.start({ cwd: cwd ?? (await realpath(tmp as string)), env: {}, command, requestTimeoutMs })
      server.onTimeout = (err) => {
        if (err.callerAborted || isGenerationEndpoint(err.method)) return
        lifecycleLog?.record({
          at: Date.now(),
          agent: spec.id,
          pid: server.pid,
          reason: "control_timeout",
          action: "poisoned",
          ...(server.version ? { runningVersion: server.version } : {}),
          ...(options.diskVersion ? { diskVersion: options.diskVersion() } : {}),
          activeSessions: 0,
          detail: `${err.method}: ${errorMessage(err)}`,
        })
      }
      try {
        return await use(server)
      } finally {
        await server.close()
      }
    } finally {
      if (tmp) await rm(tmp, { recursive: true, force: true })
    }
  }

  const commandsFlights = new Map<string, Promise<AgentCommand[]>>()
  const discoveryServers = new Set<OpencodeServer>()

  const isHealthyPool = (pool: Pool | undefined): pool is Pool =>
    Boolean(pool && !pool.closed && !pool.draining && !pool.poisoned && !pool.closing && evaluatePoolReuse(pool) === "reuse")

  // Only reuse a healthy pool for the exact cwd so foreign-directory probes never poison or pollute another pool.
  const pickCommandPool = async (cwd: string): Promise<Pool | undefined> => {
    const exact = await pools.get(cwd)?.catch(() => undefined)
    return isHealthyPool(exact) ? exact : undefined
  }

  const withCommandServer = async <T>(
    realCwd: string,
    use: (server: OpencodeServer, livePool: Pool | undefined) => Promise<T>,
    allowRetry = true,
  ): Promise<T> => {
    const pool = await pickCommandPool(realCwd)
    if (pool) {
      pool.reused = true
      pool.lastActivityAt = Date.now()
      clearTimeout(pool.timer)
      try {
        const result = await use(pool.server, pool)
        pool.lastActivityAt = Date.now()
        return result
      } catch (error) {
        if (pool.poisoned && !pool.busy()) await pool.closing
        if (!allowRetry || !shouldRetryControlTimeout(error, true)) throw error
        return withCommandServer(realCwd, use, false)
      } finally {
        if (!maybeCloseDrainingPool(pool)) idle(pool)
      }
    }
    if (disposing) throw new Error("OpenCode adapter is stopping")
    const server = await OpencodeServer.start({ cwd: realCwd, env: {}, command, requestTimeoutMs })
    discoveryServers.add(server)
    server.onTimeout = (err) => {
      if (err.callerAborted || isGenerationEndpoint(err.method)) return
      lifecycleLog?.record({
        at: Date.now(),
        agent: spec.id,
        pid: server.pid,
        reason: "control_timeout",
        action: "poisoned",
        ...(server.version ? { runningVersion: server.version } : {}),
        ...(options.diskVersion ? { diskVersion: options.diskVersion() } : {}),
        activeSessions: 0,
        detail: `${err.method}: ${errorMessage(err)}`,
      })
    }
    try {
      if (disposing) throw new Error("OpenCode adapter is stopping")
      return await use(server, undefined)
    } finally {
      discoveryServers.delete(server)
      await server.close()
    }
  }

  const localOpencodeCommandNames = async (realCwd: string): Promise<{ project: Set<string>; user: Set<string>; userRoots: string[]; home: string }> => {
    const home = homedir()
    const xdgConfig = process.env.XDG_CONFIG_HOME || join(home, ".config")
    const userRoots = [join(xdgConfig, "opencode"), join(home, ".opencode"), join(home, ".claude"), join(home, ".agents")]
    const dirs = await projectDirs(realCwd, { maxDepth: COMMAND_LIMITS.depth, home })
    const budget = { entries: 0 }
    const project = new Set<string>()
    for (const dir of dirs) {
      for (const name of await commandNamesIn(join(dir, ".opencode", "commands"), budget)) project.add(name)
      for (const name of await commandNamesIn(join(dir, ".opencode", "command"), budget)) project.add(name)
    }
    const user = new Set<string>()
    for (const dir of [
      join(xdgConfig, "opencode", "commands"),
      join(xdgConfig, "opencode", "command"),
      join(home, ".opencode", "commands"),
      join(home, ".opencode", "command"),
    ]) {
      for (const name of await commandNamesIn(dir, budget)) user.add(name)
    }
    return { project, user, userRoots, home }
  }

  const listCommands = (cwd: string): Promise<AgentCommand[]> => {
    const keyPromise = realpath(cwd).catch(() => resolve(cwd))
    return keyPromise.then((realCwd) => {
      const existing = commandsFlights.get(realCwd)
      if (existing) return existing
      const flight = withCommandServer(realCwd, async (server, livePool) => {
        const dirQuery = `?directory=${encodeURIComponent(realCwd)}`
        const reqOpts = { directory: realCwd, timeoutMs: listTimeoutMs }
        const [rawCommands, rawSkills, localInfo] = await Promise.all([
          server.request<unknown>("GET", `/command${dirQuery}`, undefined, reqOpts),
          server.request<unknown>("GET", `/skill${dirQuery}`, undefined, reqOpts).catch((error: unknown) => {
            if (/HTTP (?:404|405|501)\b/.test(errorMessage(error))) return []
            throw error
          }),
          localOpencodeCommandNames(realCwd),
        ])
        if (!Array.isArray(rawCommands)) throw new Error(`opencode GET /command returned invalid metadata for ${realCwd}`)
        const skillLocations = new Map<string, string>()
        if (Array.isArray(rawSkills)) {
          for (const entry of rawSkills.map(obj)) {
            const name = str(entry.name)
            const location = str(entry.location)
            if (name && location) skillLocations.set(name, location)
          }
        }
        const uniqueEntries: Array<{ name: string; rawSource: string; description?: string }> = []
        const seen = new Set<string>()
        for (const entry of rawCommands.map(obj)) {
          const name = str(entry.name)
          if (!name || seen.has(name)) continue
          seen.add(name)
          uniqueEntries.push({ name, rawSource: str(entry.source), description: str(entry.description) || undefined })
        }
        const resolved = await Promise.all(
          uniqueEntries.map(async ({ name, rawSource, description }): Promise<AgentCommand> => {
            const kind: AgentCommand["kind"] = rawSource === "skill" ? "skill" : "command"
            let source = "agent"
            if (rawSource === "skill") {
              const location = skillLocations.get(name)
              if (location && location !== "<built-in>") {
                source = await classifyPathSource(location, realCwd, localInfo.userRoots, localInfo.home)
              }
            } else if (rawSource === "command") {
              if (localInfo.project.has(name)) source = "project"
              else if (localInfo.user.has(name)) source = "user"
            } else if (rawSource === "mcp") {
              const colon = name.indexOf(":")
              source = colon > 0 ? `plugin:${name.slice(0, colon)}` : "agent"
            }
            return { name, insert: `/${name}`, kind, ...(description ? { description } : {}), source }
          }),
        )
        const sorted = resolved.sort((a, b) => a.name.localeCompare(b.name))
        if (livePool) livePool.knownCommands = { at: Date.now(), names: new Set(sorted.map((cmd) => cmd.name)) }
        return sorted
      }).finally(() => {
        if (commandsFlights.get(realCwd) === flight) commandsFlights.delete(realCwd)
      })
      commandsFlights.set(realCwd, flight)
      return flight
    })
  }

  let configuredDefault = ""
  let catalogGeneration = 0
  let listModelsInFlight: Promise<AgentModel[]> | null = null
  let detectInFlight: Promise<Availability> | null = null

  // The phone preselects `isDefault`; without it, it took the first listed model (an opencode-hosted one with no key).
  const listModels = (): Promise<AgentModel[]> => {
    if (listModelsInFlight) return listModelsInFlight
    const task = withServer(undefined, async (server) => {
      const generation = catalogGeneration
      const models = modelsFrom(await server.request<Json>("GET", "/provider"))
      let configured = generation === catalogGeneration ? configuredDefault : ""
      try {
        const next = str(obj(await server.request<Json>("GET", "/config")).model)
        if (generation === catalogGeneration) {
          configured = next
          configuredDefault = next
        } else {
          configured = next
        }
      } catch (error) {
        console.warn(`rudderd: opencode GET /config failed; preserving last default model: ${errorMessage(error)}`)
      }
      // The configured model leads: app builds before the isDefault fix take the list's first.
      const marked = models.map((model) => (model.id === configured ? { ...model, isDefault: true } : model))
      return [...marked.filter((model) => model.isDefault), ...marked.filter((model) => !model.isDefault)]
    }).finally(() => {
      if (listModelsInFlight === task) listModelsInFlight = null
    })
    listModelsInFlight = task
    return task
  }

  function route(pool: Pool, event: OpencodeEvent) {
    const props = event.properties
    const sid = str(props.sessionID)
    if (event.type === "session.created") {
      const info = obj(props.info)
      const id = str(info.id)
      if (!str(info.parentID) || !id) return
      pool.parents.set(id, str(info.parentID))
      // opencode copies the parent's rules into a subagent only partly (recorded: the child got just a task deny), so
      // a subagent of ours would skip Rudder's asks: give it the root session's rules at once (t3code does the same).
      const root = pool.owner(id)
      if (root) {
        pool.children.set(id, rulesOf(info.permission))
        void patchChild(pool, root, id)
      }
      return
    }
    if (event.type === "session.error" && !sid) {
      for (const session of pool.sessions.values()) if (session.turn) endWithError(pool, session.turn, obj(props.error))
      return
    }
    const session = sid ? pool.owner(sid) : undefined
    const turn = session?.turn
    if (!session || !turn || turn.ended) return
    if (event.type === "permission.asked") return void ask(pool, turn, props)
    if (event.type === "question.asked") return void askQuestion(pool, turn, props)
    if (event.type === "permission.replied" || event.type === "question.replied" || event.type === "question.rejected") {
      // Answered elsewhere (or rejected): withdraw the card without replying.
      const id = str(props.requestID)
      turn.replied.add(id)
      turn.requests.get(id)?.abort()
      return
    }
    // A subagent's own messages are not this turn's cards (its task tool card stands for it).
    if (sid !== session.nativeId) return
    switch (event.type) {
      case "message.updated": {
        const info = obj(props.info)
        const id = str(info.id)
        if (info.role === "user") {
          if (!turn.messageIds.has(id)) return
          turn.steering.delete(id)
          admit(pool, turn)
        } else if (info.role === "assistant" && id && turn.messageIds.has(str(info.parentID))) {
          turn.messages.set(id, info)
          turn.answered.add(str(info.parentID))
          const error = obj(info.error)
          if (error.name === "MessageAbortedError") turn.interrupted = true
          else if (str(error.name)) turn.error ??= errorFrom(error)
        }
        return
      }
      case "message.part.updated":
        return void part(pool, turn, obj(props.part))
      case "message.part.delta": {
        const cached = turn.parts.get(str(props.partID))
        if (!cached || typeof props.delta !== "string" || !props.delta) return
        cached.text += props.delta
        return void emitPart(turn, str(props.partID), cached)
      }
      case "session.status": {
        const status = obj(props.status)
        if (status.type === "idle") settle(pool, turn)
        else if (status.type === "retry") {
          const next = num(status.next)
          void turn.ctx.emit({ type: "retry", attempt: num(status.attempt) ?? 1, reason: str(status.message) || undefined,
            ...(next ? { delayMs: Math.max(0, next - Date.now()) } : {}) })
        }
        return
      }
      case "session.idle":
        return void settle(pool, turn)
      case "session.error":
        return void endWithError(pool, turn, obj(props.error))
      case "todo.updated":
        turn.planId ??= crypto.randomUUID()
        return void turn.ctx.emit({ type: "plan", id: turn.planId, entries: opencodePlan(props.todos) })
      default:
        // plugin.added, catalog.updated, session.diff, file.* and the rest: nothing for the phone.
        return
    }
  }

  // Every prompt of the turn was taken (no steer in flight) and the newest one answered: an idle now is the turn's end.
  // opencode's loop answers only the newest user message, so a steer sent before the first reply leaves the first
  // prompt unanswered for good; ids ascend (opencodeMessageId), so the newest answered parent covers every older one.
  const answeredAll = (turn: Turn) => {
    if (turn.steering.size > 0 || turn.answered.size === 0) return false
    const newest = (ids: Iterable<string>) => [...ids].sort().at(-1) ?? ""
    return newest(turn.answered) >= newest(turn.messageIds)
  }

  function settle(pool: Pool, turn: Turn) {
    if (turn.interrupted) return void turn.finish()
    // An idle before our prompt is admitted belongs to the previous state of the session, or our prompt ran (or failed)
    // before we saw it: once prompt_async is answered, /session/status decides (bounded).
    if (!turn.admitted) {
      turn.idleEarly = true
      if (turn.accepted) void reconcile(pool, turn)
    } else if (answeredAll(turn)) turn.finish()
    // A steer still in flight, or a prompt opencode has stored but not started: ask /session/status.
    else void reconcile(pool, turn)
  }

  function admit(pool: Pool, turn: Turn) {
    turn.admitted = true
    if (turn.accepted && turn.idleEarly) void reconcile(pool, turn)
  }

  // An idle we could not take as the end: busy -> wait for the next idle; idle with every prompt answered -> end; idle
  // otherwise -> the loop has not picked our prompt up yet, ask again. Bounded by statusGiveUpMs whether or not
  // /session/status answers: then the turn ends, failed when our prompt never landed or the status could not be read.
  async function reconcile(pool: Pool, turn: Turn) {
    if (turn.commandPending && !turn.admitted) return
    turn.idleEarly = false
    if (turn.reconciling) return
    turn.reconciling = true
    const giveUp = Date.now() + statusGiveUpMs
    try {
      while (!turn.ended) {
        let failed: unknown
        const statuses = await pool.server.request<Json>("GET", "/session/status").catch((error: unknown) => {
          failed = error
          return undefined
        })
        if (turn.ended) return
        const status = statuses && obj(obj(statuses)[turn.session.nativeId])
        if (status && (status.type === "busy" || status.type === "retry")) return
        if (status && turn.admitted && answeredAll(turn)) return void turn.finish()
        if (Date.now() >= giveUp) {
          if (!turn.admitted) turn.error ??= turn.earlyError ?? failure("opencode went idle without taking the prompt")
          else if (failed !== undefined) turn.error ??= failure(`opencode /session/status failed: ${errorMessage(failed)}`)
          return void turn.finish()
        }
        await Bun.sleep(STATUS_POLL_MS)
      }
    } finally {
      turn.reconciling = false
    }
  }

  function endWithError(pool: Pool, turn: Turn, error: Json) {
    // Like settle(): an error before our prompt is admitted may belong to the session's earlier state. It is kept for
    // the case our prompt never lands, and reconciled like an early idle.
    if (!turn.admitted) {
      if (error.name !== "MessageAbortedError") turn.earlyError ??= errorFrom(error)
      turn.idleEarly = true
      if (turn.accepted) void reconcile(pool, turn)
      return
    }
    if (error.name === "MessageAbortedError") turn.interrupted = true
    else turn.error ??= errorFrom(error)
    turn.finish()
  }

  // A subagent session gets its root's current rules (and keeps its own extra ones). A failed patch is logged: the
  // subagent then runs on what opencode gave it.
  async function patchChild(pool: Pool, root: OcSession, child: string) {
    const own = pool.children.get(child) ?? []
    const mode = root.mode || root.turn?.ctx.permissionMode
    if (!mode) return
    try {
      await pool.server.request("PATCH", `/session/${child}`, { permission: opencodeChildRules(mode, own) })
    } catch (error) {
      console.warn(`rudderd: opencode could not set the subagent session's permissions: ${errorMessage(error)}`)
    }
  }

  function part(pool: Pool, turn: Turn, part: Json) {
    const id = str(part.id)
    const messageId = str(part.messageID)
    // Our user parts, and output of a message that answers no prompt of this turn (a previous turn's late steer).
    if (!id || !turn.messages.has(messageId)) return
    if (part.type === "text" || part.type === "reasoning") {
      if (part.synthetic || part.ignored) return
      const cached = turn.parts.get(id) ?? { type: str(part.type), text: "", done: false }
      const done = part.type === "reasoning" && !!num(obj(part.time).end)
      const text = str(part.text)
      const changed = (text && text !== cached.text) || done !== cached.done
      turn.parts.set(id, cached)
      if (text) cached.text = text
      cached.done = done
      if (changed) emitPart(turn, id, cached)
    } else if (part.type === "tool") emitTool(turn, part)
    else if (part.type === "step-finish") {
      const previous = turn.steps.get(id)
      const tokens = obj(part.tokens)
      const cost = num(part.cost) ?? 0
      const duplicate = previous && stepContext(previous.tokens) === stepContext(tokens)
      const step = { messageId, tokens, cost, observedAt: duplicate ? previous.observedAt : Date.now() }
      turn.steps.set(id, step)
      if (duplicate || (previous && turn.contextStep && turn.contextStep !== previous)) return
      const used = stepContext(step.tokens)
      const message = turn.messages.get(messageId)
      if (used === undefined || !message) return
      turn.contextStep = step
      const observedAt = step.observedAt
      void pool.contextSize(str(message.providerID), str(message.modelID)).then((size) => {
        if (size !== undefined && turn.contextStep === step && !turn.ended)
          turn.ctx.emit({ type: "contextSnapshot", used, size, observedAt })
      })
    }
  }

  function stepContext(tokens: Json): number | undefined {
    const total = num(tokens.total)
    if (total !== undefined) return total
    const cache = obj(tokens.cache)
    const counts = [tokens.input, tokens.output, tokens.reasoning, cache.read, cache.write].map(num)
    return counts.every((n) => n === undefined) ? undefined : counts.reduce<number>((sum, n) => sum + (n ?? 0), 0)
  }

  function emitPart(turn: Turn, id: string, cached: { type: string; text: string; done: boolean }) {
    if (!cached.text) return
    if (cached.type === "reasoning") void turn.ctx.emit({ type: "reasoning", id, text: cached.text, done: cached.done })
    else void turn.ctx.emit({ type: "text", id, text: cached.text })
  }

  function emitTool(turn: Turn, part: Json) {
    const tool = str(part.tool)
    const id = str(part.callID) || str(part.id)
    if (!tool || !id) return
    const state = obj(part.state)
    const meta = obj(state.metadata)
    let status = TOOL_STATUS[str(state.status)] ?? "pending"
    if (status === "failed" && turn.declined.has(id)) status = "declined"
    const output = state.status === "completed" ? str(state.output) : state.status === "error" ? str(state.error) : str(meta.output)
    const exitCode = num(meta.exit)
    const event: ToolEvent = {
      type: "tool", id, tool, title: str(state.title) || tool, kind: toolKind(tool), status, detail: toolDetail(obj(state.input)),
      ...(output ? { output } : {}), ...(exitCode !== undefined ? { exitCode } : {}),
    }
    turn.tools.set(id, event)
    turn.toolThrottle.emit(event)
  }

  // Shows a card for request `id` until the phone answers or the card is withdrawn; `answer` sends the reply.
  function openCard(turn: Turn, id: string, what: string, answer: (signal: AbortSignal, live: () => boolean) => Promise<void>) {
    const controller = new AbortController()
    turn.requests.set(id, controller)
    const live = () => !turn.ended && !turn.ctx.signal.aborted && !turn.replied.has(id)
    answer(controller.signal, live).catch((error: unknown) => {
      if (!live()) return
      turn.error ??= failure(`opencode ${what} reply failed: ${errorMessage(error)}`)
      turn.finish()
    })
  }

  /**
   * `PermissionRequest.command` / `paths` (allow-always scope): bash's `metadata.command`; an edit's `metadata.filepath`
   * and every permission pattern, so a directory rule needs all of them inside.
   */
  function openCodeScope(kind: ToolKind, meta: Json, request: Json): { command?: string; paths?: string[] } {
    if (kind === "execute") return str(meta.command).trim() ? { command: str(meta.command) } : {}
    if (kind !== "edit") return {}
    const paths = [...new Set([str(meta.filepath), ...arr(request.patterns).map(str)].filter(Boolean))]
    return paths.length ? { paths } : {}
  }

  function ask(pool: Pool, turn: Turn, request: Json) {
    const id = str(request.id)
    if (!id || turn.requests.has(id)) return
    const name = str(request.permission)
    const meta = obj(request.metadata)
    const callId = str(obj(request.tool).callID)
    const detail = str(meta.command) || str(meta.filepath) || arr(request.patterns).map(str).filter(Boolean).join("\n")
    const diff = str(meta.diff)
    openCard(turn, id, "permission", async (signal, live) => {
      const choice = await turn.ctx.askPermission({
        tool: name, title: detail || name, detail, kind: toolKind(name), options: OPTIONS,
        ...(diff ? { diffs: [{ path: str(meta.filepath), patch: diff }] } : {}), ...(callId ? { toolId: callId } : {}),
        ...openCodeScope(toolKind(name), meta, request),
      }, signal)
      if (!live()) return
      // Controller ruling F-R1: opencode 1.x applies an "always" reply instance-wide (every session of the server, not
      // just this one) and that scope is unverified, so the phone keeps its "Always allow" option but opencode is told once.
      const picked = OPTIONS.some((o) => o.id === choice) ? (choice as string) : "reject"
      const reply = picked === "always" ? "once" : picked
      if (reply === "reject" && callId) turn.declined.add(callId)
      await pool.server.request("POST", `/permission/${id}/reply`, { reply })
    })
  }

  function askQuestion(pool: Pool, turn: Turn, request: Json) {
    const id = str(request.id)
    const slots = opencodeQuestions(id, request.questions)
    const questions = slots.filter((item) => item !== undefined)
    if (!id || turn.requests.has(id) || !questions.length) return
    openCard(turn, id, "question", async (signal, live) => {
      const answers = await turn.ctx.askQuestion({ questions }, signal)
      if (!live()) return
      // Dismissed on the phone: reject, so the question tool fails instead of waiting.
      if (!answers) await pool.server.request("POST", `/question/${id}/reject`)
      else await pool.server.request("POST", `/question/${id}/reply`, { answers: opencodeAnswers(slots, answers) })
    })
  }

  // `/abort` on the root first (it stops a running subagent too), then on every descendant found through
  // `GET /session/{id}/children` (breadth first). A failed root abort still aborts the children, then throws.
  async function abortTree(pool: Pool, root: string) {
    const [rootAbort] = await Promise.allSettled([pool.server.request("POST", `/session/${root}/abort`)])
    const ids = [root]
    for (let i = 0; i < ids.length && ids.length < 64; i++) {
      const children = await pool.server.request<unknown[]>("GET", `/session/${ids[i]}/children`).catch(() => [])
      for (const child of arr(children).map(obj)) {
        const id = str(child.id)
        if (id && !ids.includes(id)) ids.push(id)
      }
    }
    await Promise.allSettled(ids.slice(1).map((id) => pool.server.request("POST", `/session/${id}/abort`)))
    if (rootAbort?.status === "rejected") throw rootAbort.reason
  }

  async function openSession(pool: Pool, ctx: AdapterContext, cwd: string): Promise<OcSession> {
    const make = (nativeId: string): OcSession => ({ sessionId: ctx.sessionId, nativeId, cwd, mode: ctx.permissionMode })
    if (ctx.nativeId) {
      try {
        await pool.server.request("GET", `/session/${encodeURIComponent(ctx.nativeId)}`)
        // The stored ruleset may be another mode's; the caller patches it when the mode differs.
        return { ...make(ctx.nativeId), mode: "" }
      } catch (error) {
        if (!/HTTP 404/.test(errorMessage(error))) throw error
        if (ctx.requireNativeSession) throw new Error(`opencode session ${ctx.nativeId} no longer exists on this computer`)
      }
    }
    const created = await pool.server.request<Json>("POST", "/session", { permission: opencodeRules(ctx.permissionMode) })
    const nativeId = str(created?.id)
    if (!nativeId) throw new Error("opencode POST /session returned no session id")
    await ctx.emit({ type: "native", nativeId })
    return make(nativeId)
  }

  async function startTurn(userText: string, ctx: AdapterContext) {
    const cwd = await realpath(ctx.cwd)
    let session = sessions.get(ctx.sessionId)
    if (session?.turn) throw new Error("opencode session already has an active turn")
    if (session && (session.cwd !== cwd || (ctx.nativeId && ctx.nativeId !== session.nativeId))) {
      detach(session)
      sessions.delete(ctx.sessionId)
      session = undefined
    }
    let attemptPool: Pool | undefined
    const prepareAttempt = async (): Promise<{ pool: Pool; session: OcSession }> => {
      const pool = await poolFor(cwd, ctx.signal)
      attemptPool = pool
      const nativeId = session?.nativeId ?? ctx.nativeId
      const priorOwnsSession = () => !!nativeId && [...drainingPools].some((old) =>
        old !== pool && old.cwd === cwd && [...old.sessions.values()].some((owned) => owned.turn && owned.nativeId === nativeId))
      if (priorOwnsSession()) await waitForProcessRelease(() => !priorOwnsSession(), ctx.signal)
      ctx.signal.throwIfAborted()
      let current = session
      if (!current) {
        try {
          ctx.signal.throwIfAborted()
          current = await openSession(pool, ctx, cwd)
        } catch (error) {
          if (pool.sessions.size === 0 && !pool.busy()) await closePool(pool)
          throw error
        }
        sessions.set(ctx.sessionId, current)
      }
      if (current.pool !== pool) {
        if (current.pool) {
          const resumed = await openSession(pool, { ...ctx, nativeId: current.nativeId, requireNativeSession: true }, cwd)
          current.mode = resumed.mode
        }
        current.pool?.sessions.delete(ctx.sessionId)
        current.pool = pool
        pool.sessions.set(ctx.sessionId, current)
      }
      if (current.mode !== ctx.permissionMode) {
        await pool.server.request("PATCH", `/session/${current.nativeId}`, { permission: opencodeRules(ctx.permissionMode) })
        current.mode = ctx.permissionMode
        for (const child of pool.children.keys()) if (pool.owner(child) === current) await patchChild(pool, current, child)
      }
      return { pool, session: current }
    }
    let prepared: { pool: Pool; session: OcSession }
    try {
      prepared = await prepareAttempt()
    } catch (error) {
      if (attemptPool?.poisoned && !attemptPool.busy()) await attemptPool.closing
      if (!shouldRetryControlTimeout(error, Boolean(attemptPool?.reused), ctx.signal)) throw error
      prepared = await prepareAttempt()
    }
    session = prepared.session
    try {
      ctx.signal.throwIfAborted()
      await runTurn(prepared.pool, session, userText, ctx)
    } catch (error) {
      if (ctx.signal.aborted && !session.turn && !maybeCloseDrainingPool(prepared.pool)) {
        idle(prepared.pool)
      }
      throw error
    }
  }

  async function runTurn(pool: Pool, session: OcSession, userText: string, ctx: AdapterContext) {
    ctx = trackTurnProgress(pool, ctx)
    const messageId = opencodeMessageId()
    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    const model = splitModel(ctx.model)
    if (ctx.model && !model) {
      throw Object.assign(new Error(`Not an opencode model id: "${ctx.model}" (expected "<provider>/<model>")`), { code: "invalid" })
    }
    const prompt: PromptOptions = { ...(model ? { model } : {}), agent: agentFor(session.mode), ...(ctx.effort ? { variant: ctx.effort } : {}) }
    let commandGraceTimer: ReturnType<typeof setTimeout> | undefined
    const turn: Turn = {
      ctx, session, prompt, messageIds: new Set([messageId]), steering: new Set(), answered: new Set(), accepted: false, admitted: false,
      idleEarly: false, reconciling: false, parts: new Map(),
      tools: new Map(),
      toolThrottle: new ToolOutputThrottle((event) => {
        void ctx.emit(event)
      }),
      messages: new Map(), steps: new Map(), requests: new Map(), replied: new Set(), declined: new Set(),
      interrupted: false, ended: false, done,
      finish: () => {
        if (turn.ended) return
        turn.ended = true
        turn.toolThrottle.dispose()
        if (turn.commandAbort && !turn.commandAbort.signal.aborted) {
          if (turn.interrupted || ctx.signal.aborted) {
            clearTimeout(commandGraceTimer)
            turn.commandAbort.abort()
          } else if (!commandGraceTimer) {
            commandGraceTimer = setTimeout(() => turn.commandAbort?.abort(), COMMAND_HTTP_GRACE_MS)
            commandGraceTimer.unref?.()
          }
        }
        for (const controller of turn.requests.values()) controller.abort()
        finish()
      },
    }
    session.turn = turn
    clearTimeout(pool.timer)
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    let commandReq: Promise<unknown> | undefined
    const cancel = () => {
      turn.interrupted = true
      clearTimeout(commandGraceTimer)
      turn.commandAbort?.abort()
      for (const controller of turn.requests.values()) controller.abort()
      stopTimer = setTimeout(turn.finish, STOP_MS)
      // Aborting the root stops its running subagent too (recorded), but a child can outlive it: walk them all.
      void abortTree(pool, session.nativeId).catch(() => turn.finish())
    }
    ctx.signal.addEventListener("abort", cancel, { once: true })
    try {
      let commandMatch: { name: string; args: string } | undefined
      if (userText.trimStart().startsWith("/")) {
        const parsed = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(userText.trim())
        if (parsed?.[1]) {
          const name = parsed[1]
          let known = pool.knownCommands
          if (!known || Date.now() - known.at >= KNOWN_COMMANDS_TTL_MS) {
            try {
              const raw = await pool.server.request<unknown>(
                "GET",
                `/command?directory=${encodeURIComponent(pool.cwd)}`,
                undefined,
                { directory: pool.cwd, timeoutMs: listTimeoutMs, signal: ctx.signal },
              )
              if (Array.isArray(raw)) {
                known = { at: Date.now(), names: new Set(raw.map(obj).map((item) => str(item.name)).filter(Boolean)) }
                pool.knownCommands = known
              }
            } catch (error) {
              if (ctx.signal.aborted) throw error
              known = undefined
            }
          }
          if (known?.names.has(name)) commandMatch = { name, args: (parsed[2] ?? "").trim() }
        }
      }
      ctx.signal.throwIfAborted()
      ctx.assertLaunchCurrent?.()
      if (commandMatch) {
        const promptParts = opencodePromptParts(commandMatch.args, ctx.images)
        const textPart = promptParts.find((part) => part.type === "text")
        const fileParts = promptParts.filter((part) => part.type === "file")
        const commandAbort = new AbortController()
        turn.commandAbort = commandAbort
        turn.commandPending = true
        const body: Json = {
          messageID: messageId,
          command: commandMatch.name,
          arguments: str(textPart?.text),
          agent: prompt.agent,
          ...(ctx.model ? { model: ctx.model } : {}),
          ...(prompt.variant ? { variant: prompt.variant } : {}),
          ...(fileParts.length ? { parts: fileParts } : {}),
        }
        commandReq = pool.server
          .request<Json>("POST", `/session/${session.nativeId}/command`, body, { timeoutMs: 0, signal: commandAbort.signal })
          .then(
            (response) => {
              clearTimeout(commandGraceTimer)
              turn.commandPending = false
              turn.accepted = true
              const info = obj(obj(response).info)
              const infoError = obj(info.error)
              if (infoError.name === "MessageAbortedError") turn.interrupted = true
              else if (str(infoError.name)) turn.error ??= errorFrom(infoError)
              if (!turn.admitted && str(info.id)) {
                turn.admitted = true
                turn.answered.add(messageId)
                if (str(info.parentID)) turn.answered.add(str(info.parentID))
              }
              if (!turn.ended) {
                if (turn.idleEarly && turn.admitted && answeredAll(turn)) turn.finish()
                else void reconcile(pool, turn)
              }
            },
            (error: unknown) => {
              clearTimeout(commandGraceTimer)
              turn.commandPending = false
              if (!turn.ended && !ctx.signal.aborted && !commandAbort.signal.aborted) {
                turn.error ??= failure(errorMessage(error))
                turn.finish()
              }
            },
          )
      } else {
        await pool.server.request("POST", `/session/${session.nativeId}/prompt_async`, {
          messageID: messageId, ...prompt, parts: opencodePromptParts(userText, ctx.images),
        })
        turn.accepted = true
        if (turn.idleEarly) void reconcile(pool, turn)
      }
      await done
      if (commandReq) await commandReq.catch(() => undefined)
    } catch (error) {
      turn.finish()
      if (commandReq) await commandReq.catch(() => undefined)
      if (!ctx.signal.aborted) throw error
    } finally {
      clearTimeout(commandGraceTimer)
      ctx.signal.removeEventListener("abort", cancel)
      clearTimeout(stopTimer)
      session.turn = undefined
      pool.lastActivityAt = Date.now()
      if (!maybeCloseDrainingPool(pool)) idle(pool)
    }
    await close(pool, turn)
  }

  // Leftover tool cards, usage and the terminal lifecycle; a failed turn then throws.
  async function close(pool: Pool, turn: Turn) {
    const { ctx } = turn
    turn.toolThrottle.dispose()
    for (const tool of turn.tools.values()) {
      if (tool.status === "pending" || tool.status === "running") void ctx.emit({ ...tool, status: "cancelled" })
    }
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let costUsd = 0
    let last: { step: Step; message: Json } | undefined
    for (const step of turn.steps.values()) {
      const message = turn.messages.get(step.messageId)
      if (!message || !turn.messageIds.has(str(message.parentID))) continue
      const cache = obj(step.tokens.cache)
      inputTokens += (num(step.tokens.input) ?? 0) + (num(cache.read) ?? 0) + (num(cache.write) ?? 0)
      cacheReadTokens += num(cache.read) ?? 0
      outputTokens += (num(step.tokens.output) ?? 0) + (num(step.tokens.reasoning) ?? 0)
      costUsd += step.cost
      last = { step, message }
    }
    if (last) {
      const t = last.step.tokens
      const contextUsed = stepContext(t)
      const contextSize = await pool.contextSize(str(last.message.providerID), str(last.message.modelID))
      if (contextUsed !== undefined && contextSize !== undefined)
        await ctx.emit({ type: "contextSnapshot", used: contextUsed, size: contextSize, observedAt: last.step.observedAt })
      await ctx.emit({ type: "usage", usage: {
        inputTokens, outputTokens, cacheReadTokens, ...(costUsd > 0 ? { costUsd } : {}),
        ...(contextUsed !== undefined ? { contextUsed } : {}), ...(contextSize ? { contextSize } : {}),
      } })
    }
    const failed = turn.error && !ctx.signal.aborted
    const terminalStatus = failed ? "failed" : turn.interrupted || ctx.signal.aborted ? "interrupted" : "completed"
    await ctx.emit({ type: "lifecycle", phase: "terminal", terminalStatus, transport: pool.failure ? "closed" : "open",
      ...(pool.failure ? { detail: pool.failure.message } : {}) })
    if (failed) throw turn.error
  }

  return {
    spec,
    tracksGenerationSubmission: true,
    async detect() {
      if (!resolvedBinaryCached(command[0] ?? "opencode")) return { available: false, reason: `Command not installed: ${command[0]}` }
      if (detectInFlight) return detectInFlight
      const task = (async (): Promise<Availability> => {
        try {
          if (!(await listModels()).length) {
            return { available: false, reason: "opencode has no connected provider. Run opencode auth login on the computer." }
          }
          return { available: true }
        } catch (error) {
          const copy = copyOf(error)
          return copy ? unavailable(copy) : { available: false, reason: errorMessage(error) }
        }
      })().finally(() => {
        if (detectInFlight === task) detectInFlight = null
      })
      detectInFlight = task
      return task
    },
    listModels,
    listCommands,
    emptyCatalogIsAuthoritative: true,
    forgetDetect() {
      catalogGeneration += 1
      configuredDefault = ""
      for (const pool of [...livePools, ...drainingPools]) pool.clearCatalog()
    },
    // isDefault marks the model of opencode's GET /config.
    catalogDefaultSource: "config",
    listPermissionModes: () => OPENCODE_MODES,
    async setMode(sessionId, mode) {
      const session = sessions.get(sessionId)
      const pool = session?.pool
      // The agent (build / plan) only changes with the next prompt.
      if (!session?.turn || !pool || agentFor(mode) !== agentFor(session.mode)) return false
      await pool.server.request("PATCH", `/session/${session.nativeId}`, { permission: opencodeRules(mode) })
      session.mode = mode
      for (const child of pool.children.keys()) if (pool.owner(child) === session) void patchChild(pool, session, child)
      return true
    },
    async steer(sessionId, text, images) {
      const session = sessions.get(sessionId)
      const turn = session?.turn
      const pool = session?.pool
      if (!session || !turn || turn.ended || turn.ctx.signal.aborted || !pool || pool.closed) return false
      // opencode folds a prompt sent while busy into the running loop: one more assistant message, one idle at the end.
      // Until its user message shows up, an idle is not taken as the turn's end (settle / reconcile).
      const messageId = opencodeMessageId()
      turn.messageIds.add(messageId)
      turn.steering.add(messageId)
      try {
        await pool.server.request("POST", `/session/${session.nativeId}/prompt_async`, {
          messageID: messageId,
          ...turn.prompt,
          parts: opencodePromptParts(text, images),
        })
      } catch (error) {
        // Matching SSE proves delivery even if the HTTP response could not be read.
        if (!turn.steering.has(messageId)) return true
        turn.messageIds.delete(messageId)
        turn.steering.delete(messageId)
        throw error
      }
      return true
    },
    async reply(userText, ctx) {
      ctx.signal.throwIfAborted()
      // A stopped turn may still be waiting for opencode's idle (up to STOP_MS): wait for it, as zcode.ts does.
      for (let previous = active.get(ctx.sessionId); previous; previous = active.get(ctx.sessionId)) {
        if (!previous.signal.aborted) throw new Error("opencode session already has an active turn")
        await unlessAborted(previous.done, ctx.signal)
        ctx.signal.throwIfAborted()
      }
      const { promise: done, resolve } = Promise.withResolvers<object>()
      active.set(ctx.sessionId, { signal: ctx.signal, done })
      try {
        await startTurn(userText, ctx)
      } finally {
        active.delete(ctx.sessionId)
        resolve({})
      }
    },
    runtimePolicy: options.runtimePolicy,
    externalReadInWorkspace: true,
    hasLiveProcess() {
      return [...livePools].some((pool) => !pool.closed && !pool.draining && !pool.poisoned && !pool.closing)
    },
    async listExternal({ since, limit, cwd, signal, background }) {
      if (!resolvedBinaryCached(command[0] ?? "opencode")) throw new HandoffUnsupported("not_installed", `${command[0]} is not installed`)
      const directory = cwd ? await realpath(cwd) : undefined
      let list: unknown
      if (background) {
        // The global listing always starts a server in a temp folder, and withServer() could retire a pool and start
        // another or retry on a control timeout: background polls answer from a healthy pool for this folder only.
        const existing = directory ? await pools.get(directory)?.catch(() => undefined) : undefined
        if (!existing || existing.closed || existing.draining || existing.poisoned || existing.closing || evaluatePoolReuse(existing) !== "reuse") {
          throw new BackgroundListSkipped(`${command[0] ?? "opencode"} has no warm server to answer a background poll`)
        }
        list = await existing.server.request<unknown[]>("GET", "/session", undefined, { timeoutMs: listTimeoutMs, signal })
      } else {
        // opencode lists the sessions of the project its server runs in (a non-git folder is the "global" project): the
        // global listing runs in an empty temp folder, never in the home folder or a pooled server's project.
        list = await withServer(
          directory,
          (server) => server.request<unknown[]>("GET", "/session", undefined, { timeoutMs: listTimeoutMs, signal }),
          false,
          signal,
        )
      }
      return arr(list).map(obj)
        .filter((s) => str(s.id).startsWith("ses_") && !s.parentID && (num(obj(s.time).updated) ?? 0) >= since &&
          (!directory || str(s.directory) === directory))
        .map((s) => ({ nativeId: str(s.id), title: str(s.title), cwd: cwd ?? str(s.directory), updatedAt: num(obj(s.time).updated) ?? 0 }))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit)
    },
    async readExternal(nativeId, cwd) {
      const directory = await realpath(cwd)
      const messages = await withServer(directory, (server) => server.request<unknown[]>("GET", `/session/${encodeURIComponent(nativeId)}/message`))
      return { entries: historyEntries(arr(messages)) }
    },
    release(sessionId) {
      const session = sessions.get(sessionId)
      if (!session) return
      sessions.delete(sessionId)
      detach(session)
    },
    forget(sessionId) {
      const session = sessions.get(sessionId)
      if (!session) return
      sessions.delete(sessionId)
      detach(session)
    },
    processes() {
      const live: { agent: string; pid: number; sessionIds: string[]; shared: boolean }[] = []
      for (const session of sessions.values()) {
        const pool = session.pool
        if (!pool || pool.closed) continue
        const entry = live.find((p) => p.pid === pool.server.pid)
        if (entry) entry.sessionIds.push(session.sessionId)
        else live.push({ agent: spec.id, pid: pool.server.pid, sessionIds: [session.sessionId], shared: true })
      }
      for (const pool of [...livePools, ...drainingPools]) {
        if (pool.closed || live.some((entry) => entry.pid === pool.server.pid)) continue
        live.push({
          agent: spec.id,
          pid: pool.server.pid,
          sessionIds: [...pool.sessions.keys()],
          shared: true,
        })
      }
      return live
    },
    processStats(): ManagedProcessStats[] {
      const result: ManagedProcessStats[] = []
      const seen = new Set<number>()
      for (const pool of [...livePools, ...drainingPools]) {
        if (pool.closed || seen.has(pool.server.pid)) continue
        seen.add(pool.server.pid)
        result.push({
          agent: spec.id,
          pid: pool.server.pid,
          startedAt: pool.startedAt,
          lastActivityAt: pool.lastActivityAt,
          lastTurnProgress: lastTurnProgress(pool),
          ...(pool.runningVersion ? { runningVersion: pool.runningVersion } : {}),
          busy: pool.busy(),
          draining: pool.draining !== undefined,
          poisoned: pool.poisoned,
          controlTimeouts: pool.controlTimeouts,
          activeSessions: pool.sessions.size,
        })
      }
      return result
    },
    observeProcessMemory(pid, aboveHard, hostPressure) {
      if (hostPressure !== undefined) observedHostPressure = { value: hostPressure, at: Date.now() }
      const pool = [...livePools, ...drainingPools].find((candidate) => candidate.server.pid === pid)
      if (pool) pool.aboveHard = aboveHard
    },
    async recycleProcess(pid, reason, info) {
      const target = [...livePools, ...drainingPools].find((pool) => pool.server.pid === pid)
      if (!target) return "missing"
      return retirePool(target, reason, info?.detail, { force: info?.force, rssBytes: info?.rssBytes })
    },
    async dispose() {
      disposing = true
      const discovery = [...discoveryServers]
      discoveryServers.clear()
      const all = await Promise.all(Array.from(pools.values(), (p) => p.catch(() => undefined)))
      pools.clear()
      const rest = new Set<Pool>([...livePools, ...drainingPools])
      for (const pool of all) if (pool) rest.add(pool)
      livePools.clear()
      drainingPools.clear()
      await Promise.all([
        ...discovery.map((server) => server.close()),
        ...[...rest].map((pool) => {
          clearTimeout(pool.timer)
          return pool.closing ?? pool.close()
        }),
      ])
    },
  }
}
