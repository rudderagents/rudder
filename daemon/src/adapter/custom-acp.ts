import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createAcpCoreAdapter } from "./acp/core"
import { DEFAULT_ACP_DIALECT } from "./acp/dialect"
import type { AgentManifest, UpgradeRule } from "./core/manifest"
import { ACP_ASK, capabilityModes } from "./modes"
import {
  AGENT_BRAND_COLOR_HINTS,
  type AgentBrandColorHint,
  type AgentCapabilities,
  type AgentSpec,
  type ProcessRuntimePolicy,
} from "./types"

export const DEFAULT_CUSTOM_AGENTS_PATH = join(homedir(), ".config", "rudder", "agents.json")

const CUSTOM_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/
const VALID_USAGE_MODES = new Set<AgentCapabilities["usage"]>(["none", "tokens", "context", "both"])
const VALID_MODEL_MODES = new Set<AgentCapabilities["models"]>(["dynamic", "static"])
const RUNTIME_POLICY_FIELDS = new Set<keyof ProcessRuntimePolicy>([
  "processIdleMs",
  "maxAgeMs",
  "memorySoftBytes",
  "memoryHardBytes",
  "hardBreachSamples",
  "silentStallMs",
  "watchdogIntervalMs",
  "listTimeoutMs",
])
const BOOLEAN_CAPABILITY_FIELDS = ["reasoning", "interrupt", "plan", "question", "efforts", "images"] as const

export type CustomAcpLoadOptions = {
  /** Overrides `RUDDER_AGENTS_CONFIG` / default path; pass `null` to skip reading disk config. */
  path?: string | null
  /** Agent ids already claimed by built-in or earlier manifests that custom entries must not shadow. */
  reservedIds?: ReadonlySet<string>
  /** Warning sink for malformed config files or skipped entries (defaults to `console.warn`). */
  warn?: (message: string) => void
}

/** Resolves the local custom ACP config path; returns `undefined` when explicitly disabled with `null`. */
export function resolveCustomAgentsPath(explicitPath?: string | null): string | undefined {
  if (explicitPath === null) return undefined
  if (typeof explicitPath === "string") {
    const trimmed = explicitPath.trim()
    return trimmed || undefined
  }
  const fromEnv = process.env.RUDDER_AGENTS_CONFIG?.trim()
  return fromEnv || DEFAULT_CUSTOM_AGENTS_PATH
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseEnv(
  raw: unknown,
  id: string,
  warn: (message: string) => void,
): Record<string, string> | undefined | "invalid" {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) {
    warn(`custom-acp(${id}): env must be a JSON object of string values`)
    return "invalid"
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!key.trim() || typeof value !== "string") {
      warn(`custom-acp(${id}): env entry "${key}" must have a non-empty key and string value`)
      return "invalid"
    }
    env[key] = value
  }
  return Object.keys(env).length > 0 ? env : undefined
}

function parseRuntimePolicy(
  raw: unknown,
  id: string,
  warn: (message: string) => void,
): Partial<ProcessRuntimePolicy> | undefined | "invalid" {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) {
    warn(`custom-acp(${id}): runtime must be an object of positive numeric limits`)
    return "invalid"
  }
  const policy: Partial<ProcessRuntimePolicy> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!RUNTIME_POLICY_FIELDS.has(key as keyof ProcessRuntimePolicy)) {
      warn(`custom-acp(${id}): unknown runtime policy field "${key}"`)
      return "invalid"
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      warn(`custom-acp(${id}): runtime.${key} must be a positive finite number`)
      return "invalid"
    }
    if (key === "hardBreachSamples" && (!Number.isInteger(value) || value < 1)) {
      warn(`custom-acp(${id}): runtime.hardBreachSamples must be an integer >= 1`)
      return "invalid"
    }
    policy[key as keyof ProcessRuntimePolicy] = value
  }
  return Object.keys(policy).length > 0 ? policy : undefined
}

function parseUpgradeRules(
  raw: unknown,
  id: string,
  warn: (message: string) => void,
): UpgradeRule[] | undefined | "invalid" {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    warn(`custom-acp(${id}): upgradeRules must be an array of [marker, command] pairs`)
    return "invalid"
  }
  const rules: UpgradeRule[] = []
  for (const pair of raw) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      typeof pair[1] !== "string" ||
      !pair[0].trim() ||
      !pair[1].trim()
    ) {
      warn(`custom-acp(${id}): each upgradeRules entry must be [nonEmptyMarker, nonEmptyCommand]`)
      return "invalid"
    }
    rules.push([pair[0].trim(), pair[1].trim()])
  }
  return rules.length > 0 ? rules : undefined
}

function parseCapabilities(raw: unknown, id: string, warn: (message: string) => void): AgentCapabilities {
  const base: AgentCapabilities = {
    reasoning: true,
    steer: false,
    interrupt: true,
    plan: true,
    question: false,
    usage: "none",
    models: "dynamic",
    efforts: false,
    modesNamedByAgent: true,
    historyPaging: "whole",
    ...capabilityModes([ACP_ASK]),
  }
  if (raw === undefined) return base
  if (!isPlainObject(raw)) {
    warn(`custom-acp(${id}): capabilities must be an object; falling back to defaults`)
    return base
  }
  if (raw.steer === true) {
    // Tier 3 pure-ACP agents must not advertise unverified mid-turn steering.
    warn(`custom-acp(${id}): steer=true is disabled for local custom ACP agents`)
  }
  for (const key of BOOLEAN_CAPABILITY_FIELDS) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value === "boolean") base[key] = value
    else warn(`custom-acp(${id}): capabilities.${key} must be boolean; using default`)
  }
  if (raw.usage !== undefined) {
    if (typeof raw.usage === "string" && VALID_USAGE_MODES.has(raw.usage as AgentCapabilities["usage"])) {
      base.usage = raw.usage as AgentCapabilities["usage"]
    } else {
      warn(`custom-acp(${id}): invalid capabilities.usage "${String(raw.usage)}"`)
    }
  }
  if (raw.models !== undefined) {
    if (typeof raw.models === "string" && VALID_MODEL_MODES.has(raw.models as AgentCapabilities["models"])) {
      base.models = raw.models as AgentCapabilities["models"]
    } else {
      warn(`custom-acp(${id}): invalid capabilities.models "${String(raw.models)}"`)
    }
  }
  return { ...base, steer: false, modesNamedByAgent: true, historyPaging: "whole" }
}

function parseEntry(
  raw: unknown,
  index: number,
  reservedIds: ReadonlySet<string>,
  seenIds: Set<string>,
  warn: (message: string) => void,
): AgentManifest | undefined {
  if (!isPlainObject(raw)) {
    warn(`custom-acp[${index}]: entry must be a JSON object`)
    return undefined
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : ""
  if (!CUSTOM_ID_PATTERN.test(id)) {
    warn(`custom-acp[${index}]: invalid id "${String(raw.id)}" (must match ${CUSTOM_ID_PATTERN.source})`)
    return undefined
  }
  if (reservedIds.has(id) || seenIds.has(id)) {
    warn(`custom-acp(${id}): duplicate or reserved id; skipping`)
    return undefined
  }
  const label = typeof raw.label === "string" ? raw.label.trim() : ""
  if (!label) {
    warn(`custom-acp(${id}): missing non-empty label`)
    return undefined
  }
  if (
    !Array.isArray(raw.command) ||
    raw.command.length === 0 ||
    !raw.command.every((part): part is string => typeof part === "string") ||
    !raw.command[0].trim()
  ) {
    warn(`custom-acp(${id}): command must be a non-empty string array starting with an executable`)
    return undefined
  }
  const command = raw.command.map((part, partIndex) => (partIndex === 0 ? part.trim() : part))

  let monogram: string | undefined
  if (raw.monogram !== undefined) {
    if (typeof raw.monogram === "string" && raw.monogram.trim() && raw.monogram.trim().length <= 4) {
      monogram = raw.monogram.trim()
    } else {
      warn(`custom-acp(${id}): monogram must be 1..4 non-empty characters; omitting`)
    }
  }

  let brandColorHint: AgentBrandColorHint = "neutral"
  if (raw.brandColorHint !== undefined) {
    if (
      typeof raw.brandColorHint === "string" &&
      AGENT_BRAND_COLOR_HINTS.includes(raw.brandColorHint as AgentBrandColorHint)
    ) {
      brandColorHint = raw.brandColorHint as AgentBrandColorHint
    } else {
      warn(`custom-acp(${id}): unknown brandColorHint "${String(raw.brandColorHint)}"; defaulting to "neutral"`)
    }
  }

  let loginCommand: string | undefined
  if (raw.loginCommand !== undefined) {
    if (typeof raw.loginCommand === "string" && raw.loginCommand.trim()) loginCommand = raw.loginCommand.trim()
    else warn(`custom-acp(${id}): loginCommand must be a non-empty string; ignoring`)
  }

  const env = parseEnv(raw.env, id, warn)
  if (env === "invalid") return undefined

  const runtimePolicy = parseRuntimePolicy(raw.runtime, id, warn)
  if (runtimePolicy === "invalid") return undefined

  const upgradeRules = parseUpgradeRules(raw.upgradeRules, id, warn)
  if (upgradeRules === "invalid") return undefined

  const capabilities = parseCapabilities(raw.capabilities, id, warn)
  seenIds.add(id)

  const spec: AgentSpec = {
    id,
    label,
    transport: "acp",
    experimental: true,
    ...(monogram ? { monogram } : {}),
    brandColorHint,
    capabilities,
  }

  return {
    spec,
    command,
    dialect: DEFAULT_ACP_DIALECT,
    source: "custom",
    ...(loginCommand ? { loginCommand } : {}),
    ...(upgradeRules ? { upgradeRules } : {}),
    ...(runtimePolicy ? { runtimePolicy } : {}),
    create: (resolvedSpec, argv, deps) =>
      createAcpCoreAdapter({
        spec: resolvedSpec,
        command: argv,
        dialect: DEFAULT_ACP_DIALECT,
        ...(env ? { env } : {}),
        ...(runtimePolicy ? { runtimePolicy } : {}),
        ...(deps?.upstreamInteraction ? { upstreamInteraction: deps.upstreamInteraction } : {}),
        diskVersion: deps?.diskVersion,
        lifecycleLog: deps?.lifecycleLog,
      }),
  }
}

/**
 * Loads validated local Tier 3 custom ACP manifests from `~/.config/rudder/agents.json`
 * (or `RUDDER_AGENTS_CONFIG`). Missing or invalid configs degrade gracefully without crashing the daemon.
 */
export function loadCustomAcpManifests(options: CustomAcpLoadOptions = {}): AgentManifest[] {
  const path = resolveCustomAgentsPath(options.path)
  if (!path) return []
  const warn = options.warn ?? ((message: string) => console.warn(message))

  let rawText: string
  try {
    rawText = readFileSync(path, "utf8") // hotpath-lint: allow(no-sync-fs-hotpath) startup-only load of custom agents.json in AgentRegistry init
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return []
    warn(`custom-acp: failed reading ${path}: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    warn(`custom-acp: malformed JSON in ${path}: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }

  const entries = Array.isArray(parsed)
    ? parsed
    : isPlainObject(parsed) && Array.isArray(parsed.agents)
      ? parsed.agents
      : undefined
  if (!entries) {
    warn(`custom-acp: ${path} must be a JSON array or {"agents": [...]}`)
    return []
  }

  const reservedIds = options.reservedIds ?? new Set<string>()
  const seenIds = new Set<string>()
  const manifests: AgentManifest[] = []
  for (let index = 0; index < entries.length; index++) {
    const manifest = parseEntry(entries[index], index, reservedIds, seenIds, warn)
    if (manifest) manifests.push(manifest)
  }
  return manifests
}
