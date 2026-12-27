// How a running turn is doing, judged from real progress only (spec 2026-12-16). Usage, quota and status frames are not
// progress: they kept the old guard's clock moving while a reply stood still.

export type ActivityStage = "starting" | "thinking" | "writing"
export type ActivityLimits = {
  writingMs: number
  /** For a blind agent (no tool-call progress) stopped mid-sentence or mid-token. */
  blindMidWritingMs: number
  /** For a blind agent paused cleanly at a sentence or line boundary (may be writing a large tool call). */
  blindWritingMs: number
  thinkingMs: number
  retryGraceMs: number
}
export type ActivityGates = { waiting: boolean; openTools: number; openBackground: number; pendingFinalization: boolean }
/** Judged state. The wire form adds `quietMs` to a stall (see `publicActivity`). */
export type JudgedActivity = { state: "retrying"; attempt: number } | { state: "stalled" }
export type PublicActivity = { state: "retrying"; attempt: number } | { state: "stalled"; quietMs: number }

export type TurnActivity = {
  stage: ActivityStage
  progressAt: number
  /** True when the newest non-whitespace text chunk ended mid-sentence/mid-token (no sentence or line terminator). */
  midSentence?: boolean
  retry?: { attempt: number; until: number; preserveQuietSince?: boolean }
  published?: JudgedActivity
  /** Longest quiet spell per stage, tool and waiting time excluded; logged at the turn's end to calibrate the limits. */
  longest: Partial<Record<ActivityStage, number>>
  stalls: number
  recoveries: number
  probing?: boolean
  /** The quiet spell (its `progressAt`) the agent's own record has been looked at in; the first look only sets the mark. */
  probed?: number
}

// Calibrated against 1,453 completed Antigravity steps (2026-12-20): p99 39.5s, 0/1,453 paused >60s mid-prose.
export const ACTIVITY_LIMITS: ActivityLimits = {
  writingMs: 2 * 60_000,
  blindMidWritingMs: 90_000,
  blindWritingMs: 150_000,
  thinkingMs: 10 * 60_000,
  retryGraceMs: 30_000,
}

const TAIL_WINDOW = 16
const MAX_CLOSERS = 3
const CLOSING_CHARS = new Set(["*", "_", "\"", "'", "”", "’", "」", "』", "】", "）", ")", "]", "`"])
const SENTENCE_END_CHARS = new Set(["。", "！", "？", "：", ".", "!", "?", ":", "…"])

/**
 * O(1) tail inspection: returns whether a text chunk ends mid-sentence (`true`), cleanly at a line/sentence
 * boundary (`false`), or `undefined` when it carries only spaces/tabs (preserving prior state).
 */
export function isMidSentenceTail(text: string): boolean | undefined {
  const tail = text.length > TAIL_WINDOW ? text.slice(-TAIL_WINDOW) : text
  let end = tail.length - 1
  while (end >= 0 && (tail[end] === " " || tail[end] === "\t")) end -= 1
  if (end < 0) return undefined
  if (tail[end] === "\n" || tail[end] === "\r") return false
  let stripped = 0
  while (end >= 0 && stripped < MAX_CLOSERS && CLOSING_CHARS.has(tail[end]!)) {
    end -= 1
    stripped += 1
  }
  if (end < 0) return true
  return !SENTENCE_END_CHARS.has(tail[end]!)
}

export function writingLimitMs(activity: TurnActivity, limits: ActivityLimits, reportsProgress: boolean): number {
  if (reportsProgress) return limits.writingMs
  if (activity.midSentence === true) return Math.min(limits.blindMidWritingMs, limits.blindWritingMs)
  return limits.blindWritingMs
}

export function beginActivity(now: number): TurnActivity {
  return { stage: "starting", progressAt: now, longest: {}, stalls: 0, recoveries: 0 }
}

export function noteSpell(activity: TurnActivity, now: number): void {
  const spell = Math.max(0, now - activity.progressAt)
  if (spell > (activity.longest[activity.stage] ?? 0)) activity.longest[activity.stage] = spell
}

export function noteProgress(activity: TurnActivity, stage: ActivityStage, now: number, midSentence?: boolean): void {
  noteSpell(activity, now)
  activity.stage = stage
  activity.progressAt = now
  activity.retry = undefined
  if (stage === "writing") {
    if (midSentence !== undefined) activity.midSentence = midSentence
  } else {
    activity.midSentence = undefined
  }
}

export function noteRetry(
  activity: TurnActivity,
  attempt: number,
  delayMs: number,
  now: number,
  options?: { preserveQuietSince?: boolean },
): void {
  activity.retry = {
    attempt,
    until: now + delayMs,
    ...(options?.preserveQuietSince ? { preserveQuietSince: true } : {}),
  }
}

/** Open work or a slept computer: silence so far says nothing about the model, so the clock starts again from here. */
export function excuseSilence(activity: TurnActivity, now: number): void {
  activity.progressAt = now
  activity.retry = undefined
}

export function hasOpenGate(gates: ActivityGates): boolean {
  return gates.waiting || gates.openTools > 0 || gates.openBackground > 0 || gates.pendingFinalization
}

export function judgeActivity(activity: TurnActivity, gates: ActivityGates, now: number, limits: ActivityLimits): JudgedActivity | undefined {
  if (hasOpenGate(gates)) return undefined
  const { retry } = activity
  const limit = activity.stage === "writing" ? limits.writingMs : limits.thinkingMs
  if (retry?.preserveQuietSince && now - activity.progressAt > limit) return { state: "stalled" }
  if (retry && now <= retry.until + limits.retryGraceMs) return { state: "retrying", attempt: retry.attempt }
  return now - quietSince(activity) > limit ? { state: "stalled" } : undefined
}

export function quietSince(activity: TurnActivity): number {
  return activity.retry?.preserveQuietSince ? activity.progressAt : Math.max(activity.progressAt, activity.retry?.until ?? 0)
}

export function publicActivity(activity: TurnActivity | undefined, now = Date.now()): PublicActivity | undefined {
  const state = activity?.published
  if (!activity || !state) return undefined
  return state.state === "stalled" ? { state: "stalled", quietMs: Math.max(0, now - quietSince(activity)) } : state
}

export function sameActivity(a: JudgedActivity | undefined, b: JudgedActivity | undefined): boolean {
  return a?.state === b?.state && (a?.state !== "retrying" || b?.state !== "retrying" || a.attempt === b.attempt)
}
