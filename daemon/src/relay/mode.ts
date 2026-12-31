import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** `rudder relay on|off` writes this in RUDDER_HOME. The environment variable overrides it. */
export const RELAY_MODE_FILE = "relay-mode"

export function readRelayMode(dataDir: string): "on" | "off" | null {
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) startup/CLI read of RUDDER_HOME/relay-mode setting
    const text = readFileSync(join(dataDir, RELAY_MODE_FILE), "utf8").trim().toLowerCase()
    return text === "on" || text === "off" ? text : null
  } catch {
    return null
  }
}

export function writeRelayMode(dataDir: string, mode: "on" | "off"): void {
  // hotpath-lint: allow(no-sync-fs-hotpath) user-triggered CLI/setup relay on/off config directory creation
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  // hotpath-lint: allow(no-sync-fs-hotpath) user-triggered relay on/off config write
  writeFileSync(join(dataDir, RELAY_MODE_FILE), `${mode}\n`, { mode: 0o600 })
}

export type RelayModeTarget<Identity, State = string> = {
  setRelay: (
    relay: {
      bases: string[]
      discovered: boolean
      identity: Identity
      onState: (base: string, state: State) => void
      onUpgradeRequired: () => void
    } | null,
  ) => void
  setAllowedBlobBases: (bases: string[]) => void
}

/** Keeps relay connections, blob base allowlist, and upgrade-required hook synchronized across runtime mode toggles. */
export function applyRelayRuntimeMode<Identity, State = string>(
  mode: "on" | "off",
  target: RelayModeTarget<Identity, State>,
  opts: {
    identity?: Identity
    bases?: string[]
    onState: (base: string, state: State) => void
    onUpgradeRequired: () => void
  },
): string[] {
  if (mode === "off") {
    target.setRelay(null)
    target.setAllowedBlobBases([])
    return []
  }
  const nextBases = opts.bases ?? []
  target.setAllowedBlobBases(nextBases)
  target.setRelay({
    bases: nextBases,
    discovered: true,
    identity: opts.identity!,
    onState: opts.onState,
    onUpgradeRequired: opts.onUpgradeRequired,
  })
  return nextBases
}
