import { describe, expect, test } from "bun:test"
import { SimClock } from "../testing/sim-clock"
import {
  checkWatchRefreshInvariants,
  completeWatchRefreshBatch,
  createWatchRefreshFsmState,
  evaluateWatchSchedule,
  fireWatchRefreshFsm,
  stopWatchRefreshFsm,
  type WatchRefreshEffect,
  type WatchRefreshFsmConfig,
} from "./refresh-fsm"

const CONFIG: WatchRefreshFsmConfig = {
  minIntervalMs: 15 * 60_000,
  settleMs: 60_000,
}

function runWatchRefreshSeed(seed: number, steps = 80) {
  const clock = new SimClock({ seed, startMs: 1_700_000_000_000 })
  const fsm = createWatchRefreshFsmState()
  let timerId: number | null = null
  let needsYou = 0
  let version = 1
  const watchIds = ["watch-1", "watch-2"]
  const lastDeliveredAt = new Map<string, number>()
  let deliveredCount = 0
  let failedCount = 0

  const apply = (effects: WatchRefreshEffect[]) => {
    for (const effect of effects) {
      switch (effect.type) {
        case "cancelTimer":
          if (timerId !== null) clock.cancel(timerId)
          timerId = null
          break
        case "armTimer":
          timerId = clock.schedule(effect.delayMs, () => {
            timerId = null
            const activeWatches = watchIds.slice(0, clock.randInt(1, watchIds.length))
            const fireEffects = fireWatchRefreshFsm(fsm, CONFIG, activeWatches, needsYou, version, clock.now())
            for (const fEffect of fireEffects) {
              if (fEffect.type !== "sendBatch") continue
              for (const watchId of fEffect.watchIds) {
                const prev = lastDeliveredAt.get(watchId)
                if (prev !== undefined) {
                  expect(fEffect.firedAtMs - prev).toBeGreaterThanOrEqual(CONFIG.minIntervalMs)
                }
              }
              const asyncDelay = clock.randInt(1, 2000)
              clock.schedule(asyncDelay, () => {
                const outcomes = fEffect.watchIds.map((watchId) => {
                  const delivered = clock.random() >= 0.25
                  if (delivered) {
                    deliveredCount += 1
                    lastDeliveredAt.set(watchId, fEffect.firedAtMs)
                  } else {
                    failedCount += 1
                  }
                  return { watchId, delivered }
                })
                apply(
                  completeWatchRefreshBatch(fsm, CONFIG, {
                    firedAtMs: fEffect.firedAtMs,
                    needsYouSent: fEffect.needsYou,
                    outcomes,
                    watchIds,
                    currentNeedsYou: needsYou,
                    nowMs: clock.now(),
                  }),
                )
              })
            }
          })
          break
        case "sendBatch":
          break
      }
    }
    expect(checkWatchRefreshInvariants(fsm)).toEqual([])
  }

  for (let i = 0; i < steps; i++) {
    clock.advanceBy(clock.randInt(500, 120_000))
    if (clock.random() < 0.7) {
      needsYou = clock.randInt(0, 6)
      version += 1
    }
    if (!fsm.stopped) {
      const currentWatches = clock.random() < 0.08 ? [] : watchIds
      apply(evaluateWatchSchedule(fsm, CONFIG, currentWatches, needsYou, clock.now()))
    }
  }

  apply(stopWatchRefreshFsm(fsm))
  // Flush any in-flight batch callbacks after stop.
  clock.advanceBy(10_000)
  expect(fsm.stopped).toBe(true)
  expect(timerId).toBeNull()
  return { deliveredCount, failedCount }
}

describe("WatchRefreshFsm deterministic simulation", () => {
  test("passes 600 randomized settle and rate-limit chaos seeds without minInterval violations", () => {
    for (let seed = 1; seed <= 600; seed++) {
      const res = runWatchRefreshSeed(seed)
      expect(res.deliveredCount + res.failedCount).toBeGreaterThanOrEqual(0)
    }
  })

  test("same seed replays identically", () => {
    expect(runWatchRefreshSeed(9001, 90)).toEqual(runWatchRefreshSeed(9001, 90))
  })
})
