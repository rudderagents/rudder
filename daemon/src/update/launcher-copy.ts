import { copyFile as fsCopyFile, rename as fsRename } from "node:fs/promises"
import { win32 } from "node:path"
import { compareVersions } from "../update-check"

/** Structural subset of channels/index.ts SpawnFn (as extended with captureStdout), so this file stands alone. */
export type LauncherProbeSpawn = (
  argv: string[],
  opts: { env: Record<string, string>; timeoutMs: number; signal: AbortSignal; captureStdout?: boolean },
) => Promise<{ exitCode: number | null; stderr: string; stdout?: string; timedOut: boolean }>

const PROBE_TIMEOUT_MS = 2000
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/

/** The launcher shipped next to the seed runtime: seed = `<pkg>\runtime\rudder.exe`, launcher = `<pkg>\rudder.exe`. */
export function packagedLauncher(seed: string): string {
  return win32.join(win32.dirname(seed), "..", "rudder.exe")
}

async function launcherVersion(exe: string, spawn: LauncherProbeSpawn, env: Record<string, string>): Promise<string> {
  const result = await spawn([exe, "--launcher-version"], {
    env,
    timeoutMs: PROBE_TIMEOUT_MS,
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS + 500),
    captureStdout: true,
  })
  const version = (result.stdout ?? "").trim()
  if (result.timedOut || result.exitCode !== 0 || !VERSION.test(version)) {
    throw new Error(`${exe} --launcher-version gave exit ${result.exitCode}, ${JSON.stringify(version)}`)
  }
  return version
}

/**
 * Brings the running launcher copy in RUDDER_HOME\bin up to the version shipped in the package. A running .exe cannot be
 * overwritten but can be renamed, so the old copy moves aside (the launcher deletes `.old` on its next start) and the
 * new one takes its name. Never throws: a failed refresh keeps the copy that works.
 */
export async function refreshLauncherCopy(opts: {
  copy: string
  packaged: string
  spawn: LauncherProbeSpawn
  env?: Record<string, string>
  rename?: (from: string, to: string) => Promise<void>
  copyFile?: (from: string, to: string) => Promise<void>
  log?: (line: string) => void
}): Promise<"fresh" | "refreshed" | "skipped"> {
  const rename = opts.rename ?? fsRename
  const copyFile = opts.copyFile ?? fsCopyFile
  const log = opts.log ?? console.log
  const env = opts.env ?? Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined))
  const aside = `${opts.copy}.old`
  let moved = false
  try {
    const [have, shipped] = await Promise.all([launcherVersion(opts.copy, opts.spawn, env), launcherVersion(opts.packaged, opts.spawn, env)])
    if (compareVersions(shipped, have) <= 0) return "fresh"
    await rename(opts.copy, aside)
    moved = true
    await copyFile(opts.packaged, opts.copy)
    log(`launcher copy refreshed ${have} -> ${shipped}`)
    return "refreshed"
  } catch (error) {
    if (moved) await rename(aside, opts.copy).catch(() => {})
    log(`launcher copy refresh skipped: ${error instanceof Error ? error.message : String(error)}`)
    return "skipped"
  }
}
