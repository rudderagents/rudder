import type {
  BackgroundTask,
  PermissionOption,
  PlanEntry,
  QuestionAnswerSpec,
  QuestionAnswers,
  QuestionItem,
  QuestionSpecSelections,
  RudderPermissionMode,
  ToolDiff,
  ToolKind,
  ToolStatus,
  TurnUsage,
} from "../adapter/types"
import type { PermissionRisk } from "../permission-risk"
import type { PhoneCopy } from "../phone-copy"
import type { TurnLimitRecovery } from "../protocol"
import type { ReplyDisposition } from "../adapter/types"
import type { TurnTermination } from "../turn-termination"

export type SessionCreateReceipt = { deviceHash: string; requestId: string; paramsHash: string }

export type SessionRow = {
  id: string
  title: string
  agent: string
  status: "idle" | "running" | "waiting"
  pinned: number
  archived: number
  last_read_seq: number
  last_seq: number
  cwd: string
  model: string
  updated_at: number
  // Product decision (2026-11-19): the home list's order key. Moves when a turn starts, when the owner is needed and
  // when the turn ends; streamed rows move only updated_at. NULL on rows written before it existed (reads updated_at).
  active_at?: number | null
  // Agent-native session id for resuming; never sent to clients.
  native_id: string | null
  native_resume_at?: string | null
  // Accumulated TurnUsage as JSON.
  usage: string | null
  permission_mode: RudderPermissionMode
  effort: string
  // Speed id from the model's published list. Empty leaves the agent's own default.
  speed: string
  context_changed_at?: number
  context_window: number | null
  compaction_count: number
  // The newest user / assistant text row as the list shows it (previewText); seq 0 and NULLs when there is none.
  preview_role: string | null
  preview_text: string | null
  preview_at: number | null
  preview_seq: number
  // Manual unread dot. Independent of last_read_seq so an empty or caught-up session can still show unread.
  marked_unread: number
  // A copy that has not run yet: the agent-native session it continues as a fork (agents that can fork).
  fork_native?: string | null
  // 1 while the title is the phone's placeholder in its own language ("Neue Sitzung"): the first message names the
  // session. Any title change clears it.
  auto_title?: number
  // v112: the slash command a session is named after (`auto_title` 2), so each phone words the title in its language.
  title_command?: string | null
  // Messages up to this seq were never seen by the current agent-native session (copy or rewind);
  // the next turn carries them over (carry-over.ts). 0 = nothing to carry.
  carry_seq?: number
  // JSON StoredEffective (session/effective-settings.ts): the agent's last report of what the session runs with.
  effective_settings?: string | null
  // Where the session started: "terminal" for one brought over from a terminal Claude session.
  origin?: "rudder" | "terminal"
  // JSON `{path, offset, earlier}`: how far the transcript on disk has been read in, and how many of its oldest rows
  // still wait in reserved seqs 2…earlier+1 (「更早的 N 条留在电脑上」). NULL for sessions never imported or attached.
  import_cursor?: string | null
  // r64 sync: global change counter (`session.list {sinceVersion}`), +1 on rewind / clear, and the per-session
  // message rev counter (`message.changes`). Maintained by SQLite triggers (installSyncTriggers).
  version?: number
  generation?: number
  rev_counter?: number
  // v259: subchat / fork parent lineage persisted on sessions table.
  parent_session_id?: string | null
  parent_title?: string | null
  parent_message_id?: string | null
  parent_quote?: string | null
  parent_quote_at?: number | null
}

export type ForkLineage = {
  parentSessionId: string
  parentTitle: string
  parentMessageId?: string
  quote?: string
  quoteAt?: number
  subchat?: boolean
}

export type DirectorySessionRow = SessionRow & {
  scheduled_count: number
  auto_resume_at: number | null
  limit_payload: string | null
}

export type SessionPatch = {
  title?: string
  pinned?: boolean
  archived?: boolean
  status?: SessionRow["status"]
  lastReadSeq?: number
  cwd?: string
  model?: string
  agent?: string
  // null clears the stored id.
  nativeId?: string | null
  usage?: TurnUsage
  permissionMode?: RudderPermissionMode
  effort?: string
  speed?: string
  contextWindow?: number | null
  compactionCount?: number
  // true sets the manual unread dot; false clears it. Does not move last_read_seq.
  unread?: boolean
  // `auto_title` with the title (session-title.ts); a title without it is a name and clears it.
  autoTitle?: number
}

export type MarkReadBounds = {
  generation?: number
  upToSeq?: number
  upToRev?: number
  clearMarkedUnread?: boolean
}

export type MessageRow = {
  id: string
  session_id: string
  seq: number
  kind: string
  role: string
  text: string
  payload: string | null
  created_at: number
  // r64 sync: the session's rev_counter when this row last changed; assigned by trigger, never written by callers.
  rev?: number
  /** The turn an agent row was first written in (sent as `inTurn`); null on prompts, rows outside a turn and older rows. */
  turn_id?: string | null
}

export type StoredSearchRow = Pick<MessageRow, "id" | "seq" | "kind" | "role"> & {
  bodyBytes: number
  body?: Uint8Array | string | null
  readSlice: (offset: number, length: number) => Uint8Array
}

export type SendIdentity = {
  sessionId: string
  deviceId: string
  clientMessageId: string
  requestHash: string
  queueId?: string
}

export type SendRequestRow = {
  session_id: string
  device_id: string
  client_message_id: string
  request_hash: string
  result: string
}

export type FileRestoreProgress = {
  id: string
  operation: "clear" | "rewind"
  generation: number
  seq: number
  cwd: string
  applied: string[]
  next: string | null
}

export type TurnPhase = "preparing" | "running" | "waiting" | "done" | "failed" | "interrupted"

export type LimitResumeRow = {
  manual: number
  session_id: string
  turn_id: string
  resets_at: number
  created_at: number
}

export type TurnLimitUpdate = {
  resetsAt?: number
  reservation?: TurnLimitRecovery["reservation"]
  execution?: "rejected_before_send" | "executed"
  terminal?: { text: string; copy?: PhoneCopy }
}

export type TurnRow = {
  generation_delivery?: "pending" | "submitted" | null
  limit_superseded?: number
  limit_message_id?: string | null
  execution?: string | null
  termination?: string | null
  id: string
  session_id: string
  user_message_id: string
  client_message_id: string | null
  sequence: number
  revision: number
  phase: TurnPhase
  updated_at: number
  /** JSON `TurnOutcome`, written once when the turn ends (r47 lastTurn). */
  outcome?: string | null
  /** JSON `TurnNative`: where the turn sits in the agent-native session, for a native rewind. */
  native?: string | null
}

export type TurnNative = { session: string; turnId?: string; lastMessageId?: string }

/** The turns on either side of a rewind cut that lands exactly where a turn's prompt starts. */
export type RewindBoundary = { kept: TurnNative; removed: TurnNative; compacted: boolean }

/** How a turn ended, for the session list (r47 `session.lastTurn`). */
export type TurnOutcome = {
  replyDisposition?: ReplyDisposition
  finalMessageIds?: string[]
  termination?: TurnTermination
  phase: "done" | "failed" | "interrupted"
  /** failed: the failed tool's title, or the error's first line when no tool failed (no toolId then). */
  reason?: string
  /** `reason` as phone copy when rudderd wrote it; sent as the session's `lastResultCopy`, not inside `lastTurn`. */
  reasonCopy?: PhoneCopy
  exitCode?: number
  toolId?: string
  /** `names`: the first three changed files' base names, so the phone's 本轮改动 card reads its second line from the transcript. */
  changes?: { files: number; added: number; removed: number; names?: string[] }
  endedAt: number
}

/** What a daemon restart needs to end a Live Activity. Step text and seq stay in memory. */
export type LiveActivityRow = {
  session_id: string
  activity_id: string
  push_token: string
  device_key: string
  keep_seconds: number
  locale: string
  started_at: number
}

/**
 * one Live Activity per phone for this whole computer (`scope: "computer"`). rudderd picks the session it
 * shows (`focus_session`); `state` is the last content-state sent, kept so a restart can end the card readably.
 */
export type LiveCardRow = {
  device_key: string
  activity_id: string
  push_token: string
  keep_seconds: number
  locale: string
  started_at: number
  focus_session: string | null
  state: string | null
}

export type DeviceKind = "phone" | "mac" | "watch"

export type RemovedDevice = DeviceRow & { cascaded: DeviceRow[] }

export type DeviceRow = {
  id: string
  session_key: string
  name: string
  created_at: number
  /** The push gateway's ticket for this phone (the push notes), never the raw APNs token. */
  push_token: string | null
  /** `phone` (paired with the QR code), `mac` (the Mac app on this computer, `/local/pair/self`) or `watch`; old rows may hold anything. */
  kind?: DeviceKind | string
  /** For a watch: the id of the phone that invited it. */
  invited_by?: string | null
  /** For a watch: the highest relay counter accepted so far. */
  watch_relay_n?: number
  /** Last WebSocket open or close of this device; null until it first connects after r59. */
  last_seen_at?: number | null
  /** v67 A5: JSON `{done: boolean}` from `device.registerPush`; null means everything on. */
  push_prefs?: string | null
  /** r70 1.2a: JSON `LiveStart` from `device.registerPush`; null when this phone does not let rudderd start its card. */
  live_start?: string | null
  /** Device UI language reported independently of Live Activities (`device.registerPush` `locale` or `liveStart.locale`). */
  locale?: string | null
  /** What the phone registered its ticket as (`PUSH_PLATFORMS`); null from an app that does not say, which is an iPhone. */
  push_platform?: string | null
  /** The account device this pairing stands for (set only when it came from an introduction); null for QR / code pairings. */
  account_member_id?: string | null
  /** The install-independent identity the phone sent when pairing (`deviceIdentity`); null from older apps and for watches / the Mac. Never sent back. */
  device_identity?: string | null
  /** Push-gateway-derived opaque endpoint id (`endpointId(secret, device, scope)`) so multiple pairings to one physical phone dedup. */
  push_endpoint?: string | null
}

export function isMoreRecentDevice(a: DeviceRow, b: DeviceRow): boolean {
  const aSeen = a.last_seen_at ?? a.created_at
  const bSeen = b.last_seen_at ?? b.created_at
  if (aSeen !== bSeen) return aSeen > bSeen
  if (a.created_at !== b.created_at) return a.created_at > b.created_at
  return a.id > b.id
}

/** r70 1.2a: what rudderd needs to start this phone's per-computer card by push (ActivityKit push-to-start). */
export type LiveStart = {
  /** The phone's push-to-start token for `RudderComputerAttributes` (hex). */
  token: string
  /** The phone's own id for this pairing: the card's `attributes.accountId`. */
  accountId: string
  hue?: number
  /** The app language the phone reads in (`AppLocale`); older phones sent "zh" / "en". */
  locale: string
  keepSeconds: number
}

export type ScheduledRow = {
  id: string
  session_id: string
  text: string
  fire_at: number
  status: "pending" | "sent" | "cancelled" | "failed"
  created_at: number
  payload: string | null
  failure: string | null
}

// One row per agent turn that reported usage; kept after its session is deleted.
export type UsageEventRow = {
  id: string
  session_id: string
  session_title: string
  agent: string
  model: string
  // The daemon's id for one generate() turn, or "backfill" for totals carried over from sessions.usage.
  turn_id: string
  created_at: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  // NULL: the agent reported no cost (distinct from a reported 0).
  cost_usd: number | null
  context_used: number | null
  context_size: number | null
}

export type UsageTurn = { turnId: string; agent: string; model: string }

export type UsageQuery = { from?: number; to?: number; bucket: "day" | "none"; tz: number; hours: boolean }

// The Mac stats page's three hourly ranges and two rolling windows can coexist with the iPhone's five ranges.
export const USAGE_CACHE_RANGES = 12

export type UsageTotals = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  // Sum of the reported costs only; null when no row in the group reported one.
  costUsd: number | null
  // Some rows in the group reported a cost and some did not.
  costPartial: boolean
  // Recorded turns; backfilled rows carry totals without a turn count.
  turns: number
  sessions: number
}

export type UsageTotalsRow = Omit<UsageTotals, "costPartial"> & { costPartial: number }

export type UsageGroupRow = UsageTotalsRow & {
  grp: number
  day: string | null
  agent: string | null
  model: string | null
  weight: number
}

export type UsageSummary = {
  totals: UsageTotals
  byDay: Array<{ day: string } & UsageTotals>
  byAgent: Array<{ agent: string } & UsageTotals>
  byModel: Array<{ agent: string; model: string } & UsageTotals>
  byHour?: Array<{ hour: number } & UsageTotals>
}

export type DraftRow = {
  session_id: string
  text: string
  updated_at: number
}

export const WAIT_SETTLE_KEEP_MS = 30 * 24 * 60 * 60 * 1000

export type PendingKind = "permission" | "question"

/** v48 H1: what a running turn is doing now, for the list's second line. Only the live daemon knows it. */
export type SessionStep = { kind: "edit" | "execute" | "think"; text?: string }

// superseded: the user sent a new message instead of answering.
export type CancelReason = "withdrawn" | "interrupted" | "superseded"

export const DEMO_SESSION_ID = "11111111-1111-4111-8111-111111111111"

export type SteerPublic = { state: "sent" | "read"; readAt?: number; waiting?: true }

export type LiveOutlineOptions = { liveOutline?: boolean; newestSeq?: number; newestToolSeq?: number; sessionIdle?: boolean }

export type ImagePayload = {
  id: string
  name: string
  bytes: number
  mediaType: string
  width: number
  height: number
  // set when the picture is a file the agent wrote (its base name, and its path in the session folder).
  fileName?: string
  sourcePath?: string
  // Turn images: the ways the turn named this file and the message that did; that reply shows no file card for them.
  mentions?: { path: string; messageId?: string }[]
  // v169: base64 JPEG, longest side 32 (`image-preview.ts`); the phone shows it blurred until the picture arrives.
  preview?: string
}

// Optional fields are absent on rows written before the unified event model.
export type PermissionPayload = {
  id: string
  tool: string
  title: string
  detail: string
  status: "pending" | "allowed" | "denied" | "expired" | "cancelled"
  kind?: ToolKind
  options?: PermissionOption[]
  diffs?: ToolDiff[]
  // Chosen option id.
  decision?: string
  // Id of the tool message this request belongs to.
  toolId?: string
  // Set with status "cancelled".
  cancelReason?: CancelReason
  risk?: PermissionRisk
  // Who settled it (a watch's id with the phone that carried the call in `via`); absent on cancel and expiry.
  answeredBy?: { deviceId: string; kind: string; via?: string }
}

export type QuestionInteraction = {
  mode: "blocking" | "reply"
  items: Array<
    Omit<QuestionItem, "nativeId" | "options"> & {
      id: string
      options: Array<QuestionItem["options"][number] & { id: string }>
    }
  >
}

export type QuestionPayload = {
  id: string
  // First question, kept for older clients.
  prompt: string
  options: string[]
  status: "pending" | "answered" | "expired" | "cancelled"
  // Answer to the first question, kept for older clients.
  answer?: string
  questions?: QuestionItem[]
  interaction?: QuestionInteraction
  answerSpec?: QuestionAnswerSpec
  specSelections?: QuestionSpecSelections
  deliveryPending?: true
  selectedOptionIds?: Record<string, string[]>
  answers?: QuestionAnswers
  // Set with status "cancelled".
  cancelReason?: CancelReason
  // Who settled it (a watch's id with the phone that carried the call in `via`); absent on cancel and expiry.
  answeredBy?: { deviceId: string; kind: string; via?: string }
}

export type ToolPayload = {
  id: string
  tool: string
  title: string
  detail: string
  // "done" only appears on legacy rows.
  status: ToolStatus | "done"
  kind?: ToolKind
  output?: string
  // Set when output was cut to TOOL_OUTPUT_LIMIT.
  outputTruncated?: boolean
  exitCode?: number
  diffs?: ToolDiff[]
}

export type ReasoningPayload = { startedAt: number; endedAt?: number }

export type PlanPayload = { entries: PlanEntry[] }

export type SessionExtras = {
  scheduledCount?: number
  pending?: PendingKind | null
  step?: SessionStep
  backgroundOpen?: number
  backgroundTasks?: BackgroundTask[]
  autoResumeAt?: number | null
  limitRecovery?: TurnLimitRecovery
}
