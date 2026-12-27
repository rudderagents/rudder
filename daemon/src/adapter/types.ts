// Contract between SessionService and agent adapters.
// Field sources and per-agent mapping: the agent protocol notes.

import type { TurnExecutionIdentity } from "../turn-termination"
import type { PhoneCopy } from "../phone-copy"
import type { AgentBehaviorFlags } from "./core/manifest"
import type { AgentDiagnostics } from "./diagnostics"

// A session's permission mode id. "ask", "acceptEdits" and "plan" mean the same thing for every agent that offers
// them; other ids belong to one agent (Claude "auto", Codex "fullAccess", an ACP agent's own mode id). §6.
export type RudderPermissionMode = string

export type PermissionRisk = "normal" | "caution" | "danger"

export const AGENT_BRAND_COLOR_HINTS = [
  "amber",
  "blue",
  "purple",
  "magenta",
  "teal",
  "olive",
  "rose",
  "green",
  "indigo",
  "bronze",
  "slate",
  "neutral",
] as const

export type AgentBrandColorHint = (typeof AGENT_BRAND_COLOR_HINTS)[number]

// One entry of an agent's permission-mode list. `native` is the agent's own name for the mode; `fromAgent` marks a
// label and description the agent sent itself (ACP availableModes) rather than Rudder's fallback copy.
export type PermissionModeInfo = {
  id: RudderPermissionMode
  label: string
  description?: string
  labels?: Record<string, string>
  descriptions?: Record<string, string>
  risk: PermissionRisk
  // Switching to it restarts the agent process; the conversation is resumed.
  restart?: boolean
  native?: string
  fromAgent?: boolean
}

export type ToolKind = "read" | "edit" | "execute" | "search" | "fetch" | "think" | "other"
export type ToolStatus = "pending" | "running" | "completed" | "failed" | "declined" | "cancelled"

// `truncated` is set by the daemon when it cut a text field to the per-diff budget; adapters leave it unset.
export type ToolDiff = { path: string; oldText?: string; newText?: string; patch?: string; truncated?: boolean }

// Per-turn increments. Cumulative-style agents diff inside the adapter.
export type TurnUsage = {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  costUsd?: number
  contextObservedAt?: number
  contextUsed?: number
  contextSize?: number
}

export type BackgroundTaskKind = "subagent" | "command"
export type BackgroundTaskStatus = "running" | "done" | "failed" | "cancelled"
// ms on the daemon clock. `toolId`: the tool card's row id (the tool event's id) that started it, when known.
export type BackgroundTask = {
  id: string
  kind: BackgroundTaskKind
  title: string
  toolId?: string
  startedAt: number
  endedAt?: number
  status: BackgroundTaskStatus
  exitCode?: number
  // Set by the daemon on a failed task the agent went on from (session/background-handled.ts). Adapters never set it.
  handled?: boolean
}

export type PlanEntry = { content: string; status: "pending" | "in_progress" | "completed" }

export type ReplyDisposition = "present" | "absent" | "not_applicable" | "unknown"

export type AgentEvent =
  | { type: "replyDisposition"; value: ReplyDisposition; nativeMessageIds: string[] }
  | { type: "lifecycle"; phase: "working" | "speech_paused" | "terminal"; nativeTurnId?: string;
      confirmedResult?: boolean; terminalStatus?: "completed" | "interrupted" | "failed"; pendingFinalization?: boolean; transport?: "open" | "closed" | "unknown"
      // Plan 2026-11-18: why the transport closed (the agent's exit line), kept as the turn's failure reason.
      detail?: string
      // The adapter ended the turn without the agent's own end signal (a continuation's quiet spell or deadline).
      inferred?: { trigger: "short" | "long"; quietMs?: number } }
  | { type: "status"; status: "running" | "idle" | "waiting" }
  // Background work changed: every start and end, the emptying one too. `open` counts the running tasks.
  // `paused`: the agent's speech has ended while some are open; the daemon idles the phone and keeps listening.
  | { type: "background"; open: number; paused: boolean; tasks: BackgroundTask[] }
  // Accumulated text so far; the same id is upserted. `notice`: Rudder's own wording (Cancelled.), never the list preview.
  // copy: a notice the phone words in its own language (phone-copy.ts); `text` is what older phones show.
  | { type: "text"; id: string; text: string; phase?: "commentary" | "final"; notice?: boolean; copy?: PhoneCopy; replyChoices?: string[]; replyQuestion?: QuestionItem; replyQuestions?: QuestionItem[]; replyGroupId?: string }
  // startedAt: ms on the daemon clock when the agent opened this block (its start signal), when the adapter sees one.
  | { type: "reasoning"; id: string; text: string; done: boolean; startedAt?: number }
  | {
      type: "tool"
      id: string
      tool: string
      title: string
      kind: ToolKind
      status: ToolStatus
      detail: string
      output?: string
      exitCode?: number
      diffs?: ToolDiff[]
    }
  | { type: "plan"; id: string; entries: PlanEntry[] }
  // v112 ①: the agent's own name for the session (ACP `session_info_update.title`, Codex `thread/name/updated`).
  | { type: "title"; title: string }
  | { type: "contextSnapshot"; used: number; size: number; observedAt: number }
  | { type: "usage"; usage: TurnUsage }
  | { type: "usage_limit_observed"; resetsAt?: number }
  | {
      type: "compaction"
      id: string
      state: "running" | "done"
      trigger: "auto" | "manual"
      startedAt?: number
      tokensBefore?: number
      tokensAfter?: number
      contextSize?: number
    }
  | { type: "contextWindow"; value: number }
  // Agent-native session id (Claude session_id, Codex thread id, ACP sessionId) for resuming.
  | { type: "native"; nativeId: string; rewindApplied?: { cut: string; cursor: { path: string; offset: number } } }
  // Where this turn sits in the agent-native session, for a later native rewind: Codex's turn id (the first of the
  // turn), Claude's last main-chain assistant record uuid. Each report replaces the fields it carries.
  | { type: "nativeTurn"; nativeId: string; turnId?: string; lastMessageId?: string }
  // The agent changed its own permission mode mid-turn (Claude after an approved ExitPlanMode, ACP current_mode_update).
  | { type: "mode"; mode: RudderPermissionMode }
  // A finished image from the agent. Bytes stay on the computer; the phone hears only the descriptor.
  // fileName / sourcePath: a file the agent wrote in the session folder; Codex imageGeneration has neither.
  | {
      type: "image"
      id: string
      name: string
      mediaType: string
      width: number
      height: number
      bytes: Uint8Array
      fileName?: string
      sourcePath?: string
      // Turn images: the ways the turn named this file (a bare name, a path as written) and the message that did.
      mentions?: { path: string; messageId?: string }[]
    }
  // The live process answered a steer probe. `missing` is JSON-RPC -32601.
  | { type: "steer"; result: "ok" | "missing" }
  // The agent refused a reasoning effort for this model (Copilot claude-sonnet-5.5); the daemon remembers it.
  | { type: "effortRefused"; model: string }
  // The adapter normalized a legacy/flattened model id or incompatible cross-model effort before running the turn.
  | { type: "selectionNormalized"; model?: string; effort?: string }
  // What the session really runs with, as the agent reported it (Claude get_settings, Codex thread replies, ACP config
  // options). `model` is an id of the agent's own list when the adapter can map it; `modelLabel` its display name when
  // the adapter knows one the list does not. effective-settings.ts persists it beside the user's choice.
  // `choice`: set by the daemon (not adapters) to the session's model / effort when the turn started.
  | { type: "effective"; model?: string; modelLabel?: string; effort?: string; choice?: { agent: string; model: string; effort: string } }
  // The agent's CLI is backing off and will retry the API call itself (Claude system api_retry, Codex error with
  // willRetry). delayMs: how long until the next attempt; the turn guard waits it out instead of calling the turn stuck.
  | { type: "retry"; attempt: number; maxAttempts?: number; delayMs?: number; reason?: string; preserveQuietSince?: boolean }
  // Content-free proof that the model is at work where no other event shows it: a closed text block, a tool call whose
  // arguments are still being written. Never drawn; it only keeps the turn from looking stalled.
  | { type: "progress" }

export type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always"

export type PermissionOption = { id: string; label: string; kind: PermissionOptionKind }

export type PermissionRequest = {
  tool: string
  title: string
  detail: string
  kind: ToolKind
  options: PermissionOption[]
  diffs?: ToolDiff[]
  // Id of the tool event (as emitted by this adapter) the request is about, when there is one.
  toolId?: string
  // The whole call (`callMatch` of the tool's full input). `detail` is a summary that may be cut or leave arguments out,
  // so a 本会话总是允许 rule recorded with this matches only the identical call.
  match?: string
  // What an allow-always may be widened to (`allow-scope.ts`): the whole shell command of an execute call, exactly as it
  // runs (never cut), and every path an edit call writes. Absent when the adapter cannot tell for sure.
  command?: string
  paths?: string[]
}

export type QuestionItem = {
  nativeId?: string
  question: string
  header?: string
  options: { label: string; description?: string }[]
  multiSelect: boolean
  // false: every answer must be one of the option labels.
  allowsOther: boolean
}

export type QuestionOrigin = "rudder_mcp"

export type QuestionRequest = {
  questions: QuestionItem[]
  /** Optional origin marker set by opt-in UpstreamInteractionProvider routing (`"rudder_mcp"`). */
  origin?: QuestionOrigin
  form?: {
    spec: QuestionAnswerSpec
    decode(selections: QuestionSpecSelections): Record<string, unknown>
    decodeLegacy(answers: QuestionAnswers): Record<string, unknown>
  }
}

export type QuestionAnswerSpec = {
  version: 1
  kind: "questions" | "form"
  intro?: string
  items: QuestionAnswerItem[]
}

export type QuestionAnswerItem = Omit<QuestionItem, "nativeId" | "options"> & {
  id: string
  options: { id: string; label: string; description?: string }[]
  input: "choice" | "text" | "number" | "integer"
  canOmit: boolean
  hasDefault: boolean
  minSelections?: number
  maxSelections?: number
  allowsCombinedAnswer?: boolean
  /** The independent optional text field displayed with this choice by clients that support pairing. */
  otherFieldId?: string
}

export type QuestionSpecSelection = { optionIds?: string[]; text?: string; action?: "omit" | "default" }
export type QuestionSpecSelections = Record<string, QuestionSpecSelection>

// Keyed by question text; multi-select answers are arrays.
export const FORM_CONTENT = Symbol("form content")
export type QuestionAnswers = Record<string, string | string[]> & { [FORM_CONTENT]?: Record<string, unknown> }

/** An image already saved on this computer. Adapters that can show pixels include it; the text still names the path. */
export type AdapterImage = { path: string; mediaType: string; bytes: number }

export type LateAgentEvent = {
  identity: TurnExecutionIdentity
  eventId: string
  nativeTaskId?: string
  nativePromptId?: string
  text: string
  complete: boolean
  mode?: "delta" | "snapshot"
  sequence?: number
}

// Continuation turns: `buffered`: the adapter replays what it kept and sends the
// agent nothing; `message_text`: the turn's text is a real prompt (Codex: a subagent's result after its parent ended).
export type ContinuationDelivery = "buffered" | "message_text"
export type ContinuationOffer = {
  identity: TurnExecutionIdentity & { nativeSessionId: string }
  // The agent's own id for what woke it (a task, a wake prompt, a child thread): one offer, one turn.
  key: string
  // The agent's summary of what finished; the row text the phone shows.
  detail: string
  delivery: ContinuationDelivery
}

export type AdapterContext = {
  executionIdentity?: TurnExecutionIdentity
  // Recheck the sealed settings after adapter setup, immediately before submitting the first prompt.
  assertLaunchCurrent?: () => void
  // Set on the turn a continuation opened.
  continuation?: { key: string; delivery: ContinuationDelivery }
  sessionId: string
  // May return a promise (an image is saved before the turn goes idle). Callers that do not care can ignore it.
  emit: (event: AgentEvent) => void | Promise<void>
  // Resolves to the chosen option id, or null when withdrawn or the turn ended.
  // Abort `withdraw` when the agent itself retracts the request (Claude control_cancel_request,
  // Codex serverRequest/resolved); the card is then marked cancelled.
  askPermission: (request: PermissionRequest, withdraw?: AbortSignal) => Promise<string | null>
  // Resolves to the answers, or null when cancelled or withdrawn.
  askQuestion: (request: QuestionRequest, withdraw?: AbortSignal) => Promise<QuestionAnswers | null>
  cwd: string
  model?: string
  contextWindow?: number
  effort?: string
  // A speed id from the selected model's `speeds`. Empty leaves the agent's own default.
  speed?: string
  permissionMode: RudderPermissionMode
  // Present when the session already has an agent-native session to resume.
  nativeId?: string
  // Claude's native cut is applied on the next resume and must survive a daemon restart.
  nativeResumeAt?: string
  // An imported conversation must stay bound to its original native identity.
  requireNativeSession?: boolean
  // Only for adapters with `forks` and only without nativeId: the session is a copy; continue a fork of this
  // agent-native session (its new id goes out as a `native` event). When the fork is impossible (the agent
  // cannot, the source is gone), start fresh and send withCarryOver(userText, carryOver) instead.
  forkFrom?: string
  carryOver?: string
  // Images for this turn. Empty or absent means text only.
  images?: AdapterImage[]
  // True when this session still has an enabled always-allow rule for the command.
  allowsCommand?: (command: string) => boolean
  // r47: the line comments the user attached when declining the request about this tool id, taken once. Only
  // adapters whose decline carries a message (Claude deny.message) ask; the daemon relays them for the others.
  reviewNote?: (toolId: string) => string | undefined
  signal: AbortSignal
}

export type AgentCapabilities = {
  reasoning: boolean
  steer: boolean
  interrupt: boolean
  plan: boolean
  question: boolean
  usage: "tokens" | "context" | "both" | "none"
  models: "static" | "dynamic"
  efforts: boolean
  // Ids of `modes`, kept for clients that predate the list.
  permissionModes: RudderPermissionMode[]
  modes: PermissionModeInfo[]
  // The agent approves tools itself and cannot be told to ask over its protocol (Grok, §6).
  autoApproval?: boolean
  // Takes images in a prompt (ACP promptCapabilities.image). Claude, Codex and Grok are known to the phone already.
  images?: boolean
  // True when the agent names/groups its own modes (ACP agents other than Grok/Copilot).
  modesNamedByAgent?: boolean
  // How handoff loads an external session's history: "whole" (ACP session/load, ZCode) or "paged".
  historyPaging?: "paged" | "whole"
}

export type AgentSpec = {
  id: string
  label: string
  transport: "fake" | "claude" | "codex" | "acp" | "zcode" | "opencode" | "pi"
  experimental: boolean
  capabilities: AgentCapabilities
  // v83: the oldest CLI version Rudder works with. An older one is published as unavailable (`outdated`).
  minimumVersion?: string
  monogram?: string
  brandColorHint?: AgentBrandColorHint
}

export type NormalizedModelSelection = {
  model: string
  effort?: string
  changed: boolean
}

export type AgentModel = {
  id: string
  label: string
  efforts: string[]
  defaultEffort?: string
  // The agent's own default model (Codex model/list isDefault).
  isDefault?: boolean
  description?: string
  contextWindows?: number[]
  // Absent when this model has no speed choice. `defaultSpeed` is the id used when the session leaves it unset.
  speeds?: ModelChoice[]
  defaultSpeed?: string
  // Copilot (1.0.105 `_meta`): premium requests per message (`copilotUsage` "14x" → 14) and `copilotPriceCategory`
  // (low · medium · high · very_high). Older apps ignore all five fields.
  multiplier?: number
  priceTier?: string
  // From the id prefix, for the phone's vendor groups and 「更早」 folding (model-vendor.ts).
  vendor?: string
  family?: string
  version?: string
}

// One discrete speed an agent publishes for a model (Codex service tier, Claude fast mode).
export type ModelChoice = { id: string; label: string; description?: string }

// One entry of the composer's `/` list. `insert` is what goes into the message: `/name`, or `$name` for Codex skills.
// `source`: "project" | "user" | "plugin:<name>" | "agent" (only the agent reported it).
export type AgentCommand = { name: string; insert: string; kind: "skill" | "command"; description?: string; source: string }

// The agent's own settings fix its permission mode and Rudder cannot change it (Grok always-approve, v71).
// `asksStill`: it asks for some calls anyway, and those are the phone's to answer.
export type PermissionLock = { mode: "always-approve"; source: string; asksStill?: boolean }

export type Availability = {
  available: boolean
  reason?: string
  // `reason` as a code the phone words in its own language (phone-copy.ts).
  reasonCopy?: PhoneCopy
  permissionLock?: PermissionLock
  // v83: installed and signed in, but older than spec.minimumVersion. `upgradeCommand` only when the install is known.
  code?: "outdated"
  upgradeCommand?: string
}

// A live agent process the adapter launched. `shared`: several sessions run in it, so its resources
// cannot be split per session.
export type AgentProcess = { agent: string; pid: number; sessionIds: string[]; shared: boolean }

export type ProcessRecycleReason =
  | "cli_upgraded"
  | "credential_changed"
  | "control_timeout"
  | "high_memory_soft"
  | "high_memory_hard"
  | "idle_retired"
  | "max_age"
  | "process_exited"

export type HostMemoryPressure = "normal" | "warn" | "emergency" | "unknown"

export type ProcessRuntimePolicy = {
  processIdleMs: number
  maxAgeMs: number
  memorySoftBytes: number
  memoryHardBytes: number
  hardBreachSamples: number
  silentStallMs: number
  watchdogIntervalMs: number
  listTimeoutMs: number
}

export type TurnProgress = { kind: "text" | "reasoning" | "tool" | "background"; elapsedMs: number }

export type ManagedProcessStats = {
  agent: string
  pid: number
  startedAt: number
  lastActivityAt: number
  lastTurnProgress?: TurnProgress
  runningVersion?: string
  busy: boolean
  draining: boolean
  poisoned: boolean
  controlTimeouts: number
  activeSessions: number
  /** False only when the underlying process holds live session(s) that cannot be resumed/reloaded after exit. */
  reopenable?: boolean
  /** Background work runs on with no turn to show for it: closing the process would kill it. */
  openWork?: boolean
}

export type ProcessLifecycleEvent = {
  at: number
  agent: string
  pid: number
  reason: ProcessRecycleReason
  action: "closed" | "draining" | "poisoned"
  runningVersion?: string
  diskVersion?: string
  binaryChanged?: boolean
  rssBytes?: number
  uptimeSec?: number
  controlTimeouts?: number
  activeSessions: number
  detail?: string
}

// One window of a subscription limit (v53 quota card). `limit` names a separately metered bucket (Codex limitName, or
// Antigravity peer model group); single-main agents leave it out. Standard `kind` values: `"five_hour"`, `"daily"`,
// `"seven_day"`, `"seven_day_opus"`, `"seven_day_sonnet"`, `"monthly"`. `usedPercent` 0–100; `resetsAt` ms. `status` is
// Claude's own verdict; other providers report `usedPercent`.
export type QuotaWindow = {
  limit?: string
  kind?: string
  minutes?: number
  usedPercent?: number
  resetsAt?: number
  status?: "allowed" | "allowed_warning" | "rejected"
}

// What a subscription agent last said about its limits. Empty `windows`: the agent can report limits but has not yet.
export type AgentQuota = { plan?: string; credits?: string; windows: QuotaWindow[]; updatedAt: number }

export type QuotaReadOptions = { force?: boolean; noSpawn?: boolean }

export type EffectiveContext = { cwd: string; nativeId?: string; model?: string; effort?: string }

/** An adapter's answer to effectiveSettings: ids of its own model list where it can map them. */
export type EffectiveReport = { model?: string; modelLabel?: string; effort?: string; source: "agent" | "config" | "catalog" }

/** What `warm` gets: the parts of the next turn's context that pick and start its process. */
export type WarmContext = Pick<
  AdapterContext,
  "sessionId" | "cwd" | "model" | "contextWindow" | "effort" | "speed" | "permissionMode" | "nativeId" | "nativeResumeAt" | "requireNativeSession" | "forkFrom" | "executionIdentity"
>

export type LeftRunningReport = { identity: TurnExecutionIdentity & { nativeSessionId: string }; tasks: BackgroundTask[] }

export type NativeCut = { nativeId: string; keepThrough?: string; beforeTurnId?: string }

export type AgentAdapter = {
  // The adapter validates assertLaunchCurrent immediately before writing a generation request.
  tracksGenerationSubmission?: boolean
  diagnostics?(cwd: string, nativeId?: string): Promise<AgentDiagnostics>
  setTrailingContextSink?(sink: (owner: TurnExecutionIdentity, used: number, size: number) => void): void
  setLateEventSink?(sink: (event: LateAgentEvent) => Promise<void>): void
  // Whether an earlier turn registered this task with the late inbox (its wake reply patches that anchor). Survives a
  // process restart, unlike the adapter's own memory.
  setLateTaskLookup?(lookup: (agentId: string, nativeSessionId: string, taskId: string) => boolean): void
  // The agent spoke after its turn ended, about nothing a task of that turn owns: Rudder opens a new turn for it.
  // false: refused (stale, duplicate, shutting down); the adapter drops what it kept for that offer.
  setContinuationSink?(sink: (offer: ContinuationOffer) => boolean): void
  // A stop on this session: drop what the agent buffered for a continuation and offer nothing until the next prompt.
  cancelContinuation?(sessionId: string): void
  spec: AgentSpec
  manifest?: AgentBehaviorFlags
  // Subscription limits (Codex account/rateLimits, Claude rate_limit_event). Undefined: none to report.
  limits?(options?: QuotaReadOptions): Promise<AgentQuota | undefined>
  // Latest credential mtime/stamp (ms) when the adapter watches credential files; clears auth quota backoff.
  credentialsChangedAt?(): number
  // Runs one user turn; resolves when the turn ends. Abort ctx.signal to interrupt.
  reply(userText: string, ctx: AdapterContext): Promise<void>
  // The phone opened this session's chat: start what the next reply() needs (the process, the resumed session)
  // without a prompt, so the first turn does not pay for it. Best effort; reply() still does it when this did not.
  warm?(ctx: WarmContext): void
  // Mid-turn input. Returns false when there is no active turn.
  steer?(sessionId: string, text: string, images?: AdapterImage[]): Promise<boolean>
  // Stop all: stops this session's background tasks one by one. False when the agent cannot (the daemon then
  // stops the turn instead) or there is no active turn.
  stopBackground?(sessionId: string): Promise<boolean>
  // For an agent that takes no mid-turn input: closes a turn held open only by background tasks, so the user's message
  // starts its own turn (which takes over the open tasks). False when no such turn is held.
  yieldHeldTurn?(sessionId: string): boolean
  // Subagents still running after their turn closed, for an agent whose turn is not held for them (Codex). Every change
  // sends the session's whole list.
  setLeftRunningSink?(sink: (report: LeftRunningReport) => void): void
  // Mid-turn permission switch the agent can take live. False when there is no active turn or the mode needs a relaunch.
  setMode?(sessionId: string, mode: RudderPermissionMode): Promise<boolean>
  // `missing` is JSON-RPC -32601 (Grok has no x.ai/interject). `unavailable` means there is no process to ask yet.
  probeSteer?(): Promise<"ok" | "missing" | "unavailable">
  // When the first hello cannot wait for account discovery, report CLI presence until the full detect settles.
  initialAvailability?(): Availability
  detect?(): Promise<Availability>
  // Drops the cached detect() answer (the registry sets it): a turn just failed in a way the probe should see.
  forgetDetect?(): void
  // CLI version for hello.agents[].version. The registry probes again when the binary changes; a miss is undefined.
  version?(): Promise<string | undefined>
  // v83: the command that upgrades this CLI the way it was installed, or undefined when that is unclear.
  upgradeCommand?(): string | undefined
  prepareModels?(ctx: WarmContext): Promise<{ nativeId: string; models: AgentModel[] }>
  listModels?(): Promise<AgentModel[]>
  /** Drops or rejects poisoned entries persisted in `model_catalog:<agent>` before restoring them. */
  sanitizeSavedCatalog?(models: AgentModel[]): AgentModel[]
  /** True when an empty `listModels()` array reflects an authoritative empty configuration (e.g. zero connected providers). */
  emptyCatalogIsAuthoritative?: boolean
  /** Rewrites legacy/flattened model ids (e.g. Antigravity `<model>-<effort>`) into canonical `{ model, effort }`. */
  normalizeModelSelection?(
    model: string,
    effort: string | undefined,
    catalog?: readonly AgentModel[],
  ): NormalizedModelSelection | undefined
  // What a new session in `cwd` would run with when the user leaves model and effort unset, read from the agent's own
  // configuration (Codex config/read, Claude get_settings on a probe). Undefined: the agent has nothing to say beyond
  // its model list. effective-settings.ts caches it by (agent, cwd, effectiveConfigPaths mtimes).
  effectiveSettings?(ctx: EffectiveContext): Promise<EffectiveReport | undefined>
  // Files whose change makes effectiveSettings answer differently (user and project config).
  effectiveConfigPaths?(cwd: string): string[]
  // Where listModels' `isDefault` / `defaultEffort` come from: the live agent ("agent": ACP session/new, pi get_state,
  // zcode), the agent's config ("config": opencode GET /config), or a vendor catalog (absent: Codex model/list).
  catalogDefaultSource?: "agent" | "config"
  // Permission modes as last advertised by a live session (ACP availableModes); absent means spec.capabilities.modes.
  listPermissionModes?(): PermissionModeInfo[] | undefined
  // Skills and commands for the composer's `/` list in a session working in `cwd`.
  listCommands?(cwd: string, nativeId?: string, ctx?: Pick<WarmContext, "sessionId" | "permissionMode">): Promise<AgentCommand[] | undefined>
  // Notified whenever an adapter receives an updated slash command list for a live session.
  setCommandsSink?(sink: (commands: AgentCommand[], cwd?: string) => void): void
  // The session was deleted or cleared: drop whatever the adapter keeps for it (process, cost marks, thread state).
  forget?(sessionId: string): void
  // Session handoff: stop this session's process but keep its native id and cost baseline, so the next turn
  // resumes the same agent session (`forget` drops both).
  release?(sessionId: string): void
  // Session handoff P2a / P3: the agent's own sessions on this computer, newest first, updated
  // since `since` (ms), at most `limit`, for `handoff.list`. Throws HandoffUnsupported when the agent cannot list or
  // reload its sessions. When `background` is true, process-backed adapters must not spawn cold processes or refresh
  // idle timers on warm ones.
  listExternal?(options: { since: number; limit: number; cwd?: string; signal?: AbortSignal; background?: boolean }): Promise<ExternalSession[]>
  /** True when `listExternal` reads disk/files directly without spawning a long-lived agent subprocess. */
  readonly listExternalIsFileBacked?: boolean
  /** True when `listExternal` can currently read from local files/cached caps without spawning a subprocess. */
  canListExternalWithoutProcess?(): boolean
  /** True when this adapter currently holds a live warm subprocess usable by `listExternal`. */
  hasLiveProcess?(): boolean
  // The whole history of one of them, oldest first, as the live mapping would have shown it, for `handoff.import`.
  /** Reading starts the native agent in this workspace, so it requires the same workspace access as a turn. */
  externalReadInWorkspace?: boolean
  readExternal?(nativeId: string, cwd: string): Promise<ExternalHistory>
  // Reads only persisted history. It must not load, subscribe to, or control the native session.
  observeExternal?(nativeId: string, olderCursor?: string): Promise<ExternalObservation>
  /** A fresh writer check, including when import reuses a cached transcript or binding. */
  externalInUse?(nativeId: string): Promise<boolean>
  // Native rewind: make the agent-native session `nativeId` forget everything after a turn boundary, keeping its id.
  // Claude takes `keepThrough` (the last kept turn's lastMessageId), Codex `beforeTurnId` (the first removed turn's
  // turnId). False when it cannot; the daemon then drops the native session and carries the transcript over.
  rewind?(sessionId: string, cut: NativeCut): Promise<boolean>
  // reply() honours ctx.forkFrom / ctx.carryOver. Without it the daemon puts the carried transcript in the text.
  forks?: boolean
  /** It emits `progress` while the model writes what no other event shows, a long tool call above all. */
  reportsProgress?: boolean
  /**
   * When this turn's agent was last seen to add to its own record (ms), for a turn whose stream has gone quiet.
   * Undefined until two looks can be compared.
   */
  progressedAt?(identity: TurnExecutionIdentity): Promise<number | undefined>
  recoveryActivity?(identity: TurnExecutionIdentity): { processExited: boolean; openBackground: number } | undefined
  // Root processes alive right now, for the performance panel (the daemon adds their descendants).
  processes?(): AgentProcess[]
  runtimePolicy?: Partial<ProcessRuntimePolicy>
  processStats?(): ManagedProcessStats[]
  observeProcessMemory?(pid: number, aboveHard: boolean, hostPressure?: HostMemoryPressure): void
  recycleProcess?(
    pid: number,
    reason: ProcessRecycleReason,
    info?: { rssBytes?: number; detail?: string; force?: boolean },
  ): Promise<"closed" | "draining" | "missing">
  dispose?(): Promise<void>
}

/** One agent-native session on this computer that `handoff.list` may show. */
export type ExternalSession = {
  nativeId: string
  title: string
  cwd: string
  /** ms */
  updatedAt: number
  preview?: string
  hasHistory?: boolean
  /** Codex: another process on this computer has the thread loaded (it holds the thread's writer lock). */
  inUse?: boolean
  /** Read saved settings at confirmation time, without opening the agent's thread. */
  readSettings?: () => Promise<ExternalSessionSettings>
}

export type ExternalSessionSettings = {
  model?: string
  effort?: string
  speed?: string
  contextWindow?: number
  permissionMode?: RudderPermissionMode
}

export type ExternalHistory = { entries: HistoryEntry[]; settings?: ExternalSessionSettings }

/** One imported history entry: what the live mapping emits, plus the user's own messages. `at`: ms, when known. */
export type HistoryEntry = (
  | { type: "user"; id: string; text: string }
  | Extract<AgentEvent, { type: "text" | "reasoning" | "tool" | "plan" | "compaction" }>
) & { at?: number }

export type ExternalObservation = { entries: HistoryEntry[]; olderCursor?: string; inUse: boolean }

export type HandoffUnsupportedReason = "not_installed" | "no_session_list" | "login_required"

/** listExternal: this agent's sessions cannot be brought over (handoff.list `unsupported`). */
export class HandoffUnsupported extends Error {
  constructor(
    readonly reason: HandoffUnsupportedReason,
    message: string,
  ) {
    super(message)
  }
}

/**
 * listExternal({ background: true }): no warm, reusable process can answer without a spawn or a replacement. The
 * caller keeps the list it already has instead of taking an empty answer as "no sessions".
 */
export class BackgroundListSkipped extends Error {}

export const TOOL_OUTPUT_THROTTLE_MS = 300

export type ToolEventEmitter = (event: Extract<AgentEvent, { type: "tool" }>) => unknown

/**
 * Coalesces high-frequency incremental `status === "running"` tool output updates while delivering status transitions,
 * metadata changes (title/detail/diffs/exitCode), and terminal outcomes immediately.
 */
export class ToolOutputThrottle {
  private readonly states = new Map<
    string,
    { lastEmitAt: number; metaKey: string; pending?: Extract<AgentEvent, { type: "tool" }>; timer?: ReturnType<typeof setTimeout> }
  >()

  constructor(
    private readonly emitFn: ToolEventEmitter,
    private readonly windowMs = TOOL_OUTPUT_THROTTLE_MS,
  ) {}

  emit(event: Extract<AgentEvent, { type: "tool" }>) {
    if (event.status !== "running") {
      const entry = this.states.get(event.id)
      if (entry) {
        clearTimeout(entry.timer)
        this.states.delete(event.id)
      }
      this.emitFn(event)
      return
    }
    const metaKey = `${event.tool}\0${event.title}\0${event.kind}\0${event.detail}\0${event.exitCode ?? ""}\0${event.diffs ? event.diffs.length : 0}`
    const now = Date.now()
    let entry = this.states.get(event.id)
    if (!entry) {
      entry = { lastEmitAt: now, metaKey }
      this.states.set(event.id, entry)
      this.emitFn(event)
      return
    }
    const elapsed = now - entry.lastEmitAt
    if (entry.metaKey !== metaKey || elapsed >= this.windowMs) {
      clearTimeout(entry.timer)
      entry.timer = undefined
      entry.pending = undefined
      entry.metaKey = metaKey
      entry.lastEmitAt = now
      this.emitFn(event)
      return
    }
    entry.pending = event
    if (!entry.timer) {
      const ref = entry
      const wait = Math.max(1, this.windowMs - elapsed)
      const timer = setTimeout(() => {
        if (this.states.get(event.id) !== ref) return
        ref.timer = undefined
        const next = ref.pending
        ref.pending = undefined
        if (!next) return
        ref.lastEmitAt = Date.now()
        this.emitFn(next)
      }, wait)
      timer.unref?.()
      ref.timer = timer
    }
  }

  dispose() {
    for (const entry of this.states.values()) clearTimeout(entry.timer)
    this.states.clear()
  }
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Not available, for the reason `copy` gives (its text is the reason older phones show). */
export function unavailable(copy: PhoneCopy): Availability {
  return { available: false, reason: copy.text, reasonCopy: copy }
}

// Resolves to undefined as soon as `signal` aborts; `work` itself keeps running and its failure is then ignored.
export function unlessAborted<T extends object>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    work.catch(() => {})
    return Promise.resolve(undefined)
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined)
    signal.addEventListener("abort", onAbort, { once: true })
    work
      .then(resolve, (error: unknown) => (signal.aborted ? resolve(undefined) : reject(error)))
      .finally(() => signal.removeEventListener("abort", onAbort))
  })
}
