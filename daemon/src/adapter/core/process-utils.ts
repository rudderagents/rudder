import { killTree } from "../../platform/spawn"

/**
 * Signals an entire process tree (Windows) or POSIX process group (`-pid`),
 * falling back to an optional caller-supplied process signal callback.
 * Returns true if any signaling attempt did not throw.
 */
export function signalProcessGroup(
  pid: number,
  sig: NodeJS.Signals,
  fallback?: () => void,
): boolean {
  if (killTree(pid)) return true
  try {
    process.kill(-pid, sig)
    return true
  } catch {
    if (!fallback) return false
    try {
      fallback()
      return true
    } catch {
      return false
    }
  }
}

/**
 * Sleeps up to `ms` milliseconds or until `signal` aborts.
 * Resolves `true` if aborted early, `false` when the timer expires normally.
 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true)
  const boundedMs = Number.isFinite(ms) ? Math.max(0, ms) : 0
  return new Promise<boolean>((resolve) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", onAbort)
      resolve(false)
    }, boundedMs)
    timer.unref?.()
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** Races `work` against a bounded timeout and clears the timer as soon as either settles. */
export async function raceTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<{ status: "ok"; value: T } | { status: "timeout" }> {
  const boundedMs = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 0
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work.then((value) => ({ status: "ok" as const, value })),
      new Promise<{ status: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ status: "timeout" }), boundedMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
