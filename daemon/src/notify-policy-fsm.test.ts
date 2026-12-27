import { describe, expect, test } from "bun:test"
import { SimClock } from "./testing/sim-clock"
import {
  checkNotifyPolicyInvariants,
  createNotifyPolicyFsmState,
  DONE_WINDOW_MS,
  hasRecentOtherDoneInWindow,
  previewNotifyPolicyTurnEnded,
  recordNotifyPolicyAudibleDone,
  stepNotifyPolicyTurnEnded,
} from "./notify-policy-fsm"

function snapshotWindows(state: ReturnType<typeof createNotifyPolicyFsmState>): string {
  const entries = [...state.windows.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  return JSON.stringify(entries)
}

function runNotifyPolicySeed(seed: number, steps = 90) {
  const clock = new SimClock({ seed, startMs: 1_700_000_000_000 })
  const state = createNotifyPolicyFsmState()
  let nextWinCounter = 1
  const nextWindowId = () => `w-${nextWinCounter++}`
  const deviceKeys = [undefined, "dev-a", "dev-b", "dev-c"]
  const sessionIds = ["s-1", "s-2", "s-3", "s-4", "s-5"]
  const lastRevisionByWindow = new Map<string, number>()
  let batchCount = 0
  let suppressedCount = 0

  for (let i = 0; i < steps; i++) {
    clock.advanceBy(clock.randInt(0, 75_000))
    const deviceKey = deviceKeys[clock.randInt(0, deviceKeys.length - 1)]
    const sessionId = sessionIds[clock.randInt(0, sessionIds.length - 1)]!
    const stoppedByUser = clock.random() < 0.15
    const failed = clock.random() < 0.12
    const payload = {
      v: 1 as const,
      kind: "done" as const,
      sessionId,
      title: `Session ${sessionId}`,
      body: "Done",
      eventId: `evt-${i}`,
      ...(failed ? { outcome: "failed" as const } : { outcome: "done" as const }),
      changes: { added: i + 1, removed: i % 3, files: 1 },
    }

    const beforePreview = snapshotWindows(state)
    const preview = previewNotifyPolicyTurnEnded(state, DONE_WINDOW_MS, {
      payload,
      stoppedByUser,
      deviceKey,
      nowMs: clock.now(),
    })
    expect(snapshotWindows(state)).toBe(beforePreview)

    const actual = stepNotifyPolicyTurnEnded(
      state,
      DONE_WINDOW_MS,
      { payload, stoppedByUser, deviceKey, nowMs: clock.now() },
      nextWindowId,
    )

    if (stoppedByUser) {
      expect(actual).toBeNull()
      expect(preview).toBeNull()
      suppressedCount += 1
    } else if (failed) {
      expect(actual?.collapseId).toBe(`done-${sessionId}`)
      expect(actual?.sound).toBe(true)
      expect(preview).toEqual(actual)
    } else {
      expect(actual).not.toBeNull()
      expect(preview).not.toBeNull()
      // Preview predicts exact payload except generated windowId when opening a fresh window.
      if (actual!.payload.kind === "doneBatch") {
        batchCount += 1
        expect(actual!.sound).toBe(false)
        const parts = actual!.payload.eventId!.split(":")
        const winId = parts[1]!
        const rev = Number(parts[2]!)
        const prevRev = lastRevisionByWindow.get(winId) ?? 0
        expect(rev).toBeGreaterThan(prevRev)
        lastRevisionByWindow.set(winId, rev)
      } else {
        expect(actual!.sound).toBe(true)
      }
    }

    expect(checkNotifyPolicyInvariants(state)).toEqual([])
  }

  return { batchCount, suppressedCount, activeWindows: state.windows.size }
}

describe("NotifyPolicyFsm deterministic simulation", () => {
  test("passes 600 randomized multi-device batching seeds with monotonic revisions and pure previews", () => {
    for (let seed = 1; seed <= 600; seed++) {
      const summary = runNotifyPolicySeed(seed)
      expect(summary.activeWindows).toBeLessThanOrEqual(4)
    }
  })

  test("same seed replays identically", () => {
    expect(runNotifyPolicySeed(1337, 100)).toEqual(runNotifyPolicySeed(1337, 100))
  })

  test("recordNotifyPolicyAudibleDone and hasRecentOtherDoneInWindow respect DONE_WINDOW_MS", () => {
    const state = createNotifyPolicyFsmState()
    recordNotifyPolicyAudibleDone(state, DONE_WINDOW_MS, { endpointKey: "ep-a", sessionId: "s-1", title: "One", nowMs: 5_000 }, () => "win-1")
    expect(hasRecentOtherDoneInWindow(state, DONE_WINDOW_MS, "ep-a", "s-2", 5_000 + DONE_WINDOW_MS - 1)).toBe(true)
    expect(hasRecentOtherDoneInWindow(state, DONE_WINDOW_MS, "ep-a", "s-1", 5_000 + 100)).toBe(false)
    expect(hasRecentOtherDoneInWindow(state, DONE_WINDOW_MS, "ep-a", "s-2", 5_000 + DONE_WINDOW_MS)).toBe(false)
    expect(checkNotifyPolicyInvariants(state)).toEqual([])
  })
})
