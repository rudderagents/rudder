import { BUILTIN_AGENT_META } from "./core/builtin-metadata"
import type { UpgradeRule } from "./core/manifest"

// v83: the command that upgrades an agent CLI the way it was installed, read from the binary's resolved path
// (realpath: the npm, Homebrew and native installers all put a link in a bin folder). Unknown → undefined, and the
// phone words a plain "upgrade to x or later" instead of guessing a command.
export function upgradeCommandFor(
  agent: string,
  resolvedPath: string | undefined,
  rules: readonly UpgradeRule[] | undefined = BUILTIN_AGENT_META[agent]?.upgradeRules,
): string | undefined {
  if (!resolvedPath) return undefined
  return rules?.find(([marker]) => resolvedPath.includes(marker))?.[1]
}
