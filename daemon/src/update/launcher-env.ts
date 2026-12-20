import { isAbsolute } from "node:path"

/** Launcher ABIs this runtime understands (Global Constraints). */
export const SUPPORTED_LAUNCHER_ABI: readonly number[] = [1]

/** Ephemeral env vars injected per launch by rudder-launcher; never persist them into service plists or tasks. */
export const EPHEMERAL_LAUNCHER_ENV: ReadonlySet<string> = new Set([
  "RUDDER_LAUNCHER",
  "RUDDER_LAUNCHER_ABI",
  "RUDDER_LAUNCHER_SEED",
  "RUDDER_RUNTIME_SOURCE",
])

export type LauncherEnv = { launcher: string; abi: number; source: "current" | "seed"; seed: string | null }

/**
 * What the Rust launcher exports to the runtime it execs. Null when this process was not started by a supported launcher:
 * RUDDER_LAUNCHER unset or relative, or an ABI this runtime does not know.
 */
export function launcherEnv(env: Record<string, string | undefined> = process.env): LauncherEnv | null {
  const launcher = env.RUDDER_LAUNCHER?.trim()
  if (!launcher || !isAbsolute(launcher)) return null
  const abiText = env.RUDDER_LAUNCHER_ABI?.trim()
  if (!abiText || !/^[0-9]+$/.test(abiText)) return null
  const abi = Number(abiText)
  if (!SUPPORTED_LAUNCHER_ABI.includes(abi)) return null
  const seed = env.RUDDER_LAUNCHER_SEED?.trim()
  return {
    launcher,
    abi,
    source: env.RUDDER_RUNTIME_SOURCE?.trim() === "current" ? "current" : "seed",
    seed: seed && isAbsolute(seed) ? seed : null,
  }
}
