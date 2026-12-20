/** How much longer test waits may run: hosted CI runners are slower than a developer machine. */
export function timingScale(env: Record<string, string | undefined>): number {
  const explicit = Number(env.RUDDER_TEST_TIMING_SCALE)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  return env.CI ? 3 : 1
}

export const TIMING_SCALE = timingScale(process.env)

/** A test timeout in milliseconds, stretched on CI. */
export function scaled(ms: number): number {
  return ms * TIMING_SCALE
}
