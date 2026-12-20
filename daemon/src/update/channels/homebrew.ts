import { constants } from "node:fs"
import { access } from "node:fs/promises"
import { join } from "node:path"
import type { TerminalLocale } from "../../qr"
import { FORMULA_URL, compareVersions, formulaVersion, installChannel, upgradeCommand } from "../../update-check"
import type { ApplyResult, CanApply, Channel, ChannelContext } from "./index"

const BREW_TIMEOUT_MS = 10 * 60_000
const LOCK_RETRY_MS = 30 * 60_000
const FORMULA_TIMEOUT_MS = 3000
const FORMULA = "rudderagents/tap/rudder"

async function findBrew(pathEnv: string | undefined): Promise<string | null> {
  for (const dir of (pathEnv ?? "").split(":")) {
    if (!dir) continue
    const candidate = join(dir, "brew")
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // Not in this PATH segment.
    }
  }
  return null
}

export function createHomebrewChannel(ctx: ChannelContext): Channel {
  const supervised = () => ctx.platform !== "linux" || Boolean(ctx.env.INVOCATION_ID)

  async function canApply(): Promise<CanApply> {
    if (!(await findBrew(ctx.env.PATH))) return { ok: false, reason: "noBrew" }
    if (!supervised()) return { ok: false, reason: "noSupervisor" }
    if (!(await ctx.isServiceOwner())) return { ok: false, reason: "notServiceOwner" }
    return { ok: true }
  }

  async function published(target: string, signal: AbortSignal): Promise<boolean> {
    try {
      const url = ctx.env.RUDDER_UPDATE_FORMULA_URL ?? FORMULA_URL
      const res = await ctx.fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(FORMULA_TIMEOUT_MS)]) })
      if (!res.ok) return false
      const published = formulaVersion(await res.text())
      // A formula that already moved past the target also has the target's fixes.
      return published !== null && compareVersions(published, target) >= 0
    } catch {
      // Cannot confirm the formula: treat as not yet published and retry later.
      return false
    }
  }

  return {
    kind: "homebrew",
    detect: () => installChannel(ctx.execPath) === "homebrew",
    canApply,
    async apply(target, signal): Promise<ApplyResult> {
      const brew = await findBrew(ctx.env.PATH)
      if (!brew) return { kind: "failed", reason: "noBrew" }
      if (!(await published(target, signal))) return { kind: "retryLater", afterMs: LOCK_RETRY_MS, reason: "notPublished" }
      const env: Record<string, string> = {}
      for (const [key, value] of Object.entries(ctx.env)) if (value !== undefined) env[key] = value
      Object.assign(env, { HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_ENV_HINTS: "1" })
      for (const argv of [[brew, "update", "--quiet"], [brew, "upgrade", FORMULA]]) {
        const out = await ctx.spawn(argv, { env, timeoutMs: BREW_TIMEOUT_MS, signal })
        if (out.timedOut) return { kind: "failed", reason: "timeout" }
        if (/already locked|Another active Homebrew/i.test(out.stderr)) return { kind: "retryLater", afterMs: LOCK_RETRY_MS, reason: "brewLocked" }
        if (out.exitCode !== 0) {
          const last = out.stderr.trim().split("\n").pop() ?? ""
          return { kind: "failed", reason: (last || `exit ${out.exitCode}`).slice(0, 200) }
        }
      }
      return { kind: "applied" }
    },
    manualCommand: (_locale: TerminalLocale) => upgradeCommand("homebrew"),
  }
}
