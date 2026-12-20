/**
 * Pinned Ed25519 release public keys (32 raw bytes, base64): [primary, offline backup].
 * Private halves stay only on the owner's signing host / cold backup, never in git or CI.
 */
export const RELEASE_PUBKEYS: readonly string[] = [
  "F1j9JSWbnV1upKUc2hEOBYo5gZsYG6ZGpSYAulKBWxg=",
  "oU0GWcs9kzGIrXOGjupRpVo59fIrWcVwIDX6GijJ36M=",
]

export const MANIFEST_URL = "https://rudderagents.com/releases/manifest.json"

/** RUDDER_UPDATE_MANIFEST_URL points the check at another site (the acceptance script's local one); unset means the pinned URL. */
export function manifestUrl(env: Record<string, string | undefined> = process.env): string {
  return env.RUDDER_UPDATE_MANIFEST_URL?.trim() || MANIFEST_URL
}

/** RUDDER_UPDATE_PUBKEYS (comma-separated base64) overrides the pinned list; invalid entries are skipped. */
export function releasePubkeys(env: Record<string, string | undefined> = process.env): Uint8Array[] {
  const override = env.RUDDER_UPDATE_PUBKEYS?.trim()
  const list = override ? override.split(",").map((s) => s.trim()) : [...RELEASE_PUBKEYS]
  const out: Uint8Array[] = []
  for (const b64 of list) {
    const bytes = Uint8Array.from(Buffer.from(b64, "base64"))
    if (bytes.length === 32) out.push(bytes)
  }
  return out
}

/** Apple Developer team that signs the macOS runtime. */
export const APPLE_TEAM_ID = "RU6YBAV7ZA"

/** Authenticode certificate thumbprints accepted for Windows runtimes; empty this phase, so Windows skips the check. */
export const WINDOWS_PUBLISHER_THUMBPRINTS: readonly string[] = []

/** RUDDER_UPDATE_TEAM_ID overrides the team for tests; `-` accepts an ad-hoc signature (the strict verify still runs). */
export function expectedTeamId(env: Record<string, string | undefined> = process.env): string {
  return env.RUDDER_UPDATE_TEAM_ID?.trim() || APPLE_TEAM_ID
}

const OVERRIDE_VARS = ["RUDDER_UPDATE_PUBKEYS", "RUDDER_UPDATE_MANIFEST_URL", "RUDDER_UPDATE_FORMULA_URL", "RUDDER_UPDATE_TEAM_ID"] as const

/**
 * One warning per update override that is set. They exist for tests, but a LaunchAgent plist or shell profile can carry
 * them into a real install, where they would redirect or re-key updates; this makes that visible at startup.
 */
export function updateOverrideWarnings(env: Record<string, string | undefined> = process.env): string[] {
  return OVERRIDE_VARS.filter((name) => env[name]?.trim()).map(
    (name) => `${name} is set: automatic updates use a non-default ${name === "RUDDER_UPDATE_PUBKEYS" ? "signing key list" : name === "RUDDER_UPDATE_TEAM_ID" ? "code-signing team" : "source"}. Unset it unless this is a test install.`,
  )
}
