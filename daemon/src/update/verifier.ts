import { compareVersions } from "../update-check"
import type { Journal } from "./journal"
import type { RollbackRecord } from "./runtime-store"
import type { UpdateStateStore } from "./state"

export type VerifyOutcome =
  | { kind: "none" }
  | { kind: "done"; from: string; to: string }
  | { kind: "failed"; reason: "versionMismatch" | "crashLoop" | "rolledBack"; from?: string }
  | { kind: "reapply"; target: string }

const CRASH_WINDOW_MS = 2 * 60_000
const CRASH_LIMIT = 2

/** `RUDDER_AUTO_UPDATE=off` (or 0 / false / no) turns automatic updates off; checks and reminders keep running. */
export function autoUpdateEnvOff(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.RUDDER_AUTO_UPDATE?.trim().toLowerCase()
  return value === "off" || value === "0" || value === "false" || value === "no"
}

/**
 * Reads the journal the previous process left and settles it. Run once, after the server listens (so /health answers).
 * A missing or corrupt journal reads as none; this never throws on bad files, only on a failed write.
 */
export async function verifyOnStart(opts: {
  journal: Journal
  state: UpdateStateStore
  current: string
  now: number
  listening: boolean
  /** Set by the launcher when it stepped back from a version that crashed; wins over the journal (Review Focus 1). */
  rollback?: RollbackRecord | null
}): Promise<VerifyOutcome> {
  const { journal, state, current, now } = opts
  if (!opts.listening) return { kind: "none" }
  const rollback = opts.rollback ?? null
  if (rollback) {
    const bad = rollback.from
    await state.update((s) => {
      const found = s.failures.find((f) => f.version === bad)
      if (found) {
        found.attempts = Math.max(found.attempts, 2)
        found.reason = "rolledBack"
        found.at = now
      } else s.failures.push({ version: bad, attempts: 2, reason: "rolledBack", at: now })
      if (s.lastUpdate?.to === bad) s.lastUpdate = null
      s.rolledBack = { from: bad, at: now }
    })
    const entry = await journal.read()
    if (entry?.target === bad) await journal.clear()
    return { kind: "failed", reason: "rolledBack", from: bad }
  }
  const entry = await journal.read()
  if (!entry) return { kind: "none" }
  // Already on (or past) the target: the update landed some other way, or an interrupted apply had finished.
  const landed = compareVersions(current, entry.target) >= 0
  if (entry.stage === "applying") {
    if (landed) {
      await journal.clear()
      return { kind: "none" }
    }
    // Power loss or a crash mid-apply: the package manager call is re-entrant, the coordinator runs it again once idle.
    return { kind: "reapply", target: entry.target }
  }
  // Past the target counts as landed too: another channel moved on to a newer version while the journal sat there.
  if (compareVersions(current, entry.target) >= 0) {
    await state.update((s) => {
      s.lastUpdate = { from: entry.from, to: current, at: now }
      s.failures = s.failures.filter((f) => f.version !== entry.target)
      s.rolledBack = null
    })
    await journal.clear()
    return { kind: "done", from: entry.from, to: current }
  }
  const crashes = [...entry.crashes.filter((t): t is number => typeof t === "number"), now].filter((t) => now - t >= 0 && now - t <= CRASH_WINDOW_MS)
  const reason = crashes.length >= CRASH_LIMIT ? "crashLoop" : "versionMismatch"
  await state.update((s) => {
    const found = s.failures.find((f) => f.version === entry.target)
    if (found) {
      found.attempts += 1
      found.reason = reason
      found.at = now
      found.crashTimes = crashes
    } else s.failures.push({ version: entry.target, attempts: 1, reason, at: now, crashTimes: crashes })
  })
  await journal.clear()
  return { kind: "failed", reason }
}
