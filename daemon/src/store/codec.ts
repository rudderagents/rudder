import type { QuestionItem, ToolDiff, TurnUsage } from "../adapter/types"
import { parseReplyCard } from "../cards/reply-card"
import { isPhoneCopy, phoneCopy } from "../phone-copy"
import type { TurnLimitRecovery } from "../protocol"
import { wireRowBytes } from "../rpc-response"
import { AUTO_TITLE_COMMAND, commandTitleCopy } from "../session-title"
import {
  DEMO_SESSION_ID,
  type ImagePayload,
  type LiveOutlineOptions,
  type MessageRow,
  type PermissionPayload,
  type PlanPayload,
  type QuestionInteraction,
  type QuestionPayload,
  type ReasoningPayload,
  type ScheduledRow,
  type SessionExtras,
  type SessionRow,
  type SteerPublic,
  type ToolPayload,
  type TurnOutcome,
  type TurnRow,
  type UsageTotals,
  type UsageTotalsRow,
} from "./types"

export function usageTotals(row: UsageTotalsRow): UsageTotals {
  return {
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    reasoningTokens: row.reasoningTokens,
    costUsd: row.costUsd,
    costPartial: row.costPartial === 1,
    turns: row.turns,
    sessions: row.sessions,
  }
}

export function tokenCount(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null
}

export function sessionPublic(row: SessionRow, extras: SessionExtras = {}) {
  const demoTitle = phoneCopy.demoTitle()
  return {
    id: row.id,
    title: row.title,
    // The sample session's placeholder title, until the first message renames it: the phone words it in its language.
    ...(row.id === DEMO_SESSION_ID && row.auto_title === 1 && row.title === demoTitle.text ? { titleCopy: demoTitle } : {}),
    // v112 ③: a session named after a slash command; each phone words the command's name in its own language.
    ...(row.auto_title === AUTO_TITLE_COMMAND && row.title_command ? { titleCopy: commandTitleCopy(row.title_command) } : {}),
    agent: row.agent,
    status: row.status,
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    unreadCount: Math.max(0, row.last_seq - row.last_read_seq),
    // Omitted when clear so older snapshots and clients stay stable. New messages do not clear it.
    ...(row.marked_unread ? { markedUnread: true } : {}),
    cwd: row.cwd,
    model: row.model,
    effort: row.effort,
    ...(row.speed ? { speed: row.speed } : {}),
    permissionMode: row.permission_mode,
    usage: parseUsage(row.usage),
    ...(row.context_window !== null ? { contextWindow: row.context_window } : {}),
    compactionCount: row.compaction_count,
    scheduledCount: extras.scheduledCount ?? 0,
    ...(extras.backgroundOpen ? { backgroundOpen: extras.backgroundOpen } : {}),
    ...(extras.backgroundTasks?.length ? { backgroundTasks: extras.backgroundTasks } : {}),
    ...(extras.limitRecovery ? { limitRecovery: extras.limitRecovery } : {}),
    ...(extras.autoResumeAt != null ? { autoResumeAt: extras.autoResumeAt } : {}),
    // What the session is waiting on; only the live daemon knows, so a bare row says null.
    pending: extras.pending ?? null,
    // Omitted unless a turn is running a tool or thinking (v48 H1).
    ...(extras.step && row.status !== "idle" ? { step: extras.step } : {}),
    // The newest user / assistant text, one line (previewText); null before the first one.
    preview: row.preview_text ? { role: row.preview_role, text: row.preview_text, createdAt: row.preview_at } : null,
    updatedAt: row.updated_at,
    // Product decision (2026-11-19): the list's order key; older phones ignore it and keep sorting by updatedAt.
    activeAt: row.active_at ?? row.updated_at,
    // r64 sync: list cursor, transcript generation (+1 on rewind / clear) and the newest message rev.
    version: row.version ?? 0,
    generation: row.generation ?? 0,
    lastRev: row.rev_counter ?? 0,
    // Omitted for sessions started in Rudder, so older snapshots stay stable.
    ...(row.origin === "terminal" ? { origin: "terminal" } : {}),
    // v259: subchat lineage when forked with parent context.
    ...(row.parent_session_id
      ? {
          forkedFrom: {
            sessionId: row.parent_session_id,
            ...(row.parent_title ? { title: row.parent_title } : {}),
            ...(row.parent_message_id ? { messageId: row.parent_message_id } : {}),
            ...(row.parent_quote ? { quote: row.parent_quote } : {}),
            ...(row.parent_quote_at != null ? { quotedAt: row.parent_quote_at } : {}),
          },
        }
      : {}),
  }
}

/**
 * Product decision (2026-11-19): a status change that moves the session in the home list. A turn starts (idle → running),
 * the owner is needed (→ waiting) or the turn ends (→ idle). An answer resumes the same turn (waiting → running): no move.
 */
export function orderMoves(from: SessionRow["status"], to: SessionRow["status"]): boolean {
  if (from === to) return false
  return !(from === "waiting" && to === "running")
}

/** Payload of a text row Rudder wrote itself (Cancelled.): shown in the chat, never the list preview. */
export const NOTICE_PAYLOAD = JSON.stringify({ notice: true })

// User and assistant prose; tool, reasoning, plan, permission, question, error, image and notice rows never become the preview.
export function isPreviewRow(row: Pick<MessageRow, "kind" | "role" | "payload">): boolean {
  return row.kind === "text" && (row.role === "user" || row.role === "assistant") && !isNoticePayload(row.payload)
}

// NOTICE_PAYLOAD, or any other payload that says `notice: true` (a copy, an agent switch, an import).
export function isNoticePayload(payload: string | null): boolean {
  if (payload === NOTICE_PAYLOAD) return true
  if (!payload?.includes('"notice":true')) return false
  try {
    return (JSON.parse(payload) as { notice?: unknown }).notice === true
  } catch {
    return false
  }
}

export const PREVIEW_CHARS = 120
// Only the head of a long reply is stripped: the preview never shows more than its first PREVIEW_CHARS characters.
export const PREVIEW_SOURCE_CHARS = 2000

/** Counts Unicode code points without allocating a character array. */
export function countCodePoints(text: string): number {
  if (text.length <= 1) return text.length
  let count = 0
  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i)
    i +=
      code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff
        ? 2
        : 1
    count += 1
  }
  return count
}

/** Clips `text` to `maxChars` code points, replacing overflow with a trailing ellipsis (`…`). */
export function clipWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return text.length === 0 ? text : "…"
  if (text.length <= maxChars) return text
  const first = takeCodePoints(text, maxChars)
  if (!first.truncated) return text
  const prefix = maxChars <= 1 ? "" : takeCodePoints(first.text, maxChars - 1).text
  return `${prefix}…`
}

/**
 * Slices at most `max` Unicode code points from `text` without allocating an `Array.from` array.
 * Surrogate pairs stay whole and count as a single code point.
 */
export function takeCodePoints(text: string, max: number): { text: string; truncated: boolean } {
  if (max <= 0) return { text: "", truncated: text.length > 0 }
  if (text.length <= max) return { text, truncated: false }
  let count = 0
  let i = 0
  while (i < text.length) {
    if (count === max) return { text: text.slice(0, i), truncated: true }
    const code = text.charCodeAt(i)
    i +=
      code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff
        ? 2
        : 1
    count += 1
  }
  return { text, truncated: false }
}

/** One line for the session list: Markdown marks stripped, whitespace collapsed, at most PREVIEW_CHARS code points. */
export function previewText(text: string): string {
  const lines = text
    .slice(0, PREVIEW_SOURCE_CHARS)
    .split("\n")
    .filter((line) => !/^\s*(```|~~~)/.test(line) && !/^\s*([-*_])(\s*\1){2,}\s*$/.test(line) && !isTableRule(line))
    .map((line) => {
      let out = line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*(>\s?)+/, "")
        .replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/, "")
      if (/^\s*\|.*\|\s*$/.test(out)) out = out.trim().slice(1, -1).split("|").map((cell) => cell.trim()).join(" ")
      return out
    })
    .join(" ")
  const flat = lines
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    // `**` and `~~` only: `__` and single `_` also sit inside identifiers (`__init__`, snake_case).
    .replace(/\*\*|~~|`+/g, "")
    .replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*(?=$|[\s).,!?:;，。！？：；])/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim()
  const clipped = takeCodePoints(flat, PREVIEW_CHARS)
  return clipped.truncated ? `${clipped.text.trimEnd()}…` : flat
}

function isTableRule(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line) && line.includes("-") && line.includes("|")
}

/** The latest turn's ending, or undefined while it runs (the list hides the old result until the new one lands). */
export function lastTurnPublic(row: TurnRow | undefined): TurnOutcome | undefined {
  if (!row?.outcome || !["done", "failed", "interrupted"].includes(row.phase)) return undefined
  try {
    return JSON.parse(row.outcome) as TurnOutcome
  } catch (error) {
    throw new Error(`turn ${row.id} has an invalid outcome`, { cause: error })
  }
}

export function turnPublic(row: TurnRow) {
  return {
    id: row.id,
    sessionId: row.session_id,
    userMessageId: row.user_message_id,
    clientMessageId: row.client_message_id ?? undefined,
    sequence: row.sequence,
    revision: row.revision,
    phase: row.phase,
    updatedAt: row.updated_at,
  }
}

/**
 * The message kinds the 1.0 app draws. Rule for every kind added later: its payload carries a plain-text `summary`
 * (write it with `withSummary`), which older apps show in place of the row they cannot draw.
 */
export const KNOWN_MESSAGE_KINDS = [
  "text",
  "tool",
  "permission",
  "question",
  "reasoning",
  "plan",
  "image",
  "compaction",
  "error",
  "handoff",
] as const

/** A row payload for a kind outside `KNOWN_MESSAGE_KINDS`: the kind's own fields plus the fallback line. */
export function withSummary(payload: Record<string, unknown>, summary: string): string {
  return JSON.stringify({ ...payload, summary })
}

const knownKinds = new Set<string>(KNOWN_MESSAGE_KINDS)

/** A newer kind's `summary`, sent on the wire so an app that does not know the kind can still say something. */
function summaryField(row: Pick<MessageRow, "kind">, raw: unknown): { summary?: string } {
  if (knownKinds.has(row.kind) || !isObject(raw)) return {}
  const summary = raw.summary
  return typeof summary === "string" && summary.trim() ? { summary } : {}
}

type AgentPick = { agent: string; model: string }

/** r72 `session.switchAgent`'s notice row: which agent and model the session left and took. */
// `resume`: the switch was the usage-limit card's 「换成 X 接着做」; the continuation message follows it.
function agentSwitchField(row: Pick<MessageRow, "kind" | "role">, raw: unknown): {
  agentSwitch?: { from: AgentPick; to: AgentPick; resume?: true }
} {
  if (row.kind !== "text" || row.role !== "assistant" || !isObject(raw) || raw.notice !== true || !isObject(raw.agentSwitch)) {
    return {}
  }
  const pick = (value: unknown): AgentPick | undefined =>
    isObject(value) && typeof value.agent === "string"
      ? { agent: value.agent, model: typeof value.model === "string" ? value.model : "" }
      : undefined
  const from = pick(raw.agentSwitch.from)
  const to = pick(raw.agentSwitch.to)
  if (!from || !to) return {}
  return { agentSwitch: { from, to, ...(raw.agentSwitch.resume === true ? { resume: true as const } : {}) } }
}

function readRecovery(raw: unknown): TurnLimitRecovery | undefined {
  if (!isObject(raw) || !isObject(raw.limitRecovery)) return undefined
  const { turnId, resetsAt, action, reservation } = raw.limitRecovery
  if (
    typeof turnId !== "string" ||
    (resetsAt !== undefined && typeof resetsAt !== "number") ||
    (action !== "continue" && action !== "resend") ||
    (reservation !== "none" && reservation !== "armed" && reservation !== "cancelled" && reservation !== "dispatched")
  ) {
    return undefined
  }
  return { turnId, ...(resetsAt !== undefined ? { resetsAt } : {}), action, reservation }
}

export function recoveryFromPayload(payload?: string | null) {
  const decoded = decodePayload(payload ?? null)
  return decoded.ok ? readRecovery(decoded.value) : undefined
}

export function messagePublic(row: MessageRow) {
  // One JSON.parse per row: history pages and every streaming flush come through here.
  const payload = decodePayload(row.payload)
  const value = payload.ok ? payload.value : undefined
  const correlation = sendFieldsFrom(value)
  return {
    id: row.id,
    sessionId: row.session_id,
    seq: row.seq,
    // r64 sync: `message.changes` cursor within the session's generation.
    rev: row.rev ?? 0,
    kind: row.kind,
    role: row.role,
    text: row.text,
    replyChoices:
      row.kind === "text" &&
      isObject(value) &&
      Array.isArray(value.replyChoices) &&
      value.replyChoices.every((choice) => typeof choice === "string")
        ? (value.replyChoices as string[])
        : undefined,
    replyQuestion:
      row.kind === "text" && row.role === "assistant" && isObject(value) ? questionFrom(value.replyQuestion) : undefined,
    replyCard:
      row.kind === "text" && row.role === "assistant" && isObject(value) ? parseReplyCard(value.replyCard) : undefined,
    replyGroupId:
      row.kind === "text" && row.role === "assistant" && isObject(value) && typeof value.replyGroupId === "string" && value.replyGroupId
        ? value.replyGroupId
        : undefined,
    clientMessageId: correlation.clientMessageId,
    clientDeviceId: correlation.clientDeviceId,
    turnId: correlation.turnId,
    turnEnd: row.role === "user" ? turnEndFrom(value) : undefined,
    // The turn an agent row was written in, so the phone groups a turn's rows without its prompt on the page.
    inTurn: row.role !== "user" && row.turn_id ? row.turn_id : undefined,
    // r47: "review" = line comments sent from an approval or 本轮改动, shown as 「Rudder 代发」 when Rudder sent them.
    ...(correlation.origin ? { origin: correlation.origin } : {}),
    ...(correlation.resumeReason ? { resumeReason: correlation.resumeReason } : {}),
    createdAt: row.created_at,
    permission: row.kind === "permission" ? permissionFrom(value) : undefined,
    question: row.kind === "question" ? questionFrom(value) : undefined,
    tool: row.kind === "tool" ? toolFrom(value) : undefined,
    reasoning: row.kind === "reasoning" ? reasoningFrom(value) : undefined,
    plan: row.kind === "plan" ? planFrom(value) : undefined,
    attachments: row.kind === "text" && row.role === "user" ? attachmentsFrom(value) : undefined,
    image: row.kind === "image" ? imageFrom(value) : undefined,
    compaction: row.kind === "compaction" ? compactionFrom(strictPayload(payload, "compaction")) : undefined,
    // r48: usage_limit · auth_required · agent_exited (adapter/agent-error.ts). Absent on a plain error.
    ...(isObject(value) && value.limitRecovery ? { limitRecovery: readRecovery(value) } : {}),
    error: row.kind === "error" ? agentErrorFrom(strictPayload(payload, "error")) : undefined,
    steer: steerFrom(value),
    // Session handoff: rows brought over from a terminal transcript are read-only history; `handoff` rows are the
    // 「以下在电脑终端里 / 以下在手机上」 dividers.
    ...handoffFields(row, value),
    ...summaryField(row, value),
    ...agentSwitchField(row, value),
    // Rudder's own text as a code the phone words in its own language (phone-copy.ts); `text` stays the fallback.
    ...(isObject(value) && isPhoneCopy(value.copy) ? { copy: value.copy } : {}),
  }
}

function handoffFields(row: MessageRow, raw: unknown): { imported?: true; handoff?: "terminal" | "phone" | "earlier"; earlier?: number } {
  if (!isObject(raw)) return {}
  const value = raw as { imported?: unknown; handoff?: unknown; count?: unknown }
  if (value.imported !== true && row.kind !== "handoff") return {}
  return {
    ...(value.imported === true ? { imported: true as const } : {}),
    ...(value.handoff === "terminal" || value.handoff === "phone" || value.handoff === "earlier" ? { handoff: value.handoff } : {}),
    ...(value.handoff === "earlier" && typeof value.count === "number" ? { earlier: value.count } : {}),
  }
}

function turnEndFrom(value: unknown) {
  return isObject(value) && isObject(value.turnEnd) ? value.turnEnd : undefined
}

/** The `turnEnd` a user row's raw payload carries; the export reads it without building the whole public row. */
export function turnEndOf(payload: string | null) {
  const decoded = decodePayload(payload)
  return decoded.ok ? turnEndFrom(decoded.value) : undefined
}

export type DecodedPayload = { ok: true; value: unknown } | { ok: false; error: unknown }

/** `value` is undefined for a null or empty payload, which every parser below treats as absent. */
export function decodePayload(raw: string | null): DecodedPayload {
  if (!raw) return { ok: true, value: undefined }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (error) {
    return { ok: false, error }
  }
}

/** Compaction and error rows are written by rudderd itself, so a payload that is not JSON is a bug worth surfacing. */
function strictPayload(payload: DecodedPayload, kind: string): unknown {
  if (!payload.ok) throw new Error(`invalid ${kind} message payload`, { cause: payload.error })
  return payload.value
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function parsedOrUndefined<T>(raw: string | null, from: (value: unknown) => T | undefined): T | undefined {
  const payload = decodePayload(raw)
  return payload.ok ? from(payload.value) : undefined
}

// r47 review / relay; r73 continuations the timeline draws as notice rows instead of user bubbles.
const PUBLIC_ORIGINS = new Set(["review", "relay", "auto_resume", "restart_resume", "fallback_resume", "agent_continue"])

function sendFieldsFrom(value: unknown): { clientMessageId?: string; clientDeviceId?: string; turnId?: string; origin?: string; resumeReason?: "stalled" } {
  if (!isObject(value)) return {}
  // An app that predates `turn.continue` would draw an origin it does not know as the user's own bubble, prompt and all.
  // It already hides `fallback_resume`, so that is what it gets; `resumeReason` tells a newer app which one this is.
  const stalled = value.origin === "stall_resume"
  return {
    clientMessageId: typeof value.clientMessageId === "string" ? value.clientMessageId : undefined,
    clientDeviceId: typeof value.clientDeviceId === "string" ? value.clientDeviceId : undefined,
    turnId: typeof value.turnId === "string" ? value.turnId : undefined,
    origin: stalled ? "fallback_resume" : typeof value.origin === "string" && PUBLIC_ORIGINS.has(value.origin) ? value.origin : undefined,
    ...(stalled ? { resumeReason: "stalled" as const } : {}),
  }
}

/** A steered user row. Absent on every other payload, including attachment lists. */
export function parseSteer(payload: string | null): SteerPublic | undefined {
  return parsedOrUndefined(payload, steerFrom)
}

function steerFrom(value: unknown): SteerPublic | undefined {
  if (!isObject(value) || (value.steer !== "sent" && value.steer !== "read")) return undefined
  return {
    state: value.steer,
    ...(typeof value.readAt === "number" ? { readAt: value.readAt } : {}),
    ...(value.steerWaiting === true ? { waiting: true as const } : {}),
  }
}

function compactionFrom(value: unknown): Record<string, unknown> | undefined {
  return isObject(value) && !Array.isArray(value) ? value : undefined
}

function agentErrorFrom(value: unknown): Record<string, unknown> | undefined {
  if (!isObject(value)) return undefined
  const error = value.error
  return isObject(error) && !Array.isArray(error) ? error : undefined
}

/** Light history: the newest slice that stays under both caps. The live turn is exempt from the byte cap. */
export const OUTLINE_MAX_MESSAGES = 5000
export const OUTLINE_MAX_BYTES = 2 * 1024 * 1024
/** Newest-first pages while building an outline. Each page is a limited `listMessages`. */
export const OUTLINE_BATCH = 128
/** Default and cap for `history.page` when `outline: true`. */
export const OUTLINE_PAGE = 2000
/** Hard bounds for card-aware history/open paging (`v229` + Feedback #5 paint-first budget). */
export const CARD_PAGE_MAX_ROWS = 600
export const CARD_PAGE_MAX_BYTES = 384 * 1024
export const CARD_PAGE_MAX_CARDS = 64

export type CardPageCapHit = "none" | "rows" | "bytes"
export type CardPageSummary = {
  cardsLoaded: number
  rowsScanned: number
  capHit: CardPageCapHit
  hasMore: boolean
}

const OUTLINE_DETAIL_CHARS = 200
const OUTLINE_REASONING_CHARS = 80

export type PublicMessage = ReturnType<typeof messagePublic>
export type OutlineTool = ToolPayload & { error?: string }
export type OutlineMessage = Omit<PublicMessage, "tool"> & {
  tool?: OutlineTool
  trimmed?: true
  fullBytes?: number
}

/** Code points, so a surrogate pair is not cut in half. */
export function clipChars(text: string, max: number): string {
  return takeCodePoints(text, max).text
}

const OUTLINE_ENVELOPE_OVERHEAD = 96

function approxFullBytes(row: Pick<MessageRow, "id" | "session_id" | "kind" | "role" | "text" | "payload" | "turn_id">): number {
  return (
    Buffer.byteLength(row.text) +
    Buffer.byteLength(row.payload ?? "") +
    OUTLINE_ENVELOPE_OVERHEAD +
    row.id.length +
    row.session_id.length +
    row.kind.length +
    row.role.length +
    (row.turn_id ? 12 + row.turn_id.length : 0)
  )
}

const LIVE_OUTLINE_STATUS = new Set(["completed", "done", "failed", "cancelled", "declined"])
const LIVE_IDLE_NEWEST_OUTLINE_STATUS = new Set(["completed", "done"])

function shouldOutlineLiveTool(tool: ToolPayload, isNewest: boolean, isNewestTool: boolean, sessionIdle: boolean): boolean {
  if (isNewest) return sessionIdle && LIVE_IDLE_NEWEST_OUTLINE_STATUS.has(tool.status)
  // Clients pull the turn's trailing failed/cancelled tool out of the process fold expanded under the reply.
  if (isNewestTool && (tool.status === "failed" || tool.status === "cancelled")) return false
  return LIVE_OUTLINE_STATUS.has(tool.status)
}

export function messageOutline(row: MessageRow, lastPromptSeq: number | null, options: LiveOutlineOptions = {}): OutlineMessage {
  const full = messagePublic(row)
  if (lastPromptSeq !== null && row.seq > lastPromptSeq) {
    // Earlier settled tools in a live turn fold into the process pill and expand on demand via `message.bodies`.
    // The newest row stays full while active; once idle, a finished tool outlines while a trailing failure stays full.
    const isNewest = row.seq === options.newestSeq
    const isNewestTool = options.newestToolSeq !== undefined && row.seq === options.newestToolSeq
    const settled = options.sessionIdle === true || !isNewest
    if (options.liveOutline && row.kind === "tool" && full.tool && shouldOutlineLiveTool(full.tool, isNewest, isNewestTool, options.sessionIdle === true)) {
      return outlineTool(row, full)
    }
    if (options.liveOutline && settled && row.kind === "reasoning") return outlineReasoning(row, full)
    return full
  }
  if (row.kind === "tool" && full.tool) return outlineTool(row, full)
  if (row.kind === "reasoning") return outlineReasoning(row, full)
  return full
}

function outlineTool(row: MessageRow, full: PublicMessage): OutlineMessage {
  const tool = full.tool
  if (!tool) return full
  const detailSource = typeof tool.detail === "string" ? tool.detail : ""
  const detail = clipChars(detailSource, OUTLINE_DETAIL_CHARS)
  const text = clipChars(full.text, OUTLINE_REASONING_CHARS)
  const diffs = tool.diffs ?? []
  const heavy =
    (typeof tool.output === "string" && tool.output.length > 0) ||
    tool.outputTruncated === true ||
    detail !== detailSource ||
    text !== full.text ||
    diffs.some((diff) => Boolean(diff.patch || diff.oldText || diff.newText || diff.truncated))
  if (!heavy) return full
  const light: OutlineTool = { id: tool.id, tool: tool.tool, title: tool.title, detail, status: tool.status }
  if (tool.kind) light.kind = tool.kind
  if (typeof tool.exitCode === "number") light.exitCode = tool.exitCode
  if (diffs.length > 0) light.diffs = diffs.map((diff) => ({ path: diff.path }))
  if ((tool.status === "failed" || tool.status === "cancelled") && typeof tool.output === "string") {
    const line = tool.output
      .split("\n")
      .map((item) => item.trim())
      .find((item) => item.length > 0)
    if (line) light.error = clipChars(line, OUTLINE_DETAIL_CHARS)
  }
  return { ...full, text, tool: light, trimmed: true, fullBytes: approxFullBytes(row) }
}

function outlineReasoning(row: MessageRow, full: PublicMessage): OutlineMessage {
  const text = clipChars(full.text, OUTLINE_REASONING_CHARS)
  if (text === full.text) return full
  return { ...full, text, trimmed: true, fullBytes: approxFullBytes(row) }
}

/**
 * Newest segment that fits. Messages from the last user prompt on are kept even when they alone exceed the byte cap;
 * with `liveOutline` their finished tools are outlined first (`messageOutline`).
 */
export function outlineTranscript(
  rows: MessageRow[],
  lastPromptSeq: number | null,
  options: { maxMessages?: number; maxBytes?: number } & LiveOutlineOptions = {},
): OutlineMessage[] {
  const maxMessages = options.maxMessages ?? OUTLINE_MAX_MESSAGES
  const maxBytes = options.maxBytes ?? OUTLINE_MAX_BYTES
  const capped = rows.length > maxMessages ? rows.slice(rows.length - maxMessages) : rows
  if (capped.length === 0) return []
  const newestSeq = options.newestSeq ?? rows.at(-1)?.seq
  let newestToolSeq = options.newestToolSeq
  if (options.liveOutline && lastPromptSeq !== null && newestToolSeq === undefined) {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i]!
      if (lastPromptSeq !== null && row.seq <= lastPromptSeq) break
      if (row.kind === "tool") {
        newestToolSeq = row.seq
        break
      }
    }
  }
  const messages = capped.map((row) =>
    messageOutline(row, lastPromptSeq, { liveOutline: options.liveOutline, newestSeq, newestToolSeq, sessionIdle: options.sessionIdle }),
  )
  let boundTotal = 1 + messages.length
  for (let i = 0; i < messages.length; i++) boundTotal += outlineSizeBound(messages[i])
  if (boundTotal <= maxBytes) return messages
  const sizes = new Int32Array(messages.length).fill(-1)
  const sizeOf = (index: number) => {
    let cached = sizes[index]!
    if (cached < 0) {
      cached = wireRowBytes(messages[index])
      sizes[index] = cached
    }
    return cached
  }
  const bytesFrom = (start: number) => {
    const count = messages.length - start
    if (count <= 0) return 2
    let total = 1 + count
    for (let i = start; i < messages.length; i++) total += sizeOf(i)
    return total
  }
  const protectedAt = protectedIndex(capped, lastPromptSeq)
  const floor = Math.min(protectedAt, messages.length - 1)
  if (bytesFrom(floor) > maxBytes) return messages.slice(floor)
  if (bytesFrom(0) <= maxBytes) return messages
  let lo = 0
  let hi = floor
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    if (bytesFrom(mid) <= maxBytes) hi = mid
    else lo = mid
  }
  return messages.slice(hi)
}

function protectedIndex(rows: MessageRow[], lastPromptSeq: number | null): number {
  if (lastPromptSeq === null) return rows.length
  const index = rows.findIndex((row) => row.seq >= lastPromptSeq)
  return index === -1 ? rows.length : index
}

// Outline fields are wire values. A UTF-16 unit uses at most six JSON bytes (including an escaped surrogate).
// This lets windows well inside the cap skip the first JSON encoding without changing the exact fit at the cap.
function outlineSizeBound(value: unknown): number {
  if (typeof value === "string") return 2 + 6 * value.length
  if (typeof value === "number") return 32
  if (Array.isArray(value)) {
    let size = 2 + value.length
    for (const item of value) size += outlineSizeBound(item)
    return size
  }
  if (value != null && typeof value === "object") {
    let size = 2
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      size += outlineSizeBound(key) + 2 + outlineSizeBound(item)
    }
    return size
  }
  return 5
}

/**
 * The same window as `outlineTranscript`, read newest-first in limited batches.
 * `read(beforeSeq, limit)` must be `listMessages`: `beforeSeq === undefined` is the newest page.
 * Rows that cannot fit are not outlined, except the single boundary row that crosses the byte cap.
 * A live turn that alone exceeds the cap is returned whole (with `liveOutline`, its finished tools outlined). The
 * 5000-row cap is applied before that exemption.
 */
export function readOutlineMessages(
  read: (beforeSeq: number | undefined, limit: number) => MessageRow[],
  lastPromptSeq: number | null,
  options: { maxMessages?: number; maxBytes?: number; beforeSeq?: number } & LiveOutlineOptions = {},
): OutlineMessage[] {
  const maxMessages = options.maxMessages ?? OUTLINE_MAX_MESSAGES
  const maxBytes = options.maxBytes ?? OUTLINE_MAX_BYTES
  const kept: OutlineMessage[] = []
  let bytes = 2
  let exact = false
  let examined = 0
  let before = options.beforeSeq
  while (examined < maxMessages) {
    const limit = Math.min(OUTLINE_BATCH, maxMessages - examined)
    const batch = read(before, limit)
    if (batch.length === 0) break
    for (let index = batch.length - 1; index >= 0; index -= 1) {
      const row = batch[index]
      if (!row || examined >= maxMessages) break
      const mandatory = kept.length === 0 || (lastPromptSeq !== null && row.seq >= lastPromptSeq)
      if (!mandatory && exact && bytes > maxBytes) return kept.reverse()
      const outlined = messageOutline(row, lastPromptSeq, {
        liveOutline: options.liveOutline,
        newestSeq: options.newestSeq,
        newestToolSeq: options.newestToolSeq,
        sessionIdle: options.sessionIdle,
      })
      const separator = kept.length === 0 ? 0 : 1
      let next = bytes + separator + (exact ? wireRowBytes(outlined) : outlineSizeBound(outlined))
      if (!mandatory && !exact && next > maxBytes) {
        exact = true
        bytes = 2 + Math.max(0, kept.length - 1)
        for (const message of kept) bytes += wireRowBytes(message)
        next = bytes + separator + wireRowBytes(outlined)
      }
      examined += 1
      if (!mandatory && next > maxBytes) return kept.reverse()
      kept.push(outlined)
      bytes = next
    }
    const oldest = batch[0]
    if (!oldest || batch.length < limit) break
    before = oldest.seq
  }
  return kept.reverse()
}

type CardClass = "card" | "process" | "image" | "unknown" | "divider" | "skip"

type OutlinedCardFields = {
  text?: string
  agentSwitch?: unknown
  staleResume?: unknown
  replyCard?: unknown
  replyQuestion?: unknown
  question?: unknown
  permission?: unknown
  plan?: unknown
  compaction?: unknown
  image?: unknown
  limitRecovery?: unknown
  error?: unknown
  copy?: unknown
}

function hasVisibleCardPayload(record: OutlinedCardFields): boolean {
  return (
    record.replyCard !== undefined ||
    record.replyQuestion !== undefined ||
    record.question !== undefined ||
    record.permission !== undefined ||
    record.plan !== undefined ||
    record.compaction !== undefined ||
    record.image !== undefined ||
    record.limitRecovery !== undefined ||
    record.error !== undefined ||
    record.copy !== undefined
  )
}

function classifyCardRow(
  row: { kind: string; role: string; text?: string; payload?: string | null },
  outlined?: OutlinedCardFields,
): CardClass {
  if (row.kind === "handoff") return "divider"
  if (row.kind === "text" && row.role !== "user") {
    if (outlined) {
      if (outlined.agentSwitch !== undefined || outlined.staleResume !== undefined) return "divider"
    } else if (row.payload) {
      const decoded = decodePayload(row.payload)
      if (decoded.ok && isObject(decoded.value) && decoded.value.notice === true && decoded.value.agentSwitch !== undefined) {
        return "divider"
      }
    }
    const text = outlined?.text ?? row.text
    if (text !== undefined && text.trim().length === 0) {
      if (outlined) {
        if (!hasVisibleCardPayload(outlined)) return "skip"
      } else if (row.payload) {
        const decoded = decodePayload(row.payload)
        if (decoded.ok && (!isObject(decoded.value) || !hasVisibleCardPayload(decoded.value))) return "skip"
      } else {
        return "skip"
      }
    }
    return "card"
  }
  if (row.kind === "text" || row.kind === "permission" || row.kind === "question" || row.kind === "error" || row.kind === "compaction") {
    return "card"
  }
  if (row.kind === "tool" || row.kind === "reasoning" || row.kind === "plan") return "process"
  if (row.kind === "image") return "image"
  if (!knownKinds.has(row.kind)) return "unknown"
  return "card"
}

export class CardRunTracker {
  private prevClass: CardClass | null = null
  private prevTurnKey = ""
  cards = 0

  private deltaFor(
    cls: CardClass,
    row: { turn_id?: string | null; turnId?: string; inTurn?: string },
  ): number {
    if (cls === "divider" || cls === "skip") return 0
    if (cls === "card") return 1
    const turnKey = (typeof row.turn_id === "string" && row.turn_id) || (typeof row.inTurn === "string" && row.inTurn) || (typeof row.turnId === "string" && row.turnId) || "__default__"
    if (cls === "unknown") return this.prevClass === "unknown" ? 0 : 1
    return this.prevClass === cls && this.prevTurnKey === turnKey ? 0 : 1
  }

  peekDelta(
    row: { kind: string; role: string; text?: string; turn_id?: string | null; turnId?: string; inTurn?: string; payload?: string | null },
    outlined?: OutlinedCardFields,
  ): number {
    return this.deltaFor(classifyCardRow(row, outlined), row)
  }

  push(
    row: { kind: string; role: string; text?: string; turn_id?: string | null; turnId?: string; inTurn?: string; payload?: string | null },
    outlined?: OutlinedCardFields,
  ) {
    const cls = classifyCardRow(row, outlined)
    if (cls === "skip") return
    this.cards += this.deltaFor(cls, row)
    const turnKey = (typeof row.turn_id === "string" && row.turn_id) || (typeof row.inTurn === "string" && row.inTurn) || (typeof row.turnId === "string" && row.turnId) || "__default__"
    if (cls === "divider") {
      this.prevClass = "divider"
      this.prevTurnKey = ""
    } else {
      this.prevClass = cls
      this.prevTurnKey = cls === "process" || cls === "image" ? turnKey : ""
    }
  }
}

export function countVisibleCards(
  messages: Array<{ kind: string; role: string; text?: string; turnId?: string; inTurn?: string } & OutlinedCardFields>,
): number {
  const tracker = new CardRunTracker()
  for (const item of messages) tracker.push(item, item)
  return tracker.cards
}

export type CardAwareOutlineOptions = {
  minCards: number
  minRows?: number
  maxRows?: number
  maxBytes?: number
  beforeSeq?: number
} & LiveOutlineOptions

/**
 * Backward card-aware outline scanner (`v229`). Ensures folded process runs (e.g. 80 consecutive tool calls = 1 card)
 * keep scanning past small row limits until at least `minCards` visible cards are collected or the `600`-row / `384 KB`
 * paint-first budget triggers.
 */
export function readOutlineMessagesCardAware(
  read: (beforeSeq: number | undefined, limit: number) => MessageRow[],
  lastPromptSeq: number | null,
  options: CardAwareOutlineOptions,
): { messages: OutlineMessage[]; rowsScanned: number; cardsLoaded: number; capHit: CardPageCapHit } {
  const minCards = Math.min(CARD_PAGE_MAX_CARDS, Math.max(1, Math.floor(options.minCards)))
  const maxRows = Math.min(Math.max(1, options.maxRows ?? CARD_PAGE_MAX_ROWS), OUTLINE_MAX_MESSAGES)
  const minRows = Math.min(Math.max(0, Math.floor(options.minRows ?? 0)), maxRows)
  const maxBytes = Math.min(Math.max(1, options.maxBytes ?? CARD_PAGE_MAX_BYTES), OUTLINE_MAX_BYTES)
  const kept: OutlineMessage[] = []
  const tracker = new CardRunTracker()
  let bytes = 2
  let exact = false
  let rowsScanned = 0
  let capHit: CardPageCapHit = "none"
  let before = options.beforeSeq

  while (rowsScanned < maxRows) {
    const batchLimit = Math.min(OUTLINE_BATCH, maxRows - rowsScanned)
    const batch = read(before, batchLimit)
    if (batch.length === 0) break
    for (let index = batch.length - 1; index >= 0; index -= 1) {
      const row = batch[index]
      if (!row) continue
      if (kept.length > 0 && rowsScanned >= maxRows) {
        capHit = "rows"
        return { messages: kept.reverse(), rowsScanned, cardsLoaded: tracker.cards, capHit }
      }
      const outlined = messageOutline(row, lastPromptSeq, {
        liveOutline: options.liveOutline,
        newestSeq: options.newestSeq,
        newestToolSeq: options.newestToolSeq,
        sessionIdle: options.sessionIdle,
      })
      const delta = tracker.peekDelta(row, outlined)
      if (kept.length > 0 && tracker.cards >= minCards && rowsScanned >= minRows && delta > 0) {
        return { messages: kept.reverse(), rowsScanned, cardsLoaded: tracker.cards, capHit: "none" }
      }
      const mandatory = kept.length === 0
      if (!mandatory && exact && bytes > maxBytes) {
        capHit = "bytes"
        return { messages: kept.reverse(), rowsScanned, cardsLoaded: tracker.cards, capHit }
      }
      const separator = kept.length === 0 ? 0 : 1
      let next = bytes + separator + (exact ? wireRowBytes(outlined) : outlineSizeBound(outlined))
      if (!mandatory && !exact && next > maxBytes) {
        exact = true
        bytes = 2 + Math.max(0, kept.length - 1)
        for (const message of kept) bytes += wireRowBytes(message)
        next = bytes + separator + wireRowBytes(outlined)
      }
      if (!mandatory && next > maxBytes) {
        capHit = "bytes"
        return { messages: kept.reverse(), rowsScanned, cardsLoaded: tracker.cards, capHit }
      }
      rowsScanned += 1
      tracker.push(row, outlined)
      kept.push(outlined)
      bytes = next
    }
    const oldest = batch[0]
    if (!oldest || batch.length < batchLimit) break
    before = oldest.seq
    if (rowsScanned >= maxRows) {
      capHit = "rows"
      break
    }
  }
  return { messages: kept.reverse(), rowsScanned, cardsLoaded: tracker.cards, capHit }
}

function isImageMention(value: unknown): value is { path: string; messageId?: string } {
  if (!isObject(value)) return false
  const mention = value as { path?: unknown; messageId?: unknown }
  return typeof mention.path === "string" && (mention.messageId === undefined || typeof mention.messageId === "string")
}

export function imageFrom(raw: unknown): ImagePayload | undefined {
  if (!isObject(raw)) return undefined
  const value = raw as Partial<ImagePayload>
  if (
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.bytes !== "number" ||
    typeof value.mediaType !== "string" ||
    typeof value.width !== "number" ||
    typeof value.height !== "number"
  ) {
    return undefined
  }
  return {
    id: value.id,
    name: value.name,
    bytes: value.bytes,
    mediaType: value.mediaType,
    width: value.width,
    height: value.height,
    ...(typeof value.fileName === "string" ? { fileName: value.fileName } : {}),
    ...(typeof value.sourcePath === "string" ? { sourcePath: value.sourcePath } : {}),
    ...(Array.isArray(value.mentions) && value.mentions.every(isImageMention) ? { mentions: value.mentions } : {}),
    ...(typeof value.preview === "string" && value.preview.length <= PREVIEW_BASE64_MAX ? { preview: value.preview } : {}),
  }
}

/** `PREVIEW_MAX_BYTES` (2 KB) as base64. */
const PREVIEW_BASE64_MAX = 2732

/** A user message's uploads (`message.send {attachments}`): id, name and size, never the path. */
export function attachmentsFrom(value: unknown): Array<{ id: string; name: string; bytes: number }> | undefined {
  if (!isObject(value)) return undefined
  return Array.isArray(value.attachments) && value.attachments.length ? value.attachments : undefined
}

export function scheduledPublic(row: ScheduledRow) {
  return {
    id: row.id,
    sessionId: row.session_id,
    text: row.text,
    fireAt: row.fire_at,
    status: row.status,
    createdAt: row.created_at,
    ...(row.failure ? { failure: row.failure } : {}),
  }
}

export function questionInteraction(mode: QuestionInteraction["mode"], questions: QuestionItem[]): QuestionInteraction {
  const nativeIds = questions.map((item) => item.nativeId)
  const used = new Set(nativeIds.filter((id): id is string => !!id))
  return {
    mode,
    items: questions.map(({ nativeId, options, ...item }, index) => {
      let id = nativeId
      if (!id || nativeIds.indexOf(id) !== index) {
        id = String(index + 1)
        while (used.has(id)) id = `_${id}`
        used.add(id)
      }
      return { ...item, id, options: options.map((option, i) => ({ ...option, id: String(i + 1) })) }
    }),
  }
}

export function replyQuestionPayload(id: string, item: QuestionItem, status: "pending" | "expired"): QuestionPayload {
  return {
    id,
    prompt: item.question,
    options: item.options.map((option) => option.label),
    status,
    interaction: questionInteraction("reply", [item]),
  }
}

export const TOOL_OUTPUT_LIMIT = 4 * 1024
export const TOOL_DIFF_LIMIT = 8 * 1024

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export function truncateUtf8(text: string, maxBytes: number): string {
  if (text.length * 3 <= maxBytes) return text
  const bytes = utf8Encoder.encode(text)
  if (bytes.byteLength <= maxBytes) return text
  const ellipsis = "…"
  const room = Math.max(0, maxBytes - utf8Encoder.encode(ellipsis).byteLength)
  // A multi-byte character cut in half decodes to U+FFFD; drop it.
  return utf8Decoder.decode(bytes.subarray(0, room)).replace(/\uFFFD$/, "") + ellipsis
}

// The byte budget is per diff, split evenly across the text fields it carries; a cut sets `truncated`.
export function truncateDiff(diff: ToolDiff, maxBytes = TOOL_DIFF_LIMIT): ToolDiff {
  const fields = (["patch", "oldText", "newText"] as const).filter((key) => typeof diff[key] === "string")
  const share = Math.floor(maxBytes / Math.max(1, fields.length))
  const out: ToolDiff = { path: diff.path }
  for (const key of fields) {
    const text = diff[key] as string
    out[key] = truncateUtf8(text, share)
    if (out[key] !== text) out.truncated = true
  }
  return out
}

const USAGE_SUM_KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "costUsd"] as const
const USAGE_LATEST_KEYS = ["contextUsed", "contextSize"] as const

// Counters add up across turns; context fields are a snapshot, so the latest wins.
export function accumulateUsage(total: TurnUsage, turn: TurnUsage): TurnUsage {
  const next: TurnUsage = { ...total }
  for (const key of USAGE_SUM_KEYS) {
    const value = turn[key]
    if (typeof value === "number" && Number.isFinite(value)) next[key] = (next[key] ?? 0) + value
  }
  for (const key of USAGE_LATEST_KEYS) {
    const value = turn[key]
    if (typeof value === "number" && Number.isFinite(value)) next[key] = value
  }
  return next
}

export function parseUsage(raw: string | null): TurnUsage {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    const usage: TurnUsage = {}
    for (const key of [...USAGE_SUM_KEYS, ...USAGE_LATEST_KEYS, "contextObservedAt"] as const) {
      const field = value[key]
      if (typeof field === "number" && Number.isFinite(field)) usage[key] = field
    }
    return usage
  } catch {
    return {}
  }
}

export function parseReasoning(raw: string | null): ReasoningPayload | undefined {
  return parsedOrUndefined(raw, reasoningFrom)
}

function reasoningFrom(raw: unknown): ReasoningPayload | undefined {
  if (!isObject(raw)) return undefined
  const value = raw as ReasoningPayload
  if (typeof value.startedAt !== "number") return undefined
  return value
}

export function parsePlan(raw: string | null): PlanPayload | undefined {
  return parsedOrUndefined(raw, planFrom)
}

function planFrom(raw: unknown): PlanPayload | undefined {
  if (!isObject(raw)) return undefined
  const value = raw as PlanPayload
  if (!Array.isArray(value.entries)) return undefined
  return value
}

export function parsePermission(raw: string | null): PermissionPayload | undefined {
  return parsedOrUndefined(raw, permissionFrom)
}

function permissionFrom(raw: unknown): PermissionPayload | undefined {
  if (!isObject(raw)) return undefined
  const value = raw as PermissionPayload
  if (!value.id || !value.tool || !value.status) return undefined
  if (value.risk !== undefined && value.risk !== "normal" && value.risk !== "modifies" && value.risk !== "irreversible") {
    const { risk: _dropped, ...rest } = value
    return rest
  }
  return value
}

export function parseQuestion(raw: string | null): QuestionPayload | undefined {
  return parsedOrUndefined(raw, questionFrom)
}

export function questionFrom(raw: unknown): QuestionPayload | undefined {
  if (!isObject(raw)) return undefined
  const value = raw as QuestionPayload
  if (!value.id || typeof value.prompt !== "string" || !value.status) return undefined
  return value
}

export function parseTool(raw: string | null): ToolPayload | undefined {
  return parsedOrUndefined(raw, toolFrom)
}

function toolFrom(raw: unknown): ToolPayload | undefined {
  if (!isObject(raw)) return undefined
  const value = raw as ToolPayload
  if (!value.id || !value.tool) return undefined
  return value
}
