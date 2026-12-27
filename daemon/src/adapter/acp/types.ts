import { realpathSync } from "node:fs"
import { phoneCopy } from "../../phone-copy"
import type { TurnExecutionIdentity } from "../../turn-termination"
import { callMatch, withoutDisplayFields } from "../../v32"
import type { BackgroundTracker } from "../background"
import { elicitForm, formQuestions, type SchemaGrouper } from "../elicitation"
import { arr, obj, str, type Json } from "../json"
import { RpcError, type Rpc } from "../jsonrpc"
import { ACP_ASK_IDS, ACP_ASK_ONLY_ID, ACP_EDIT_IDS, type AcpMode, type ModeNotes, acpShortId } from "../modes"
import type { ProcessLifecycleLog } from "../process-supervisor"
import type {
  AdapterContext,
  AgentCommand,
  AgentEvent,
  PermissionLock,
  PermissionOption,
  PermissionOptionKind,
  PlanEntry,
  ProcessRecycleReason,
  ProcessRuntimePolicy,
  RudderPermissionMode,
  ToolDiff,
  ToolKind,
  ToolStatus,
  TurnUsage,
} from "../types"
import { ToolOutputThrottle } from "../types"
import type { AcpDialect } from "./dialect"
import { fallbackToolTitle, isPlaceholderToolName, normalizePlanEntries, normalizeToolEvent } from "../../cards/process-normalizer"
import type { UpstreamAttachment, UpstreamInteractionProvider } from "../upstream-interaction"

export type AcpAdapterOptions = {
  spec: import("../types").AgentSpec
  // Stdio launch line, e.g. ["grok", "agent", "stdio"].
  command: string[]
  // Optional dialect hooks for vendor-specific ACP extensions.
  dialect?: AcpDialect
  // Identity check on initialize against agentInfo name/title and authMethods id/name.
  // Set it when the command name is ambiguous (Grok also installs itself as `agent`).
  expectAgent?: RegExp
  // Native mode ids that mean Rudder's "ask" (default ACP_ASK_IDS); [] when none of them asks before editing.
  askModeIds?: readonly string[]
  // Rudder's description of a live mode, by native id, where the agent's own words hide what it does.
  modeNotes?: ModeNotes
  // Native mode ids the agent lists that Rudder does not offer (a mode that cannot finish over ACP).
  hiddenModes?: readonly string[]
  // Other commands the agent runs itself; missing from PATH means it cannot start.
  requires?: string[]
  // PromptResponse.usage counts the whole live session rather than one turn.
  cumulativeUsage?: boolean
  // The agent reports usage per model call on `agent_message_chunk` / `agent_thought_chunk` `_meta.usage`
  // instead of on PromptResponse.usage: sum them per turn when the response carries none.
  chunkUsage?: boolean
  // The agent sends the turn's usage_update only after its PromptResponse: a turn that heard none waits
  // this long for it before it ends.
  trailingUsageMs?: number
  // A continuation turn (plan 2026-11-17 D3) without an explicit idle signal ends after this long quiet;
  // any continuation ends at the deadline.
  continuationQuietMs?: number
  continuationDeadlineMs?: number
  // An answer the agent went quiet after, with its session/prompt still open, is checked against the agent's own
  // record after this long (dialects that keep one; Antigravity).
  unansweredPromptCheckMs?: number
  cwd?: string
  env?: Record<string, string | undefined>
  initTimeoutMs?: number
  requestTimeoutMs?: number
  // How long an interrupted turn waits for the agent to answer session/prompt.
  cancelGraceMs?: number
  // An auth failure keeps the agent unavailable this long before a turn may retry.
  authRetryMs?: number
  // Legacy cold model pickers obtain the catalog from a session until a real session has supplied it.
  sessionModelCatalog?: boolean
  // Some ACP runtimes bind workspace operations to their process cwd.
  workspaceProcess?: boolean
  // Each Rudder session runs its turns in its own agent process, so retiring one touches no other session.
  sessionProcess?: boolean
  turnSettleMs?: number
  controlIdleMs?: number
  // Enable external listing and history replay only after they have been verified for the agent.
  externalHistory?: boolean
  preserveNativeIdentity?: boolean
  // Files the agent reads its sign-in from at launch. A running process keeps the account
  // it started with, so after one of these changes an idle process is replaced before its next use.
  credentialFiles?: string[]
  // Sign-ins kept elsewhere (the Keychain): when the newest one happened, in ms, or 0.
  credentialStamp?: () => number
  // Auth method to pick with `authenticate` after initialize, when the agent lists it.
  authMethod?: () => string | undefined
  geminiProjectsDir?: string
  /** The agent's own settings that pin its permission mode, read on each detect. */
  permissionLock?: () => PermissionLock | undefined | Promise<PermissionLock | undefined>
  // A session with no turn this long is closed where the agent can close and reopen it (ACP_IDLE_CLOSE_MS).
  idleCloseMs?: number
  watchedBinaryFiles?: () => readonly string[]
  diskVersion?: () => string | undefined
  runtimePolicy?: Partial<ProcessRuntimePolicy>
  lifecycleLog?: ProcessLifecycleLog
  listTimeoutMs?: number
  upstreamInteraction?: UpstreamInteractionProvider
}

// perf-1112 round two (R6): every session a turn ran on stayed open in the agent process until rudderd exited. One
// idle this long is closed with session/close where the agent advertises it and can reopen it (session/resume or
// session/load); the next turn reopens it.
export const ACP_IDLE_CLOSE_MS = 60 * 60_000

// With `sessionProcess`: idle session processes one agent keeps, and how long one that just ran a turn stays whatever
// the count (its agent may have left a command running that it does not report).
export const MAX_IDLE_SESSION_PROCESSES = 3
export const TURN_SETTLE_MS = 30 * 60_000
// The shared process then only answers detection, history and quota.
export const CONTROL_IDLE_MS = 2 * 60_000

export type ToolEntry = { id: string; raw: Json }

/** One update a session/load replayed, with the frame's `_meta`. */
export type ReplayFrame = { update: Json; meta: Json }

// Efforts is absent when the agent lists none per model: the shared thought_level option applies then.
export type ModelMeta = {
  label: string
  efforts?: string[]
  defaultEffort?: string
  contextWindows?: number[]
  multiplier?: number
  priceTier?: string
}

export type Turn = {
  ctx: AdapterContext
  wrote: boolean
  text?: { id: string; text: string }
  thought?: { id: string; text: string }
  tools: Map<string, ToolEntry>
  rejected: Set<string>
  planId?: string
  context?: { used: number; size: number }
  // A usage_update arrived this turn; `usageWaiter` ends the trailingUsageMs wait on the first one.
  usageHeard?: boolean
  usageWaiter?: () => void
  // `AcpAdapterOptions.chunkUsage`: the per-call usage the message / thought chunks carried, summed.
  chunkUsage?: TurnUsage
  // `usage_update.cost` (USD) as last reported this turn: the session's cumulative amount.
  costTotalUsd?: number
  compactionId?: string
  compactionTrigger?: "auto" | "manual"
  withdraw: AbortController
  background: BackgroundTracker
  paused: boolean
  followupSettled: boolean
  releaseHold?: () => void
  // Held on background work alone: closes this turn now and hands its open tasks to the session's next one.
  yieldHold?: () => void
  // The agent's prompt is still open and its next one takes over from it: this turn ends without an answer.
  yieldPrompt?: () => void
  // Permission and question cards the phone has not answered yet.
  asking: number
  // Close the agent's session behind this turn: its background work goes with it, and the next turn reopens it.
  closeSession?: boolean
  // Tool calls a subagent made inside this turn.
  childCalls: Set<string>
  // Tool calls that get no card.
  hiddenCalls: Set<string>
  // A continuation turn (plan 2026-11-17): what ends it besides releaseHold.
  continuation?: boolean
  // This turn replayed a kept wake: that wake's later chunks are its too.
  absorbed?: boolean
  activity?: () => void
  quietTimer?: ReturnType<typeof setTimeout>
  // Something of this turn arrived besides usage and bookkeeping.
  heard?: boolean
  // The agent process exited during this turn: every wait ends and the turn fails with the exit line.
  closed?: Error
  // A continuation ended on quiet or its deadline, not on the agent's own signal (recorded as inferred_quiet).
  inferred?: { trigger: "short" | "long"; quietMs?: number }
}

export type LiveSession = {
  owner?: TurnExecutionIdentity
  id: string
  cwd?: string
  // session/load replays history as updates; they are not new messages.
  loading: boolean
  modes: string[]
  modeId?: string
  config: Json[]
  // `models.currentModelId` of session/new | load | resume (agents with no "model" config option).
  currentModelId?: string
  // True once the server explicitly sent a `configOptions` array (distinguishes degraded payloads from minimal stubs).
  reportedConfigOptions?: boolean
  // The model / thought_level values the session opened with, and the categories Rudder has set since: a session
  // that goes back to following the default is set back to them (owner decision 2026-12-13).
  openValues?: Record<string, string>
  overridden?: Set<string>
  usageTotal?: TurnUsage
  // `usage_update.cost` is cumulative per session: the last total heard.
  costTotal?: number
  // Reopened by session/load or session/resume: with no costTotal yet, its first turn's cost is unknown.
  reopened?: boolean
  turn?: Turn
  contextWindow?: number
  // Plan 2026-11-17: updates with no turn kept for a continuation turn, whether it was offered, a stop's quiet, and the
  // task ids earlier turns tracked.
  wake?: Array<{ params: Json; meta: Json }>
  wakeBytes?: number
  wakeOffered?: boolean
  // When the last of them was kept.
  wakeAt?: number
  quiet?: boolean
  pastTasks?: Set<string>
  // A prompt given up on after the cancel grace period that the agent has not answered yet.
  inflight?: Promise<void>
  // Set while a yielded turn gives way to the next one: what the agent asks meanwhile waits for that turn.
  nextTurn?: { turn: Promise<Turn | undefined>; attach: (turn: Turn | undefined) => void }
  // Opened by session/fork from AdapterContext.forkFrom: the copy's history is already in it.
  forked?: boolean
  upstreamAttachment?: UpstreamAttachment
}

export type PoolName = "plain" | "approve" | "discovery" | `cwd:${string}` | `session:${string}` | `history:${string}`

export type Connection = {
  poolName: PoolName
  rpc: Rpc
  init: Json
  sessions: Map<string, LiveSession>
  opening: number
  reopening: Map<string, Promise<LiveSession>>
  closingSessions: Map<string, Promise<boolean>>
  preparing: Map<string, number>
  startedAt: number
  lastActivityAt: number
  fingerprint: string
  launchDiskVersion?: string
  runningVersion?: string
  draining?: ProcessRecycleReason
  poisoned?: boolean
  controlTimeouts: number
  aboveHard?: boolean
  turnEndedAt?: number
  reused?: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  closing?: Promise<void>
}

// fs/terminal stay off: some agents switch to fs/* callbacks when they are advertised, and the agent's own file access
// keeps behaviour identical to its CLI.
export const CLIENT_INFO = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "rudderd", version: "0.1.0" },
}

export const ELICITATION_CLIENT_INFO = {
  ...CLIENT_INFO,
  clientCapabilities: { ...CLIENT_INFO.clientCapabilities, elicitation: { form: {} } },
}

export const PERMISSION_KINDS: PermissionOptionKind[] = ["allow_once", "allow_always", "reject_once", "reject_always"]
export const TOOL_KINDS: ToolKind[] = ["read", "edit", "execute", "search", "fetch", "think", "other"]
export const TOOL_FIELDS = ["title", "kind", "status", "content", "locations", "rawInput", "rawOutput"] as const
export const CANCELLED_PERMISSION = { outcome: { outcome: "cancelled" } }

// Standard PromptResponse.usage field names.
export const USAGE_FIELDS: Partial<Record<keyof TurnUsage, string>> = {
  inputTokens: "inputTokens",
  outputTokens: "outputTokens",
  cacheReadTokens: "cachedReadTokens",
  cacheWriteTokens: "cachedWriteTokens",
  reasoningTokens: "thoughtTokens",
}

// Updates that say nothing about the turn's work: a turn of only these produced nothing.
export const QUIET_UPDATES = new Set(["usage_update", "session_info_update"])

export const STOP_FAILURES: Record<string, string> = {
  refusal: "refused to continue",
  max_tokens: "hit its output token limit",
  max_turn_requests: "hit its per-turn model request limit",
  // ACP v2: the turn failed; PromptResponse.error says why.
  error: "ended with an error",
}

/**
 * `PermissionRequest.match` for an ACP tool call. The raw input and locations say what runs; the title is display
 * text written from them (or free-text description), so it counts only when there is no raw input to go by.
 */
export function acpCallMatch(tool: string, raw: { title?: unknown; rawInput?: unknown; locations?: unknown }): string {
  const rawInput = raw.rawInput ?? null
  return callMatch(tool, {
    ...(rawInput === null ? { title: raw.title ?? null } : {}),
    rawInput: withoutDisplayFields(rawInput),
    locations: raw.locations ?? null,
  })
}

const PATH_KEY = /path|file|dest|target|dir/i

function pathValues(value: unknown, keyed = false): string[] {
  if (typeof value === "string") return keyed && value ? [value] : []
  if (Array.isArray(value)) return value.flatMap((entry) => pathValues(entry, keyed))
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, entry]) => pathValues(entry, keyed || PATH_KEY.test(key)))
  return []
}

/**
 * `PermissionRequest.command` / `paths` (allow-always scope): an execute call's `rawInput.command` string; every path an
 * edit call names (locations, diffs, any path-like raw input field), so a directory rule needs all of them inside.
 * Nothing when an edit names no path.
 */
export function acpScope(kind: ToolKind, raw: Json, diffs: ToolDiff[] | undefined): { command?: string; paths?: string[] } {
  const input = obj(raw.rawInput)
  if (kind === "execute") return typeof input.command === "string" && input.command.trim() ? { command: input.command } : {}
  if (kind !== "edit") return {}
  const named = [...arr(raw.locations).map((location) => obj(location).path), ...(diffs ?? []).map((diff) => diff.path), ...pathValues(input)]
  const paths = [...new Set(named.filter((path): path is string => typeof path === "string" && path !== ""))]
  return paths.length ? { paths } : {}
}

/**
 * ask and autoApproval → the agent's default/agent mode, plan → plan, acceptEdits → the first advertised edit-only
 * mode, else none. Any other id is passed through verbatim when advertised.
 */
export function wantedMode(session: Pick<LiveSession, "modes" | "modeId">, mode: RudderPermissionMode): string | undefined {
  const pick = (names: string[]) => (session.modes.length ? session.modes.find((id) => names.includes(acpShortId(id))) : names[0])
  let target: string | undefined
  if (mode === "plan") target = pick(["plan"])
  else if (mode === ACP_ASK_ONLY_ID) target = pick(["ask"])
  else if (mode === "ask" || mode === "autoApproval") target = session.modeId !== undefined ? pick(ACP_ASK_IDS) : undefined
  else if (mode === "acceptEdits") target = session.modes.find((id) => ACP_EDIT_IDS.includes(acpShortId(id)))
  else target = session.modes.find((id) => id === mode)
  return target && target !== session.modeId ? target : undefined
}

// Judge the reply by its shape, not its number: some agents report protocolVersion 2 with the v1
// agentInfo / agentCapabilities shape. A real v2 reply carries `info` and renamed methods, which we do not speak yet.
export function checkInitShape(init: Json) {
  if (typeof init.protocolVersion !== "number") throw new Error("ACP initialize reply has no protocolVersion")
  if ("info" in init && !("agentInfo" in init) && !("agentCapabilities" in init)) {
    throw new Error(`ACP protocol v${init.protocolVersion} (v2 message shape) is not supported yet`)
  }
}

export function usdCost(update: Json): number | undefined {
  const cost = obj(update.cost)
  return cost.currency === "USD" && typeof cost.amount === "number" && Number.isFinite(cost.amount) ? cost.amount : undefined
}

export function blankSession(id: string, loading: boolean): LiveSession {
  return { id, loading, modes: [], config: [] }
}

export function parseModes(list: unknown[]): AcpMode[] {
  return list.flatMap((item) => {
    const mode = obj(item)
    const id = str(mode.id)
    if (!id) return []
    const name = str(mode.name)
    const description = str(mode.description)
    return [{ id, ...(name ? { name } : {}), ...(description ? { description } : {}) }]
  })
}

export function resumeSpeech(turn: Turn) {
  if (!turn.paused) return
  turn.paused = false
  turn.ctx.emit({ type: "status", status: "running" })
}

export function closeThought(turn: Turn) {
  if (turn.thought) turn.ctx.emit({ type: "reasoning", id: turn.thought.id, text: turn.thought.text, done: true })
  turn.thought = undefined
}

// Anything that is not a text chunk ends the current text and thought blocks.
export function breakBlocks(turn: Turn) {
  closeThought(turn)
  turn.text = undefined
}

export function onText(turn: Turn, text: string) {
  if (!text) return
  resumeSpeech(turn)
  closeThought(turn)
  if (!turn.text) {
    turn.text = { id: crypto.randomUUID(), text: "" }
  }
  turn.text.text += text
  turn.wrote = true
  turn.ctx.emit({ type: "text", id: turn.text.id, text: turn.text.text })
}

export function onThought(turn: Turn, text: string) {
  if (!text) return
  resumeSpeech(turn)
  turn.text = undefined
  turn.thought ??= { id: crypto.randomUUID(), text: "" }
  turn.thought.text += text
  turn.ctx.emit({ type: "reasoning", id: turn.thought.id, text: turn.thought.text, done: false })
}

export function mergeTool(raw: Json, update: Json, dialect?: AcpDialect) {
  for (const field of TOOL_FIELDS) {
    if (update[field] !== undefined && update[field] !== null) raw[field] = update[field]
  }
  if (update._meta && typeof update._meta === "object") raw._meta = { ...obj(raw._meta), ...obj(update._meta) }
  const named = dialect?.nativeToolName?.(obj(update._meta)) ?? ""
  if (named && named !== "tool_call") raw.nativeName = named
  dialect?.mergeToolExtra?.(raw, update)
}

export function isOpen(raw: Json, dialect?: AcpDialect): boolean {
  const override = dialect?.isToolOpen?.(raw)
  if (override !== undefined) return override
  return raw.status !== "completed" && raw.status !== "failed"
}

export function toolKind(kind: unknown): ToolKind {
  if (kind === "delete" || kind === "move") return "edit"
  return TOOL_KINDS.includes(kind as ToolKind) ? (kind as ToolKind) : "other"
}

// A missing status is pending.
export function toolStatus(status: unknown, rejected: boolean): ToolStatus {
  if (status === "in_progress") return "running"
  if (status === "completed") return "completed"
  if (status === "failed") return rejected ? "declined" : "failed"
  return "pending"
}

export function toolDetail(raw: Json): string {
  const commandLine = obj(raw.rawInput).command
  if (typeof commandLine === "string") return commandLine
  if (Array.isArray(commandLine)) return commandLine.filter((part) => typeof part === "string").join(" ")
  const paths = arr(raw.locations)
    .map((location) => str(obj(location).path))
    .filter(Boolean)
    .join("\n")
  if (!paths && typeof obj(raw.rawInput).path === "string") return obj(raw.rawInput).path as string
  return paths
}

export function standardToolContentTexts(raw: Json): string | undefined {
  const texts = arr(raw.content)
    .map(obj)
    .filter((block) => block.type === "content" && obj(block.content).type === "text")
    .map((block) => str(obj(block.content).text))
  return texts.length ? texts.join("\n") : undefined
}

export function toolOutput(raw: Json, dialect?: AcpDialect): string | undefined {
  const contentText = standardToolContentTexts(raw)
  if (contentText !== undefined) return contentText
  const rawOutput = obj(raw.rawOutput)
  const fallback =
    typeof rawOutput.content === "string" ? rawOutput.content : typeof rawOutput.message === "string" ? rawOutput.message : undefined
  if (dialect?.resolveToolOutput) return dialect.resolveToolOutput(raw, fallback)
  return fallback
}

export function toolDiffs(content: unknown): ToolDiff[] {
  return arr(content)
    .map(obj)
    .filter((block) => block.type === "diff" && typeof block.path === "string")
    .map((block) => ({
      path: block.path as string,
      ...(typeof block.oldText === "string" ? { oldText: block.oldText } : {}),
      ...(typeof block.newText === "string" ? { newText: block.newText } : {}),
    }))
}

export function toolEvent(entry: ToolEntry, rejected: boolean, dialect?: AcpDialect): Extract<AgentEvent, { type: "tool" }> {
  const raw = entry.raw
  const native = str(raw.nativeName)
  const baseKind =
    TOOL_KINDS.includes(raw.kind as ToolKind) && raw.kind !== "other"
      ? toolKind(raw.kind)
      : (dialect?.nativeToolKinds?.[native] ?? toolKind(raw.kind))
  const kind = dialect?.resolveToolKind ? dialect.resolveToolKind(raw, native, baseKind) : baseKind
  const defaultName =
    dialect?.subagentTools?.has(native)
      ? "Agent"
      : (raw.kind && raw.kind !== "other" ? str(raw.kind) : kind !== "other" ? kind : str(raw.kind)) || fallbackToolTitle(kind)
  const name = dialect?.resolveToolName ? dialect.resolveToolName(raw, native, kind, defaultName) : defaultName
  const baseDetail = toolDetail(raw)
  const detail = dialect?.resolveToolDetail ? dialect.resolveToolDetail(raw, baseDetail) : baseDetail
  const event: Extract<AgentEvent, { type: "tool" }> = {
    type: "tool",
    id: entry.id,
    tool: name,
    title: str(raw.title) || (!isPlaceholderToolName(name) ? name : fallbackToolTitle(kind)),
    kind,
    status: toolStatus(raw.status, rejected),
    detail,
  }
  const output = toolOutput(raw, dialect)
  if (output !== undefined) event.output = output
  const rawOutput = obj(raw.rawOutput)
  const baseExitCode = typeof rawOutput.exit_code === "number" ? rawOutput.exit_code : undefined
  const exitCode = dialect?.resolveToolExitCode ? dialect.resolveToolExitCode(raw, baseExitCode) : baseExitCode
  if (exitCode !== undefined) event.exitCode = exitCode
  const baseDiffs = toolDiffs(raw.content)
  const diffs = dialect?.resolveToolDiffs ? dialect.resolveToolDiffs(raw, native, baseDiffs) : baseDiffs
  if (diffs.length) event.diffs = diffs
  return normalizeToolEvent(dialect?.formatToolEvent ? dialect.formatToolEvent(entry, event, rejected) : event)
}

const turnToolThrottles = new WeakMap<Turn, ToolOutputThrottle>()

export function emitToolEvent(turn: Turn, event: Extract<AgentEvent, { type: "tool" }>) {
  let throttle = turnToolThrottles.get(turn)
  if (!throttle) {
    throttle = new ToolOutputThrottle((next) => {
      void turn.ctx.emit(next)
    })
    turnToolThrottles.set(turn, throttle)
  }
  throttle.emit(event)
}

export function onTool(turn: Turn, update: Json, dialect?: AcpDialect) {
  const callId = str(update.toolCallId)
  if (!callId) return
  breakBlocks(turn)
  let entry = turn.tools.get(callId)
  if (!entry) {
    entry = { id: crypto.randomUUID(), raw: {} }
    turn.tools.set(callId, entry)
  }
  mergeTool(entry.raw, update, dialect)
  emitToolEvent(turn, toolEvent(entry, turn.rejected.has(callId), dialect))
}

export function planStatus(status: unknown): PlanEntry["status"] {
  return status === "in_progress" || status === "completed" ? status : "pending"
}

export function onPlan(turn: Turn, update: Json) {
  breakBlocks(turn)
  const entries = normalizePlanEntries(update.entries)
  if (entries.length === 0 && !turn.planId) return
  turn.planId ??= crypto.randomUUID()
  turn.ctx.emit({ type: "plan", id: turn.planId, entries })
}

export function closeCompaction(turn: Turn): void {
  if (!turn.compactionId) return
  turn.ctx.emit({
    type: "compaction",
    id: turn.compactionId,
    state: "done",
    trigger: turn.compactionTrigger ?? "auto",
  })
  turn.compactionId = undefined
  turn.compactionTrigger = undefined
}

export function endTurn(turn: Turn, dialect?: AcpDialect) {
  closeThought(turn)
  closeCompaction(turn)
  turnToolThrottles.get(turn)?.dispose()
  turnToolThrottles.delete(turn)
  for (const [callId, entry] of turn.tools) {
    if (!isOpen(entry.raw, dialect)) continue
    dialect?.onCancelOpenTool?.(turn, entry)
    void turn.ctx.emit({ ...toolEvent(entry, turn.rejected.has(callId), dialect), status: "cancelled" })
  }
}

export async function elicitAnswer(
  turn: Turn,
  server: string,
  params: Json,
  grouper?: SchemaGrouper,
): Promise<{ action: "accept" | "decline" | "cancel"; content?: Json }> {
  breakBlocks(turn)
  const message = str(params.message)
  const form = params.mode === "form" ? formQuestions(message, params.requestedSchema, grouper) : undefined
  if (!form) {
    const copy = params.mode === "form" ? phoneCopy.mcpFormUnsupported(server) : phoneCopy.mcpUrlUnsupported(server, message)
    turn.ctx.emit({ type: "text", id: crypto.randomUUID(), text: copy.text, notice: true, copy })
    return { action: "decline" }
  }
  // A form with no fields is a bare confirmation.
  if (form.request.questions.length === 0) {
    const options: PermissionOption[] = [
      { id: "accept", label: "批准", kind: "allow_once" },
      { id: "decline", label: "拒绝", kind: "reject_once" },
    ]
    const choice = await turn.ctx.askPermission(
      { tool: `mcp__${server}`, title: message || server, detail: "", kind: "other", options },
      turn.withdraw.signal,
    )
    return choice === "accept" ? { action: "accept", content: {} } : { action: "decline" }
  }
  const result = await elicitForm(
    form,
    (request, signal) => turn.ctx.askQuestion(request, signal),
    AbortSignal.any([turn.withdraw.signal, turn.ctx.signal]),
  )
  return result.action === "accept" ? { action: "accept", content: result.content } : { action: result.action }
}

export function chunkText(update: Json): string {
  const content = obj(update.content)
  return content.type === "text" ? str(content.text) : ""
}

// Select options are flat ({value, name}) or grouped ({group, name, options}).
export function selectValues(option: Json): { value: string; name: string }[] {
  return arr(option.options).flatMap((item) => {
    const entry = obj(item)
    if (Array.isArray(entry.options)) return selectValues(entry)
    return typeof entry.value === "string" ? [{ value: entry.value, name: str(entry.name) }] : []
  })
}

export function pickUsage(source: Json, fields: Partial<Record<keyof TurnUsage, string>>): TurnUsage {
  const usage: TurnUsage = {}
  for (const [key, from] of Object.entries(fields) as [keyof TurnUsage, string][]) {
    const value = source[from]
    if (typeof value === "number" && Number.isFinite(value)) usage[key] = value
  }
  return usage
}

export function diffUsage(total: TurnUsage, previous: TurnUsage): TurnUsage {
  const turn: TurnUsage = {}
  for (const [key, value] of Object.entries(total) as [keyof TurnUsage, number][]) {
    const before = previous[key] ?? 0
    turn[key] = value >= before ? value - before : value
  }
  return turn
}

export function onceAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
}

export function settles(promise: Promise<void>, ms: number): Promise<boolean> {
  return Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)])
}

export function untilCancelled<T>(promise: Promise<T>, signal: AbortSignal, graceMs: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      timer = setTimeout(() => resolve(undefined), graceMs)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    promise
      .then(resolve, (error: unknown) => (signal.aborted ? resolve(undefined) : reject(error)))
      .finally(() => {
        clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
      })
  })
}

export function identity(init: Json): string {
  const info = obj(init.agentInfo)
  const names = [str(info.name), str(info.title)]
  for (const method of arr(init.authMethods)) names.push(str(obj(method).id), str(obj(method).name))
  return [...new Set(names.filter(Boolean))].join(" ")
}

export function isAuthError(error: unknown): error is RpcError {
  return error instanceof RpcError && (error.code === -32000 || obj(error.data).category === "permission_denied")
}

export function resolvedPath(path: string): string | undefined {
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) synchronous launch-time symlink check used only on spawn in acp/core.ts
    const real = realpathSync(path)
    return real === path ? undefined : real
  } catch {
    return undefined
  }
}

export function availableCommand(value: unknown): AgentCommand[] {
  const command = obj(value)
  const name = str(command.name)
  if (!name) return []
  const description = str(command.description)
  const meta = obj(command._meta)
  const commandType = (str(meta.commandType) || str(command.kind)).toLowerCase()
  const kind: AgentCommand["kind"] = commandType === "skill" ? "skill" : "command"
  const rawSource = str(command.source) || str(meta.source)
  const source = rawSource === "project" || rawSource === "user" || (rawSource.startsWith("plugin:") && rawSource.length > "plugin:".length) ? rawSource : "agent"
  return [{ name, insert: `/${name}`, kind, description: description || undefined, source }]
}
