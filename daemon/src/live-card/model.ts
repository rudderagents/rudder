import type { PlanEntry, ToolKind, ToolStatus } from "../adapter/types"
import { type AppLocale, appLocale } from "../app-locale"
import type { PhoneCopy } from "../phone-copy"
import type { LiveField, PushChanges, PushReason } from "../push"
import { AUTO_TITLE_COMMAND, commandTitle } from "../session-title"
import { clipWithEllipsis, type LiveCardRow, type LiveStart } from "../store"

export type LiveFallbackPayload = {
  ciphertext: string
  collapseId?: string
}

export type LiveNoticeFallback = {
  prepare?: (deviceKey: string) => LiveFallbackPayload | null
  onDelivered?: (deviceKey: string) => void
  atomic?: boolean
}

export const INLINE_RETRY_DELAY_MS = 1000
export const KEEP_CHOICES = new Set([300, 900, 3600, 14400])
export const DEFAULT_KEEP_SECONDS = 900
/**
 * This long without a push and the card says the computer is not responding. Five minutes: plain frames go at APNs
 * priority 5, which the phone may hold back for power, so the window leaves room for a held heartbeat and for one priority-10 frame (`CARD_SURE_MS`).
 */
export const CARD_STALE_SECONDS = 300
/** While a session runs or waits, a quiet card is pushed this often, well inside the stale window. */
export const CARD_HEARTBEAT_MS = 60_000
/**
 * Priority-5 frames carry no delivery promise. A frame this long after the card's last priority-10 one goes at 10,
 * so a live computer reaches the phone before the stale date even when every priority-5 frame is held. At most one
 * such frame per card every three minutes, which keeps the ActivityKit budget for the alerts.
 */
export const CARD_SURE_MS = 180_000
/** A frame lost to the network or a gateway 5xx is tried again this soon, not at the next heartbeat. */
export const CARD_RETRY_MS = 15_000
/**
 * v103: the followed session's 做完 (or a failure that took the card) holds this long before the card moves on to a
 * running session.
 */
export const FOLLOW_HOLD_MS = 5 * 60_000
/** v103: with everything finished the island keeps 「做完」 this long; the lock screen keeps the card for `keep_seconds`. */
export const LINGER_MS = 5 * 60_000
/** v194: a turn the user stopped leaves at once; this long only so a message sent right after keeps the same card. */
export const STOPPED_MS = 10_000
/**
 * After a restart, how long a card the last process left is kept without anything to show: long enough for a turn the
 * restart cut short to be continued (`restartDelayMs`, 5 s) and pick the card up again.
 */
export const ADOPT_HOLD_MS = 30_000
export const ROTATE_AFTER_MS = (7 * 60 + 50) * 60 * 1000
export const ACTIVITY_TOKEN = /^[0-9a-fA-F]{32,400}$/
export const STEP_CHARS = 80
export const SUMMARY_CHARS = 120
export const RESULT_CHARS = 90
export const QUESTION_CHARS = 80
export const TITLE_CHARS = 60
export const PROJECT_CHARS = 40
export const PLAN_ITEM_CHARS = 60
export const PLAN_MAX = 999
export const OTHER_TITLES = 2
export const REGISTER_GRACE_MS = 60_000
/** r70 1.2a: a phone that is open starts its own card when it sends; rudderd starts one only after this long without. */
export const START_DELAY_MS = 5_000
/** After an approval or question cut a frame's post short, its state goes once more: the aborted post may still land later. */
export const REASSERT_MS = 3_000
export const ACCOUNT_ID = /^[\x21-\x7e]{1,128}$/
/** Unix seconds of 2001-01-01. Matches `SWIFT_REFERENCE_UNIX` in `live-activity.ts`. */
export const SWIFT_REF_UNIX = 978_307_200
/** Longest result copy (JSON) carried in content-state. Matches `RESULT_COPY_CHARS` in `live-activity.ts`. */
export const CARD_RESULT_COPY_CHARS = 600

export type TrackPhase = "running" | "waiting" | "done" | "failed" | "interrupted"
export type CardPhase = "running" | "waiting" | "done" | "failed" | "interrupted"

export type Track = {
  sessionId: string
  phase: TrackPhase
  prompt?: string
  /** The turn is a continuation (origin agent_continue): its prompt line is the notice, in each phone's language. */
  continuation?: boolean
  turnStartedAt: number
  lastEventAt: number
  endedAt?: number
  resultNoticeKey?: string
  stepKind?: string
  /** 11-19: 「agent」 while the step waits on a sub-agent; the phone words it 「等子 agent」, the description short. */
  stepTool?: "agent"
  stepPlain?: string
  stepStartedAt?: number
  stepToolId?: string
  stepToolStatus?: ToolStatus
  toolCount: number
  started: Set<string>
  completed: Set<string>
  backgroundOpen: number
  /** The turn has had no new output for a while (turn-activity.ts). The card says so without a minute count. */
  stalled?: boolean
  /**
   * `viewOnly` (v182 2304): an irreversible approval, or one of a tier this build does not know. The card waits on it
   * (「等你确认」) but carries nothing to decide it with: no requestId, tool or command, so no 批准 on any card.
   */
  approval?: { requestId: string; tool: string; summary: string; viewOnly?: boolean }
  question?: { requestId: string; title: string; count: number }
  /** When this stretch of waiting began (v79: the card gives way after `yieldAfter`). */
  waitingSince?: number
  /** When rudderd first saw the session: the order of the card's 「1/3」. */
  seenAt: number
  /** v103: the turn's task list, 「第 3/7 项」. */
  plan?: PlanProgress
  result?: string
  /** A failed turn's result as phone copy; sealed beside `result` so the card words it in the phone's language. */
  resultCopy?: PhoneCopy
  reason?: PushReason
  changes?: PushChanges
  /**
   * v115: the user stopped the turn. It stays a finished turn (`done`) for focus and stay, and goes out as
   * 「已中断」 (`interrupted`) without an alert, as it leaves the notifications quiet.
   */
  stopped?: boolean
}

/** What `pickFocus` needs of a session. */
export type FocusCandidate = {
  sessionId: string
  phase: TrackPhase
  alsoWaitingForReply?: boolean
  waitingOn?: "approval" | "question"
  waitingSince?: number
  lastEventAt: number
  endedAt?: number
  /** `Track.seenAt`: the order of the card's 「1/3」. */
  seenAt?: number
}

/**
 * v79: how long a waiting session keeps the card's main area once it was told. After that a running session takes it
 * and the waiting one stays counted in the bottom line (「N 个在等你」). An approval blocks the agent, so it holds longer.
 */
export const YIELD_QUESTION_MS = 5 * 60_000
export const YIELD_APPROVAL_MS = 15 * 60_000

function yielded(candidate: FocusCandidate, now: number): boolean {
  if (candidate.phase !== "waiting" || candidate.waitingSince === undefined) return false
  return now - candidate.waitingSince >= (candidate.waitingOn === "approval" ? YIELD_APPROVAL_MS : YIELD_QUESTION_MS)
}

export type Focus = { sessionId: string; since: number }

function rank(candidate: FocusCandidate, now: number, holdMs: number): number {
  // Past its hold it ranks under running, over done: alone it keeps the card, beside running work it gives way.
  if (yielded(candidate, now)) return 0.5
  if (candidate.phase === "waiting") return candidate.waitingOn === "question" ? 3 : 4
  // v103: a failure takes the card for its hold, then it is a finished turn like any other.
  if (candidate.phase === "failed") return (candidate.endedAt ?? candidate.lastEventAt) + holdMs > now ? 2 : 0
  if (candidate.phase === "running") return 1
  if (candidate.phase === "done") return 0
  return -1
}

/**
 * Approval > question > failure (for `holdMs`) take the card at once, first come first
 * served, and the one shown keeps it among equals (its buttons stay put; a second goes out as a notification).
 * Otherwise the card follows `follow`, the session the phone last sent to, until its turn ends; its 做完 then holds
 * `holdMs` before the card follows the running session with the latest event. Running sessions never rotate: the one
 * shown stays. `candidates` must already exclude finished sessions past their stay.
 */
export function pickFocus(
  candidates: FocusCandidate[],
  current: Focus | undefined,
  now: number,
  follow?: string,
  holdMs = FOLLOW_HOLD_MS,
): string | undefined {
  const live = candidates.filter((candidate) => rank(candidate, now, holdMs) >= 0)
  if (live.length === 0) return undefined
  const top = Math.max(...live.map((candidate) => rank(candidate, now, holdMs)))
  if (top >= 2) {
    const best = live.filter((candidate) => rank(candidate, now, holdMs) === top)
    const shown = current ? best.find((candidate) => candidate.sessionId === current.sessionId) : undefined
    if (shown) return shown.sessionId
    const since = (candidate: FocusCandidate) => (top === 2 ? candidate.endedAt : candidate.waitingSince) ?? candidate.lastEventAt
    return best.reduce((a, b) => (since(b) < since(a) ? b : a)).sessionId
  }
  const followed = follow ? live.find((candidate) => candidate.sessionId === follow) : undefined
  if (followed?.phase === "running") return followed.sessionId
  if (followed && (followed.phase === "done" || followed.phase === "failed") && (followed.endedAt ?? 0) + holdMs > now) return followed.sessionId
  // Running work first; a wait past its v79 hold only when nothing runs.
  const running = live.filter((candidate) => candidate.phase === "running")
  const pool = running.length > 0 ? running : live.filter((candidate) => candidate.phase === "waiting")
  if (pool.length > 0) {
    const kept = pool.find((candidate) => candidate.sessionId === follow) ?? pool.find((candidate) => candidate.sessionId === current?.sessionId)
    if (kept) return kept.sessionId
    return pool.reduce((a, b) => (b.lastEventAt > a.lastEventAt ? b : a)).sessionId
  }
  if (followed) return followed.sessionId
  const ended = (candidate: FocusCandidate) => candidate.endedAt ?? candidate.lastEventAt
  return live.reduce((a, b) => (ended(b) > ended(a) ? b : a)).sessionId
}

/** v103 「1/3」: where the shown session sits among the card's sessions, in the order rudderd first saw them. */
export function positionOf(candidates: FocusCandidate[], focus: string): { position: number; total: number } | undefined {
  const ordered = [...candidates].sort((a, b) => (a.seenAt ?? a.lastEventAt) - (b.seenAt ?? b.lastEventAt) || (a.sessionId < b.sessionId ? -1 : 1))
  const index = ordered.findIndex((candidate) => candidate.sessionId === focus)
  return index < 0 ? undefined : { position: index + 1, total: ordered.length }
}

export type PlanProgress = { index: number; total: number; item?: string }

/**
 * v103 「第 3/7 项 · 补测试」: the item in progress, else the first not yet done, out of all; every item done reads the
 * last. No item text then.
 */
export function planProgress(entries: PlanEntry[]): PlanProgress | undefined {
  if (entries.length === 0) return undefined
  const total = Math.min(PLAN_MAX, entries.length)
  let index = entries.findIndex((entry) => entry.status === "in_progress")
  if (index < 0) index = entries.findIndex((entry) => entry.status !== "completed")
  if (index < 0) return { index: total, total }
  const item = clip(entries[index]!.content.replace(/\s+/g, " ").trim(), PLAN_ITEM_CHARS)
  return { index: Math.min(total, index + 1), total, ...(item ? { item } : {}) }
}

export type OthersWait = { sessionId: string; kind: "question" | "approval" }

/**
 * fB1's 「另外 N 个在跑 · 标题 · 标题」: the other running or waiting sessions, latest event first. v79: `wait` is the
 * one of them that has waited longest — the card's 「N 个在等你 · 最早：…」 line names it and a tap opens it.
 */
export function othersOf(
  candidates: FocusCandidate[],
  focus: string | undefined,
  withWait = true,
): { count: number; waiting: number; activeTotal: number; waitKinds: OthersWait["kind"][]; sessionIds: string[]; wait?: OthersWait } {
  const rest = candidates
    .filter((candidate) => candidate.sessionId !== focus && (candidate.phase === "running" || candidate.phase === "waiting"))
    .sort((a, b) => b.lastEventAt - a.lastEventAt)
  const waiting = rest.filter((candidate) => candidate.phase === "waiting")
  const since = (candidate: FocusCandidate) => candidate.waitingSince ?? candidate.lastEventAt
  const earliest = withWait && waiting.length > 0 ? waiting.reduce((a, b) => (since(b) < since(a) ? b : a)) : undefined
  // With a 在等你 line the waiting ones are named there; 「另外 N 个在跑」 names only the running ones.
  const named = earliest ? rest.filter((candidate) => candidate.phase === "running") : rest
  return {
    activeTotal: rest.length + Number(candidates.some((c) => c.sessionId === focus && (c.phase === "running" || c.phase === "waiting"))),
    waitKinds: (["approval", "question"] as const).filter((kind) => waiting.some((c) => c.waitingOn === kind || (kind === "question" && c.alsoWaitingForReply))),
    count: rest.length,
    waiting: waiting.length,
    sessionIds: named.slice(0, OTHER_TITLES).map((candidate) => candidate.sessionId),
    ...(earliest?.waitingOn ? { wait: { sessionId: earliest.sessionId, kind: earliest.waitingOn } } : {}),
  }
}

export type PersistedCardMeta = {
  seq: number
  lastPushAt?: number
  lastSureAt?: number
  lastPhase?: CardPhase
  lastFocus?: string | null
  lastError?: string | null
}

export type LiveCardSyncDiagnostics = {
  focusSession: string | null
  phase: CardPhase | null
  candidateCount: number
  adopting: boolean
  lastPushAt: number | null
  lastError: string | null
  seq: number
  liveStartRegistered: boolean
}

export type LiveCardSyncReply = {
  ok: true
  action: "keep" | "update" | "end" | "reregister"
  state?: Record<string, unknown>
  dismissAtMs?: number
  diagnostics: LiveCardSyncDiagnostics
}

export type AlertKind = "waiting" | "question" | "done" | "failed"

export type CardArc = {
  sessionId: string
  turn: number
  step?: number
  tick: number
}

export type SessionSummary = {
  id: string
  agent: string
  title: string
  cwd?: string | null
  auto_title?: number
  title_command?: string | null
}

export type SealFieldFn = (text: string, field: LiveField, requestId?: string, sessionId?: string) => string

export type RenderCardInput = {
  row: LiveCardRow
  tracks: ReadonlyMap<string, Track>
  focusSessionId: string | undefined
  seq: number
  updatedAtSeconds: number
  arc: CardArc | undefined
  heartbeatDue: boolean
  advance: boolean
  preparedCandidates?: FocusCandidate[]
  nowMs: number
  lingerMs: number
  waitRefused: boolean
  summaryRefused: boolean
  getSession: (sessionId: string) => SessionSummary | null | undefined
  agentLabel?: (agentId: string) => string | undefined
  seal: SealFieldFn
  resultCopyChars?: number
  swiftRefUnix?: number
}

export type RenderCardResult = {
  state: Record<string, unknown>
  nextArc: CardArc | undefined
  nextHeartbeatDue: boolean
}

/** How long a finished turn keeps the card when nothing else runs. */
export function stayMsForTrack(track: Track, row: Pick<LiveCardRow, "keep_seconds">, lingerMs: number): number {
  const stay = Math.min(lingerMs, row.keep_seconds * 1000)
  return track.stopped ? Math.min(stay, STOPPED_MS) : stay
}

export function candidatesForTracks(
  tracks: Iterable<Track>,
  row: Pick<LiveCardRow, "keep_seconds">,
  nowMs: number,
  lingerMs: number,
): FocusCandidate[] {
  const out: FocusCandidate[] = []
  for (const track of tracks) {
    if ((track.phase === "done" || track.phase === "failed") && (track.endedAt ?? 0) + stayMsForTrack(track, row, lingerMs) <= nowMs) {
      continue
    }
    out.push({
      sessionId: track.sessionId,
      phase: track.phase,
      ...(track.phase === "waiting"
        ? {
            alsoWaitingForReply: !!track.approval && !!track.question,
            waitingOn: track.approval ? ("approval" as const) : track.question ? ("question" as const) : undefined,
            waitingSince: track.waitingSince,
          }
        : {}),
      lastEventAt: track.lastEventAt,
      seenAt: track.seenAt,
      ...(track.endedAt !== undefined ? { endedAt: track.endedAt } : {}),
    })
  }
  return out
}

export function renderCardState(input: RenderCardInput): RenderCardResult {
  const {
    row,
    tracks,
    focusSessionId,
    seq,
    updatedAtSeconds,
    arc,
    heartbeatDue,
    advance,
    preparedCandidates,
    nowMs,
    lingerMs,
    waitRefused,
    summaryRefused,
    getSession,
    agentLabel,
    seal,
    resultCopyChars = CARD_RESULT_COPY_CHARS,
    swiftRefUnix = SWIFT_REF_UNIX,
  } = input
  const track = focusSessionId ? tracks.get(focusSessionId) : undefined
  const state: Record<string, unknown> = { seq, updatedAt: updatedAtSeconds }
  if (!track) {
    return {
      state: { ...state, phase: "done", sessionId: "", toolCount: 0 },
      nextArc: arc,
      nextHeartbeatDue: heartbeatDue,
    }
  }
  const sealTrack = (text: string, field: LiveField, requestId = "", sessionId = track.sessionId) => seal(text, field, requestId, sessionId)
  const session = getSession(track.sessionId)
  const phase = cardPhaseFor(track)
  state.sessionId = track.sessionId
  state.phase = phase
  let nextArc = arc
  let nextHeartbeatDue = heartbeatDue
  if (advance) {
    if (phase !== "running") {
      nextArc = undefined
    } else if (!arc || arc.sessionId !== track.sessionId || arc.turn !== track.turnStartedAt) {
      nextArc = { sessionId: track.sessionId, turn: track.turnStartedAt, step: track.stepStartedAt, tick: 0 }
    } else if (heartbeatDue || arc.step !== track.stepStartedAt) {
      nextArc = { ...arc, step: track.stepStartedAt, tick: arc.tick + 1 }
    } else {
      nextArc = arc
    }
    nextHeartbeatDue = false
  }
  if (phase === "running" && nextArc) state.arcTick = nextArc.tick
  state.toolCount = track.toolCount
  state.turnStartedAt = swiftSeconds(track.turnStartedAt, swiftRefUnix)
  const label = session ? agentLabel?.(session.agent) : undefined
  // Sealed like every other word on the card: the gateway and APNs see only enum words and numbers (r59 F-10).
  if (label) state.agentSealed = sealTrack(label, "agent")
  const title = clip(session ? cardTitle(session, row.locale) : "", TITLE_CHARS)
  if (title) state.titleSealed = sealTrack(title, "title")
  // v103 line 2: 「项目 · agent · 电脑」. The project is the folder the session runs in.
  const project = session?.cwd ? clip(pureBasename(session.cwd), PROJECT_CHARS) : ""
  if (project) state.projectSealed = sealTrack(project, "project")
  // v103 「1/3」: only with more than one session on the card (older apps read none of these).
  const candidates = preparedCandidates ?? candidatesForTracks(tracks.values(), row, nowMs, lingerMs)
  const where = positionOf(candidates, track.sessionId)
  if (where && where.total > 1 && where.position <= 50) {
    state.position = where.position
    state.total = Math.min(50, where.total)
  }
  const prompt = track.continuation ? continueNotice(appLocale(row.locale)) : track.prompt
  if (prompt) state.promptSealed = sealTrack(prompt, "prompt")
  if (track.stepKind) state.stepKind = track.stepKind
  // A word the gateway passes untouched and an older app ignores (it keeps 「正在使用」 with the short description).
  if (track.stepTool) state.stepTool = track.stepTool
  if (track.stepPlain) state.stepSealed = sealTrack(track.stepPlain, "step")
  if (track.stepStartedAt !== undefined) state.stepStartedAt = swiftSeconds(track.stepStartedAt, swiftRefUnix)
  if (phase === "running" && track.backgroundOpen > 0) state.backgroundOpen = track.backgroundOpen
  if (phase === "running" && track.stalled) state.stalled = true
  if ((phase === "running" || phase === "waiting") && track.plan) {
    state.planIndex = track.plan.index
    state.planTotal = track.plan.total
    if (track.plan.item) state.planSealed = sealTrack(track.plan.item, "plan")
  }
  if (phase === "waiting" && track.approval?.viewOnly) {
    // v182 2304: 「等你确认」 with no approval object, so no card can draw 批准 for it. An app before v182 reads a waiting
    // card without one as v89's view-only approval (「打开 Rudder 处理」).
    state.viewOnly = true
  } else if (phase === "waiting" && track.approval) {
    // `toolName` stays "": the name travels sealed (r59 F-10), and the gateway checks it.
    const approval: Record<string, unknown> = { requestId: track.approval.requestId, toolName: "" }
    // Always sealed, even empty: the phone shows 批准 only once a field bound to this requestId opens.
    approval.toolSealed = sealTrack(track.approval.tool, "approval.tool", track.approval.requestId)
    if (track.approval.summary) approval.summarySealed = sealTrack(track.approval.summary, "approval.summary", track.approval.requestId)
    state.approval = approval
  }
  if (phase === "waiting" && track.question) {
    const question: Record<string, unknown> = { requestId: track.question.requestId, count: Math.max(1, Math.min(20, track.question.count)) }
    if (track.question.title) question.titleSealed = sealTrack(track.question.title, "question.title", track.question.requestId)
    state.question = question
  }
  if (phase === "done" || phase === "failed" || phase === "interrupted") {
    if (track.endedAt !== undefined) {
      state.endedAt = swiftSeconds(track.endedAt, swiftRefUnix)
      // When the card leaves the lock screen (the island goes after `lingerMs`).
      state.dismissAt = swiftSeconds(
        track.endedAt + (track.stopped ? stayMsForTrack(track, row, lingerMs) : Math.max(row.keep_seconds * 1000, lingerMs)),
        swiftRefUnix,
      )
    }
    if (track.result) state.resultSealed = sealTrack(track.result, "result")
    // Older apps read only `resultSealed`. A copy too long for the card's push budget stays rudderd's text.
    const copy = phase === "failed" && track.resultCopy ? JSON.stringify(track.resultCopy) : ""
    if (copy && copy.length <= resultCopyChars) state.resultCopySealed = sealTrack(copy, "resultCopy")
    if (track.changes) state.changes = { added: track.changes.added, removed: track.changes.removed, files: track.changes.files }
    if (phase === "failed" && track.reason) state.reasonSealed = sealTrack(JSON.stringify(track.reason), "reason")
  }
  const others = othersOf(candidates, focusSessionId, !waitRefused)
  if (others.count > 0) {
    const titleOf = (id: string) => {
      const other = getSession(id)
      return other ? cardTitle(other, row.locale) : ""
    }
    const names = others.sessionIds.map((id) => clip(titleOf(id), 24)).filter((name) => name !== "")
    const out: Record<string, unknown> = {
      ...(!summaryRefused && others.count > 50 && { activeTotal: others.activeTotal }),
      ...(!summaryRefused && others.waitKinds.some((kind) => kind !== others.wait?.kind) && { waitKinds: others.waitKinds }),
      count: Math.min(50, others.count),
      waiting: Math.min(50, others.waiting),
      ...(names.length > 0 ? { titleSealed: sealTrack(names.join(" · "), "others.title") } : {}),
    }
    if (others.wait) {
      const waitTitle = clip(titleOf(others.wait.sessionId), 24)
      out.wait = { ...others.wait, ...(waitTitle ? { titleSealed: sealTrack(waitTitle, "others.wait.title", "", others.wait.sessionId) } : {}) }
    }
    state.others = out
  }
  return { state, nextArc, nextHeartbeatDue }
}

/** The approval's or question's id a rendered state carries (`render` puts the approval first). */
export function requestOf(state: Record<string, unknown>): string | undefined {
  const approval = state.approval as { requestId?: string } | undefined
  const question = state.question as { requestId?: string } | undefined
  return approval?.requestId ?? question?.requestId
}

/** `device.registerPush`'s `liveStart`: `{token, accountId, hue?, locale?, keepSeconds?}`. Throws `invalid`. */
export function parseLiveStart(value: unknown): LiveStart {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("liveStart must be an object or null", "invalid")
  const input = value as Record<string, unknown>
  if (typeof input.token !== "string" || !ACTIVITY_TOKEN.test(input.token)) fail("liveStart.token must be 32–400 hex characters", "invalid")
  if (typeof input.accountId !== "string" || !ACCOUNT_ID.test(input.accountId)) fail("liveStart.accountId must be 1–128 printable ASCII characters", "invalid")
  const hue = input.hue
  if (hue !== undefined && hue !== null && (typeof hue !== "number" || !Number.isInteger(hue) || hue < 0 || hue > 359)) {
    fail("liveStart.hue must be an integer 0–359", "invalid")
  }
  const keep = typeof input.keepSeconds === "number" && KEEP_CHOICES.has(input.keepSeconds) ? input.keepSeconds : DEFAULT_KEEP_SECONDS
  return {
    token: input.token,
    accountId: input.accountId,
    ...(typeof hue === "number" ? { hue } : {}),
    // The app language (`language`, newer phones) before the zh / en pair every phone sends.
    locale: appLocale(typeof input.language === "string" && input.language ? input.language : input.locale),
    keepSeconds: keep,
  }
}

export function readLiveStart(json: string | null | undefined): LiveStart | undefined {
  if (!json) return undefined
  try {
    return parseLiveStart(JSON.parse(json))
  } catch {
    return undefined
  }
}

export function waitNoticeKey(sessionId: string, requestId: string): string {
  return `${sessionId}:${requestId}`
}

export function alertKey(track: Track): string | undefined {
  if (track.stopped) return undefined
  if (track.phase === "waiting") return waitNoticeKey(track.sessionId, track.approval?.requestId ?? track.question?.requestId ?? "")
  if (track.phase === "done" || track.phase === "failed") return track.resultNoticeKey
  return undefined
}

export function alertKind(track: Track): AlertKind | undefined {
  if (track.stopped) return undefined
  if (track.phase === "waiting") return track.approval ? "waiting" : "question"
  if (track.phase === "done" || track.phase === "failed") return track.phase
  return undefined
}

export function cardPhaseFor(track: Track): CardPhase {
  return track.stopped ? "interrupted" : track.phase === "interrupted" ? "done" : track.phase
}

export function cardPhaseOf(value: unknown): CardPhase | undefined {
  if (value === "running" || value === "waiting" || value === "done" || value === "failed" || value === "interrupted") {
    return value
  }
  return undefined
}

export function parseCardMeta(raw: string | null): PersistedCardMeta | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    if (typeof parsed.seq !== "number" || !Number.isInteger(parsed.seq) || parsed.seq < 0) return null
    const validPhase = cardPhaseOf(parsed.lastPhase)
    return {
      seq: parsed.seq,
      ...(typeof parsed.lastPushAt === "number" && Number.isFinite(parsed.lastPushAt) ? { lastPushAt: parsed.lastPushAt } : {}),
      ...(typeof parsed.lastSureAt === "number" && Number.isFinite(parsed.lastSureAt) ? { lastSureAt: parsed.lastSureAt } : {}),
      ...(validPhase ? { lastPhase: validPhase } : {}),
      ...(parsed.lastFocus === null || typeof parsed.lastFocus === "string" ? { lastFocus: parsed.lastFocus } : {}),
      ...(parsed.lastError === null || typeof parsed.lastError === "string" ? { lastError: parsed.lastError } : {}),
    }
  } catch {
    return null
  }
}

export function relevance(phase: unknown): number {
  if (phase === "waiting") return 100
  if (phase === "failed") return 80
  if (phase === "running") return 50
  return 20
}

export function swiftSeconds(ms: number, swiftRefUnix = SWIFT_REF_UNIX): number {
  return ms / 1000 - swiftRefUnix
}

export function mapKind(kind: ToolKind): string {
  if (kind === "execute") return "bash"
  if (kind === "fetch") return "web"
  return kind
}

/** The title the card shows: a command-named session's (v112 ③) in the card's language, else the stored one. */
export function cardTitle(session: { title: string; auto_title?: number; title_command?: string | null }, locale: string): string {
  if (session.auto_title === AUTO_TITLE_COMMAND && session.title_command) return commandTitle(session.title_command, appLocale(locale))
  return session.title
}

export function clip(text: string, maxChars: number): string {
  return clipWithEllipsis(text, maxChars)
}

export function pureBasename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "")
  if (!trimmed) return ""
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  return slash < 0 ? trimmed : trimmed.slice(slash + 1)
}

export function fail(message: string, code: string): never {
  throw Object.assign(new Error(message), { code })
}

// The phone's v94 notice row 「后台任务已完成」 (apps/apple/App/Localizable.xcstrings), for the card's prompt line.
const CONTINUE_NOTICE: Record<AppLocale, string> = {
  "zh-Hans": "后台任务已完成",
  "zh-Hant": "背景任務已完成",
  en: "Background task finished",
  de: "Hintergrundaufgabe abgeschlossen",
  fr: "Tâche en arrière-plan terminée",
  ja: "バックグラウンドタスクが完了",
  ko: "백그라운드 작업 완료",
  "es-419": "Tarea en segundo plano finalizada",
}

export function continueNotice(locale: AppLocale): string {
  return CONTINUE_NOTICE[locale]
}
