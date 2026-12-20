export type WatchRefreshFsmConfig = {
  minIntervalMs: number
  settleMs: number
}

export type WatchSentRecord = {
  needsYou: number | null
  at: number
}

export type WatchRefreshFsmState = {
  sent: Map<string, WatchSentRecord>
  dueMs: number
  timerArmed: boolean
  firing: boolean
  stopped: boolean
}

export type WatchRefreshEffect =
  | { type: "armTimer"; delayMs: number }
  | { type: "cancelTimer" }
  | { type: "sendBatch"; watchIds: string[]; needsYou: number; version: number; firedAtMs: number }

export function createWatchRefreshFsmState(): WatchRefreshFsmState {
  return {
    sent: new Map(),
    dueMs: Number.POSITIVE_INFINITY,
    timerArmed: false,
    firing: false,
    stopped: false,
  }
}

export function staleWatchIds(state: WatchRefreshFsmState, watchIds: readonly string[], needsYou: number): string[] {
  return watchIds.filter((id) => state.sent.get(id)?.needsYou !== needsYou)
}

export function computeWatchDueAt(
  state: WatchRefreshFsmState,
  config: WatchRefreshFsmConfig,
  watchIds: readonly string[],
  needsYou: number,
  nowMs: number,
): number | null {
  const stale = staleWatchIds(state, watchIds, needsYou)
  if (stale.length === 0) return null
  const earliest = Math.min(
    ...stale.map((id) => {
      const last = state.sent.get(id)
      return last ? last.at + config.minIntervalMs : Number.NEGATIVE_INFINITY
    }),
  )
  return Math.max(nowMs + config.settleMs, earliest)
}

export function cancelWatchTimer(state: WatchRefreshFsmState, effects: WatchRefreshEffect[]): void {
  if (!state.timerArmed) return
  state.timerArmed = false
  effects.push({ type: "cancelTimer" })
}

export function pruneWatchSent(
  state: WatchRefreshFsmState,
  config: WatchRefreshFsmConfig,
  watchIds: readonly string[],
  nowMs: number,
): void {
  const active = new Set(watchIds)
  for (const [id, record] of state.sent) {
    // Only drop absent watch records after minIntervalMs expires so transient empty lists never bypass rate limits.
    if (!active.has(id) && nowMs - record.at >= config.minIntervalMs) state.sent.delete(id)
  }
}

/** Recomputes whether a refresh timer should be armed, kept, brought forward, or cancelled. */
export function evaluateWatchSchedule(
  state: WatchRefreshFsmState,
  config: WatchRefreshFsmConfig,
  watchIds: readonly string[],
  needsYou: number,
  nowMs: number,
): WatchRefreshEffect[] {
  const effects: WatchRefreshEffect[] = []
  pruneWatchSent(state, config, watchIds, nowMs)
  if (state.stopped || state.firing) return effects
  const due = computeWatchDueAt(state, config, watchIds, needsYou, nowMs)
  if (due === null) {
    cancelWatchTimer(state, effects)
    return effects
  }
  if (state.timerArmed && state.dueMs <= due) return effects
  cancelWatchTimer(state, effects)
  state.dueMs = due
  state.timerArmed = true
  effects.push({ type: "armTimer", delayMs: Math.max(0, due - nowMs) })
  return effects
}

/** Handles timer expiration, computing watches eligible immediately without violating `minIntervalMs`. */
export function fireWatchRefreshFsm(
  state: WatchRefreshFsmState,
  config: WatchRefreshFsmConfig,
  watchIds: readonly string[],
  needsYou: number,
  version: number,
  nowMs: number,
): WatchRefreshEffect[] {
  const effects: WatchRefreshEffect[] = []
  state.timerArmed = false
  if (state.stopped) return effects
  const ready = staleWatchIds(state, watchIds, needsYou).filter((id) => {
    const last = state.sent.get(id)
    return !last || nowMs - last.at >= config.minIntervalMs
  })
  state.firing = true
  effects.push({ type: "sendBatch", watchIds: ready, needsYou, version, firedAtMs: nowMs })
  return effects
}

/** Records delivery outcomes after a batch send completes and schedules any remaining stale/failed watches. */
export function completeWatchRefreshBatch(
  state: WatchRefreshFsmState,
  config: WatchRefreshFsmConfig,
  input: {
    firedAtMs: number
    needsYouSent: number
    outcomes: ReadonlyArray<{ watchId: string; delivered: boolean }>
    watchIds: readonly string[]
    currentNeedsYou: number
    nowMs: number
  },
): WatchRefreshEffect[] {
  for (const outcome of input.outcomes) {
    state.sent.set(outcome.watchId, {
      needsYou: outcome.delivered ? input.needsYouSent : null,
      at: input.firedAtMs,
    })
  }
  state.firing = false
  pruneWatchSent(state, config, input.watchIds, input.nowMs)
  return evaluateWatchSchedule(state, config, input.watchIds, input.currentNeedsYou, input.nowMs)
}

export function stopWatchRefreshFsm(state: WatchRefreshFsmState): WatchRefreshEffect[] {
  const effects: WatchRefreshEffect[] = []
  state.stopped = true
  cancelWatchTimer(state, effects)
  return effects
}

export function checkWatchRefreshInvariants(state: WatchRefreshFsmState): string[] {
  const issues: string[] = []
  if (state.stopped && state.timerArmed) issues.push("stopped state retained armed timer")
  if (state.firing && state.timerArmed) issues.push("timer armed while batch is in flight")
  for (const [id, record] of state.sent) {
    if (!Number.isFinite(record.at)) issues.push(`non-finite timestamp for watch ${id}`)
  }
  return issues
}
