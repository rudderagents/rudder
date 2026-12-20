import { expect, test } from "bun:test"
import { ACTIVITY_LIMITS, beginActivity, judgeActivity, noteProgress, noteRetry, type ActivityGates } from "./turn-activity"

const clear: ActivityGates = { waiting: false, openTools: 0, openBackground: 0, pendingFinalization: false }
const { writingMs, thinkingMs, retryGraceMs } = ACTIVITY_LIMITS

test("a reply that stops mid-text is stalled after the short limit", () => {
  const activity = beginActivity(0)
  noteProgress(activity, "writing", 1_000)
  expect(judgeActivity(activity, clear, 1_000 + writingMs, ACTIVITY_LIMITS)).toBeUndefined()
  expect(judgeActivity(activity, clear, 1_001 + writingMs, ACTIVITY_LIMITS)).toEqual({ state: "stalled" })
})

test("thinking and a start without output get the long limit", () => {
  for (const stage of ["starting", "thinking"] as const) {
    const activity = beginActivity(0)
    noteProgress(activity, stage, 0)
    expect(judgeActivity(activity, clear, writingMs * 2, ACTIVITY_LIMITS)).toBeUndefined()
    expect(judgeActivity(activity, clear, thinkingMs + 1, ACTIVITY_LIMITS)).toEqual({ state: "stalled" })
  }
})

test("open work is never judged by silence", () => {
  const activity = beginActivity(0)
  noteProgress(activity, "writing", 0)
  for (const gate of [{ waiting: true }, { openTools: 1 }, { openBackground: 1 }, { pendingFinalization: true }]) {
    expect(judgeActivity(activity, { ...clear, ...gate }, thinkingMs * 10, ACTIVITY_LIMITS)).toBeUndefined()
  }
})

test("a retry shows until progress or its grace passes, then silence counts from the attempt", () => {
  const activity = beginActivity(0)
  noteProgress(activity, "writing", 0)
  noteRetry(activity, 2, 5_000, 1_000)
  expect(judgeActivity(activity, clear, 6_000, ACTIVITY_LIMITS)).toEqual({ state: "retrying", attempt: 2 })
  const over = 6_000 + retryGraceMs + 1
  expect(judgeActivity(activity, clear, over, ACTIVITY_LIMITS)).toBeUndefined()
  expect(judgeActivity(activity, clear, 6_001 + writingMs, ACTIVITY_LIMITS)).toEqual({ state: "stalled" })
  noteRetry(activity, 3, 0, over)
  noteProgress(activity, "writing", over + 1)
  expect(judgeActivity(activity, clear, over + 2, ACTIVITY_LIMITS)).toBeUndefined()
})

test("the longest quiet spell of each stage is kept for calibration", () => {
  const activity = beginActivity(0)
  noteProgress(activity, "thinking", 4_000)
  noteProgress(activity, "writing", 9_000)
  noteProgress(activity, "writing", 10_000)
  expect(activity.longest).toEqual({ starting: 4_000, thinking: 5_000, writing: 1_000 })
})
