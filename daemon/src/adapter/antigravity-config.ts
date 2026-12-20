import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { PermissionLock } from "./types"

/**
 * agy's `toolPermission: "always-proceed"` wins over its ACP mode: "default" then edits and runs without asking (agy
 * 1.5.24, raw ACP probe 2026-12-05). What it does still ask goes to the phone.
 */
export function antigravityPermissionLock(home = join(homedir(), ".gemini", "antigravity-cli")): PermissionLock | undefined {
  const path = join(home, "settings.json")
  try {
    const settings = JSON.parse(readFileSync(path, "utf8")) as { toolPermission?: unknown }
    return settings.toolPermission === "always-proceed" ? { mode: "always-approve", source: path, asksStill: true } : undefined
  } catch {
    return undefined
  }
}
