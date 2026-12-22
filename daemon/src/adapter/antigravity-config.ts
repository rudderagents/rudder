import { readFileSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { PermissionLock } from "./types"

const agyLockCache = new Map<string, { mtimeMs: number; size: number; lock: PermissionLock | undefined }>()

/**
 * agy's `toolPermission: "always-proceed"` wins over its ACP mode: "default" then edits and runs without asking (agy
 * 1.5.24, raw ACP probe 2026-12-05). What it does still ask goes to the phone.
 */
export function antigravityPermissionLock(home = join(homedir(), ".gemini", "antigravity-cli")): PermissionLock | undefined {
  const path = join(home, "settings.json")
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) sync helper kept for tests; runtime detect() uses antigravityPermissionLockAsync
    const settings = JSON.parse(readFileSync(path, "utf8")) as { toolPermission?: unknown }
    return settings.toolPermission === "always-proceed" ? { mode: "always-approve", source: path, asksStill: true } : undefined
  } catch {
    return undefined
  }
}

/** Async `(mtimeMs, size)`-cached variant of `antigravityPermissionLock` for runtime `detect()`. */
export async function antigravityPermissionLockAsync(home = join(homedir(), ".gemini", "antigravity-cli")): Promise<PermissionLock | undefined> {
  const path = join(home, "settings.json")
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(path)
  } catch {
    agyLockCache.delete(path)
    return undefined
  }
  const cached = agyLockCache.get(path)
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.lock
  try {
    const settings = JSON.parse(await readFile(path, "utf8")) as { toolPermission?: unknown }
    const lock: PermissionLock | undefined = settings.toolPermission === "always-proceed" ? { mode: "always-approve", source: path, asksStill: true } : undefined
    agyLockCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, lock })
    return lock
  } catch {
    agyLockCache.delete(path)
    return undefined
  }
}
