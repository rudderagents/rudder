import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { readClaudeDiagnostics } from "./diagnostics"
import { openExternalUrl } from "../platform/open-url"
import { urlElicitation } from "./url-elicitation"
import type { AgentCommand, AgentEvent, ContinuationOffer, LateAgentEvent } from "./types"
import { tmpdir } from "node:os"
import { withCarryOver } from "../carry-over"
import { callMatch } from "../v32"
import { AgentError, classifyAgentFailure, stderrTail } from "./agent-error"
import { phoneCopy } from "../phone-copy"
import { BackgroundTracker, exitCodeIn, subagentResultAsync } from "./background"
import { claudeCatalogueStamp, claudeLocalMetadata, nativeClaudeCommands, type ClaudeNativeCommand } from "../commands"
import { fileContains } from "../file-search"
import { findTranscriptAsync } from "../handoff/claude-scan"
import { claudeHandoffDirs } from "../handoff/dirs"
import { elicitForm, formQuestions } from "./elicitation"
import { claudeUserContent } from "./images"
import { errorMessage, flattenAnswers, isObject, isString, num, obj, parseQuestions, str, type Json } from "./json"
import { CLAUDE_MODES } from "./modes"
import { createTimedWaiter, resolveRpcRequestOptions, RpcTimeoutError, type RpcRequestOptions } from "./jsonrpc"
import { waitForProcessRelease, evaluateProcessReuse, lastTurnProgress, trackTurnProgress, type ProcessLifecycleLog, resolveRuntimePolicy } from "./process-supervisor"
import { spawnLines, type LineProcess } from "./stdio"
import { BackgroundListSkipped, unavailable, unlessAborted } from "./types"
import type { UpstreamAttachment, UpstreamInteractionProvider, UpstreamToolResult } from "./upstream-interaction"
import { binaryFingerprint, binaryStampCached, invalidateBinaryCache, resolvedBinaryCached } from "./version"
import type {
  AdapterContext,
  AgentAdapter,
  AgentModel,
  AgentQuota,
  AgentSpec,
  ManagedProcessStats,
  PermissionOption,
  ProcessRecycleReason,
  ProcessRuntimePolicy,
  QuotaReadOptions,
  QuotaWindow,
  RudderPermissionMode,
  ToolDiff,
  ToolKind,
  ToolStatus,
  TurnUsage,
  WarmContext,
} from "./types"

// Claude Code over the stream-json control protocol, one long-lived process per Rudder session.
// Field sources: the agent protocol notes and the research captures it cites.

export type ClaudeAdapterOptions = {
  openUrl?: (url: string) => Promise<void>
  spec: AgentSpec
  command?: string
  // Rewrites the launch argv; tests put a scripted fake agent in front of the Claude flags.
  args?: (base: string[]) => string[]
  // A session's process is closed after this long without a turn; the next turn resumes it.
  idleTimeoutMs?: number
  // A process warmed for an opened chat that no turn has used yet: closed after this long, and only the newest
  // `warmLimit` of them are kept.
  warmIdleMs?: number
  warmLimit?: number
  // At most this many processes with no running turn (warm or used) stay alive; the least recently used goes first.
  idleLimit?: number
  // How long an interrupted turn may take to deliver its result before the process is killed.
  interruptTimeoutMs?: number
  // A continuation turn with nothing terminal from the CLI settles after this (plan 2026-11-17 D3).
  continuationDeadlineMs?: number
  // Where the CLI keeps its transcripts (`<projects>/<folder>/<session>.jsonl`); a native rewind checks its cut there.
  projectsDir?: string
  watchedBinaryFiles?: () => readonly string[]
  diskVersion?: () => string | undefined
  runtimePolicy?: Partial<ProcessRuntimePolicy>
  lifecycleLog?: ProcessLifecycleLog
  requestTimeoutMs?: number
  usageTimeoutMs?: number
  now?: () => number
  credentialStamp?: () => Promise<number> | number
  upstreamInteraction?: UpstreamInteractionProvider
}

// Keep used processes warm across the 1 h prompt-cache window so follow-up turns avoid --resume and SessionStart hooks.
export const CLAUDE_IDLE_TIMEOUT_MS = 60 * 60_000
// 2026-11-12 (perf-1112 R6): each opened Claude chat kept a warm CLI for 10 min, with no cap, so browsing chats
// stacked processes. An unused warm one now lives 2 min and at most two are kept (the oldest is stopped).
export const CLAUDE_WARM_IDLE_MS = 2 * 60_000
export const CLAUDE_WARM_LIMIT = 2
// perf-1112 round two (R6): a used process also idled 10 min with no cap, so a morning of chats left a CLI (about
// 300 MB each) per chat touched. Every idle process now counts against one cap; running turns do not.
export const CLAUDE_IDLE_LIMIT = 3
const INTERRUPT_TIMEOUT_MS = 5_000
// A continuation turn whose CLI never writes a result ends after this (T3 Code waits 2 minutes too).
const CONTINUATION_DEADLINE_MS = 120_000
const REQUEST_TIMEOUT_MS = 10_000
const CONTEXT_TIMEOUT_MS = 2_000
const MODELS_TIMEOUT_MS = 20_000
const MODELS_CACHE_TTL_MS = 10 * 60_000
const USAGE_TIMEOUT_MS = 20_000
const USAGE_TTL_MS = 60_000
const USAGE_RETRY_MS = 10 * 60_000
const USAGE_TRANSIENT_RETRY_MS = 30_000
const CLAUDE_UNSUPPORTED_USAGE_RE = /(?:unsupported control request subtype|unknown_subtype|unknown control request subtype|\bunsupported\b)/i
const STOP_GRACE_MS = 3_000
const STDERR_TAIL = 2_000

// Shown before the reply when a stale --resume id forced a fresh Claude session.
/** `PermissionRequest.command` / `paths` (allow-always scope): Bash's command, the file an edit tool writes. */
function claudeScope(name: string, input: Json): { command?: string; paths?: string[] } {
  if (name === "Bash" && typeof input.command === "string") return { command: input.command }
  const path = name === "NotebookEdit" ? input.notebook_path : name === "Edit" || name === "MultiEdit" || name === "Write" ? input.file_path : undefined
  return typeof path === "string" && path ? { paths: [path] } : {}
}

export const STALE_RESUME_NOTICE = phoneCopy.staleResume().text

// The resumed turn's final main-chain record should be near the end of the transcript.
const NATIVE_REWIND_PROOF_BYTES = 8 * 1024 * 1024

async function nativeRewindCursor(path: string, messageId: string): Promise<{ path: string; offset: number } | undefined> {
  const file = Bun.file(path)
  const size = file.size
  const start = Math.max(0, size - NATIVE_REWIND_PROOF_BYTES)
  const bytes = Buffer.from(await file.slice(start, size).arrayBuffer())
  const firstLine = start > 0 ? bytes.indexOf(10) : -1
  const lastLine = bytes.lastIndexOf(10)
  if (lastLine < 0 || (start > 0 && firstLine === lastLine)) return undefined
  const needle = JSON.stringify(messageId)
  const lines = bytes.subarray(firstLine + 1, lastLine).toString("utf8").split("\n")
  const written = lines.some((line) => {
    if (!line.includes(needle)) return false
    try {
      const record = obj(JSON.parse(line))
      return record.type === "assistant" && record.uuid === messageId
    } catch {
      return false
    }
  })
  if (written) return { path, offset: start + lastLine + 1 }
}

const STREAM_FLAGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
// Probe processes (models, usage, sign-in) start often, as often as once a minute: keep the user's settings (for the
// `/` list) but run none of their hooks (SessionStart would fire every time) and load no MCP server (T3 Code's
// Claude capabilities probe, MIT).
const PROBE_FLAGS = [
  ...STREAM_FLAGS,
  "--no-session-persistence",
  "--settings",
  JSON.stringify({ disableAllHooks: true }),
  "--strict-mcp-config",
  "--mcp-config",
  JSON.stringify({ mcpServers: {} }),
]
const PROBE_ENV = { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_AUTO_CONNECT_IDE: "0", CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1" }
// 2026-11-18: the CLI writes system/session_state_changed (idle | running | requires_action); `idle` is its
// authoritative turn-over signal, and a turn ends on it (plan 2026-11-18-turn-end-authoritative).
const SESSION_ENV = { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" }
const SESSION_FLAGS = [
  ...STREAM_FLAGS,
  "--include-partial-messages",
  // Each line the CLI takes is echoed when it takes it: a steer echoed inside a run was folded into that run. Read only
  // on the older path (a CLI without session state events, `ClaudeSession.stateEvents`).
  "--replay-user-messages",
  "--thinking-display",
  "summarized",
  "--permission-prompt-tool",
  "stdio",
]

// list_models.supportsFastMode (Claude Code 2.1.310). Off is the launch default; fast merges {"fastMode":true}.
const CLAUDE_FAST_SPEEDS = [
  { id: "off", label: "Standard", description: "Standard speed" },
  { id: "fast", label: "Fast", description: "Faster responses, higher cost" },
]

export const CLAUDE_PERMISSION_OPTIONS: PermissionOption[] = [
  { id: "allow", label: "批准", kind: "allow_once" },
  { id: "allow_session", label: "本会话总是允许", kind: "allow_always" },
  { id: "reject", label: "拒绝", kind: "reject_once" },
  { id: "reject_stop", label: "拒绝并停止", kind: "reject_once" },
]

const TOOL_KINDS: Record<string, ToolKind> = {
  Read: "read",
  NotebookRead: "read",
  Glob: "search",
  Grep: "search",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Bash: "execute",
  WebFetch: "fetch",
  WebSearch: "fetch",
}

type CostMark = { cost: number; output: number }
type ToolState = {
  id: string
  tool: string
  title: string
  kind: ToolKind
  detail: string
  status: ToolStatus
  diffs?: ToolDiff[]
  output?: string
  exitCode?: number
}
type Block = { type: "text" | "thinking"; index: number; id: string; text: string; done: boolean; matched: boolean; startedAt?: number; replyGroupId?: string }

// `--permission-mode` value. `claude --help` (2.1.309) lists "manual" for the asking mode; "default" is its alias.
export function claudePermissionFlag(mode: RudderPermissionMode): string {
  return mode === "ask" ? "manual" : mode
}

// set_permission_mode takes the SDK names, where the asking mode is "default".
function claudeControlMode(mode: RudderPermissionMode): string {
  return mode === "ask" ? "default" : mode
}

// The mode the CLI reports (system/init, system/status) as a Rudder id.
export function fromClaudeMode(mode: string): RudderPermissionMode {
  return mode === "default" || mode === "manual" ? "ask" : mode
}

// Modes the CLI only takes at launch (bypassPermissions): switching to them relaunches with --resume.
const LAUNCH_ONLY_MODES = new Set(CLAUDE_MODES.filter((mode) => mode.restart).map((mode) => mode.id))

type RateLimitStatus = NonNullable<QuotaWindow["status"]>
const RATE_LIMIT_STATUSES = new Set<string>(["allowed", "allowed_warning", "rejected"])

// rate_limit_event.rate_limit_info → one window. `utilization` is a fraction in current CLIs; a value over 1 is
// already a percent. `resetsAt` is unix seconds (a value that large is milliseconds already).
export function claudeRateLimit(info: Json, now = Date.now()): QuotaWindow | undefined {
  const kind = str(info.rateLimitType)
  const status = str(info.status)
  if (!kind || !RATE_LIMIT_STATUSES.has(status)) return undefined
  const resetsAt = claudeResetTimestamp(info.resetsAt)
  const used = num(info.utilization)
  const window: QuotaWindow = { kind, status: status as RateLimitStatus }
  if (resetsAt !== undefined) window.resetsAt = resetsAt
  if (used !== undefined) window.usedPercent = Math.max(0, Math.min(100, Math.round(used > 1 ? used : used * 100)))
  // A warning whose window has already reset says nothing about now.
  if (window.resetsAt !== undefined && window.resetsAt <= now) return { kind, status: "allowed" }
  return window
}

function claudeResetTimestamp(value: unknown): number | undefined {
  const reset = num(value)
  return reset === undefined ? undefined : reset > 1e12 ? reset : reset * 1000
}

const USAGE_WINDOWS: Record<string, number> = { five_hour: 300, seven_day: 10080, seven_day_opus: 10080, seven_day_sonnet: 10080 }

// get_usage (Claude Code 2.1.312, experimental) → the quota card. The account's own numbers, so use in the
// terminal or on claude.ai counts too. `utilization` is a percent here (14 = 14%); `resets_at` is ISO. A model with
// its own weekly limit (`model_scoped`) is a bucket of its own. Unavailable (API key login): nothing to show.
export function claudeUsage(response: Json, now = Date.now()): AgentQuota | undefined {
  if (response.rate_limits_available !== true) return undefined
  const limits = obj(response.rate_limits)
  const window = (entry: Json, kind: string, limit?: string): QuotaWindow[] => {
    const used = num(entry.utilization)
    if (used === undefined) return []
    const reset = Date.parse(str(entry.resets_at))
    return [
      {
        ...(limit ? { limit } : {}),
        kind,
        minutes: USAGE_WINDOWS[kind],
        usedPercent: Math.max(0, Math.min(100, Math.round(used))),
        ...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
      },
    ]
  }
  const windows = Object.keys(USAGE_WINDOWS).flatMap((kind) => window(obj(limits[kind]), kind))
  for (const scoped of Array.isArray(limits.model_scoped) ? limits.model_scoped.filter(isObject) : []) {
    const name = str(scoped.display_name)
    if (name) windows.push(...window(scoped, "seven_day", name))
  }
  const plan = str(response.subscription_type)
  return { ...(plan ? { plan } : {}), windows, updatedAt: now }
}

// An MCP form with no fields: a bare confirmation.
const ELICIT_CONFIRM: PermissionOption[] = [
  { id: "accept", label: "批准", kind: "allow_once" },
  { id: "decline", label: "拒绝", kind: "reject_once" },
]

const COMMANDS_CACHE_MS = 5 * 60_000

function parseNativeCommands(response: Json, cwd: string): ClaudeNativeCommand[] {
  if (!Array.isArray(response.commands)) throw new Error(`Claude initialize returned no commands catalogue for ${cwd}`)
  const commands: ClaudeNativeCommand[] = []
  for (const raw of response.commands) {
    const command = obj(raw)
    if (
      typeof command.name !== "string" ||
      !command.name.trim() ||
      /\p{Cc}/u.test(command.name) ||
      (command.description !== undefined && typeof command.description !== "string") ||
      (command.source !== undefined && typeof command.source !== "string") ||
      (command.builtin !== undefined && typeof command.builtin !== "boolean") ||
      (command.descriptionEnding !== undefined && typeof command.descriptionEnding !== "string")
    ) {
      throw new Error(`Claude initialize returned invalid commands metadata for ${cwd}`)
    }
    commands.push({
      name: command.name,
      description: command.description,
      ...(command.source !== undefined ? { source: command.source } : {}),
      ...(command.builtin !== undefined ? { builtin: command.builtin } : {}),
      ...(command.descriptionEnding !== undefined ? { descriptionEnding: command.descriptionEnding } : {}),
    })
  }
  return commands
}

export function createClaudeAdapter(options: ClaudeAdapterOptions): AgentAdapter {
  let lateSink: ((event: LateAgentEvent) => Promise<void>) | undefined
  let continuationSink: ((offer: ContinuationOffer) => boolean) | undefined
  const command = options.command ?? process.env.RUDDER_CLAUDE_BIN ?? "claude"
  const argv = (base: string[]) => [command, ...(options.args ? options.args(base) : base)]
  const policy = resolveRuntimePolicy(options.runtimePolicy)
  const lifecycleLog = options.lifecycleLog
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? (options.runtimePolicy?.processIdleMs !== undefined ? policy.processIdleMs : CLAUDE_IDLE_TIMEOUT_MS)
  const warmIdleMs = options.warmIdleMs ?? CLAUDE_WARM_IDLE_MS
  const warmLimit = options.warmLimit ?? CLAUDE_WARM_LIMIT
  const idleLimit = options.idleLimit ?? CLAUDE_IDLE_LIMIT
  const interruptTimeoutMs = options.interruptTimeoutMs ?? INTERRUPT_TIMEOUT_MS
  const continuationDeadlineMs = options.continuationDeadlineMs ?? CONTINUATION_DEADLINE_MS
  const sessions = new Map<string, ClaudeSession>()
  const drainingSessions = new Set<ClaudeSession>()
  const warming = new Map<string, { controller: AbortController; promise: Promise<ClaudeSession> }>()
  let disposing = false
  const COMMANDS_CACHE_MAX = 64
  const PROBE_POOL_IDLE_MS = 45_000
  const PROBE_POOL_MAX = 4
  const commandCache = new Map<string, { at: number; commands: Promise<AgentCommand[]> }>()
  let probeGeneration = 0
  let canonicalTmpdir: string | undefined
  type ProbeEntry = {
    proc: ClaudeProcess
    stamp: string
    commandsStamp?: string
    rawCwds: Set<string>
    inflight: number
    timer?: ReturnType<typeof setTimeout>
  }
  const probePools = new Map<string, ProbeEntry>()
  const detachedProbes = new Set<ProbeEntry>()
  const probeCreates = new Map<string, Promise<ProbeEntry>>()
  const PROBE_WAITER_TIMEOUT_MS = 30_000
  const probeWaiters: Array<{ resolve: () => void; timer: ReturnType<typeof setTimeout> }> = []
  const probingSessions = new Set<ClaudeSession>()
  const wakeProbeWaiters = () => {
    while (probeWaiters.length > 0) {
      const waiter = probeWaiters.shift()!
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
  }
  const waitForProbeSlot = () =>
    new Promise<void>((resolve, reject) => {
      const entry: { resolve: () => void; timer: ReturnType<typeof setTimeout> } = {
        resolve,
        timer: setTimeout(() => {
          const index = probeWaiters.indexOf(entry)
          if (index >= 0) probeWaiters.splice(index, 1)
          reject(new Error(`Timed out waiting for a Claude probe process slot after ${PROBE_WAITER_TIMEOUT_MS} ms`))
        }, PROBE_WAITER_TIMEOUT_MS),
      }
      entry.timer.unref?.()
      probeWaiters.push(entry)
    })
  const currentProbeStamp = () => `${currentFingerprint()}\0${probeGeneration}`
  const resolveProbeKey = async (cwd: string): Promise<string> => {
    const key = await realpath(cwd).catch(() => resolve(cwd))
    if (cwd === tmpdir()) canonicalTmpdir = key
    return key
  }
  const stopProbeEntry = async (cwd: string, entry: ProbeEntry) => {
    clearTimeout(entry.timer)
    entry.timer = undefined
    detachedProbes.delete(entry)
    if (probePools.get(cwd) === entry) {
      probePools.delete(cwd)
      wakeProbeWaiters()
    }
    await entry.proc.stop().catch(() => undefined)
  }
  const hasWarmProbe = (cwd = tmpdir()) => {
    const stamp = currentProbeStamp()
    const direct = probePools.get(cwd === tmpdir() && canonicalTmpdir ? canonicalTmpdir : cwd)
    if (direct?.proc.usable && direct.stamp === stamp) return true
    for (const candidate of probePools.values()) {
      if (candidate.proc.usable && candidate.stamp === stamp && candidate.rawCwds.has(cwd)) return true
    }
    return false
  }
  const findLiveIdleSession = (cwd?: string) =>
    [...sessions.values()].find((s) => (!cwd || s.cwd === cwd) && !s.turn && !s.closing && !probingSessions.has(s) && s.proc.usable)
  const evictIdleProbeSlot = () => {
    for (const [oldCwd, oldEntry] of probePools) {
      if (oldEntry.inflight === 0) {
        void stopProbeEntry(oldCwd, oldEntry)
        if (probePools.size < PROBE_POOL_MAX) return true
      }
    }
    return probePools.size < PROBE_POOL_MAX
  }
  const probeMatches = (entry: ProbeEntry | undefined, stamp: string, commandsStamp?: string): boolean =>
    Boolean(entry && entry.proc.usable && entry.stamp === stamp && (commandsStamp === undefined || entry.commandsStamp === commandsStamp))
  const detachProbeEntry = (cwd: string, entry: ProbeEntry) => {
    clearTimeout(entry.timer)
    entry.timer = undefined
    detachedProbes.add(entry)
    if (probePools.get(cwd) === entry) {
      probePools.delete(cwd)
      wakeProbeWaiters()
    }
  }
  const ensureProbeEntry = async (cwd: string, rawCwd: string, timeoutMs: number, stamp: string, commandsStamp?: string): Promise<ProbeEntry> => {
    while (true) {
      const pendingCreate = probeCreates.get(cwd)
      if (pendingCreate) {
        const created = await pendingCreate
        if (probeMatches(created, stamp, commandsStamp)) return created
        continue
      }
      let current = probePools.get(cwd)
      if (current && probeMatches(current, stamp, commandsStamp)) return current
      const createPromise = (async (): Promise<ProbeEntry> => {
        if (current && !probeMatches(current, stamp, commandsStamp)) {
          // Detach if busy so sibling callers finish on the old CLI without losing it mid-request.
          if (current.inflight > 0) detachProbeEntry(cwd, current)
          else await stopProbeEntry(cwd, current)
          current = undefined
        }
        if (disposing) throw new Error("Claude adapter disposed")
        while (probePools.size >= PROBE_POOL_MAX && !evictIdleProbeSlot()) {
          if (disposing) throw new Error("Claude adapter disposed")
          await waitForProbeSlot()
          current = probePools.get(cwd)
          if (current && probeMatches(current, stamp, commandsStamp)) return current
        }
        if (disposing) throw new Error("Claude adapter disposed")
        const entryCommandsStamp = commandsStamp ?? (await claudeCatalogueStamp(cwd).catch(() => undefined))
        if (disposing) throw new Error("Claude adapter disposed")
        const proc = new ClaudeProcess(argv(PROBE_FLAGS), cwd, () => undefined, PROBE_ENV, timeoutMs)
        const created: ProbeEntry = { proc, stamp, commandsStamp: entryCommandsStamp, rawCwds: new Set([rawCwd, cwd]), inflight: 0 }
        probePools.set(cwd, created)
        void proc.closed.then(() => {
          detachedProbes.delete(created)
          if (probePools.get(cwd) === created) {
            clearTimeout(created.timer)
            probePools.delete(cwd)
            wakeProbeWaiters()
          }
        })
        return created
      })().finally(() => {
        if (probeCreates.get(cwd) === createPromise) probeCreates.delete(cwd)
      })
      probeCreates.set(cwd, createPromise)
      return createPromise
    }
  }
  const withProbeProcess = async <T>(
    cwd: string,
    timeoutMs: number,
    fn: (proc: ClaudeProcess) => Promise<T>,
    options: { evictIfSoleCaller?: boolean; commandsStamp?: string } = {},
  ): Promise<T> => {
    if (disposing) throw new Error("Claude adapter disposed")
    const key = await resolveProbeKey(cwd)
    if (disposing) throw new Error("Claude adapter disposed")
    const stamp = currentProbeStamp()
    let entry: ProbeEntry | undefined
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const existing = probePools.get(key)
      if (existing && probeMatches(existing, stamp, options.commandsStamp) && !probeCreates.has(key)) {
        entry = existing
        break
      }
      const created = await ensureProbeEntry(key, cwd, timeoutMs, stamp, options.commandsStamp)
      if (disposing) throw new Error("Claude adapter disposed")
      if (probePools.get(key) === created && probeMatches(created, stamp, options.commandsStamp)) {
        entry = created
        break
      }
    }
    if (!entry) throw new Error("Claude probe process exited immediately after spawn")
    entry.rawCwds.add(cwd)
    clearTimeout(entry.timer)
    entry.timer = undefined
    probePools.delete(key)
    probePools.set(key, entry)
    entry.inflight += 1
    let transportFailure = false
    try {
      return await fn(entry.proc)
    } catch (error) {
      transportFailure = !entry.proc.usable || error instanceof RpcTimeoutError
      const shouldEvict = transportFailure || (options.evictIfSoleCaller === true && entry.inflight === 1)
      if (shouldEvict && probePools.get(key) === entry) {
        if (entry.inflight > 1) {
          // Detach so siblings do not lose the process mid-request; stop once inflight reaches 0.
          detachProbeEntry(key, entry)
        } else {
          await stopProbeEntry(key, entry)
        }
      }
      throw error
    } finally {
      entry.inflight -= 1
      if (entry.inflight === 0) wakeProbeWaiters()
      if (!entry.proc.usable || disposing || probePools.get(key) !== entry) {
        if (entry.inflight === 0) void stopProbeEntry(key, entry)
      } else if (probePools.get(key) === entry && entry.inflight === 0) {
        const ref = entry
        entry.timer = setTimeout(() => {
          if (probePools.get(key) === ref && ref.inflight === 0) void stopProbeEntry(key, ref)
        }, PROBE_POOL_IDLE_MS)
        entry.timer.unref?.()
      }
    }
  }
  const probeCommands = async (cwd: string, commandsStamp: string): Promise<AgentCommand[]> => {
    const probeTimeoutMs = Math.min(MODELS_TIMEOUT_MS, requestTimeoutMs === REQUEST_TIMEOUT_MS ? MODELS_TIMEOUT_MS : requestTimeoutMs)
    const [native, metadata] = await Promise.all([
      withProbeProcess(
        cwd,
        probeTimeoutMs,
        async (proc) => parseNativeCommands(await proc.request({ subtype: "initialize" }, probeTimeoutMs), cwd),
        { evictIfSoleCaller: true, commandsStamp },
      ),
      claudeLocalMetadata(cwd),
    ])
    return nativeClaudeCommands(native, metadata)
  }
  // Sessions whose process has no running turn, least recently used first; `warmed` is the part no turn has used yet.
  const resting = new Set<string>()
  const warmed = new Set<string>()
  // Last cumulative cost seen per Rudder session; survives respawns (see turnCost).
  const costMarks = new Map<string, CostMark>()
  let modelsChecking: Promise<AgentModel[]> | undefined
  let modelsCache: { stamp: string; at: number; promise: Promise<AgentModel[]> } | undefined
  let modelsGeneration = 0
  // list_models `resolvedModel` → the list's own entry (alias first), so a reported full id names a row of the list.
  const aliases = new Map<string, { id: string; label: string }>()
  // The latest rate_limit_event per rateLimitType, from any session's process.
  const rateLimits = new Map<string, Json>()
  const nowFn = options.now ?? Date.now
  const usageTimeoutMs = options.usageTimeoutMs ?? USAGE_TIMEOUT_MS
  let rateLimitsAt = 0
  // Native rewinds waiting for the next process of the session: --resume-session-at cuts the CLI's own transcript
  // after that record. Kept until a turn ran on such a process, so a warm process stopped unused does not lose it.
  const resumeAt = new Map<string, { nativeId: string; uuid: string }>()

  function currentFingerprint(): string {
    const resolved = resolvedBinaryCached(command) ?? command
    return resolved ? binaryFingerprint(resolved, options.watchedBinaryFiles?.()) : ""
  }

  function recordLifecycle(
    session: ClaudeSession,
    reason: ProcessRecycleReason,
    action: "closed" | "draining" | "poisoned",
    detail?: string,
    rssBytes?: number,
  ) {
    lifecycleLog?.record({
      at: Date.now(),
      agent: options.spec.id,
      pid: session.proc.pid,
      reason,
      action,
      ...(session.runningVersion ? { runningVersion: session.runningVersion } : {}),
      ...(options.diskVersion ? { diskVersion: options.diskVersion() } : {}),
      binaryChanged: session.fingerprint !== "" && session.fingerprint !== currentFingerprint(),
      ...(rssBytes !== undefined ? { rssBytes } : {}),
      uptimeSec: Math.max(0, Math.round((Date.now() - session.startedAt) / 1000)),
      controlTimeouts: session.controlTimeouts,
      activeSessions: session.turn ? 1 : 0,
      ...(detail ? { detail } : {}),
    })
  }

  function closeRetiredSession(
    session: ClaudeSession,
    reason: ProcessRecycleReason,
    detail?: string,
    opts?: { force?: boolean; rssBytes?: number; logClose?: boolean },
  ): Promise<void> {
    clearTimeout(session.idle)
    if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId)
    unpark(session.sessionId)
    drainingSessions.add(session)
    if (session.closing) return session.closing
    if (opts?.logClose !== false) recordLifecycle(session, reason, "closed", detail, opts?.rssBytes)
    const stopProc = opts?.force
      ? (() => {
          session.proc.kill()
          return session.proc.closed.then(() => {})
        })()
      : session.proc.stop()
    session.closing = Promise.all([stopProc, session.disposeUpstream()])
      .then(() => {})
      .finally(() => {
        drainingSessions.delete(session)
      })
    return session.closing
  }

  async function retireSession(
    session: ClaudeSession,
    reason: ProcessRecycleReason,
    detail?: string,
    opts?: { force?: boolean; rssBytes?: number },
  ): Promise<"closed" | "draining" | "missing"> {
    if (!session.proc.alive && !session.closing) return "missing"
    clearTimeout(session.idle)
    if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId)
    unpark(session.sessionId)
    if (reason === "control_timeout") session.poisoned = true
    if (session.turn && !opts?.force) {
      if (!session.draining) {
        session.draining = reason
        drainingSessions.add(session)
        recordLifecycle(session, reason, "draining", detail, opts?.rssBytes)
      }
      return "draining"
    }
    await closeRetiredSession(session, reason, detail, { force: opts?.force, rssBytes: opts?.rssBytes })
    return "closed"
  }

  function poisonSession(session: ClaudeSession, error: RpcTimeoutError) {
    // `initialize`, `get_context_usage` & `get_settings` are optional feature probes on older CLIs; `interrupt` already kills on timeout.
    if (error.method === "initialize" || error.method === "get_context_usage" || error.method === "get_settings" || error.method === "interrupt") return
    session.controlTimeouts += 1
    session.poisoned = true
    recordLifecycle(session, "control_timeout", "poisoned", `${error.method}: ${errorMessage(error)}`)
    clearTimeout(session.idle)
    if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId)
    unpark(session.sessionId)
    if (session.turn) {
      if (!session.draining) {
        session.draining = "control_timeout"
        drainingSessions.add(session)
        recordLifecycle(session, "control_timeout", "draining", `${error.method} timed out while busy`)
      }
      return
    }
    void closeRetiredSession(session, "control_timeout", `${error.method} timed out`, { logClose: false })
  }

  function evaluateSessionReuse(session: ClaudeSession) {
    return evaluateProcessReuse(
      {
        startedAt: session.startedAt,
        binaryFingerprint: session.fingerprint,
        launchDiskVersion: session.launchDiskVersion,
        runningVersion: session.runningVersion,
        draining: session.draining,
        poisoned: session.poisoned,
      },
      {
        binaryFingerprint: currentFingerprint(),
        diskVersion: options.diskVersion?.(),
        maxAgeMs: policy.maxAgeMs,
      },
    )
  }

  function spawn(ctx: WarmContext, upstreamAttachment?: UpstreamAttachment): ClaudeSession {
    const nativeId = ctx.nativeId ?? crypto.randomUUID()
    const base = [...SESSION_FLAGS]
    if (ctx.permissionMode !== "native") base.push("--permission-mode", claudePermissionFlag(ctx.permissionMode))
    if (ctx.model) base.push("--model", ctx.model)
    if (ctx.effort) base.push("--effort", ctx.effort)
    // --settings merges. Fast is a launch setting, so turning it off respawns without the flag.
    const fast = ctx.speed === "fast"
    if (fast) base.push("--settings", JSON.stringify({ fastMode: true }))
    if (upstreamAttachment?.claudeMcpServer && options.upstreamInteraction) {
      base.push("--mcp-config", JSON.stringify({ mcpServers: { [options.upstreamInteraction.id]: upstreamAttachment.claudeMcpServer } }))
    }
    // A copy forks its source on the first turn; --session-id names the fork (allowed only with --fork-session).
    const fork = !ctx.nativeId && ctx.forkFrom ? ctx.forkFrom : undefined
    if (fork) base.push("--resume", fork, "--fork-session", "--session-id", nativeId)
    else base.push(ctx.nativeId ? "--resume" : "--session-id", nativeId)
    const cut = resumeAt.get(ctx.sessionId)
    const cutAt = !fork && ctx.nativeId ? (ctx.nativeResumeAt ?? (cut?.nativeId === ctx.nativeId ? cut.uuid : undefined)) : undefined
    if (cutAt) base.push("--resume-session-at", cutAt)
    const fingerprint = currentFingerprint()
    const initialDiskVersion = options.diskVersion?.()
    const session = new ClaudeSession(
      {
        sessionId: ctx.sessionId,
        nativeId,
        resumed: Boolean(ctx.nativeId || fork),
        resumeAt: cutAt,
        cwd: ctx.cwd,
        effort: ctx.effort,
        fast,
        model: ctx.model,
        mode: ctx.permissionMode,
        fingerprint,
        launchDiskVersion: initialDiskVersion,
        runningVersion: initialDiskVersion,
        defaultTimeoutMs: requestTimeoutMs,
        ...(options.upstreamInteraction ? { upstreamInteraction: options.upstreamInteraction } : {}),
        ...(upstreamAttachment ? { upstreamAttachment } : {}),
        onTimeout: (error) => poisonSession(session, error),
        onLateFrame: (frame) => {
          if (!lateSink || !session.owner || frame.type !== "assistant") return false
          const task = str(frame.task_id)
          // Only a proven task patches its old anchor; anything else after the turn waits for a continuation.
          if (!task) return false
          const content = obj(frame.message).content
          const text = (Array.isArray(content) ? content : []).map(obj).filter(block => block.type === "text").map(block => str(block.text)).join("")
          if (!text) return false
          void lateSink({ identity: { ...session.owner, turnId: "", nativeSessionId: nativeId },
            eventId: str(frame.uuid), ...(task ? { nativeTaskId: task } : {}), text, complete: true })
            .catch(error => console.warn("Late Claude reply persistence failed", error))
          return true
        },
        onWake: (key, detail) => {
          if (!continuationSink || !session.owner) return false
          return continuationSink({ identity: { ...session.owner, nativeSessionId: nativeId }, key, detail, delivery: "buffered" })
        },
        onRateLimit: (info) => {
          const kind = str(info.rateLimitType)
          if (!kind) return
          rateLimits.set(kind, info)
          rateLimitsAt = nowFn()
        },
      },
      argv(base),
    )
    session.owner = ctx.executionIdentity
    session.proc.closed.then((code) => {
      clearTimeout(session.idle)
      drainingSessions.delete(session)
      if (sessions.get(ctx.sessionId) === session) sessions.delete(ctx.sessionId)
      if (!sessions.has(ctx.sessionId)) unpark(ctx.sessionId)
      if (!disposing && !session.closing) recordLifecycle(session, "process_exited", "closed", `exit code ${code}`)
      void session.disposeUpstream()
      session.turn?.exited(code, session.proc.stderr)
    })
    sessions.set(ctx.sessionId, session)
    return session
  }

  async function spawnWithUpstream(ctx: WarmContext, signal?: AbortSignal): Promise<ClaudeSession> {
    const provider = options.upstreamInteraction
    if (!provider) return spawn(ctx)
    const attachment = await provider.attach({ agentId: options.spec.id, sessionId: ctx.sessionId, cwd: ctx.cwd })
    if (signal?.aborted || disposing) {
      await Promise.resolve(attachment.dispose()).catch((error) =>
        console.warn(`rudderd: ${options.spec.id} upstream interaction dispose failed: ${errorMessage(error)}`),
      )
      throw new AbortedBeforeSpawnError()
    }
    try {
      return spawn(ctx, attachment)
    } catch (error) {
      await Promise.resolve(attachment.dispose()).catch((disposeError) =>
        console.warn(`rudderd: ${options.spec.id} upstream interaction dispose failed: ${errorMessage(disposeError)}`),
      )
      throw error
    }
  }

  // The one way a process goes idle: a stop timer, a place at the young end of the pool, and the pool trimmed to its
  // caps (the oldest warm ones first, and only a used turn may evict the oldest used process past `idleLimit`).
  function park(session: ClaudeSession, ms: number, warm: boolean) {
    clearTimeout(session.idle)
    const stopWhenIdle = () => {
      // A kept wake is waiting for its continuation turn; stopping the CLI would lose it (until CLAUDE_WAKE_KEEP_MS expires).
      if (session.keeping) {
        session.idle = setTimeout(stopWhenIdle, ms)
        session.idle.unref?.()
        return
      }
      if (!session.closing) {
        void closeRetiredSession(session, "idle_retired", `claude session idle for ${ms} ms`)
      }
    }
    session.idle = setTimeout(stopWhenIdle, ms)
    session.idle.unref?.()
    if (sessions.get(session.sessionId) !== session) return
    unpark(session.sessionId)
    resting.add(session.sessionId)
    if (warm) warmed.add(session.sessionId)
    const evict = (id: string): boolean => {
      if (id === session.sessionId) return false
      const idle = sessions.get(id)
      if (!idle || idle.turn || idle.keeping) return false
      unpark(id)
      sessions.delete(id)
      clearTimeout(idle.idle)
      void closeRetiredSession(idle, "idle_retired", "evicted from idle cap")
      return true
    }
    for (const id of [...warmed]) {
      if (warmed.size <= warmLimit && resting.size <= idleLimit) break
      evict(id)
    }
    if (!warm) {
      for (const id of [...resting]) {
        if (resting.size <= idleLimit) break
        if (warmed.has(id)) continue
        evict(id)
      }
    }
  }

  function activeSession(sessionId: string): ClaudeSession | undefined {
    const current = sessions.get(sessionId)
    return current?.turn ? current : [...drainingSessions].find((session) => session.sessionId === sessionId && session.turn)
  }

  function findSession(sessionId: string): ClaudeSession | undefined {
    return sessions.get(sessionId) ?? [...drainingSessions].find((session) => session.sessionId === sessionId)
  }

  function sessionsFor(sessionId: string): ClaudeSession[] {
    return [...sessions.values(), ...drainingSessions].filter((session) => session.sessionId === sessionId)
  }

  function unpark(sessionId: string) {
    resting.delete(sessionId)
    warmed.delete(sessionId)
  }

  // Reuses the live process when it still matches the session; otherwise respawns with --resume.
  async function acquire(ctx: AdapterContext): Promise<ClaudeSession> {
    const pendingWarm = warming.get(ctx.sessionId)
    if (pendingWarm) {
      await unlessAborted(pendingWarm.promise, ctx.signal).catch(() => undefined)
      if (ctx.signal.aborted) throw new AbortedBeforeSpawnError()
    }
    if ([...drainingSessions].some((session) => session.sessionId === ctx.sessionId || (ctx.nativeId && session.nativeId === ctx.nativeId))) {
      await waitForProcessRelease(() => ![...drainingSessions].some((session) =>
        session.sessionId === ctx.sessionId || (ctx.nativeId && session.nativeId === ctx.nativeId)), ctx.signal)
    }
    let session = sessions.get(ctx.sessionId)
    if (session && probingSessions.has(session)) {
      await waitForProcessRelease(() => !session || !probingSessions.has(session), ctx.signal)
    }
    if (session?.turn) throw new Error(`Claude session ${ctx.sessionId} already has a running turn`)
    if (session) clearTimeout(session.idle)
    unpark(ctx.sessionId)
    if (session) {
      const decision = evaluateSessionReuse(session)
      if (decision !== "reuse") {
        await retireSession(session, decision.reason, decision.detail)
        session = undefined
        if (ctx.signal.aborted) throw new AbortedBeforeSpawnError()
      }
    }
    const fast = ctx.speed === "fast"
    const matches =
      session?.proc.usable &&
      session.cwd === ctx.cwd &&
      // Clearing the effort needs a new process, so the user's own settings load again (T3 Code, MIT).
      (session.effort === ctx.effort || ctx.effort !== undefined) &&
      (ctx.nativeId ? session.nativeId === ctx.nativeId : !session.confirmed)
    if (session && !matches) {
      await retireSession(session, "process_exited", "session configuration changed")
      session = undefined
      if (ctx.signal.aborted) throw new AbortedBeforeSpawnError()
    }
    const abortReused = (reused: ClaudeSession): never => {
      if (reused.proc.usable && !reused.closing && !reused.draining) park(reused, idleTimeoutMs, false)
      throw new AbortedBeforeSpawnError()
    }
    if (session && (session.effort !== ctx.effort || session.fast !== fast)) {
      try {
        // Effort and fast mode change in place, saving the ~3 s cold start a respawn costs.
        const reply = await unlessAborted(
          session.proc.request({ subtype: "apply_flag_settings", settings: { effortLevel: ctx.effort, fastMode: fast ? true : null } }),
          ctx.signal,
        )
        if (ctx.signal.aborted || reply === undefined) abortReused(session)
        session.effort = ctx.effort
        session.fast = fast
      } catch (error) {
        if (error instanceof AbortedBeforeSpawnError) throw error
        // The respawn below passes --effort / --settings instead.
        await (session.closing ?? closeRetiredSession(session, session.poisoned ? "control_timeout" : "process_exited", "apply_flag_settings failed", { logClose: !session.poisoned }))
        session = undefined
        if (ctx.signal.aborted) throw new AbortedBeforeSpawnError()
      }
    }
    if (session && session.model !== ctx.model) {
      try {
        const reply = await unlessAborted(session.proc.request({ subtype: "set_model", model: ctx.model ?? "default" }), ctx.signal)
        if (ctx.signal.aborted || reply === undefined) abortReused(session)
        session.model = ctx.model
      } catch (error) {
        if (error instanceof AbortedBeforeSpawnError) throw error
        // The respawn below passes --model instead.
        await (session.closing ?? closeRetiredSession(session, session.poisoned ? "control_timeout" : "process_exited", "set_model failed", { logClose: !session.poisoned }))
        session = undefined
        if (ctx.signal.aborted) throw new AbortedBeforeSpawnError()
      }
    }
    const mode = ctx.permissionMode
    if (session && session.mode !== mode && LAUNCH_ONLY_MODES.has(mode)) {
      await closeRetiredSession(session, "process_exited", "permission mode requires relaunch", { logClose: false })
      session = undefined
      if (ctx.signal.aborted) throw new AbortedBeforeSpawnError()
    }
    if (session && session.mode !== mode) {
      try {
        const reply = await unlessAborted(session.proc.request({ subtype: "set_permission_mode", mode: claudeControlMode(mode) }), ctx.signal)
        if (ctx.signal.aborted || reply === undefined) abortReused(session)
        session.mode = mode
      } catch (error) {
        if (error instanceof AbortedBeforeSpawnError) throw error
        // The respawn below passes --permission-mode instead.
        await (session.closing ?? closeRetiredSession(session, session.poisoned ? "control_timeout" : "process_exited", "set_permission_mode failed", { logClose: !session.poisoned }))
        session = undefined
        if (ctx.signal.aborted) throw new AbortedBeforeSpawnError()
      }
    }
    return session ?? (options.upstreamInteraction ? spawnWithUpstream(ctx, ctx.signal) : spawn(ctx))
  }

  async function runTurn(session: ClaudeSession, userText: string, ctx: AdapterContext) {
    const turn = new Turn(session, trackTurnProgress(session, ctx), options.openUrl ?? openExternalUrl)
    turn.onInitModel = (model) => void ctx.emit(effectiveEvent({ model }))
    turn.manualCompact = /^\/compact(\s|$)/.test(userText.trim())
    session.owner = ctx.executionIdentity
    session.turn = turn
    const onAbort = () => turn.interrupt(interruptTimeoutMs)
    let deadline: ReturnType<typeof setTimeout> | undefined
    const outcome = turn.done.then(
      () => undefined,
      (error: Error) => error,
    )
    try {
      const content = await unlessAborted(claudeUserContent(userText, ctx.images ?? []).then((value) => ({ value })), ctx.signal)
      // An interrupt sent before the user line would not stop the run that line starts.
      if (!content || ctx.signal.aborted) {
        ctx.emit({ type: "text", id: crypto.randomUUID(), text: "Cancelled.", notice: true })
        return
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true })
      if (ctx.continuation) {
        // Plan 2026-11-17 D3: the CLI is told nothing; what it said with no turn replays here, then it is heard live.
        turn.started = true
        // The CLI may still be running past the deadline: stop it as the stop button would, so it opens no further turn.
        deadline = setTimeout(() => turn.interrupt(interruptTimeoutMs), continuationDeadlineMs)
        // Nothing kept (the process was replaced, or the offer was refused): there is nothing to wait for.
        if (session.replayWake() === 0) turn.expire()
      } else {
        session.hear()
        session.foldWake(turn)
        ctx.assertLaunchCurrent?.()
        session.proc.send({ type: "user", message: { role: "user", content: content.value }, parent_tool_use_id: null, session_id: "" })
        turn.started = true
        void reportEffective(session, ctx)
      }
      let failure = await outcome
      turn.closeTools()
      turn.closeCompaction()
      const lastMessageId = turn.reportNative()
      const results = turn.results
      const reported = turn.usageLimitObserved && turn.latestOwnedResult
        ? resultFailure(turn.latestOwnedResult, turn, session)
        : results.map((entry) => resultFailure(entry, turn, session)).find(Boolean)
      const stale = staleResume(failure ?? reported, turn, session)
      if (stale) throw stale
      const result = mergeResults(results)
      if (result) {
        if (!turn.interrupted) {
          for (const entry of results) if (!entry.is_error && typeof entry.result === "string" && entry.result) turn.recoverResult(entry)
        }
        const observedAt = Date.now()
        const { used, size } = await readClaudeContext(session)
        if (used !== undefined && size !== undefined) ctx.emit({ type: "contextSnapshot", used, size, observedAt })
        const usage = turnUsage(result, session, costMarks)
        if (usage) {
          if (used !== undefined) usage.contextUsed = used
          if (size !== undefined) usage.contextSize = size
          ctx.emit({ type: "usage", usage })
        }
        failure ??= reported
      }
      if (turn.interrupted && !turn.wroteText) ctx.emit({ type: "text", id: crypto.randomUUID(), text: "Cancelled.", notice: true })
      ctx.emit({ type: "replyDisposition", value: turn.finalText ? "present" : turn.wroteText ? "unknown" : "absent", nativeMessageIds: [...turn.finalIds] })
      if (failure) throw failure
      if (!turn.interrupted && session.confirmed && session.resumeAt && lastMessageId && lastMessageId !== session.resumeAt) {
        const path = await findTranscriptAsync(options.projectsDir ?? claudeHandoffDirs().projectsDir, session.nativeId, { fresh: true })
        if (path) {
          // Initialization and stdin delivery are not evidence that the CLI persisted the cut.
          const cursor = await Promise.race([
            nativeRewindCursor(path, lastMessageId).catch(() => undefined),
            Bun.sleep(1_000).then(() => undefined),
          ])
          if (cursor && !ctx.signal.aborted) {
            const cut = session.resumeAt
            await ctx.emit({ type: "native", nativeId: session.nativeId, rewindApplied: { cut, cursor } })
            if (resumeAt.get(ctx.sessionId)?.uuid === cut) resumeAt.delete(ctx.sessionId)
            session.resumeAt = undefined
          }
        }
      }
    } finally {
      clearTimeout(deadline)
      ctx.signal.removeEventListener("abort", onAbort)
      turn.dispose()
      session.turn = undefined
      session.lastActivityAt = Date.now()
      if (session.draining) {
        void closeRetiredSession(session, session.draining, "drained session became idle")
      } else if (session.proc.usable) {
        park(session, idleTimeoutMs, false)
      }
    }
    ctx.emit({ type: "lifecycle", phase: "terminal", terminalStatus: turn.interrupted ? "interrupted" : "completed", confirmedResult: turn.confirmedResult, pendingFinalization: false })
  }

  async function fetchModels(): Promise<{ models: AgentModel[]; aliases: Map<string, { id: string; label: string }> }> {
    const requestModels = async (proc: ClaudeProcess) => {
      const response = await proc.request({ subtype: "list_models" }, MODELS_TIMEOUT_MS)
      const objects = (Array.isArray(response.models) ? response.models : []).filter(isObject)
      const models = objects.flatMap((entry) => {
        const id = str(entry.value)
        if (!id) return []
        const efforts = Array.isArray(entry.supportedEffortLevels) ? entry.supportedEffortLevels.filter(isString) : []
        const speeds = entry.supportsFastMode === true ? CLAUDE_FAST_SPEEDS : undefined
        return [{ id, label: str(entry.displayName) || id, efforts, ...(speeds ? { speeds, defaultSpeed: "off" } : {}) }]
      })
      return { models, aliases: buildAliases(objects) }
    }
    const live = findLiveIdleSession()
    if (live) {
      try {
        return await requestModels(live.proc)
      } catch {
        // Fall through to pooled probe if the live session closed or declined meanwhile.
      }
    }
    return withProbeProcess(tmpdir(), requestTimeoutMs, requestModels)
  }

  function buildAliases(list: Json[]): Map<string, { id: string; label: string }> {
    const next = new Map<string, { id: string; label: string }>()
    for (const entry of list) {
      const id = str(entry.value)
      const resolved = str(entry.resolvedModel)
      if (!id || !resolved || id === "default") continue
      const known = next.get(resolved)
      // An alias (opus) names the row the picker ticks; the full id's own row (claude-opus-5-5) only when no alias does.
      if (!known || (known.id === resolved && id !== resolved)) next.set(resolved, { id, label: str(entry.displayName) || id })
    }
    return next
  }

  /** `applied` as an `effective` event: the list's id for the model, and the 1M window in its name. */
  function effectiveEvent(applied: ClaudeApplied): Extract<AgentEvent, { type: "effective" }> {
    const named = applied.model ? (aliases.get(applied.model) ?? { id: applied.model, label: claudeModelName(applied.model) }) : undefined
    const label = named && applied.contextSize !== undefined && applied.contextSize >= 1_000_000 ? `${named.label} (1M)` : named?.label
    return { type: "effective", ...(named ? { model: named.id } : {}), ...(label ? { modelLabel: label } : {}), ...(applied.effort ? { effort: applied.effort } : {}) }
  }

  // Once per process and choice: what the process really runs with (flags, user and project settings, modelSettings).
  // A CLI without get_settings reports the model its system/init named (Turn.init), effort unknown.
  async function reportEffective(session: ClaudeSession, ctx: AdapterContext) {
    const key = `${session.model ?? ""}\0${session.effort ?? ""}\0${session.fast}`
    if (session.effectiveKey === key) return
    session.effectiveKey = key
    const applied = await readClaudeApplied(session.proc)
    if (session.effectiveKey !== key) return
    if (applied === "unsupported") {
      session.settingsUnsupported = true
      if (session.initModel) void ctx.emit(effectiveEvent({ model: session.initModel }))
      return
    }
    if (!applied) {
      // No answer this time (busy, timed out): the next turn asks again.
      session.effectiveKey = undefined
      return
    }
    // The list's aliases name the model the way the picker does (review L3): read it once if no one has yet.
    await ensureModels().catch(() => undefined)
    void ctx.emit(effectiveEvent(applied))
  }

  async function modelsStamp(generation: number): Promise<string> {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
    const [cred, kc] = await Promise.all([
      stat(join(dir, ".credentials.json")).then(
        (st) => `${st.ino}:${st.mtimeMs}:${st.size}`,
        () => "",
      ),
      options.credentialStamp ? Promise.resolve().then(() => options.credentialStamp!()).catch(() => 0) : 0,
    ])
    return `${currentFingerprint()}|${cred}|${kc}|${generation}`
  }

  function ensureModels(): Promise<AgentModel[]> {
    if (modelsChecking) return modelsChecking
    const generation = modelsGeneration
    const checking = (async () => {
      const stamp = await modelsStamp(generation)
      const now = nowFn()
      if (modelsCache && modelsCache.stamp === stamp && now - modelsCache.at < MODELS_CACHE_TTL_MS) {
        return modelsCache.promise
      }
      if (generation !== modelsGeneration) return ensureModels()
      const entry = {
        stamp,
        at: now,
        promise: undefined as unknown as Promise<AgentModel[]>,
      }
      entry.promise = fetchModels().then(
        (fetched) => {
          if (modelsCache === entry) {
            if (fetched.models.length === 0) {
              modelsCache = undefined
            } else {
              aliases.clear()
              for (const [resolved, alias] of fetched.aliases) aliases.set(resolved, alias)
            }
          }
          return fetched.models
        },
        (error: unknown) => {
          if (modelsCache === entry) modelsCache = undefined
          throw error
        },
      )
      modelsCache = entry
      return entry.promise
    })().finally(() => {
      if (modelsChecking === checking) modelsChecking = undefined
    })
    modelsChecking = checking
    return checking
  }

  // get_usage, at most once a minute (a new rate_limit_event reads again sooner). Real protocol "unsupported"
  // (older CLI without get_usage) backs off for USAGE_RETRY_MS (10 min); transient timeouts/process errors back off
  // for USAGE_TRANSIENT_RETRY_MS (30 s) and throw so readQuota keeps persisted lastQuota.
  type UsageCache =
    | { kind: "ok"; at: number; value: AgentQuota | undefined }
    | { kind: "unsupported"; at: number }
    | { kind: "transient"; at: number; error: Error }

  let usage: UsageCache | undefined
  let usageReading: Promise<UsageCache> | undefined
  let usageSucceededAt = 0

  function isUnsupportedUsageError(error: unknown): boolean {
    if (error instanceof RpcTimeoutError) return false
    return CLAUDE_UNSUPPORTED_USAGE_RE.test(errorMessage(error))
  }

  function readUsage(force = false, noSpawn = false): Promise<UsageCache> {
    const current = nowFn()
    if (!force && usage && usage.at > rateLimitsAt) {
      const ttl =
        usage.kind === "unsupported"
          ? USAGE_RETRY_MS
          : usage.kind === "transient"
            ? USAGE_TRANSIENT_RETRY_MS
            : USAGE_TTL_MS
      if (current - usage.at < ttl) return Promise.resolve(usage)
    }
    if (!usageReading && noSpawn && !findLiveIdleSession() && !hasWarmProbe(tmpdir())) {
      return Promise.reject(new BackgroundListSkipped("claude has no warm process to read limits"))
    }
    usageReading ??= fetchUsage()
      .then((value): UsageCache => {
        const at = nowFn()
        if (value) usageSucceededAt = at
        return { kind: "ok", at, value }
      })
      .catch((error: unknown): UsageCache => {
        const at = nowFn()
        if (isUnsupportedUsageError(error)) return { kind: "unsupported", at }
        const err = error instanceof Error ? error : new Error(errorMessage(error))
        return { kind: "transient", at, error: err }
      })
      .then((entry) => {
        usage = entry
        return entry
      })
      .finally(() => {
        usageReading = undefined
      })
    return usageReading
  }

  async function fetchUsage(): Promise<AgentQuota | undefined> {
    const live = findLiveIdleSession()
    if (live) {
      try {
        return claudeUsage(await live.proc.request({ subtype: "get_usage", skip_behaviors: true }, usageTimeoutMs), nowFn())
      } catch (error) {
        if (isUnsupportedUsageError(error) || error instanceof RpcTimeoutError) throw error
      }
    }
    // Shared short-lived probe process coalesces startup usage/models/account probes onto one CLI.
    return withProbeProcess(tmpdir(), requestTimeoutMs, async (proc) =>
      claudeUsage(await proc.request({ subtype: "get_usage", skip_behaviors: true }, usageTimeoutMs), nowFn()),
    )
  }

  // The initialize reply names the account; only a definite "no credentials" counts as signed out.
  async function fetchAccount(): Promise<Json | undefined> {
    return withProbeProcess(tmpdir(), requestTimeoutMs, async (proc) => {
      const response = await proc.request({ subtype: "initialize" }, MODELS_TIMEOUT_MS)
      return isObject(response.account) ? response.account : undefined
    })
  }

  return {
    setLateEventSink(sink) { lateSink = sink },
    setContinuationSink(sink) {
      continuationSink = sink
    },
    cancelContinuation(sessionId) {
      sessions.get(sessionId)?.quieten()
    },
    spec: options.spec,
    tracksGenerationSubmission: true,
    async detect() {
      if (!resolvedBinaryCached(command)) return unavailable(phoneCopy.commandMissing(command))
      const found = { available: true }
      // A probe that fails or times out proves nothing: the agent stays available and a turn says why.
      const account = await fetchAccount().catch(() => undefined)
      return account && claudeSignedOut(account) ? unavailable(phoneCopy.claudeSignedOut()) : found
    },
    async diagnostics(cwd, nativeId) {
      const configRoot = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
      const live = nativeId ? [...sessions.values()].find(session => session.nativeId === nativeId && session.cwd === cwd && session.proc.usable) : undefined
      if (live) return readClaudeDiagnostics(method => live.proc.request({ subtype: method }), cwd, configRoot, nativeId)
      let proc: ClaudeProcess | undefined
      try {
        proc = new ClaudeProcess(argv([...STREAM_FLAGS, "--no-session-persistence", "--settings", JSON.stringify({ disableAllHooks: true })]), cwd,
          () => undefined, { ...process.env, CLAUDE_CODE_AUTO_CONNECT_IDE: "0", CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1" })
        await proc.request({ subtype: "initialize" }, MODELS_TIMEOUT_MS)
        const probe = proc
        return await readClaudeDiagnostics(method => probe.request({ subtype: method }, MODELS_TIMEOUT_MS), cwd, configRoot)
      } catch {
        throw new Error("Claude diagnostics unavailable; verify CLI installation and configuration")
      } finally {
        await proc?.stop()
      }
    },
    async listCommands(cwd) {
      const realCwd = await realpath(cwd).catch(() => resolve(cwd))
      const catalogueStamp = await claudeCatalogueStamp(realCwd)
      const now = Date.now()
      for (const [oldKey, oldEntry] of commandCache) {
        if (now - oldEntry.at >= COMMANDS_CACHE_MS) commandCache.delete(oldKey)
      }
      const key = `${probeGeneration}\0${binaryStampCached(command)}\0${catalogueStamp}\0${realCwd}`
      const hit = commandCache.get(key)
      if (hit) {
        commandCache.delete(key)
        commandCache.set(key, hit)
        return hit.commands
      }
      const warm = [...sessions.values()].find(
        (session) =>
          session.commands &&
          session.proc.usable &&
          session.commandsStamp === catalogueStamp &&
          (session.cwd === cwd || session.cwd === realCwd || session.realCwd === realCwd),
      )
      // Do not re-send `initialize` to a live session whose constructor already initializes it; coalesce via commandCache.
      const entry = {
        at: now,
        commands: (warm?.commands
          ? claudeLocalMetadata(realCwd).then((metadata) => nativeClaudeCommands(warm.commands!, metadata))
          : probeCommands(realCwd, catalogueStamp)
        ).catch((error: unknown) => {
          if (commandCache.get(key) === entry) commandCache.delete(key)
          throw error
        }),
      }
      commandCache.set(key, entry)
      if (commandCache.size > COMMANDS_CACHE_MAX) {
        const oldest = commandCache.keys().next().value
        if (oldest !== undefined) commandCache.delete(oldest)
      }
      return entry.commands
    },
    effectiveConfigPaths(cwd) {
      const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
      // Managed settings outrank the user's (macOS path; Linux /etc/claude-code). ANTHROPIC_MODEL is fixed for rudderd's life.
      const managed = process.platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-settings.json" : "/etc/claude-code/managed-settings.json"
      return [managed, join(root, "settings.json"), join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")]
    },
    // A probe in the folder, answered before any user message: what a session started there with no model or effort
    // chosen runs with (user and project settings, modelSettings per model). An older CLI has nothing to say.
    async effectiveSettings({ cwd }) {
      if (!resolvedBinaryCached(command)) return undefined
      const idle = findLiveIdleSession(cwd)
      let applied: ClaudeApplied | "unsupported" | undefined
      if (idle) {
        probingSessions.add(idle)
        try {
          applied = await readClaudeApplied(idle.proc, MODELS_TIMEOUT_MS).catch(() => undefined)
        } finally {
          probingSessions.delete(idle)
        }
      } else {
        applied = await withProbeProcess(cwd, requestTimeoutMs, (proc) => readClaudeApplied(proc, MODELS_TIMEOUT_MS))
      }
      if (applied === "unsupported") return undefined
      // A probe that did not answer is a failed read: the cache keeps no empty answer for it.
      if (!applied) throw new Error("Claude get_settings probe did not answer")
      // The list's aliases name the model the way the picker does.
      await ensureModels().catch(() => undefined)
      const { model, modelLabel, effort } = effectiveEvent(applied)
      return { ...(model ? { model } : {}), ...(modelLabel ? { modelLabel } : {}), ...(effort ? { effort } : {}), source: "config" as const }
    },
    forgetDetect() {
      invalidateBinaryCache(command)
      modelsGeneration += 1
      probeGeneration += 1
      modelsCache = undefined
      modelsChecking = undefined
      aliases.clear()
      commandCache.clear()
      for (const [k, entry] of [...probePools.entries()]) {
        if (entry.inflight > 0) detachProbeEntry(k, entry)
        else void stopProbeEntry(k, entry)
      }
    },
    listModels() {
      return ensureModels()
    },
    // The account's own windows from get_usage; a CLI without it falls back to the last rate_limit_event, with
    // empty windows until a turn on this computer reported one (the phone writes 「还没有数据」).
    async limits(opts?: QuotaReadOptions): Promise<AgentQuota | undefined> {
      if (!resolvedBinaryCached(command)) return undefined
      const result = await readUsage(opts?.force === true, opts?.noSpawn === true)
      if (result.kind === "ok") return result.value
      const current = nowFn()
      const windows = [...rateLimits.values()].flatMap((info) => claudeRateLimit(info, current) ?? [])
      if (result.kind === "transient") {
        // Keep a previously obtained richer get_usage snapshot intact unless a newer rate_limit_event arrived.
        if (windows.length > 0 && (usageSucceededAt === 0 || rateLimitsAt > usageSucceededAt)) {
          return { windows, updatedAt: rateLimitsAt || current }
        }
        throw result.error
      }
      return { windows, updatedAt: rateLimitsAt || current }
    },
    async setMode(sessionId, mode) {
      const session = activeSession(sessionId)
      if (!session?.turn || !session.proc.usable || session.mode === mode || LAUNCH_ONLY_MODES.has(mode)) return false
      await session.proc.request({ subtype: "set_permission_mode", mode: claudeControlMode(mode) })
      session.mode = mode
      return true
    },
    async steer(sessionId, text, images) {
      const session = activeSession(sessionId)
      const turn = session?.turn
      if (!session || !turn?.steerable || !session.proc.usable) return false
      const content = images?.length ? await claudeUserContent(text, images) : text
      // Re-check after reading image files from disk: the turn or child process may have ended meanwhile.
      if (session.turn !== turn || !turn.steerable || !session.proc.usable) return false
      // The CLI queues this line or folds it into the run it is in; either way the turn ends on the CLI's next idle.
      // An older CLI is counted: one more result, unless the echo shows it folded (`Turn.replayed`).
      turn.expectRun(content)
      session.proc.send({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
        session_id: "",
      })
      return true
    },
    warm(ctx) {
      // CLI start-up (hooks, plugins) took about 3 s before a turn could begin. The process waits on stdin until
      // the first message; unused, the warm idle timer stops it, and the idle pool's caps stop the oldest.
      if ([...drainingSessions].some((session) => session.sessionId === ctx.sessionId || (ctx.nativeId && session.nativeId === ctx.nativeId))) {
        return
      }
      const live = sessions.get(ctx.sessionId)
      if (live?.proc.usable) {
        const decision = !live.turn ? evaluateSessionReuse(live) : "reuse"
        if (decision !== "reuse") {
          void retireSession(live, decision.reason, decision.detail)
          return
        } else {
          // Opened again: it moves to the young end with the lifetime it already had.
          if (!live.turn && resting.delete(ctx.sessionId)) {
            resting.add(ctx.sessionId)
            if (warmed.delete(ctx.sessionId)) warmed.add(ctx.sessionId)
          }
          return
        }
      }
      const usedIdleCount = [...resting].filter((id) => !warmed.has(id)).length
      // Never spawn a browse-only warm process if doing so would require evicting a used session.
      if (warmLimit <= 0 || usedIdleCount >= idleLimit) return
      if (!options.upstreamInteraction) {
        park(spawn(ctx), warmIdleMs, true)
        return
      }
      if (warming.has(ctx.sessionId)) return
      const controller = new AbortController()
      const entry = {
        controller,
        promise: spawnWithUpstream(ctx, controller.signal)
          .then((warmedSession) => {
            if (controller.signal.aborted || disposing) {
              void warmedSession.proc.stop()
              void warmedSession.disposeUpstream()
            } else {
              park(warmedSession, warmIdleMs, true)
            }
            return warmedSession
          })
          .finally(() => {
            if (warming.get(ctx.sessionId) === entry) warming.delete(ctx.sessionId)
          }),
      }
      entry.promise.catch(() => undefined)
      warming.set(ctx.sessionId, entry)
    },
    async reply(userText, ctx) {
      if (ctx.signal.aborted) return
      ctx.emit({ type: "status", status: "running" })
      let session: ClaudeSession
      try {
        session = await acquire(ctx)
      } catch (error) {
        if (error instanceof AbortedBeforeSpawnError || ctx.signal.aborted) {
          ctx.emit({ type: "text", id: crypto.randomUUID(), text: "Cancelled.", notice: true })
          return
        }
        throw error
      }
      if (ctx.signal.aborted) {
        // No turn ran on it and acquire cleared any idle timer: left alone, the process would run until rudderd exits.
        await Promise.all([session.proc.stop(), session.disposeUpstream()])
        ctx.emit({ type: "text", id: crypto.randomUUID(), text: "Cancelled.", notice: true })
        return
      }
      try {
        await runTurn(session, userText, ctx)
      } catch (error) {
        if (!(error instanceof StaleResumeError) || ctx.signal.aborted || ctx.requireNativeSession) throw error
        // The resume id is gone (deleted, other machine): carry on in a fresh session, like Codex and ACP.
        await Promise.all([session.proc.stop(), session.disposeUpstream()])
        // An abort that landed while the stale process stopped ends the turn here.
        if (ctx.signal.aborted) {
          ctx.emit({ type: "text", id: crypto.randomUUID(), text: "Cancelled.", notice: true })
          return
        }
        const fresh = { ...ctx, nativeId: undefined, forkFrom: undefined }
        let freshSession: ClaudeSession
        try {
          freshSession = options.upstreamInteraction ? await spawnWithUpstream(fresh, ctx.signal) : spawn(fresh)
        } catch (spawnError) {
          if (spawnError instanceof AbortedBeforeSpawnError || ctx.signal.aborted) {
            ctx.emit({ type: "text", id: crypto.randomUUID(), text: "Cancelled.", notice: true })
            return
          }
          throw spawnError
        }
        // A copy whose source is gone still carries the transcript over, so nothing is lost to announce.
        if (ctx.forkFrom && !ctx.nativeId) return runTurn(freshSession, withCarryOver(userText, ctx.carryOver), fresh)
        // Rudder's own line, not the agent's: a notice the phone words in its own language.
        ctx.emit({ type: "text", id: crypto.randomUUID(), text: STALE_RESUME_NOTICE, notice: true, copy: phoneCopy.staleResume() })
        await runTurn(freshSession, userText, fresh)
      }
    },
    async stopBackground(sessionId) {
      const turn = activeSession(sessionId)?.turn
      if (!turn) return false
      return turn.stopBackground(REQUEST_TIMEOUT_MS)
    },
    runtimePolicy: options.runtimePolicy,
    forks: true,
    reportsProgress: true,
    recoveryActivity(identity) {
      const session = activeSession(identity.sessionId) ?? findSession(identity.sessionId)
      if (!session?.turn || session.owner?.turnId !== identity.turnId || session.owner.generation !== identity.generation) return undefined
      return { processExited: !session.proc.alive, openBackground: session.turn.background.open }
    },
    processes() {
      const live = [...sessions.values(), ...drainingSessions]
      const list = live
        .filter((session) => session.proc.alive)
        .map((session) => ({ agent: options.spec.id, pid: session.proc.pid, sessionIds: [session.sessionId], shared: false }))
      for (const entry of probePools.values()) {
        if (entry.proc.alive) {
          list.push({ agent: options.spec.id, pid: entry.proc.pid, sessionIds: [], shared: true })
        }
      }
      return list
    },
    processStats(): ManagedProcessStats[] {
      const all = [...sessions.values(), ...drainingSessions]
      const list: ManagedProcessStats[] = all
        .filter((session) => session.proc.alive)
        .map((session) => ({
          agent: options.spec.id,
          pid: session.proc.pid,
          startedAt: session.startedAt,
          lastActivityAt: session.lastActivityAt,
          lastTurnProgress: lastTurnProgress(session),
          ...(session.runningVersion ? { runningVersion: session.runningVersion } : {}),
          busy: Boolean(session.turn),
          draining: session.draining !== undefined,
          poisoned: session.poisoned,
          controlTimeouts: session.controlTimeouts,
          activeSessions: 1,
        }))
      const now = Date.now()
      for (const entry of probePools.values()) {
        if (!entry.proc.alive) continue
        list.push({
          agent: options.spec.id,
          pid: entry.proc.pid,
          startedAt: now,
          lastActivityAt: now,
          busy: entry.inflight > 0,
          draining: false,
          poisoned: false,
          controlTimeouts: 0,
          activeSessions: 0,
        })
      }
      return list
    },
    async recycleProcess(pid, reason, info) {
      const target = [...sessions.values(), ...drainingSessions].find((session) => session.proc.pid === pid)
      if (!target) return "missing"
      return retireSession(target, reason, info?.detail, { force: info?.force, rssBytes: info?.rssBytes })
    },
    release(sessionId) {
      warming.get(sessionId)?.controller.abort()
      const session = sessions.get(sessionId)
      if (!session || session.turn) return
      sessions.delete(sessionId)
      unpark(sessionId)
      clearTimeout(session.idle)
      void session.proc.stop()
      void session.disposeUpstream()
    },
    async rewind(sessionId, cut) {
      if (!cut.keepThrough) return false
      const session = sessions.get(sessionId)
      if (session?.turn) return false
      // The CLI exits with "No message found with message.uuid" at a record its transcript no longer has (rewound
      // or cleared in a terminal), which would fail every later turn.
      const path = await findTranscriptAsync(options.projectsDir ?? claudeHandoffDirs().projectsDir, cut.nativeId, { fresh: true })
      // Streamed (review2-1117): a long session's transcript is tens of MB, read whole just to find one uuid.
      if (!path || !(await fileContains(path, `"uuid":"${cut.keepThrough}"`))) return false
      resumeAt.set(sessionId, { nativeId: cut.nativeId, uuid: cut.keepThrough })
      if (session) {
        // A live process still holds the removed turns in memory; the next one starts at the cut.
        sessions.delete(sessionId)
        unpark(sessionId)
        clearTimeout(session.idle)
        await Promise.all([session.proc.stop(), session.disposeUpstream()])
      }
      return true
    },
    forget(sessionId) {
      costMarks.delete(sessionId)
      resumeAt.delete(sessionId)
      warming.get(sessionId)?.controller.abort()
      const matches = sessionsFor(sessionId)
      if (matches.length === 0) return
      sessions.delete(sessionId)
      unpark(sessionId)
      for (const session of matches) {
        drainingSessions.delete(session)
        clearTimeout(session.idle)
        void session.proc.stop()
        void session.disposeUpstream()
      }
    },
    async dispose() {
      disposing = true
      commandCache.clear()
      const pendingWarms = [...warming.values()].map((entry) => {
        entry.controller.abort()
        return entry.promise.catch(() => undefined)
      })
      const pendingProbeCreates = [...probeCreates.values()].map((p) => p.catch(() => undefined))
      await Promise.all(pendingProbeCreates)
      const probes = [...probePools.entries()]
      probePools.clear()
      const detached = [...detachedProbes]
      detachedProbes.clear()
      wakeProbeWaiters()
      const live = [...sessions.values(), ...drainingSessions]
      sessions.clear()
      drainingSessions.clear()
      resting.clear()
      warmed.clear()
      await Promise.all([
        ...pendingWarms,
        ...probes.map(([cwd, entry]) => stopProbeEntry(cwd, entry)),
        ...detached.map((entry) => entry.proc.stop().catch(() => undefined)),
        ...live.map((session) => {
          clearTimeout(session.idle)
          return Promise.all([session.closing ?? session.proc.stop(), session.disposeUpstream()])
        }),
      ])
    },
  }
}

type Pending = { resolve: (response: Json) => void; reject: (error: Error) => void }

// Transport: NDJSON over stdio, host-initiated control requests, exit tracking.
class ClaudeProcess {
  readonly closed: Promise<number>
  alive = true
  onTimeout?: (error: RpcTimeoutError) => void
  private stopping = false
  private readonly lines: LineProcess
  private readonly requests = new Map<string, Pending>()
  private nextRequest = 0

  constructor(
    argv: string[],
    cwd: string,
    private readonly onFrame: (frame: Json) => void,
    env?: Record<string, string | undefined>,
    private readonly defaultTimeoutMs: number = REQUEST_TIMEOUT_MS,
  ) {
    this.lines = spawnLines(argv, { cwd, onLine: (line) => this.line(line), stderrMax: STDERR_TAIL, ...(env ? { env } : {}) })
    // Reported after stdout drained (bounded), so a final result line is never lost.
    this.closed = this.lines.exited.then((code) => {
      this.alive = false
      const detail = this.stderr ? `: ${this.stderr}` : ""
      for (const pending of this.requests.values()) pending.reject(new Error(`Claude exited with code ${code}${detail}`))
      this.requests.clear()
      return code
    })
  }

  get pid(): number {
    return this.lines.pid
  }

  get stderr(): string {
    return this.lines.stderrTail()
  }

  // False once stdin is closed: the CLI is on its way out.
  get usable(): boolean {
    return this.alive && !this.stopping
  }

  send(frame: Json) {
    this.lines.write(JSON.stringify(frame))
  }

  request(request: Json, timeoutOrOptions: number | RpcRequestOptions = this.defaultTimeoutMs): Promise<Json> {
    if (!this.alive) return Promise.reject(new Error(`Claude process exited; cannot send ${String(request.subtype)}`))
    const method = String(request.subtype)
    const { timeoutMs, signal } = resolveRpcRequestOptions(timeoutOrOptions, this.defaultTimeoutMs)
    if (signal?.aborted) {
      const err = new RpcTimeoutError(method, timeoutMs ?? 0, true, `Claude aborted ${method}`)
      this.onTimeout?.(err)
      return Promise.reject(err)
    }
    const id = `rudder_${++this.nextRequest}`
    return new Promise<Json>((resolve, reject) => {
      const waiter = createTimedWaiter<Json>({
        method,
        timeoutMs,
        signal,
        timeoutMessage: (ms) => `Claude did not answer ${method} within ${ms} ms`,
        abortMessage: () => `Claude aborted ${method}`,
        onTimeout: (err) => this.onTimeout?.(err),
        onCancel: () => this.requests.delete(id),
        resolve,
        reject,
      })
      this.requests.set(id, waiter)
      this.send({ type: "control_request", request_id: id, request })
    })
  }

  respond(requestId: string, response: Json) {
    this.send({ type: "control_response", response: { subtype: "success", request_id: requestId, response } })
  }

  respondError(requestId: string, error: string) {
    this.send({ type: "control_response", response: { subtype: "error", request_id: requestId, error } })
  }

  // Closing stdin lets the CLI finish and exit on its own; SIGTERM, then SIGKILL, if it lingers.
  async stop() {
    this.stopping = true
    await this.lines.stop({ closeStdinFirst: true, graceMs: STOP_GRACE_MS })
    await this.closed
  }

  // An interrupt that went unanswered: no graceful exit is expected any more.
  kill() {
    this.stopping = true
    void this.lines.stop()
  }

  private line(text: string) {
    if (!text.startsWith("{")) return
    let frame: unknown
    try {
      frame = JSON.parse(text)
    } catch {
      // Not a protocol frame; unknown output is ignored.
      return
    }
    if (!isObject(frame)) return
    if (frame.type !== "control_response") return this.onFrame(frame)
    const response = obj(frame.response)
    const pending = this.requests.get(str(response.request_id))
    if (!pending) return
    this.requests.delete(str(response.request_id))
    if (response.subtype === "error") pending.reject(new Error(`Claude control request failed: ${str(response.error) || "unknown error"}`))
    else pending.resolve(obj(response.response))
  }
}

type SessionInit = {
  onLateFrame?: (frame: Json) => boolean
  // The CLI spoke with no turn about no proven task: offer a continuation once (key = its task, detail = its summary).
  onWake?: (key: string, detail: string) => boolean
  sessionId: string
  nativeId: string
  resumed: boolean
  resumeAt?: string
  cwd: string
  effort?: string
  fast: boolean
  model?: string
  mode: string
  fingerprint: string
  launchDiskVersion?: string
  runningVersion?: string
  defaultTimeoutMs?: number
  upstreamInteraction?: UpstreamInteractionProvider
  upstreamAttachment?: UpstreamAttachment
  onTimeout?: (error: RpcTimeoutError) => void
  onRateLimit?: (info: Json) => void
}

class AbortedBeforeSpawnError extends Error {}

// One Claude process bound to one Rudder session.
class ClaudeSession {
  readonly proc: ClaudeProcess
  readonly startedAt = Date.now()
  lastActivityAt = Date.now()
  readonly fingerprint: string
  launchDiskVersion?: string
  runningVersion?: string
  draining?: ProcessRecycleReason
  poisoned = false
  controlTimeouts = 0
  closing?: Promise<void>
  owner?: AdapterContext["executionIdentity"]
  private readonly onLateFrame?: (frame: Json) => boolean
  private readonly upstreamInteraction?: UpstreamInteractionProvider
  private upstreamAttachment?: UpstreamAttachment
  private upstreamDispose?: Promise<void>
  readonly sessionId: string
  readonly nativeId: string
  readonly resumed: boolean
  // The --resume-session-at record this process started from, if any.
  resumeAt?: string
  readonly cwd: string
  effort?: string
  fast: boolean
  private readonly onRateLimit?: (info: Json) => void
  model?: string
  // The CLI's current mode as a Rudder id (from init / system status); ExitPlanMode approval switches it.
  mode: RudderPermissionMode
  // The catalogue this process's initialize answered with; unset for an older CLI or a malformed answer.
  commands?: ClaudeNativeCommand[]
  commandsStamp?: string
  realCwd?: string
  // Set by the first system/init: the CLI accepted the session id.
  confirmed = false
  // system/init `model`: the full id this process runs (the effective model of a CLI without get_settings).
  initModel?: string
  // model, effort and fast the last `effective` report was read for; the CLI has no get_settings.
  effectiveKey?: string
  settingsUnsupported = false
  // The CLI reports its own state (initialize answered with session_state, or a session_state_changed arrived): a turn
  // ends on its `idle`. False for an older CLI, whose turns end by counting results.
  stateEvents = false
  // Background tasks the CLI still lists (its latest background_tasks_changed), by task id.
  tasks: string[] = []
  // system/init capabilities (interrupt_cancel_queued_v1).
  capabilities = new Set<string>()
  // Kept frames going through `frame` again: the state they carry is old news.
  private replaying = false
  turn?: Turn
  // Frames the CLI wrote with no turn, kept for a continuation turn (plan 2026-11-17 D2/D3); a stop quiets them.
  private wake: Json[] = []
  private wakeOffered = false
  private quiet = false
  // A refused offer: the rest of that run (up to its result) is dropped too, or its result would replay its text.
  private dropRun = false
  private readonly onWake?: (key: string, detail: string) => boolean
  idle?: ReturnType<typeof setTimeout>
  // total_cost_usd already billed before this process's next turn; null when unknown.
  costBase?: number | null

  constructor(init: SessionInit, argv: string[]) {
    this.onLateFrame = init.onLateFrame
    this.onWake = init.onWake
    this.sessionId = init.sessionId
    this.nativeId = init.nativeId
    this.resumed = init.resumed
    this.resumeAt = init.resumeAt
    this.cwd = init.cwd
    this.effort = init.effort
    this.fast = init.fast
    this.model = init.model
    this.mode = init.mode
    this.fingerprint = init.fingerprint
    this.launchDiskVersion = init.launchDiskVersion
    this.runningVersion = init.runningVersion
    this.onRateLimit = init.onRateLimit
    this.upstreamInteraction = init.upstreamInteraction
    this.upstreamAttachment = init.upstreamAttachment
    this.proc = new ClaudeProcess(argv, init.cwd, (frame) => this.frame(frame), { ...process.env, ...SESSION_ENV }, init.defaultTimeoutMs)
    this.proc.onTimeout = init.onTimeout
    // Answered before any user line (no model call). Without session_state this is an older CLI: no state events.
    const initStampPromise = realpath(init.cwd)
      .catch(() => resolve(init.cwd))
      .then(async (realCwd) => {
        this.realCwd = realCwd
        return claudeCatalogueStamp(realCwd).catch(() => undefined)
      })
    this.proc.request({ subtype: "initialize" }).then(
      async (response) => {
        if (typeof response.session_state === "string") this.stateEvents = true
        const stamp = await initStampPromise
        try {
          this.commands = parseNativeCommands(response, this.cwd)
          this.commandsStamp = stamp
        } catch {
          this.commands = undefined
          this.commandsStamp = undefined
        }
      },
      () => undefined,
    )
  }

  disposeUpstream(): Promise<void> {
    if (!this.upstreamAttachment) return this.upstreamDispose ?? Promise.resolve()
    const attachment = this.upstreamAttachment
    this.upstreamAttachment = undefined
    this.upstreamDispose = Promise.resolve()
      .then(() => attachment.dispose())
      .catch((error) => console.warn(`rudderd: ${this.sessionId} upstream interaction dispose failed: ${errorMessage(error)}`))
    return this.upstreamDispose
  }

  private frame(frame: Json) {
    this.lastActivityAt = Date.now()
    if (frame.type === "system" && frame.subtype === "session_state_changed") this.stateEvents = true
    if (frame.type === "system" && frame.subtype === "background_tasks_changed" && !this.replaying) {
      this.tasks = (Array.isArray(frame.tasks) ? frame.tasks : []).map((task) => str(obj(task).task_id))
    }
    if (frame.type === "system" && (frame.subtype === "init" || frame.subtype === "status")) {
      if (typeof frame.permissionMode === "string" && this.mode !== "native") {
        const mode = fromClaudeMode(frame.permissionMode)
        // A switch the CLI made itself during a turn (approved ExitPlanMode) goes back to the session.
        if (frame.subtype === "status" && this.turn && mode !== this.mode) this.turn.modeChanged(mode)
        this.mode = mode
      }
      if (frame.subtype === "init") {
        this.confirmed = true
        if (typeof frame.model === "string" && frame.model) this.initModel = frame.model
        if (typeof frame.claude_code_version === "string" && frame.claude_code_version) this.runningVersion = frame.claude_code_version
        if (Array.isArray(frame.capabilities)) this.capabilities = new Set(frame.capabilities.filter(isString))
      }
    }
    if (frame.type === "control_request") {
      const requestId = str(frame.request_id)
      const request = obj(frame.request)
      if (request.subtype === "can_use_tool" && this.turn) return void this.turn.canUseTool(requestId, request)
      // An MCP server's form (2.1.312). With no turn there is nobody to ask.
      if (request.subtype === "elicitation") return this.turn ? void this.turn.elicit(requestId, request) : this.proc.respond(requestId, { action: "cancel" })
      if (this.upstreamInteraction && request.subtype === "mcp_message") {
        const serverName = str(request.server_name)
        if (!serverName || serverName === this.upstreamInteraction.id) {
          const msg = obj(request.message)
          if (str(msg.method) === "tools/call") {
            const rpcId = msg.id ?? null
            if (!this.turn) {
              return this.proc.respond(requestId, {
                mcp_response: {
                  jsonrpc: "2.0",
                  id: rpcId,
                  result: {
                    content: [{ type: "text", text: JSON.stringify({ ok: false, outcome: "cancelled" }) }],
                    isError: true,
                  },
                },
              })
            }
            return void this.turn.upstreamToolCall(requestId, rpcId, obj(msg.params), this.upstreamInteraction)
          }
        }
      }
      // Unanswered control requests block the CLI.
      return this.proc.respondError(requestId, `Unsupported control request subtype: ${str(request.subtype) || "(none)"}`)
    }
    if (frame.type === "control_cancel_request") return this.turn?.withdraw(str(frame.request_id))
    if (frame.type === "rate_limit_event") return this.onRateLimit?.(obj(frame.rate_limit_info))
    if (this.onLateFrame?.(frame)) return
    if (!this.turn) return this.collect(frame)
    this.turn.frame(frame)
  }

  /** A notification of a task no turn tracked, and the run the CLI starts for it, wait here for a continuation turn. */
  private wakeAt = 0
  private wakeBytes = 0
  private wakeFrameSizes = new WeakMap<object, number>()

  private pushWake(frame: Json) {
    const bytes = Buffer.byteLength(JSON.stringify(frame))
    this.wakeFrameSizes.set(frame, bytes)
    this.wake.push(frame)
    this.wakeBytes += bytes
    this.wakeAt = Date.now()
    while (this.wake.length > 1 && (this.wake.length > MAX_CLAUDE_WAKE_FRAMES || this.wakeBytes > MAX_CLAUDE_WAKE_BYTES)) {
      const dropped = this.wake.shift()!
      this.wakeBytes = Math.max(0, this.wakeBytes - (this.wakeFrameSizes.get(dropped) ?? 0))
    }
  }

  private expireStaleWake() {
    if (this.wake.length > 0 && this.wakeAt > 0 && Date.now() - this.wakeAt >= CLAUDE_WAKE_KEEP_MS) {
      this.quieten(false)
    }
  }

  private collect(frame: Json) {
    // Not the agent speaking: the echo of a line the CLI took, or a control request's local-command output (set_model
    // on a warm process writes `<local-command-stdout>Set model to …`). Kept, it made the next prompt wait for a run
    // that never came (2026-11-18 stuck turn).
    if (frame.type === "user" && (frame.isReplay === true || localCommand(frame))) return
    if (this.quiet || frame.parent_tool_use_id != null) return
    const state = frame.type === "system" && frame.subtype === "session_state_changed" ? str(frame.state) : undefined
    if (this.dropRun) {
      // A refused run lasts until the CLI is idle again (an older CLI: until its result).
      if (this.stateEvents ? state === "idle" : frame.type === "result") this.dropRun = false
      return
    }
    if (state !== undefined) {
      // `running` opens the CLI's own run and `idle` closes it; kept, they open and end the continuation turn.
      if (state === "running") this.pushWake(frame)
      if (state !== "idle" || this.wake.length === 0) return
      // A run that said nothing worth a turn is not kept: nothing will ask for it.
      if (!this.wakeOffered) return this.quieten(false)
      this.pushWake(frame)
      return
    }
    if (!WAKE_FRAMES.has(frame.type === "system" ? str(frame.subtype) : str(frame.type))) return
    this.pushWake(frame)
    if (this.wakeOffered) return
    const notified = this.wake.some((entry) => entry.subtype === "task_notification")
    if (!(frame.type === "assistant" && assistantText(frame)) && !(frame.type === "result" && notified)) return
    this.wakeOffered = true
    const note = this.wake.findLast((entry) => entry.subtype === "task_notification")
    // Refused (stale, a repeat, nobody listening): nothing will replay it, so it is not kept.
    if (!this.onWake?.(str(note?.task_id) || str(this.wake[0]?.uuid) || crypto.randomUUID(), str(note?.summary))) {
      this.quieten(false)
      this.dropRun = this.stateEvents || frame.type !== "result"
    }
  }

  /** Frames are waiting for a turn: the idle timer and the pool trim leave this process alone. */
  get keeping(): boolean {
    this.expireStaleWake()
    return this.wake.length > 0
  }

  /**
   * A prompt arrives while the CLI's own run is kept: that run replays first, in this turn. With state events the turn
   * then ends on the first idle after the prompt is written (a prompt the CLI takes while running joins that run).
   * An older CLI is counted: the turn waits for the kept run's result as well as the prompt's (one per kept result,
   * plus one if the kept run has not finished).
   */
  foldWake(turn: Turn) {
    this.expireStaleWake()
    const frames = this.wake
    if (frames.length === 0) return
    if (!this.stateEvents) {
      const results = frames.filter((frame) => frame.type === "result").length
      const finished = frames.at(-1)?.type === "result"
      for (let index = 0; index < results + (finished ? 0 : 1); index += 1) turn.expectRun()
    }
    this.replayWake()
  }

  /** The continuation turn takes what was kept, in arrival order. Returns how many frames it replayed. */
  replayWake(): number {
    this.expireStaleWake()
    const frames = this.wake
    this.wake = []
    this.wakeBytes = 0
    this.wakeAt = 0
    this.wakeOffered = false
    this.replaying = true
    try {
      for (const [index, frame] of frames.entries()) {
        // A finished task's empty result right before the CLI starts its own run (T3 Code saw it settle newer turns).
        if (frame.type === "result" && frame.num_turns === 0 && frames[index + 1]?.subtype === "init") continue
        this.frame(frame)
      }
    } finally {
      this.replaying = false
    }
    return frames.length
  }

  /** A stop (quiet until the next prompt), or a refused offer: forget what was kept. */
  quieten(quiet = true) {
    this.wake = []
    this.wakeBytes = 0
    this.wakeAt = 0
    this.wakeOffered = false
    if (quiet) this.quiet = true
  }

  /** A prompt from the user lifts a stop's quiet. */
  hear() {
    this.quiet = false
  }
}

const CLAUDE_WAKE_KEEP_MS = 10 * 60_000
const MAX_CLAUDE_WAKE_FRAMES = 512
const MAX_CLAUDE_WAKE_BYTES = 512 * 1024

// What the CLI writes on its own after a turn: a task's notification, the run it starts, and that run's result.
const WAKE_FRAMES = new Set(["task_notification", "task_started", "task_updated", "init", "assistant", "user", "result"])

// A user frame carrying a local command's output (`<local-command-stdout>…`, `<local-command-stderr>…`).
function localCommand(frame: Json): boolean {
  const content = obj(frame.message).content
  const text = typeof content === "string" ? content : (Array.isArray(content) ? content : []).map(obj).map((block) => str(block.text)).join("")
  return text.trimStart().startsWith("<local-command-")
}

export function claudeReplyGroupId(nativeId: string, messageId: string): string | undefined {
  return nativeId && messageId ? `claude:${nativeId}:${messageId}` : undefined
}

function assistantText(frame: Json): string {
  const content = obj(frame.message).content
  return (Array.isArray(content) ? content : []).map(obj).filter((block) => block.type === "text").map((block) => str(block.text)).join("")
}

function claudeReplayKey(content: unknown): string | undefined {
  if (typeof content === "string") return `s:${content}`
  if (!Array.isArray(content)) return undefined
  return `b:${JSON.stringify(content.map((block) => {
    const b = obj(block)
    if (b.type === "text") return ["t", str(b.text)]
    if (b.type === "image") {
      const source = obj(b.source)
      return ["i", str(source.media_type), str(source.data)]
    }
    return b
  }))}`
}

// Maps one turn's frames to AgentEvents. Event ids are fresh UUIDs; native ids only key the maps.
const PROGRESS_EVERY_MS = 5_000

class Turn {
  // An older CLI's system/init model, reported as this turn's effective model (set by runTurn).
  onInitModel?: (model: string) => void
  readonly done: Promise<void>
  readonly results: Json[] = []
  started = false
  interrupted = false
  // The user chose "reject and stop"; the CLI then ends the turn with an error result.
  stopped = false
  wroteText = false
  finalText = false
  readonly finalIds = new Set<string>()
  private readonly recoveredTexts = new Set<string>()
  private settle!: (error?: Error) => void
  private settled = false
  // Older CLI only (no state events): one result per user line written during the turn, the first message plus each
  // steer, less the steers the CLI folded into a run it was already in (`replayed`). With state events the CLI's idle
  // ends the turn and nothing is counted.
  private runs = 1
  // A run is going: from the turn's start, or a steer's echo after a result, until the next result.
  private runOpen = true
  // Steers written and not yet echoed back (--replay-user-messages), by their text.
  private readonly steers: string[] = []
  // The first result arrived while a background task was still open. The concluding result settles the turn.
  private speechPaused = false
  private contextRevision = 0
  private contextPending = false
  // 全部停止 asked the CLI to stop the open tasks.
  private stoppingBackground = false
  // Tasks the CLI marked is_backgrounded (at start, or later by task_updated). A foreground task never enters.
  private workNotedAt = 0
  readonly background = new BackgroundTracker((event) => this.ctx.emit(event), () => this.speechPaused)
  // Foreground task_started frames, kept so a later move to the background has its description and tool id.
  private readonly foreground = new Map<string, Json>()
  private readonly blocks = new Map<string, Block[]>()
  private readonly tools = new Map<string, ToolState>()
  private readonly hiddenTools = new Set<string>()
  private readonly withdrawals = new Map<string, AbortController>()
  private currentMessage = ""
  private readonly syntheticStreams = new Set<string>()
  private idleBeforeLimitResult = false
  private pendingSubagentReads = 0
  private pendingResultSettle = false
  private pendingStateSettle = false
  observedLimitReset?: number
  private resultCountAtLimit?: number
  get confirmedResult() {
    const last = this.latestOwnedResult
    return !!last && last.subtype === "success" && !last.is_error
      && (!last.terminal_reason || last.terminal_reason === "completed") && !resultFailure(last, this, this.session)
  }
  get latestOwnedResult() {
    if (this.results.length <= (this.resultCountAtLimit ?? 0)) return undefined
    return this.results.at(-1)
  }
  get usageLimitObserved() { return this.resultCountAtLimit !== undefined }
  private nativeSent = false
  private killTimer?: ReturnType<typeof setTimeout>
  // The user sent /compact; the CLI's status frame does not say whether a compaction is manual.
  manualCompact = false
  // Set by `status: compacting`; compact_boundary finishes the same timeline row.
  private compactionId?: string
  // The newest main-chain assistant record; a native rewind to after this turn resumes at it.
  private lastMessageId?: string

  constructor(
    private readonly session: ClaudeSession,
    private readonly ctx: AdapterContext,
    private readonly openUrl: (url: string) => Promise<void>,
  ) {
    this.done = new Promise<void>((resolve, reject) => {
      this.settle = (error) => {
        if (this.settled) return
        this.settled = true
        if (error) reject(error)
        else resolve()
      }
    })
  }

  /** A continuation turn the CLI never finished (plan 2026-11-17 D3 deadline). */
  expire() {
    this.settle()
  }

  frame(frame: Json) {
    if (frame.type === "system" && frame.subtype === "task_started") {
      this.noteBackground(frame)
      return
    }
    if (frame.type === "system" && frame.subtype === "task_updated") {
      this.movedToBackground(frame)
      return
    }
    if (frame.type === "system" && frame.subtype === "task_notification") {
      this.finishBackground(frame)
      return
    }
    if (frame.type === "system" && frame.subtype === "status" && frame.status === "compacting") {
      // Without this the compaction (often tens of seconds) looks like a stalled turn.
      if (this.compactionId) return
      this.compactionId = crypto.randomUUID()
      this.ctx.emit({
        type: "compaction",
        id: this.compactionId,
        state: "running",
        trigger: this.manualCompact ? "manual" : "auto",
        startedAt: Date.now(),
      })
      return
    }
    if (frame.type === "system" && frame.subtype === "compact_boundary") {
      const metadata = obj(frame.compact_metadata)
      const trigger = metadata.trigger === "manual" ? "manual" : "auto"
      const before = num(metadata.pre_tokens)
      const after = num(metadata.post_tokens)
      this.ctx.emit({
        type: "compaction",
        id: this.compactionId ?? crypto.randomUUID(),
        state: "done",
        trigger,
        ...(before !== undefined ? { tokensBefore: before } : {}),
        ...(after !== undefined ? { tokensAfter: after } : {}),
      })
      this.compactionId = undefined
      this.refreshContext()
      return
    }
    if (frame.type === "system" && frame.subtype === "api_retry") {
      const attempt = num(frame.attempt)
      const maxAttempts = num(frame.max_retries)
      const delayMs = num(frame.retry_delay_ms)
      const reason = str(frame.error)
      this.ctx.emit({
        type: "retry",
        attempt: attempt !== undefined ? Math.max(1, Math.trunc(attempt)) : 1,
        ...(maxAttempts !== undefined ? { maxAttempts: Math.trunc(maxAttempts) } : {}),
        ...(delayMs !== undefined ? { delayMs: Math.max(0, Math.trunc(delayMs)) } : {}),
        ...(reason ? { reason } : {}),
      })
      return
    }
    if (frame.type === "system" && frame.subtype === "session_state_changed") return this.stateChanged(str(frame.state))
    if (frame.type === "system" && frame.subtype === "init") return this.init(frame)
    if (frame.type === "stream_event" && frame.parent_tool_use_id == null) return this.stream(frame)
    if (frame.type === "assistant") return this.assistant(frame)
    if (frame.type === "user") return frame.isReplay === true ? this.replayed(frame) : this.toolResults(frame)
    if (frame.type === "result" && frame.parent_tool_use_id == null) {
      this.runOpen = false
      this.results.push(frame)
      if (this.usageLimitObserved && !this.interrupted && !this.stopped && num(frame.api_error_status) === 429) {
        this.observeLimit(claudeTurnLimitReset(frame, str(frame.result)))
      }
      // The CLI says this speech is done while a background command is still running. Keep the turn so the
      // later task_notification and the follow-up sentence land here. An interrupt still settles.
      if (this.background.open > 0 && !this.interrupted) return this.pause()
      // With state events a result is not the end: queued lines and the background loop run on until idle.
      if (this.session.stateEvents) {
        this.settleLateLimitResult()
        return
      }
      // After an interrupt the CLI may drop queued lines, so the first result ends the turn.
      if (this.interrupted || this.results.length >= this.runs) {
        if (!this.interrupted && this.pendingSubagentReads > 0) {
          this.pendingResultSettle = true
          return
        }
        this.settle()
      }
    }
  }

  /**
   * The CLI's own state. Its first `idle` after this turn's line was written ends the turn (Claude Code 2.1.312: idle
   * comes after queued lines ran and held-back results flushed); idle with background tasks still listed is a pause:
   * the speech is done, and the CLI goes running and idle again when a task ends (or is stopped).
   */
  private stateChanged(state: string) {
    if (!this.started) return
    this.idleBeforeLimitResult = state === "idle" && (this.idleBeforeLimitResult || (this.usageLimitObserved && !this.latestOwnedResult))
    if (state !== "idle") {
      this.pendingStateSettle = false
      return
    }
    // A bare idle can precede the terminal result. Keep consuming the owning process until result, exit, or stop.
    if (this.idleBeforeLimitResult && !this.interrupted && !this.stopped) {
      this.settleLateLimitResult()
      return
    }
    // A task must still be open in both this turn and the session snapshot. A terminal notification can arrive before
    // the CLI refreshes its list.
    if (this.interrupted || !this.session.tasks.some((id) => this.background.has(id))) {
      if (!this.interrupted && this.pendingSubagentReads > 0) {
        this.pendingStateSettle = true
        return
      }
      return this.settle()
    }
    this.pause()
  }

  private settleLateLimitResult() {
    if (this.idleBeforeLimitResult && this.latestOwnedResult && this.background.open === 0 && this.pendingSubagentReads === 0) {
      this.settle()
    }
  }

  private pause() {
    if (this.speechPaused) return
    this.speechPaused = true
    this.background.publish()
    this.refreshContext()
  }

  private refreshContext() {
    this.contextRevision++
    if (this.contextPending || this.settled || this.interrupted) return
    this.contextPending = true
    const revision = this.contextRevision
    const observedAt = Date.now()
    void readClaudeContext(this.session).then(({ used, size }) => {
      if (revision === this.contextRevision && !this.settled && !this.interrupted && used !== undefined && size !== undefined)
        this.ctx.emit({ type: "contextSnapshot", used, size, observedAt })
    }).finally(() => {
      this.contextPending = false
      if (this.contextRevision !== revision) this.refreshContext()
    })
  }

  private noteBackground(frame: Json) {
    const taskId = str(frame.task_id)
    if (!taskId) return
    if (frame.is_backgrounded !== true) {
      this.foreground.set(taskId, frame)
      return
    }
    this.trackBackground(taskId, frame)
  }

  // A foreground Bash or subagent the user (or the agent) sent to the background mid-call.
  private movedToBackground(frame: Json) {
    const taskId = str(frame.task_id)
    const started = this.foreground.get(taskId)
    if (!started || obj(frame.patch).is_backgrounded !== true) return
    this.foreground.delete(taskId)
    this.trackBackground(taskId, started)
  }

  private trackBackground(taskId: string, frame: Json) {
    // SendMessage to a finished background agent starts it again under the same id: it works for this turn again.
    if (this.background.reopen(taskId)) return
    const toolUseId = str(frame.tool_use_id)
    const kind = str(frame.task_type) === "local_agent" || str(frame.subagent_type) ? "subagent" : "command"
    const tool = toolUseId ? this.tools.get(toolUseId) : undefined
    // A command reads as itself (mono on the phone); a subagent by what it was asked to do.
    const title = (kind === "command" && tool?.detail ? tool.detail.split("\n")[0] : "") || str(frame.description) || tool?.title || ""
    this.background.start(taskId, { kind, title, ...(tool ? { toolId: tool.id } : {}), ...(toolUseId ? { nativeToolId: toolUseId } : {}) })
  }

  private finishBackground(frame: Json) {
    const taskId = str(frame.task_id)
    this.foreground.delete(taskId)
    if (!taskId || !this.background.has(taskId)) return
    const toolId = this.background.nativeToolId(taskId) || str(frame.tool_use_id)
    const status = str(frame.status)
    const summary = str(frame.summary)
    const exitCode = exitCodeIn(summary)
    const subagent = this.background.kind(taskId) === "subagent"
    const outputFile = subagent ? str(frame.output_file) : ""
    this.background.end(taskId, status === "failed" ? "failed" : status === "stopped" ? "cancelled" : "done", exitCode)
    const applyFinish = (result: string | undefined) => {
      if (this.settled || this.interrupted) return
      const state = toolId ? this.tools.get(toolId) : undefined
      // An async Agent's card was answered at launch; its notification is the real result.
      if (state && (state.status === "pending" || state.status === "running" || (subagent && state.status === "completed"))) {
        state.status = status === "failed" ? "failed" : status === "stopped" ? "cancelled" : "completed"
        if (result || summary) state.output = result || summary
        if (exitCode !== undefined) state.exitCode = exitCode
        this.emitTool(state)
      }
      this.settleLateLimitResult()
      this.settleIfStopped()
    }
    if (!outputFile) {
      applyFinish(undefined)
      return
    }
    this.pendingSubagentReads += 1
    void subagentResultAsync(outputFile)
      .catch(() => undefined)
      .then((result) => {
        this.pendingSubagentReads = Math.max(0, this.pendingSubagentReads - 1)
        applyFinish(result)
        if (this.settled || this.interrupted || this.pendingSubagentReads > 0) return
        if (this.pendingResultSettle && this.background.open === 0 && this.results.length >= this.runs) {
          this.settle()
        } else if (this.pendingStateSettle && this.background.open === 0 && !this.session.tasks.some((id) => this.background.has(id))) {
          this.settle()
        }
      })
  }

  /** Stop all: `stop_task` per running task (Claude Code 2.1.312 stops one task and reports it stopped). */
  async stopBackground(timeoutMs: number): Promise<boolean> {
    const ids = this.background.running()
    if (ids.length === 0) return true
    this.stoppingBackground = true
    const results = await Promise.all(
      ids.map((id) =>
        this.session.proc.request({ subtype: "stop_task", task_id: id }, timeoutMs).then(
          () => true,
          () => false,
        ),
      ),
    )
    this.settleIfStopped()
    return results.every(Boolean)
  }

  // A stopped task brings no follow-up speech or result (Claude Code 2.1.312, unlike a task that finishes on its
  // own), so a paused turn whose tasks were all stopped ends here; waiting for a result left it running forever.
  /**
   * The CLI took a user line. A steer it takes while a run is going is folded into that run (Claude Code 2.1.312: one
   * result answers both), so it brings no result of its own; one it takes after a result starts its own run.
   */
  private replayed(frame: Json) {
    if (this.session.stateEvents) return
    const key = claudeReplayKey(obj(frame.message).content)
    const index = key !== undefined ? this.steers.indexOf(key) : -1
    if (index < 0) return
    this.steers.splice(index, 1)
    if (this.runOpen) {
      this.runs -= 1
      return
    }
    this.runOpen = true
  }

  // Older CLI only: with state events the CLI writes idle again once the stopped tasks are gone.
  private settleIfStopped() {
    if (this.session.stateEvents) return
    if (this.stoppingBackground && this.speechPaused && this.background.open === 0 && this.pendingSubagentReads === 0) {
      this.settle()
    }
  }

  get steerable() {
    return this.started && !this.settled && !this.interrupted
  }

  expectRun(steer?: string | Json[]) {
    this.pendingStateSettle = false
    this.idleBeforeLimitResult = false
    if (!this.session.stateEvents) {
      this.runs += 1
      const key = steer === undefined ? undefined : claudeReplayKey(steer)
      if (key !== undefined) this.steers.push(key)
    }
    // A line written while only background work held the turn: the agent is working again from here, whether its
    // answer opens with words or with a tool.
    this.resumeSpeech()
  }

  exited(code: number, stderr: string) {
    if (this.interrupted) return this.settle()
    const detail = stderrTail(stderr)
    this.settle(
      new AgentError(`Claude exited with code ${code} before the turn finished${stderr ? `: ${stderr}` : ""}`, {
        code: "agent_exited",
        exitCode: code,
        ...(detail ? { detail } : {}),
      }),
    )
  }

  interrupt(timeoutMs: number) {
    if (this.settled || this.interrupted) return
    this.interrupted = true
    // A Stop: lines the CLI has queued are cancelled with the run (otherwise they still run after it, probe G).
    const cancelQueued = this.session.capabilities.has("interrupt_cancel_queued_v1") ? { cancel_queued: true } : {}
    // A lost interrupt is covered by the kill timer.
    this.session.proc.request({ subtype: "interrupt", ...cancelQueued }, timeoutMs).catch(() => undefined)
    this.killTimer = setTimeout(() => this.session.proc.kill(), timeoutMs)
  }

  withdraw(requestId: string) {
    this.withdrawals.get(requestId)?.abort()
  }

  modeChanged(mode: RudderPermissionMode) {
    if (this.ctx.permissionMode !== "native") this.ctx.emit({ type: "mode", mode })
  }

  async upstreamToolCall(requestId: string, rpcId: unknown, params: Json, provider: UpstreamInteractionProvider) {
    const withdraw = new AbortController()
    this.withdrawals.set(requestId, withdraw)
    const signal = AbortSignal.any([withdraw.signal, this.ctx.signal])
    const reply = (result: UpstreamToolResult) => {
      if (withdraw.signal.aborted) return
      this.session.proc.respond(requestId, {
        mcp_response: {
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            ...(result.ok ? {} : { isError: true }),
          },
        },
      })
    }
    try {
      const result = await provider.handleToolCall(
        { name: str(params.name) || str(params.tool), args: params.arguments ?? params.args },
        { askQuestion: this.ctx.askQuestion, askPermission: this.ctx.askPermission },
        signal,
      )
      reply(result)
    } catch {
      reply({ ok: false, outcome: signal.aborted ? "cancelled" : "invalid" })
    } finally {
      this.withdrawals.delete(requestId)
    }
  }

  async canUseTool(requestId: string, request: Json) {
    const withdraw = new AbortController()
    this.withdrawals.set(requestId, withdraw)
    try {
      const name = str(request.tool_name)
      const input = obj(request.input)
      const response =
        name === "AskUserQuestion" ? await this.question(input, withdraw.signal) : await this.permission(request, name, input, withdraw.signal)
      if (!withdraw.signal.aborted) this.session.proc.respond(requestId, response)
    } catch (error) {
      this.session.proc.respond(requestId, { behavior: "deny", message: `Rudder could not ask the user: ${errorMessage(error)}` })
    } finally {
      this.withdrawals.delete(requestId)
    }
  }

  recoverResult(result: Json) {
    // Some CLI versions echo a structured 429 in a success envelope with is_error unset.
    if (this.usageLimitObserved && num(result.api_error_status) === 429) return
    const text = str(result.result)
    if (!text || this.recoveredTexts.has(text)) return
    this.recoveredTexts.add(text)
    this.finalText = true
    for (const [id, blocks] of this.blocks) {
      if (blocks.filter(block => block.type === "text").map(block => block.text).join("") === text) {
        if (id) this.finalIds.add(id)
        return
      }
    }
    if (str(result.uuid)) this.finalIds.add(str(result.uuid))
    this.writeText(text)
  }

  writeText(text: string) {
    this.wroteText = true
    this.ctx.emit({ type: "text", id: crypto.randomUUID(), text, phase: "final" })
  }

  // A compaction the CLI never finished (no compact_boundary) must not leave a timer ticking on the phone.
  closeCompaction() {
    if (!this.compactionId) return
    this.ctx.emit({
      type: "compaction",
      id: this.compactionId,
      state: "done",
      trigger: this.manualCompact ? "manual" : "auto",
    })
    this.compactionId = undefined
  }

  // Tools that never got a result in this turn will not get one.
  closeTools() {
    for (const state of this.tools.values()) {
      if (state.status !== "pending" && state.status !== "running") continue
      state.status = "cancelled"
      this.emitTool(state)
    }
  }

  dispose() {
    clearTimeout(this.killTimer)
    for (const withdraw of this.withdrawals.values()) withdraw.abort()
    this.withdrawals.clear()
  }

  reportNative() {
    if (this.lastMessageId) this.ctx.emit({ type: "nativeTurn", nativeId: this.session.nativeId, lastMessageId: this.lastMessageId })
    return this.lastMessageId
  }

  private init(frame: Json) {
    // An older CLI (no get_settings): system/init names the model this process runs.
    if (this.session.settingsUnsupported && typeof frame.model === "string" && frame.model) this.onInitModel?.(frame.model)
    const nativeId = str(frame.session_id)
    if (!nativeId || this.nativeSent || nativeId === this.ctx.nativeId) return
    this.nativeSent = true
    this.ctx.emit({ type: "native", nativeId })
  }

  private noteWork() {
    const now = Date.now()
    if (now - this.workNotedAt < PROGRESS_EVERY_MS) return
    this.workNotedAt = now
    this.ctx.emit({ type: "progress" })
  }

  private stream(frame: Json) {
    const event = obj(frame.event)
    if (event.type === "message_start") {
      const message = obj(event.message)
      this.currentMessage = str(message.id) || str(frame.api_message_id)
      // Synthetic partials lack the error kind; their whole assistant frame carries it.
      if (this.started && !this.settled && message.model === "<synthetic>") this.syntheticStreams.add(this.currentMessage)
      return
    }
    const messageId = str(frame.api_message_id) || this.currentMessage
    if (this.syntheticStreams.has(messageId)) return
    const list = this.blockList(messageId)
    const index = typeof event.index === "number" ? event.index : -1
    if (event.type === "content_block_start") {
      const type = obj(event.content_block).type
      if (type === "text" || type === "thinking") {
        list.push({ type, index, id: crypto.randomUUID(), text: "", done: false, matched: false, startedAt: Date.now(), replyGroupId: claudeReplyGroupId(this.session.nativeId, messageId) })
      }
      return
    }
    const block = list.find((entry) => entry.index === index)
    // A tool call's arguments stream for minutes (a whole file being written) and no other event shows it.
    if (!block) return this.noteWork()
    if (event.type === "content_block_stop") {
      if (block.type === "text") this.ctx.emit({ type: "progress" })
      if (block.type === "thinking") this.setThinking(block, block.text, true)
      return
    }
    if (event.type !== "content_block_delta") return
    const delta = obj(event.delta)
    if (block.type === "text" && delta.type === "text_delta") this.setText(block, block.text + str(delta.text))
    if (block.type === "thinking" && delta.type === "thinking_delta") this.setThinking(block, block.text + str(delta.thinking), false)
    // signature_delta is the last delta of a thinking block.
    if (block.type === "thinking" && delta.type === "signature_delta") this.setThinking(block, block.text, true)
  }

  private observeLimit(resetsAt?: number) {
    if (this.usageLimitObserved && (resetsAt === undefined || resetsAt === this.observedLimitReset)) return
    this.resultCountAtLimit ??= this.results.length
    this.observedLimitReset = resetsAt
    this.ctx.emit({ type: "usage_limit_observed", ...(resetsAt !== undefined ? { resetsAt } : {}) })
  }

  // Whole assistant messages carry one block each; blocks of one API call share message.id.
  private assistant(frame: Json) {
    const message = obj(frame.message)
    const main = frame.parent_tool_use_id == null
    if (main && typeof frame.uuid === "string" && frame.uuid) this.lastMessageId = frame.uuid
    // A wake folded into a new prompt is replayed before that prompt starts its turn.
    if (this.started && !this.settled && frame.parent_tool_use_id === null
      && frame.error === "rate_limit" && frame.is_api_error_message === true && message.model === "<synthetic>") {
      if (!this.interrupted && !this.stopped) {
        const resetsAt = this.usageLimitObserved ? structuredTurnLimitReset(frame) : claudeTurnLimitReset(frame, assistantText(frame))
        this.observeLimit(resetsAt)
      }
      return
    }
    const content = Array.isArray(message.content) ? message.content : []
    const messageId = str(message.id)
    for (const block of content.filter(isObject)) {
      if (block.type === "tool_use") {
        if (main) this.openTool(str(block.id), str(block.name), obj(block.input))
        continue
      }
      if (!main || (block.type !== "text" && block.type !== "thinking")) continue
      const list = this.blockList(messageId)
      let entry = list.find((candidate) => candidate.type === block.type && !candidate.matched)
      if (!entry) {
        entry = { type: block.type, index: -1, id: crypto.randomUUID(), text: "", done: false, matched: false, replyGroupId: claudeReplyGroupId(this.session.nativeId, messageId) }
        list.push(entry)
      }
      entry.matched = true
      if (block.type === "text") this.setText(entry, str(block.text) || entry.text)
      else this.setThinking(entry, str(block.thinking) || entry.text, true)
    }
  }

  private toolResults(frame: Json) {
    const content = obj(frame.message).content
    for (const block of (Array.isArray(content) ? content : []).filter(isObject)) {
      if (block.type !== "tool_result") continue
      const state = this.tools.get(str(block.tool_use_id))
      if (!state) continue
      const failed = block.is_error === true
      // Left whole: the daemon cuts it to TOOL_OUTPUT_LIMIT and flags the cut.
      state.output = resultText(block.content)
      // A backgrounded Agent answers at launch ("Async agent launched"); it runs until its task_notification.
      const launched = !failed && this.background.runningForTool(str(block.tool_use_id))
      if (state.status !== "declined" && state.status !== "cancelled") {
        state.status = this.interrupted ? "cancelled" : failed ? "failed" : launched ? "running" : "completed"
      }
      const exit = failed && state.tool === "Bash" ? /^Exit code (\d+)/.exec(state.output) : null
      if (exit) state.exitCode = Number(exit[1])
      this.emitTool(state)
    }
  }

  private async permission(request: Json, name: string, input: Json, withdraw: AbortSignal): Promise<Json> {
    const info = describeTool(name, input)
    const state = this.openTool(str(request.tool_use_id), name, input)
    if (state) {
      state.status = "pending"
      this.emitTool(state)
    }
    const choice = await this.ctx.askPermission(
      {
        tool: name,
        title: str(request.title) || info.title,
        detail: info.detail,
        kind: info.kind,
        options: CLAUDE_PERMISSION_OPTIONS,
        ...(info.diffs ? { diffs: info.diffs } : {}),
        ...(state ? { toolId: state.id } : {}),
        match: callMatch(name, input),
        ...claudeScope(name, input),
      },
      withdraw,
    )
    if (state) {
      const allowed = choice === "allow" || choice === "allow_session"
      const rejected = choice === "reject" || choice === "reject_stop"
      state.status = allowed ? "running" : rejected ? "declined" : "cancelled"
      this.emitTool(state)
    }
    // 本会话总是允许 is the daemon's rule (session-service `permission_rules`): it answers the next matching request
    // itself and can revoke the rule. Handing the CLI a session rule as well would allow the whole tool past any
    // revoke (audit 2026-11-10 #5), so the CLI only ever hears this one use allowed.
    if (choice === "allow" || choice === "allow_session") return { behavior: "allow", updatedInput: input }
    if (choice === "reject") {
      // r47: line comments from the phone become the deny message, so Claude revises in this same turn.
      const note = state ? this.ctx.reviewNote?.(state.id) : undefined
      return { behavior: "deny", message: note ? `The user declined this tool use with these comments:\n\n${note}` : "The user declined this tool use." }
    }
    if (choice === "reject_stop") {
      this.stopped = true
      return { behavior: "deny", message: "The user declined this tool use and stopped the turn.", interrupt: true }
    }
    return { behavior: "deny", message: "The permission request was cancelled." }
  }

  /** control_request `elicitation`: the form as a question card (an empty form as a yes / no), replied `{action, content}`. */
  async elicit(requestId: string, request: Json) {
    const withdraw = new AbortController()
    this.withdrawals.set(requestId, withdraw)
    try {
      const response = await this.elicitation(request, withdraw.signal)
      if (!withdraw.signal.aborted) this.session.proc.respond(requestId, response)
    } catch (error) {
      console.warn(`rudderd: Claude elicitation could not be asked: ${errorMessage(error)}`)
      this.session.proc.respond(requestId, { action: "cancel" })
    } finally {
      this.withdrawals.delete(requestId)
    }
  }

  private async elicitation(request: Json, withdraw: AbortSignal): Promise<Json> {
    const server = str(request.mcp_server_name)
    const message = str(request.message)
    if (request.mode === "url") return urlElicitation({
      server, message, url: str(request.url), elicitationId: str(request.elicitationId) || str(request.elicitation_id),
    }, this.ctx.askQuestion, this.openUrl, AbortSignal.any([withdraw, this.ctx.signal]))
    const form = request.mode === "form" ? formQuestions(message, request.requested_schema) : undefined
    if (!form) {
      const copy = request.mode === "form" ? phoneCopy.mcpFormUnsupported(server) : phoneCopy.mcpUrlUnsupported(server, message)
      this.ctx.emit({ type: "text", id: crypto.randomUUID(), text: copy.text, notice: true, copy })
      return { action: "decline" }
    }
    if (form.request.questions.length === 0) {
      const choice = await this.ctx.askPermission({ tool: `mcp__${server}`, title: message || server, detail: "", kind: "other", options: ELICIT_CONFIRM }, withdraw)
      return choice === "accept" ? { action: "accept", content: {} } : { action: "decline" }
    }
    return elicitForm(form, this.ctx.askQuestion, AbortSignal.any([withdraw, this.ctx.signal]))
  }

  private async question(input: Json, withdraw: AbortSignal): Promise<Json> {
    const answers = await this.ctx.askQuestion({ questions: parseQuestions(input.questions, true) }, withdraw)
    if (!answers) return { behavior: "deny", message: "The user did not answer the question." }
    return { behavior: "allow", updatedInput: { ...input, answers: flattenAnswers(answers) } }
  }

  private openTool(toolUseId: string, name: string, input: Json): ToolState | undefined {
    if (!toolUseId || this.hiddenTools.has(toolUseId)) return undefined
    const known = this.tools.get(toolUseId)
    if (known) return known
    // The question card stands in for the tool card.
    if (name === "AskUserQuestion") {
      this.hiddenTools.add(toolUseId)
      return undefined
    }
    const state: ToolState = { id: crypto.randomUUID(), tool: name, ...describeTool(name, input), status: "running" }
    this.tools.set(toolUseId, state)
    this.emitTool(state)
    return state
  }

  private emitTool(state: ToolState) {
    this.ctx.emit({ type: "tool", ...state })
  }

  private setText(block: Block, text: string) {
    if (text === block.text) return
    block.text = text
    if (!text) return
    this.resumeSpeech()
    this.wroteText = true
    this.ctx.emit({ type: "text", id: block.id, text, ...(block.replyGroupId ? { replyGroupId: block.replyGroupId } : {}) })
  }

  // Empty thinking (default display, low effort) never produces an event.
  private setThinking(block: Block, text: string, done: boolean) {
    const changed = text !== block.text || (done && !block.done)
    block.text = text
    block.done ||= done
    if (!changed || !text) return
    this.resumeSpeech()
    this.ctx.emit({ type: "reasoning", id: block.id, text, done: block.done, ...(block.startedAt === undefined ? {} : { startedAt: block.startedAt }) })
  }

  // The first speech happens before any pause, so this stays quiet until a background result has been held.
  private resumeSpeech() {
    if (!this.speechPaused) return
    this.speechPaused = false
    this.ctx.emit({ type: "status", status: "running" })
  }

  private blockList(messageId: string): Block[] {
    let list = this.blocks.get(messageId)
    if (!list) {
      list = []
      this.blocks.set(messageId, list)
    }
    return list
  }
}

export function describeTool(name: string, input: Json): { title: string; kind: ToolKind; detail: string; diffs?: ToolDiff[] } {
  const path = str(input.file_path) || str(input.notebook_path)
  const pattern = str(input.pattern) ? `${str(input.pattern)}${str(input.path) ? ` in ${str(input.path)}` : ""}` : ""
  const detail = str(input.command) || path || pattern || str(input.url) || str(input.query) || str(input.plan) || compactJson(input)
  const title = str(input.description) || detail.split("\n")[0]?.slice(0, 80) || name
  const kind = TOOL_KINDS[name] ?? "other"
  const diffs = toolDiffs(name, input, path)
  return diffs ? { title, kind, detail, diffs } : { title, kind, detail }
}

function toolDiffs(name: string, input: Json, path: string): ToolDiff[] | undefined {
  if (!path) return undefined
  if (name === "Write") return [{ path, newText: str(input.content) }]
  if (name === "Edit") return [{ path, oldText: str(input.old_string), newText: str(input.new_string) }]
  if (name === "NotebookEdit") return [{ path, newText: str(input.new_source) }]
  if (name === "MultiEdit" && Array.isArray(input.edits)) {
    return input.edits.filter(isObject).map((edit) => ({ path, oldText: str(edit.old_string), newText: str(edit.new_string) }))
  }
  return undefined
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter(isObject)
    .map((block) => (block.type === "text" ? str(block.text) : ""))
    .filter(Boolean)
    .join("\n")
}

const USAGE_FIELDS = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]

// A steered turn has one result per run: token counts add up, while total_cost_usd and modelUsage are
// cumulative, so the last result carries them.
function mergeResults(results: Json[]): Json | undefined {
  const last = results.at(-1)
  if (!last || results.length === 1) return last
  const parts = results.map((entry) => obj(entry.usage))
  if (!parts.some((part) => Object.keys(part).length > 0)) return last
  const usage: Json = { ...obj(last.usage) }
  for (const field of USAGE_FIELDS) {
    const values = parts.map((part) => num(part[field])).filter((value) => value !== undefined)
    if (values.length > 0) usage[field] = values.reduce((sum, value) => sum + value, 0)
  }
  const thinking = parts.map((part) => num(obj(part.output_tokens_details).thinking_tokens)).filter((value) => value !== undefined)
  if (thinking.length > 0) usage.output_tokens_details = { ...obj(usage.output_tokens_details), thinking_tokens: thinking.reduce((sum, value) => sum + value, 0) }
  return { ...last, usage }
}

function resultFailure(result: Json, turn: Turn, session: ClaudeSession): Error | undefined {
  if (turn.interrupted || turn.stopped) return undefined
  if (result.terminal_reason === "aborted_tools" || result.terminal_reason === "aborted_streaming") return undefined
  const said = str(result.result)
  if (result.subtype === "success") {
    // The CLI reports API failures as subtype "success" with api_error_status / terminal_reason set, sometimes
    // without is_error (judged as T3 Code's Claude adapter does, MIT).
    const status = num(result.api_error_status)
    if (status === 429) {
      const resetsAt = turn.observedLimitReset ?? claudeTurnLimitReset(result, said)
      return new AgentError(`Claude: ${said || "API rate limit reached"}`, { code: "usage_limit", ...(resetsAt ? { resetsAt } : {}) })
    }
    if (status === 529) return new Error("Claude API is overloaded (529). Try again shortly.")
    const ended = terminalReasonText(result.terminal_reason)
    if (ended) return new Error(said && result.terminal_reason === "api_error" ? `Claude: ${said}` : ended)
  }
  if (result.is_error !== true) return undefined
  // r48: a usage limit or a signed-out CLI ends the turn with is_error and the reason as the result text, even
  // under subtype "success" ("Claude AI usage limit reached|1761944400", "Invalid API key · Please run /login").
  const known = said ? classifyAgentFailure("claude", said) : undefined
  if (known && known.code !== "agent_exited") return new AgentError(`Claude: ${said}`, known)
  if (result.subtype === "success") return undefined
  const errors = Array.isArray(result.errors) ? result.errors.filter(isString) : []
  const detail = errors.join("; ") || str(result.subtype) || "unknown error"
  if (session.resumed && !session.confirmed) return new Error(`Claude could not resume session ${session.nativeId}: ${detail}`)
  return new Error(`Claude ${str(result.subtype) || "error"}: ${detail}`)
}

const CONTEXT_FULL = "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new session."

// Why the CLI ended a turn it did not finish (result.terminal_reason). Undefined: a normal end.
function terminalReasonText(reason: unknown): string | undefined {
  switch (reason) {
    case "api_error":
      return "Claude stopped after repeated API errors."
    case "malformed_tool_use_exhausted":
      return "Claude stopped after repeated malformed tool calls."
    case "budget_exhausted":
      return "Claude stopped: the turn's token budget was exhausted."
    case "structured_output_retry_exhausted":
      return "Claude could not produce the requested structured output."
    case "tool_deferred_unavailable":
      return "Claude could not resume a deferred tool call: the tool is no longer available."
    case "turn_setup_failed":
      return "Claude could not start the turn."
    case "blocking_limit":
    case "prompt_too_long":
      return CONTEXT_FULL
    case "rapid_refill_breaker":
      return "Claude stopped: the context refilled too quickly after compaction."
    case "image_error":
      return "Claude stopped: an image in the conversation could not be processed."
    case "model_error":
      return "Claude stopped: the model returned an error."
    default:
      return undefined
  }
}

function structuredTurnLimitReset(frame: Json): number | undefined {
  const info = obj(obj(frame.api_error_params).rate_limit_info)
  const structured = claudeResetTimestamp(info.resetsAt)
  return structured !== undefined && structured > 0 && Number.isFinite(new Date(structured).getTime()) ? structured : undefined
}

function claudeTurnLimitReset(frame: Json, text: string): number | undefined {
  const structured = structuredTurnLimitReset(frame)
  if (structured !== undefined) return structured
  const legacy = classifyAgentFailure("claude", text)
  return (legacy?.code === "usage_limit" ? legacy.resetsAt : undefined) ?? resetAfter(text)
}

// A gateway's 429 carries its reset only as text: "... (reset after 1h 2m 3s)". Ms on the daemon clock.
function resetAfter(text: string): number | undefined {
  const match = /\(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(text)
  if (!match || !(match[1] || match[2] || match[3])) return undefined
  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
  return Date.now() + seconds * 1000
}

// Matches agent-error's AUTH pattern, so hello.agents[] says auth_required.
export const CLAUDE_SIGNED_OUT = phoneCopy.claudeSignedOut().text

/** initialize's account: signed out only when tokenSource is "none" with no API key, email or plan (T3 Code, MIT). */
export function claudeSignedOut(account: Json): boolean {
  const provider = str(account.apiProvider)
  if (provider && provider !== "firstParty") return false
  if (account.tokenSource !== "none") return false
  const key = str(account.apiKeySource)
  return !(key && key !== "none") && !str(account.email) && !str(account.subscriptionType)
}

// A resumed process that never confirmed its session and failed with the CLI's "No conversation
// found" (the resume id is unknown to Claude). Any other failure is reported as is.
class StaleResumeError extends Error {}

function staleResume(failure: Error | undefined, turn: Turn, session: ClaudeSession): StaleResumeError | undefined {
  if (!failure || !session.resumed || session.confirmed || turn.interrupted) return undefined
  if (!/no conversation found/i.test(failure.message)) return undefined
  return new StaleResumeError(failure.message, { cause: failure })
}

type ClaudeApplied = { model?: string; effort?: string; contextSize?: number }

// Claude Code get_settings (2.1.346; 2.1.312 answers "Unsupported control request subtype"): `applied` is what the
// process runs with. Its model drops the [1m] suffix, so the 1M window comes from get_context_usage maxTokens.
// "unsupported": the CLI said it has no get_settings. undefined: no answer this time (timeout, closed), ask again later.
async function readClaudeApplied(proc: ClaudeProcess, timeoutMs = CONTEXT_TIMEOUT_MS): Promise<ClaudeApplied | "unsupported" | undefined> {
  let unsupported = false
  const settings = await proc.request({ subtype: "get_settings" }, timeoutMs).catch((error: unknown) => {
    unsupported = /Unsupported control request subtype/i.test(errorMessage(error))
    return undefined
  })
  if (unsupported) return "unsupported"
  const applied = obj(settings?.applied)
  const model = str(applied.model) || undefined
  const effort = str(applied.effort) || undefined
  if (!model && !effort) return undefined
  const context = await proc.request({ subtype: "get_context_usage", detail: "summary" }, CONTEXT_TIMEOUT_MS).catch(() => undefined)
  const contextSize = num(context?.maxTokens)
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(contextSize !== undefined ? { contextSize } : {}) }
}

/** claude-opus-5-5 → "Opus 5.5", for a full id the model list did not name. Anything else stays as it is. */
export function claudeModelName(id: string): string {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id)
  if (!match) return id
  const family = match[1]!
  return `${family[0]!.toUpperCase()}${family.slice(1)} ${match[2]}${match[3] ? `.${match[3]}` : ""}`
}

async function readClaudeContext(session: ClaudeSession) {
  const context = await session.proc.request({ subtype: "get_context_usage", detail: "summary" }, CONTEXT_TIMEOUT_MS).catch(() => undefined)
  return { used: num(context?.totalTokens), size: num(context?.maxTokens) }
}

function turnUsage(result: Json, session: ClaudeSession, marks: Map<string, CostMark>): TurnUsage | undefined {
  if (!isObject(result.usage)) return undefined
  const raw = result.usage
  const usage: TurnUsage = {}
  const fields: [keyof TurnUsage, unknown][] = [
    ["inputTokens", raw.input_tokens],
    ["outputTokens", raw.output_tokens],
    ["cacheReadTokens", raw.cache_read_input_tokens],
    ["cacheWriteTokens", raw.cache_creation_input_tokens],
    ["reasoningTokens", obj(raw.output_tokens_details).thinking_tokens],
    ["costUsd", turnCost(result, session, marks)],
  ]
  for (const [key, value] of fields) {
    const number = num(value)
    if (number !== undefined) usage[key] = number
  }
  return usage
}

// total_cost_usd is cumulative. --resume restores the previous totals only when that session was the
// cwd's last one, so a resumed process's first bill is matched against the last totals seen here.
function turnCost(result: Json, session: ClaudeSession, marks: Map<string, CostMark>): number | undefined {
  const total = num(result.total_cost_usd)
  if (total === undefined) return undefined
  const output = Object.values(obj(result.modelUsage)).reduce<number>((sum, entry) => sum + (num(obj(entry).outputTokens) ?? 0), 0)
  // Interrupted turns can report a zero total with empty modelUsage; that is not a reset.
  if (total === 0 && output === 0) return 0
  if (session.costBase === undefined) {
    const restored = output - (num(obj(result.usage).output_tokens) ?? 0)
    const mark = marks.get(session.sessionId)
    session.costBase = !session.resumed || restored <= 0 ? 0 : mark && mark.output === restored ? mark.cost : null
  }
  const cost = session.costBase === null ? undefined : Math.max(0, total - session.costBase)
  session.costBase = Math.max(session.costBase ?? 0, total)
  marks.set(session.sessionId, { cost: total, output })
  return cost
}

function compactJson(input: Json): string {
  if (Object.keys(input).length === 0) return ""
  const text = JSON.stringify(input)
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}
