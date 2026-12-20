// How a running turn is doing, judged from real progress only (spec 2026-12-16). Usage, quota and status frames are not
// progress: they kept the old guard's clock moving while a reply stood still.

export type ActivityStage = "starting" | "thinking" | "writing"
export type ActivityLimits = { writingMs: number; /** For an agent that cannot say it is writing a long tool call. */ blindWritingMs: number; thinkingMs: number; retryGraceMs: number }
export type ActivityGates = { waiting: boolean; openTools: number; openBackground: number; pendingFinalization: boolean }
/** Judged state. The wire form adds `quietMs` to a stall (see `publicActivity`). */
export type JudgedActivity = { state: "retrying"; attempt: number } | { state: "stalled" }
export type PublicActivity = { state: "retrying"; attempt: number } | { state: "stalled"; quietMs: number }

export type TurnActivity = {
  stage: ActivityStage
  progressAt: number
  retry?: { attempt: number; until: number }
  published?: JudgedActivity
  /** Longest quiet spell per stage, tool and waiting time excluded; logged at the turn's end to calibrate the limits. */
  longest: Partial<Record<ActivityStage, number>>
  stalls: number
  recoveries: number
  probing?: boolean
  /** The quiet spell (its `progressAt`) the agent's own record has been looked at in; the first look only sets the mark. */
  probed?: number
}

// First values, not measured ones: see the calibration rule in the spec.
export const ACTIVITY_LIMITS: ActivityLimits = { writingMs: 2 * 60_000, blindWritingMs: 5 * 60_000, thinkingMs: 10 * 60_000, retryGraceMs: 30_000 }

export function beginActivity(now: number): TurnActivity {
  return { stage: "starting", progressAt: now, longest: {}, stalls: 0, recoveries: 0 }
}

export function noteSpell(activity: TurnActivity, now: number): void {
  const spell = Math.max(0, now - activity.progressAt)
  if (spell > (activity.longest[activity.stage] ?? 0)) activity.longest[activity.stage] = spell
}

export function noteProgress(activity: TurnActivity, stage: ActivityStage, now: number): void {
  noteSpell(activity, now)
  activity.stage = stage
  activity.progressAt = now
  activity.retry = undefined
}

export function noteRetry(activity: TurnActivity, attempt: number, delayMs: number, now: number): void {
  activity.retry = { attempt, until: now + delayMs }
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
  if (retry && now <= retry.until + limits.retryGraceMs) return { state: "retrying", attempt: retry.attempt }
  const limit = activity.stage === "writing" ? limits.writingMs : limits.thinkingMs
  return now - quietSince(activity) > limit ? { state: "stalled" } : undefined
}

export function quietSince(activity: TurnActivity): number {
  return Math.max(activity.progressAt, activity.retry?.until ?? 0)
}

export function publicActivity(activity: TurnActivity | undefined, now = Date.now()): PublicActivity | undefined {
  const state = activity?.published
  if (!activity || !state) return undefined
  return state.state === "stalled" ? { state: "stalled", quietMs: Math.max(0, now - quietSince(activity)) } : state
}

export function sameActivity(a: JudgedActivity | undefined, b: JudgedActivity | undefined): boolean {
  return a?.state === b?.state && (a?.state !== "retrying" || b?.state !== "retrying" || a.attempt === b.attempt)
}
