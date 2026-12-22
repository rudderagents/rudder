import { access } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { APP_BUNDLE_ID, DEFAULT_LABEL } from "./launchd"

const APP_EXEC_RE = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/
const TRASH_RE = /(?:^|\/)\.Trash(?:es)?(?:\/|$)/
const SUBPROCESS_TIMEOUT_MS = 5_000
const BOOTOUT_RACE_MS = 5_000

export function extractAppBundlePath(execPath: string): string | null {
  const match = APP_EXEC_RE.exec(execPath)
  return match?.[1] ?? null
}

export function isTrashedPath(targetPath: string): boolean {
  return TRASH_RE.test(targetPath)
}

export function isBundledAppDaemon(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  execPath: string,
): boolean {
  return platform === "darwin" && env.RUDDER_BUNDLED_APP === "1" && extractAppBundlePath(execPath) !== null
}

async function defaultPathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function runWithTimeout(argv: string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string }> {
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  } catch {
    return { exitCode: -1, stdout: "" }
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill()
    } catch {
      // Already exited.
    }
  }, timeoutMs)
  timer.unref?.()
  try {
    const stdoutPromise = proc.stdout && typeof proc.stdout !== "number"
      ? new Response(proc.stdout).text().catch(() => "")
      : Promise.resolve("")
    const [stdout, exitCode] = await Promise.all([stdoutPromise, proc.exited])
    return { exitCode: timedOut ? -1 : exitCode, stdout }
  } finally {
    clearTimeout(timer)
  }
}

async function defaultFindInstalledApps(
  bundleId: string,
  pathExists: (path: string) => Promise<boolean>,
): Promise<string[]> {
  const result = await runWithTimeout(
    ["/usr/bin/mdfind", `kMDItemCFBundleIdentifier == '${bundleId}'`],
    SUBPROCESS_TIMEOUT_MS,
  )
  const candidates = new Set<string>()
  if (result.exitCode === 0) {
    for (const line of result.stdout.split("\n")) {
      const trimmed = line.trim()
      if (trimmed.endsWith(".app") && !isTrashedPath(trimmed)) candidates.add(trimmed)
    }
  }
  if (candidates.size === 0) {
    for (const standard of ["/Applications/Rudder.app", join(homedir(), "Applications", "Rudder.app")]) {
      candidates.add(standard)
    }
  }
  const found: string[] = []
  for (const candidate of candidates) {
    if (!isTrashedPath(candidate) && (await pathExists(candidate))) found.push(candidate)
  }
  return found
}

async function defaultBootout(label: string): Promise<void> {
  const uid = process.getuid?.()
  if (uid === undefined) return
  await runWithTimeout(["/bin/launchctl", "bootout", `gui/${uid}/${label}`], SUBPROCESS_TIMEOUT_MS)
}

export type BundledAppWatchdogOptions = {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  execPath?: string
  label?: string
  intervalMs?: number
  requiredMisses?: number
  pathExists?: (path: string) => Promise<boolean>
  findInstalledApps?: (bundleId: string) => Promise<string[]>
  bootout?: (label: string) => Promise<void>
  onRemoved: (reason: string) => void
  log?: (line: string) => void
}

export type BundledAppWatchdog = {
  stop(): void
  checkOnce(): Promise<void>
}

export function startBundledAppWatchdog(options: BundledAppWatchdogOptions): BundledAppWatchdog {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const execPath = options.execPath ?? process.execPath
  if (!isBundledAppDaemon(platform, env, execPath)) {
    return { stop() {}, async checkOnce() {} }
  }
  const bundlePath = extractAppBundlePath(execPath)
  if (!bundlePath) return { stop() {}, async checkOnce() {} }
  const label = options.label || env.RUDDER_LAUNCHD_LABEL || DEFAULT_LABEL
  const intervalMs = options.intervalMs ?? 60_000
  const movedBackoffMs = options.intervalMs ?? 30 * 60_000
  const requiredMisses = Math.max(1, options.requiredMisses ?? 2)
  const pathExists = options.pathExists ?? defaultPathExists
  const findInstalledApps = options.findInstalledApps ?? ((id) => defaultFindInstalledApps(id, pathExists))
  const bootout = options.bootout ?? defaultBootout
  const log = options.log ?? ((line: string) => console.log(line))

  let stopped = false
  let inFlight = false
  let consecutiveMisses = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  const schedule = (delayMs: number) => {
    if (stopped) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void checkOnce()
    }, delayMs)
    timer.unref?.()
  }

  const stop = () => {
    stopped = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const checkOnce = async () => {
    if (stopped || inFlight) return
    inFlight = true
    let nextDelayMs = intervalMs
    try {
      const bundleGone =
        isTrashedPath(bundlePath) || !(await pathExists(bundlePath)) || !(await pathExists(execPath))
      if (!bundleGone) {
        consecutiveMisses = 0
        return
      }
      const others = (await findInstalledApps(APP_BUNDLE_ID).catch(() => [] as string[])).filter(
        (path) => !isTrashedPath(path),
      )
      if (others.length > 0) {
        consecutiveMisses = 0
        nextDelayMs = movedBackoffMs
        return
      }
      consecutiveMisses += 1
      if (consecutiveMisses < requiredMisses || stopped) return
      stop()
      log(`rudderd: bundled Rudder.app removed or trashed; unloading ${label} and shutting down`)
      let raceTimer: ReturnType<typeof setTimeout> | null = null
      try {
        await Promise.race([
          Promise.resolve().then(() => bootout(label)).catch(() => undefined),
          new Promise<void>((resolve) => {
            raceTimer = setTimeout(resolve, BOOTOUT_RACE_MS)
            raceTimer.unref?.()
          }),
        ])
      } finally {
        if (raceTimer !== null) clearTimeout(raceTimer)
      }
      options.onRemoved("app-removed")
    } finally {
      inFlight = false
      schedule(nextDelayMs)
    }
  }

  schedule(intervalMs)

  return { stop, checkOnce }
}
