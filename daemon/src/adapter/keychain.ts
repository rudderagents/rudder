/**
 * When a macOS Keychain item was last written (ms), or 0 when it is missing or not on macOS. CLIs that keep their
 * sign-in in the Keychain (Antigravity, Cursor, Copilot) write the item when the user signs in, so a write after a
 * process started means it may hold another account. A token refresh can write it too; that only replaces an idle
 * process early. Reads attributes only, never the secret. Probes run asynchronously with a 1 s hard kill so a locked
 * Keychain never blocks rudderd's event loop (e.g. during `hello`).
 */
export const KEYCHAIN_CACHE_MS = 30_000
export const KEYCHAIN_TIMEOUT_MS = 1_000

export type KeychainProbeRunner = (service: string, timeoutMs: number) => Promise<string | null>

const cache = new Map<string, { at: number; value: number }>()
const inFlight = new Map<string, Promise<number>>()
let probeRunner: KeychainProbeRunner = spawnKeychainProbe
let resetEpoch = 0

/** Runs an external probe command asynchronously and kills it if it exceeds `timeoutMs`. */
export async function runKeychainCommand(argv: string[], timeoutMs = KEYCHAIN_TIMEOUT_MS): Promise<string | null> {
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore">
  try {
    proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  } catch {
    return null
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  let timedOut = false
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      try {
        proc.kill("SIGKILL")
      } catch {}
      resolve(null)
    }, timeoutMs)
    timer.unref?.()
  })
  const readPromise = (async (): Promise<string | null> => {
    try {
      const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      if (timedOut || exitCode !== 0) return null
      return stdout
    } catch {
      return null
    }
  })()
  try {
    return await Promise.race([readPromise, timeoutPromise])
  } finally {
    if (timer !== null) clearTimeout(timer)
    void readPromise.catch(() => {})
  }
}

function spawnKeychainProbe(service: string, timeoutMs: number): Promise<string | null> {
  return runKeychainCommand(["/usr/bin/security", "find-generic-password", "-s", service], timeoutMs)
}

function refreshKeychain(service: string): Promise<number> {
  const existing = inFlight.get(service)
  if (existing) return existing
  const epoch = resetEpoch
  const task = (async (): Promise<number> => {
    let stdout: string | null = null
    try {
      stdout = await probeRunner(service, KEYCHAIN_TIMEOUT_MS)
    } catch {
      stdout = null
    }
    const hit = epoch === resetEpoch ? cache.get(service) : undefined
    const value = stdout !== null ? parseWrittenAt(stdout) : (hit?.value ?? 0)
    if (epoch === resetEpoch) {
      cache.set(service, { at: Date.now(), value })
      inFlight.delete(service)
    }
    return value
  })()
  inFlight.set(service, task)
  return task
}

export function keychainWrittenAt(service: string, now = Date.now()): number {
  if (probeRunner === spawnKeychainProbe && process.platform !== "darwin") return 0
  const hit = cache.get(service)
  if (hit && now >= hit.at && now - hit.at < KEYCHAIN_CACHE_MS) return hit.value
  void refreshKeychain(service)
  return hit?.value ?? 0
}

export async function keychainWrittenAtAsync(service: string, now = Date.now()): Promise<number> {
  if (probeRunner === spawnKeychainProbe && process.platform !== "darwin") return 0
  const hit = cache.get(service)
  if (hit && now >= hit.at && now - hit.at < KEYCHAIN_CACHE_MS) return hit.value
  return refreshKeychain(service)
}

/** Test seam: replaces the probe runner and clears cached/in-flight state. Pass `undefined` to restore default. */
export function setKeychainProbeForTest(runner?: KeychainProbeRunner): void {
  resetEpoch += 1
  probeRunner = runner ?? spawnKeychainProbe
  cache.clear()
  inFlight.clear()
}

/** The newer of `"cdat"` and `"mdat"` (`"20261205052533Z\000"`) from `security find-generic-password`. */
export function parseWrittenAt(text: string): number {
  let newest = 0
  for (const match of text.matchAll(/"(?:cdat|mdat)"<timedate>=\S+\s+"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/g)) {
    const [, y, mo, d, h, mi, s] = match.map(Number)
    newest = Math.max(newest, Date.UTC(y!, mo! - 1, d!, h!, mi!, s!))
  }
  return newest
}
