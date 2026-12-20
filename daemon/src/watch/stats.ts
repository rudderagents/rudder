import type { Store } from "../store"

const MINUTE_MS = 60_000
const BASELINE_FALLBACK_MS = 10 * MINUTE_MS
const BASELINE_CAP_MS = 60 * MINUTE_MS
const BASELINE_MIN_SAMPLES = 5

/**
 * An estimate of how much sooner than usual the watch answered. B is the median wait of non-watch settles in the last
 * 30 days (capped at 60 min; 10 min with fewer than 5 samples); each watch settle since `since` credits max(0, B - waited).
 */
export function watchStats(store: Store, since: number, now: number): { handled: number; savedMs: number } {
  return store.watchWaitStats(since, now, BASELINE_MIN_SAMPLES, BASELINE_FALLBACK_MS, BASELINE_CAP_MS)
}
