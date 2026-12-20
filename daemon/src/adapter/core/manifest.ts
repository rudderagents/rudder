import type { AcpDialect } from "../acp/dialect"
import type { ProcessLifecycleLog } from "../process-supervisor"
import type { UpstreamInteractionProvider } from "../upstream-interaction"
import type {
  AgentAdapter,
  AgentBrandColorHint,
  AgentSpec,
  Availability,
  ProcessRuntimePolicy,
} from "../types"

/** Binary realpath substring rule and the package upgrade command that matches it. */
export type UpgradeRule = readonly [marker: string, command: string]

/** Behavioral capability flags read by daemon services without hardcoding per-agent IDs. */
export type AgentBehaviorFlags = {
  /** Unscoped `handoff.list` scans known workspace directories (Qwen). */
  externalListNeedsWorkspaceScan?: boolean
  /** Native rewind records `keepThrough` as `native_resume_at` (Claude). */
  rewindTracksResumeAt?: boolean
  /** Inherits legacy daemon `default_model` meta when session has no explicit model (Claude). */
  usesLegacyDefaultModel?: boolean
  /** Compaction `tokensAfter` is only an estimate and must not overwrite stored context usage (pi). */
  compactionTokensAfterIsEstimate?: boolean
}

/** Pure static per-agent metadata shared across registry, error classification, upgrade hints, and session services. */
export type AgentStaticMeta = AgentBehaviorFlags & {
  monogram?: string
  brandColorHint?: AgentBrandColorHint
  loginCommand?: string
  upgradeRules?: readonly UpgradeRule[]
  runtimePolicy?: Partial<ProcessRuntimePolicy>
}

export type DetectCacheOptions = {
  /** How long an answer holds. */
  ttlMs?: number
  /** How long an "available" answer holds; defaults to ttlMs. */
  availableTtlMs?: number
  /** Read on every call; a different value from the cached answer's drops it (binary or credentials changed). */
  stamp?: () => string
}

export type CachedDetect = (() => Promise<Availability>) & { forget(): void }

export type AgentManifestDeps = {
  diskVersion?: () => string | undefined
  runtimePolicy?: Partial<ProcessRuntimePolicy>
  lifecycleLog?: ProcessLifecycleLog
  upstreamInteraction?: UpstreamInteractionProvider
}

/** Single-point declarative definition of a built-in or custom Rudder agent adapter. */
export type AgentManifest = AgentBehaviorFlags & {
  spec: AgentSpec
  /** Launch line; `command[0]` is looked up on PATH for availability and version checks. */
  command: string[]
  create: (spec: AgentSpec, command: string[], deps?: AgentManifestDeps) => AgentAdapter
  loginCommand?: string
  upgradeRules?: readonly UpgradeRule[]
  runtimePolicy?: Partial<ProcessRuntimePolicy>
  watchedBinaryFiles?: () => readonly string[]
  detectCache?: DetectCacheOptions
  deferInitialDetect?: boolean
  dialect?: AcpDialect
  source?: "builtin" | "custom"
}
