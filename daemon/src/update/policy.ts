import { createHash } from "node:crypto"
import { compareVersions } from "../update-check"
import type { RudderdRelease } from "./manifest"
import type { BlockReason, ChannelKind, ControlState, FailureRecord, UpdateLevel } from "./types"

export type { BlockReason }

export type PolicyInput = {
  current: string
  release: RudderdRelease | null
  control: ControlState
  auto: boolean
  envAutoOff: boolean
  channel: ChannelKind
  installId: string
  failures: FailureRecord[]
  localSchemaEpoch: number
  platform: NodeJS.Platform
  /** `components.windows.enabled` of the cached manifest. */
  windowsEnabled: boolean
}

export type PolicyDecision =
  | { action: "none" }
  | { action: "auto"; target: string; level: UpdateLevel; needsQuiet: boolean }
  | { action: "remind"; target: string; level: UpdateLevel; blockedBy: BlockReason }

export type ManualGate =
  | { ok: true; target: string }
  | { ok: false; reason: "upToDate" | "halted" | "unmanaged" | "schemaEpoch" }

/** Stable 0..99 bucket per (install, version): the same install keeps its place as the percent grows. */
export function rolloutBucket(installId: string, version: string): number {
  const digest = createHash("sha256").update(`${installId}:${version}`).digest()
  return digest.readUInt32BE(0) % 100
}

function isNewer(input: PolicyInput): input is PolicyInput & { release: RudderdRelease } {
  return input.release !== null && compareVersions(input.release.version, input.current) > 0
}

// Hard stops apply to manual updates too.
function hardBlock(input: PolicyInput & { release: RudderdRelease }): "schemaEpoch" | "halted" | null {
  if (input.release.schemaEpoch < input.localSchemaEpoch) return "schemaEpoch"
  if (input.release.rollout.halted) return "halted"
  return null
}

export function decide(input: PolicyInput): PolicyDecision {
  if (!isNewer(input)) return { action: "none" }
  const { release } = input
  const target = release.version
  const level = release.level
  const remind = (blockedBy: BlockReason): PolicyDecision => ({ action: "remind", target, level, blockedBy })
  const hard = hardBlock(input)
  if (hard) return remind(hard)
  if (!input.control.autoUpdateEnabled) return remind("control")
  if (!input.auto || input.envAutoOff) return remind("autoOff")
  if (input.channel === "unmanaged") return remind("unmanaged")
  if (input.platform === "win32" && !input.windowsEnabled) return remind("windowsOff")
  if (input.failures.some((f) => f.version === target && f.attempts >= 2)) return remind("failedTwice")
  if (level === "normal" && rolloutBucket(input.installId, target) >= release.rollout.percent) return remind("notInRollout")
  return { action: "auto", target, level, needsQuiet: level !== "critical" }
}

export function manualGate(input: PolicyInput): ManualGate {
  if (!isNewer(input)) return { ok: false, reason: "upToDate" }
  const hard = hardBlock(input)
  if (hard) return { ok: false, reason: hard }
  if (input.channel === "unmanaged") return { ok: false, reason: "unmanaged" }
  return { ok: true, target: input.release.version }
}
