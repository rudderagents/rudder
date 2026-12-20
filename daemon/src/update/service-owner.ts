import { realpath as fsRealpath } from "node:fs/promises"
import { homedir } from "node:os"
import { DEFAULT_LABEL, servicePaths } from "../launchd"

export type ServiceOwnerDeps = {
  platform: NodeJS.Platform
  env: Record<string, string | undefined>
  execPath: string
  realpath?: (path: string) => Promise<string>
  /** macOS: the ProgramArguments of the installed LaunchAgent, or null when it is not installed or unreadable. */
  readServiceArguments: () => Promise<string[] | null>
}

/**
 * Only the process the OS service runs may apply updates (Homebrew plus the App on one Mac must not both upgrade).
 * macOS: this binary is one the LaunchAgent starts. Linux: systemd started it (INVOCATION_ID). Windows: always.
 */
export function createIsServiceOwner(deps: ServiceOwnerDeps): () => Promise<boolean> {
  const resolve = deps.realpath ?? fsRealpath
  const real = async (path: string): Promise<string> => {
    try {
      return await resolve(path)
    } catch {
      return path
    }
  }
  return async () => {
    if (deps.platform === "win32") return true
    if (deps.platform === "linux") return Boolean(deps.env.INVOCATION_ID)
    if (deps.platform !== "darwin") return false
    const args = await deps.readServiceArguments().catch(() => null)
    if (!args) return false
    const mine = await real(deps.execPath)
    // The plist may wrap the program in a login shell, so any argument that is this executable counts.
    for (const arg of args) if (arg.startsWith("/") && (await real(arg)) === mine) return true
    return false
  }
}

/** Reads the installed plist with plutil (async, argv only); null on any failure. */
export async function readLaunchAgentArguments(env: Record<string, string | undefined> = process.env): Promise<string[] | null> {
  const plist = servicePaths(homedir(), env.RUDDER_LAUNCHD_LABEL ?? DEFAULT_LABEL).plist
  try {
    const proc = Bun.spawn(["/usr/bin/plutil", "-convert", "json", "-o", "-", plist], { stdout: "pipe", stderr: "ignore", stdin: "ignore" })
    const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    if (code !== 0) return null
    const args = (JSON.parse(text) as { ProgramArguments?: unknown }).ProgramArguments
    return Array.isArray(args) ? args.filter((a): a is string => typeof a === "string") : null
  } catch {
    return null
  }
}
