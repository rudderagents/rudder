import { expect, test } from "bun:test"
import {
  ACTIVITY_LIMITS, beginActivity, isMidSentenceTail, judgeActivity, noteProgress, noteRetry, quietSince, writingLimitMs, type ActivityGates,
} from "./turn-activity"

const clear: ActivityGates = { waiting: false, openTools: 0, openBackground: 0, pendingFinalization: false }
const { writingMs, blindMidWritingMs, blindWritingMs, thinkingMs, retryGraceMs } = ACTIVITY_LIMITS

test("a reply that stops mid-text is stalled after the short limit", () => {
  const activity = beginActivity(0)
  noteProgress(activity, "writing", 1_000, true)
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
  noteProgress(activity, "writing", 9_000, true)
  noteProgress(activity, "writing", 10_000, false)
  expect(activity.longest).toEqual({ starting: 4_000, thinking: 5_000, writing: 1_000 })
  expect(activity.midSentence).toBe(false)
})

test("isMidSentenceTail classifies prose boundaries in O(1)", () => {
  expect(isMidSentenceTail("……上的")).toBe(true)
  expect(isMidSentenceTail("树脂比尼龙脆。底")).toBe(true)
  expect(isMidSentenceTail("我来写入文件：")).toBe(false)
  expect(isMidSentenceTail("测试通过。**")).toBe(false)
  expect(isMidSentenceTail("完成后汇报。\n")).toBe(false)
  expect(isMidSentenceTail("Done.")).toBe(false)
  expect(isMidSentenceTail("Working on the")).toBe(true)
  expect(isMidSentenceTail("   \t ")).toBeUndefined()
  expect(isMidSentenceTail(`${"x".repeat(100)}。`)).toBe(false)
  expect(isMidSentenceTail(`${"x".repeat(100)}的`)).toBe(true)
})

test("mid-sentence whitespace chunks preserve prior midSentence flag and non-writing clears it", () => {
  const activity = beginActivity(0)
  noteProgress(activity, "writing", 100, isMidSentenceTail("……上的"))
  expect(activity.midSentence).toBe(true)
  expect(writingLimitMs(activity, ACTIVITY_LIMITS, false)).toBe(blindMidWritingMs)
  expect(writingLimitMs(activity, ACTIVITY_LIMITS, true)).toBe(writingMs)

  noteProgress(activity, "writing", 200, isMidSentenceTail("   "))
  expect(activity.midSentence).toBe(true)

  noteProgress(activity, "writing", 300, isMidSentenceTail("已完成。"))
  expect(activity.midSentence).toBe(false)
  expect(writingLimitMs(activity, ACTIVITY_LIMITS, false)).toBe(blindWritingMs)

  noteProgress(activity, "thinking", 400)
  expect(activity.midSentence).toBeUndefined()
})

test("preserveQuietSince retry surfaces retrying without resetting stall clock and escalates at limit", () => {
  const activity = beginActivity(1_000)
  noteProgress(activity, "thinking", 1_000)
  noteRetry(activity, 1, 270_000, 300_000, { preserveQuietSince: true })
  expect(quietSince(activity)).toBe(1_000)
  expect(judgeActivity(activity, clear, 301_000, ACTIVITY_LIMITS)).toEqual({ state: "retrying", attempt: 1 })

  // A second retry before thinkingMs still keeps quietSince pinned to progressAt.
  noteRetry(activity, 2, 270_000, 500_000, { preserveQuietSince: true })
  expect(quietSince(activity)).toBe(1_000)
  expect(judgeActivity(activity, clear, 1_000 + thinkingMs, ACTIVITY_LIMITS)).toEqual({ state: "retrying", attempt: 2 })

  // Crossing thinkingMs escalates directly to stalled even inside the retry window.
  expect(judgeActivity(activity, clear, 1_000 + thinkingMs + 1, ACTIVITY_LIMITS)).toEqual({ state: "stalled" })

  // Real progress clears the retry and resets quietSince.
  noteProgress(activity, "thinking", 1_000 + thinkingMs + 10)
  expect(activity.retry).toBeUndefined()
  expect(quietSince(activity)).toBe(1_000 + thinkingMs + 10)
  expect(judgeActivity(activity, clear, 1_000 + thinkingMs + 11, ACTIVITY_LIMITS)).toBeUndefined()
})
