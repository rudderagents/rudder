export type AppRequestDeps = {
  /** Sends `update.requested` to the Mac app's connection; false when it is not connected. */
  send: () => boolean
  /** Starts the Mac app in the background (`open -g -b <bundle id>`). */
  launch: () => void
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  waitMs?: number
  pollMs?: number
}

/**
 * Asks the Mac app (Sparkle) to install. Connected: one send. Not connected: start the app in the background and wait
 * up to `waitMs` for its local device to connect, then send. false = nobody took the request (the coordinator reports appUnavailable).
 */
export async function requestAppUpdate(deps: AppRequestDeps): Promise<boolean> {
  if (deps.send()) return true
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms))
  try {
    deps.launch()
  } catch {
    return false
  }
  const deadline = now() + (deps.waitMs ?? 30_000)
  while (now() < deadline) {
    await sleep(deps.pollMs ?? 500)
    if (deps.send()) return true
  }
  return false
}
