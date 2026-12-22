import type { QuestionAnswerSpec, QuestionItem } from "../adapter/types"
import type { PermissionRisk } from "../permission-risk"
import type { PhoneCopy } from "../phone-copy"
import { clipWithEllipsis, countCodePoints, type PendingKind, type PermissionPayload, type QuestionPayload, type SessionRow } from "../store"
import {
  type ReplyCard,
  type ReplyCardActor,
  type ReplyCardItem,
  type ReplyCardKind,
  type ReplyCardOrigin,
  type ReplyCardStatus,
  replyCardInteraction,
} from "./reply-card"

export type WatchState = "needsYou" | "running" | "done"
/** `startedAt` (ms): running rows only, when the current turn started (the session's `active_at`). */
export type WatchHomeItem = {
  sessionId: string
  title: string
  machine: string
  state: WatchState
  needs?: "permission" | "question"
  hasChoices?: true
  updatedAt: number
  startedAt?: number
  /** Running, but with no new output for a while (the turn's `activity`). */
  stalled?: true
}
export type WatchImageRef = { id: string; width: number; height: number }
export type WatchLastReply = { text: string; truncated: boolean; codeBlocks: number; images: WatchImageRef[] }
export type WatchFileChanges = { files: string[]; added: number; removed: number }
/** `truncated`: some text was cut to `WATCH_TEXT_MAX`; the whole of it is on the phone. */
export type WatchPermission = Omit<PermissionPayload, "diffs"> & { risk: PermissionRisk; fileChanges?: WatchFileChanges; truncated?: true }
export type WatchQuestion = QuestionPayload & { truncated?: true; phoneOnly?: true }
export type WatchReplyCard = {
  id: string
  origin: ReplyCardOrigin
  kind: ReplyCardKind
  status: ReplyCardStatus
  items: ReplyCardItem[]
  selectedOptionIds?: Record<string, string[]>
  answerTexts?: Record<string, string>
  answeredBy?: ReplyCardActor
  truncated?: true
}
export type WatchSessionView = {
  state: WatchState
  lastReply?: WatchLastReply
  permission?: WatchPermission
  question?: WatchQuestion
  replyCard?: WatchReplyCard
}

export type WatchHomeRow = {
  id: string
  title: string
  status: SessionRow["status"]
  archived: boolean
  pending: PendingKind | null
  pendingProtocolQuestion?: boolean
  hasInferredChoices?: boolean
  updatedAt: number
  activeAt: number
}

export type WatchSessionInput = {
  status: SessionRow["status"]
  pending: PendingKind | null
  latestReply?: { text: string; images: WatchImageRef[] }
  pendingPermission?: { payload: PermissionPayload; risk: PermissionRisk }
  pendingQuestion?: QuestionPayload
  pendingReplyCard?: ReplyCard
  receiptId?: string
  receipt?:
    | { kind: "permission"; card: PermissionPayload }
    | { kind: "question"; card?: QuestionPayload }
    | { kind: "reply"; card?: QuestionPayload; replyCard?: ReplyCard }
}

export const HOME_MAX = 20
export const DONE_RECENT_MAX = 3
export const DONE_WINDOW_MS = 24 * 60 * 60 * 1000
export const REPLY_MAX_CHARS = 4000
export const IMAGES_MAX = 10
/** Longest title, detail, question or option text a watch is sent, so a long command still fits a relay frame. */
export const WATCH_TEXT_MAX = 2_000
/** A folded fenced code block: its own line, U+FFFC then the block's line count in ASCII digits (e.g. "￼12"). */
export const CODE_MARKER = "￼"

// APNs allows 4 KB per payload; base64 and the gateway's fixed fields must fit next to the sealed JSON.
export const PUSH_MAX_PLAINTEXT_BYTES = 1800
export const PUSH_MAX_TITLE_CHARS = 200
export const PUSH_BODY_MAX_CHARS = 2000
export const PUSH_MAX_QUESTION_HEADERS = 8

export type PushOutcome = "done" | "failed" | "interrupted"
export type PushChanges = { added: number; removed: number; files: number }
/** r48's structured failure, plus the r66 guard's silent agent. Times are ms since the epoch. */
export type PushReason =
  | { code: "usage_limit"; resetsAt?: number }
  | { code: "auth_required"; command?: string }
  | { code: "agent_exited"; exitCode?: number; detail?: string }
  | { code: "agent_silent" }

/** How a question notice lays out on the lock screen; `options` only when they become buttons. */
export type PushQuestion = {
  count: number
  question: string
  headers: string[]
  multiSelect: boolean
  optionCount: number
  options?: { label: string; description?: string }[]
  allowsOther: boolean
}

/**
 * What the phone's notification service extension shows; see the push notes. `done`: a turn ended
 * (body = the reply's first sentence, or the error), answerable with a reply from the notification. `doneBatch`
 * (v67 A4): several sessions on this computer finished within one window and replace each other's notice.
 * Every field after `body` is optional so an older extension still shows title and body.
 */
export type PushPayload = {
  v: 1
  kind: "permission" | "question" | "done" | "doneBatch" | "resumed" | "deviceAdded" | "accountSecurity" | "daemonUpdate"
  sessionId: string
  title: string
  body: string
  permissionId?: string
  questionId?: string
  // The notification title is "session title · agent"; the machine goes in the subtitle with 2+ computers paired.
  machine?: string
  agent?: string
  q?: PushQuestion
  // permission: the tool and what it runs (「等你批准 运行 Bash：…」).
  tool?: string
  command?: string
  risk?: PermissionRisk
  // done
  outcome?: PushOutcome
  /** The turn's first prompt, at most FIRST_PROMPT_CHARS: the title when the session has none. */
  firstPrompt?: string
  changes?: PushChanges
  reason?: PushReason
  /** A failed turn's `body` as phone copy (phone-copy.ts), worded in the phone's language by the extension. */
  copy?: PhoneCopy
  // resumed (r73 A): rudderd continued a turn on its own; `limit` after a usage limit reset.
  resume?: "limit"
  // doneBatch
  sessions?: { sessionId: string; title: string }[]
  count?: number
  added?: number
  removed?: number
  files?: number
  /**
   * When rudderd first sealed this notice (ms since the epoch). A gateway retry resends the identical ciphertext, so the
   * stamp stays; the phone can refuse a replayed ciphertext by it. Older apps ignore it.
   */
  sentAt?: number
  /** Logical event id (`perm:<id>`, `ask:<id>`, `t:<turnId>`, `d:<sid>:<at>`) for semantic replay dedup across fallback vs Live Activity. */
  eventId?: string
  /** daemonUpdate: the version this computer could move to and how urgent it is. */
  update?: { target: string; level: "important" | "critical" }
  // deviceAdded: the account device that just signed in, for the app's 「移出这台设备」 (remove it) action.
  memberId?: string
  /** deviceAdded for a device with no account member (an Apple Watch): its rudderd device id. */
  deviceId?: string
  deviceName?: string
  platform?: string | null
  /** deviceAdded for an invited watch: the name of the paired phone that invited it. Older apps ignore it. */
  inviterName?: string
  recoveryId?: string
  unlockAt?: number
}

export function watchState(status: SessionRow["status"], pending: PendingKind | null): WatchState {
  if (pending) return "needsYou"
  return status === "idle" ? "done" : "running"
}

/** Projects home summary rows for the Watch compact surface: needsYou, running, then recent done with inferred choices hint. */
export function projectWatchHome(rows: WatchHomeRow[], machine: string, now: number): WatchHomeItem[] {
  const live = rows.filter((row) => !row.archived)
  const effectivePending = (row: WatchHomeRow): PendingKind | null => row.pending ?? (row.pendingProtocolQuestion ? "question" : null)
  const byActive = (a: WatchHomeRow, b: WatchHomeRow) => b.activeAt - a.activeAt
  const of = (state: WatchState) => live.filter((row) => watchState(row.status, effectivePending(row)) === state).sort(byActive)
  const done = of("done").filter((row) => now - row.activeAt <= DONE_WINDOW_MS).slice(0, DONE_RECENT_MAX)
  return [...of("needsYou"), ...of("running"), ...done].slice(0, HOME_MAX).map((row) => {
    const pending = effectivePending(row)
    const state = watchState(row.status, pending)
    return {
      sessionId: row.id,
      title: row.title,
      machine,
      state,
      ...(state === "needsYou" && pending ? { needs: pending } : {}),
      ...(state === "done" && row.hasInferredChoices ? { hasChoices: true as const } : {}),
      updatedAt: row.updatedAt,
      ...(state === "running" ? { startedAt: row.activeAt } : {}),
    }
  })
}

/** Fenced code blocks become `CODE_MARKER` + line count; a reply over `REPLY_MAX_CHARS` keeps its tail. */
export function foldReply(text: string): { text: string; truncated: boolean; codeBlocks: number } {
  if (!text.includes("```")) return replyTail(text.trim(), 0)
  const out: string[] = []
  let codeBlocks = 0
  let fenceLines: number | null = null
  let plainStart = 0
  let start = 0
  while (start <= text.length) {
    const newline = text.indexOf("\n", start)
    const end = newline < 0 ? text.length : newline
    const isFence = text.slice(start, end).trimStart().startsWith("```")
    if (isFence && fenceLines === null) {
      out.push(text.slice(plainStart, start))
      fenceLines = 0
    } else if (isFence) {
      out.push(`${CODE_MARKER}${fenceLines}`)
      if (newline >= 0) out.push("\n")
      plainStart = end + 1
      codeBlocks++
      fenceLines = null
    } else if (fenceLines !== null) {
      fenceLines++
    }
    start = end + 1
  }
  if (fenceLines === null) out.push(text.slice(plainStart))
  else {
    out.push(`${CODE_MARKER}${fenceLines}`)
    codeBlocks++
  }
  return replyTail(out.join("").trim(), codeBlocks)
}

function replyTail(folded: string, codeBlocks: number) {
  if (folded.length <= REPLY_MAX_CHARS) return { text: folded, truncated: false, codeBlocks }
  folded = folded.slice(-REPLY_MAX_CHARS)
  const newline = folded.indexOf("\n")
  if (newline >= 0) folded = folded.slice(newline + 1)
  return { text: folded, truncated: true, codeBlocks }
}

function countPatch(patch: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1
  }
  return { added, removed }
}

/** Lines only in old count as removed, lines only in new as added (multiset difference). */
function countTexts(oldText: string, newText: string): { added: number; removed: number } {
  const lines = (text: string) => (text === "" ? [] : text.split("\n"))
  const pool = new Map<string, number>()
  for (const line of lines(oldText)) pool.set(line, (pool.get(line) ?? 0) + 1)
  let added = 0
  for (const line of lines(newText)) {
    const left = pool.get(line) ?? 0
    if (left > 0) pool.set(line, left - 1)
    else added += 1
  }
  let removed = 0
  for (const left of pool.values()) removed += left
  return { added, removed }
}

/** Cuts text to `WATCH_TEXT_MAX` (ending in "…", never inside a surrogate pair). */
export function clipWatchText(value: string): { text: string; cut: boolean } {
  if (value.length <= WATCH_TEXT_MAX) return { text: value, cut: false }
  let end = WATCH_TEXT_MAX - 1
  const last = value.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return { text: `${value.slice(0, end)}…`, cut: true }
}

/** Cuts text to `WATCH_TEXT_MAX` (ending in "…", never inside a surrogate pair) and notes the cut. */
class TextCutter {
  cut = false

  text(value: string): string {
    const clipped = clipWatchText(value)
    if (clipped.cut) this.cut = true
    return clipped.text
  }
}

/** Projects a Full permission card to Watch: removes `*_always` options, reduces `diffs` to `fileChanges`, and clips text. */
export function projectWatchPermission(payload: PermissionPayload, risk: PermissionRisk): WatchPermission {
  const { diffs, options, ...rest } = payload
  const cutter = new TextCutter()
  const view: WatchPermission = { ...rest, title: cutter.text(rest.title), detail: cutter.text(rest.detail), risk }
  if (options) {
    view.options = options
      .filter((option) => option.kind === "allow_once" || option.kind === "reject_once")
      .map((option) => ({ ...option, label: cutter.text(option.label) }))
  }
  if (diffs?.length) {
    const files = new Set<string>()
    let added = 0
    let removed = 0
    for (const diff of diffs) {
      files.add(diff.path)
      const counted = diff.patch !== undefined ? countPatch(diff.patch) : countTexts(diff.oldText ?? "", diff.newText ?? "")
      added += counted.added
      removed += counted.removed
    }
    view.fileChanges = { files: [...files], added, removed }
  }
  if (cutter.cut) view.truncated = true
  return view
}

/** Whether a Watch may display and submit `spec` inline; forms with intro, omit/default actions, or text inputs stay on the phone. */
export function isWatchInteractiveForm(spec: QuestionAnswerSpec): boolean {
  if (spec.kind === "questions") return true
  return spec.kind === "form" && !spec.intro && spec.items.every((item) => item.input === "choice" && !item.canOmit && !item.hasDefault)
}

/** The pending question with every text cut to `WATCH_TEXT_MAX`; ids stay, so `question.respond` still answers it. */
export function projectWatchQuestion(payload: QuestionPayload): WatchQuestion {
  const cutter = new TextCutter()
  const item = <T extends { question: string; header?: string; options: Array<{ label: string; description?: string }> }>(entry: T): T => ({
    ...entry,
    question: cutter.text(entry.question),
    ...(entry.header !== undefined ? { header: cutter.text(entry.header) } : {}),
    options: entry.options.map((option) => ({
      ...option,
      label: cutter.text(option.label),
      ...(option.description !== undefined ? { description: cutter.text(option.description) } : {}),
    })),
  })
  const view: WatchQuestion = {
    ...payload,
    prompt: cutter.text(payload.prompt),
    options: payload.options.map((option) => cutter.text(option)),
    ...(payload.questions ? { questions: payload.questions.map(item) } : {}),
    ...(payload.interaction ? { interaction: { ...payload.interaction, items: payload.interaction.items.map(item) } } : {}),
    ...(payload.answerSpec
      ? {
          answerSpec: {
            ...payload.answerSpec,
            ...(payload.answerSpec.intro !== undefined ? { intro: cutter.text(payload.answerSpec.intro) } : {}),
            items: payload.answerSpec.items.map(item),
          },
        }
      : {}),
  }
  if (payload.answerSpec && !isWatchInteractiveForm(payload.answerSpec)) view.phoneOnly = true
  if (cutter.cut) view.truncated = true
  return view
}

/** Cuts prompt, option labels/details, and manual answer texts for the watch while keeping all IDs and `sendText`. */
export function projectWatchReplyCard(card: ReplyCard): WatchReplyCard {
  const cutter = new TextCutter()
  const items: ReplyCardItem[] = card.items.map((item) => ({
    ...item,
    ...(item.question !== undefined ? { question: cutter.text(item.question) } : {}),
    ...(item.header !== undefined ? { header: cutter.text(item.header) } : {}),
    options: item.options.map((option) => ({
      ...option,
      label: cutter.text(option.label),
      ...(option.detail !== undefined ? { detail: cutter.text(option.detail) } : {}),
    })),
  }))
  const answerTexts = card.answerTexts
    ? Object.fromEntries(Object.entries(card.answerTexts).map(([k, v]) => [k, cutter.text(v)]))
    : undefined
  return {
    id: card.id,
    origin: card.origin,
    kind: card.kind,
    status: card.status,
    items,
    ...(card.selectedOptionIds ? { selectedOptionIds: card.selectedOptionIds } : {}),
    ...(answerTexts ? { answerTexts } : {}),
    ...(card.answeredBy ? { answeredBy: card.answeredBy } : {}),
    ...(cutter.cut ? { truncated: true as const } : {}),
  }
}

/** Projects a pending or settled `protocol` reply card onto `WatchQuestion` for the watch question sheet. */
export function projectProtocolReplyCardQuestion(card: ReplyCard): WatchQuestion {
  const first = card.items[0]
  return projectWatchQuestion({
    id: card.id,
    status: card.status,
    prompt: first?.question ?? "",
    options: first?.options.map((option) => option.label) ?? [],
    ...(card.status === "pending" ? { interaction: replyCardInteraction(card) } : {}),
    ...(card.answeredBy ? { answeredBy: card.answeredBy } : {}),
  })
}

/** Projects a single session's latest reply, pending cards, and optional receipt confirmation onto the Watch compact view. */
export function projectWatchSession(input: WatchSessionInput): WatchSessionView {
  const view: WatchSessionView = { state: watchState(input.status, input.pending) }
  if (input.latestReply) {
    view.lastReply = { ...foldReply(input.latestReply.text), images: input.latestReply.images.slice(0, IMAGES_MAX) }
  }
  if (input.pendingPermission) {
    view.permission = projectWatchPermission(input.pendingPermission.payload, input.pendingPermission.risk)
  }
  if (input.pendingQuestion) {
    view.question = projectWatchQuestion(input.pendingQuestion)
  }
  if (!view.permission && !view.question && input.pendingReplyCard) {
    view.replyCard = projectWatchReplyCard(input.pendingReplyCard)
    if (input.pendingReplyCard.origin === "protocol" && input.pendingReplyCard.kind === "question") {
      view.state = "needsYou"
      view.question = projectProtocolReplyCardQuestion(input.pendingReplyCard)
    }
  }
  if (input.receiptId && input.receipt) {
    const receiptId = input.receiptId
    if (input.receipt.kind === "permission") {
      const card = input.receipt.card
      if (card.id === receiptId && (card.status === "allowed" || card.status === "denied")) {
        view.permission = projectWatchPermission(
          { id: card.id, status: card.status, tool: card.tool, title: card.title, detail: "", answeredBy: card.answeredBy },
          card.risk ?? "irreversible",
        )
      }
    } else {
      const card = input.receipt.card
      if (card?.id === receiptId && card.status !== "pending") {
        view.question = projectWatchQuestion({
          id: card.id,
          status: card.status,
          prompt: card.prompt,
          options: [],
          cancelReason: card.cancelReason,
          answeredBy: card.answeredBy,
        })
      }
      if (input.receipt.kind === "reply") {
        const replyCard = input.receipt.replyCard
        if (replyCard?.id === receiptId && replyCard.status !== "pending") {
          view.replyCard = projectWatchReplyCard(replyCard)
          if (!view.question && replyCard.origin === "protocol") {
            view.question = projectProtocolReplyCardQuestion(replyCard)
          }
        }
      }
    }
  }
  return view
}

export function clipPushText(text: string, maxChars: number): string {
  return clipWithEllipsis(text, maxChars)
}

function withDescription(
  option: { label: string; description?: string },
  change: (text: string) => string | undefined,
): { label: string; description?: string } {
  const description = option.description === undefined ? undefined : change(option.description)
  return description === undefined ? { label: option.label } : { label: option.label, description }
}

export function capPushQuestion(q: PushQuestion): PushQuestion {
  return {
    ...q,
    question: clipPushText(q.question, 200),
    headers: q.headers.slice(0, PUSH_MAX_QUESTION_HEADERS).map((header) => clipPushText(header, 24)),
    ...(q.options
      ? { options: q.options.map((option) => withDescription({ ...option, label: clipPushText(option.label, 40) }, (text) => clipPushText(text, 44))) }
      : {}),
  }
}

export const PUSH_QUESTION_BACKOFF_STEPS: readonly ((q: PushQuestion) => PushQuestion)[] = [
  (q) => ({ ...q, options: q.options?.map((option) => withDescription(option, (text) => clipPushText(text, 24))) }),
  (q) => ({ ...q, options: q.options?.map((option) => withDescription(option, () => undefined)) }),
  (q) => ({ ...q, question: clipPushText(q.question, 120) }),
  (q) => ({ ...q, headers: q.headers.map((header) => clipPushText(header, 12)) }),
]

/** Projects protocol question items onto the lock-screen notification question layout, capping fields when requested. */
export function projectPushQuestion(questionsInput: readonly QuestionItem[] | QuestionItem, options?: { cap?: boolean }): PushQuestion {
  const questions: readonly QuestionItem[] = Array.isArray(questionsInput) ? questionsInput : [questionsInput]
  const first = questions[0]
  const multiSelect = questions.some((item) => item.multiSelect)
  const optionCount = first?.options.length ?? 0
  const buttons = questions.length === 1 && !multiSelect && optionCount <= 3
  const q: PushQuestion = {
    count: questions.length,
    question: first?.question ?? "",
    headers: questions.map((item) => item.header ?? ""),
    multiSelect,
    optionCount,
    ...(buttons && first ? { options: first.options.map((option) => ({ ...option })) } : {}),
    allowsOther: first?.allowsOther !== false,
  }
  return options?.cap ? capPushQuestion(q) : q
}

// Long tool titles or questions are cut, never dropped: the notification still says what is waiting.
// A question notice gives up, in order: the old-style body, option descriptions, the question, the headers,
// and for dense CJK payloads falls back through title/metadata clipping and question/option trimming.
export function fitPushPayload(payload: PushPayload): Buffer {
  let current: PushPayload = {
    ...payload,
    title: clipPushText(payload.title, PUSH_MAX_TITLE_CHARS),
    body: clipPushText(payload.body, PUSH_BODY_MAX_CHARS),
  }
  if (current.q) current.q = capPushQuestion(current.q)
  if (current.command !== undefined) current.command = clipPushText(current.command, PUSH_MAX_TITLE_CHARS)
  if (current.sessions) current.sessions = current.sessions.map((entry) => ({ ...entry, title: clipPushText(entry.title, PUSH_MAX_TITLE_CHARS) }))
  let cachedJson = JSON.stringify(current)
  let cachedBytes = Buffer.byteLength(cachedJson, "utf8")
  if (cachedBytes <= PUSH_MAX_PLAINTEXT_BYTES) return Buffer.from(cachedJson, "utf8")
  const setCurrent = (next: PushPayload) => {
    if (next === current) return
    current = next
    cachedJson = JSON.stringify(current)
    cachedBytes = Buffer.byteLength(cachedJson, "utf8")
  }
  const step = (apply: () => PushPayload) => {
    if (cachedBytes > PUSH_MAX_PLAINTEXT_BYTES) setCurrent(apply())
  }
  // The copy repeats the body in parts; past the limit the body alone says it.
  if (cachedBytes > PUSH_MAX_PLAINTEXT_BYTES && current.copy !== undefined) {
    const { copy: _dropped, ...rest } = current
    setCurrent(rest)
  }
  while (cachedBytes > PUSH_MAX_PLAINTEXT_BYTES) {
    const count = countCodePoints(current.body)
    if (count <= 1) break
    setCurrent({ ...current, body: clipPushText(current.body, Math.floor(count * 0.8)) })
  }
  step(() => {
    if (current.firstPrompt === undefined) return current
    const { firstPrompt: _dropped, ...rest } = current
    return rest
  })
  step(() => {
    if (current.reason?.code !== "agent_exited" || current.reason.detail === undefined) return current
    const { detail: _dropped, ...reason } = current.reason
    return { ...current, reason }
  })
  if (current.q) {
    let q = current.q
    for (const qStep of PUSH_QUESTION_BACKOFF_STEPS) {
      if (cachedBytes <= PUSH_MAX_PLAINTEXT_BYTES) break
      q = qStep(q)
      setCurrent({ ...current, q })
    }
  }
  // A doneBatch lists up to five session titles: long ones are cut further rather than the whole notice lost.
  for (let chars = 60; current.sessions && cachedBytes > PUSH_MAX_PLAINTEXT_BYTES && chars >= 8; chars = Math.floor(chars / 2)) {
    setCurrent({ ...current, sessions: current.sessions.map((entry) => ({ ...entry, title: clipPushText(entry.title, chars) })) })
  }
  if (current.command !== undefined && cachedBytes > PUSH_MAX_PLAINTEXT_BYTES) setCurrent({ ...current, command: clipPushText(current.command, 60) })

  for (const limit of [40, 16]) {
    step(() => ({ ...current, title: clipPushText(current.title, limit) }))
  }
  for (const [field, limit] of [
    ["tool", 40],
    ["machine", 40],
    ["agent", 24],
    ["deviceName", 40],
    ["inviterName", 40],
    ["command", 24],
  ] as const) {
    step(() => {
      const value = current[field]
      return value === undefined ? current : { ...current, [field]: clipPushText(value, limit) }
    })
  }
  if (current.q) {
    step(() => ({ ...current, q: { ...current.q!, question: clipPushText(current.q!.question, 60) } }))
    step(() => {
      if (!current.q?.options) return current
      return { ...current, q: { ...current.q, options: current.q.options.map((option) => ({ ...option, label: clipPushText(option.label, 16) })) } }
    })
    step(() => {
      if (!current.q?.options) return current
      const { options: _dropped, ...qRest } = current.q
      return { ...current, q: qRest }
    })
    step(() => ({ ...current, q: { ...current.q!, headers: current.q!.headers.map((header) => clipPushText(header, 6)) } }))
    step(() => ({ ...current, q: { ...current.q!, headers: [] } }))
    step(() => ({ ...current, q: { ...current.q!, question: clipPushText(current.q!.question, 16) } }))
  }
  step(() => (current.body ? { ...current, body: "" } : current))
  for (const [field, limit] of [
    ["tool", 16],
    ["machine", 16],
    ["agent", 12],
    ["deviceName", 16],
    ["inviterName", 16],
    ["command", 12],
    ["title", 8],
  ] as const) {
    step(() => {
      const value = current[field]
      return value === undefined ? current : { ...current, [field]: clipPushText(value, limit) }
    })
  }
  while (current.sessions && current.sessions.length > 0 && cachedBytes > PUSH_MAX_PLAINTEXT_BYTES) {
    setCurrent({ ...current, sessions: current.sessions.slice(0, current.sessions.length - 1) })
  }
  const encoded = Buffer.from(cachedJson, "utf8")
  if (encoded.byteLength > PUSH_MAX_PLAINTEXT_BYTES) throw new Error(`push payload is ${encoded.byteLength} bytes even without a body`)
  return encoded
}
