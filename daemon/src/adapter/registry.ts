import { statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { phoneCopy } from "../phone-copy"
import { createAcpCoreAdapter } from "./acp/core"
import { builtinAcpDialect } from "./acp/dialects"
import type { AcpAdapterOptions } from "./acp/types"
import { registerLoginCommand } from "./agent-error"
import { keychainWrittenAt, keychainWrittenAtAsync } from "./keychain"
import { createClaudeAdapter } from "./claude"
import { codexCatalogWindow, createCodexAdapter } from "./codex"
import { BUILTIN_AGENT_META } from "./core/builtin-metadata"
import type {
  AgentBehaviorFlags,
  AgentManifest,
  AgentManifestDeps,
  CachedDetect,
  DetectCacheOptions,
  UpgradeRule,
} from "./core/manifest"
import { loadCustomAcpManifests } from "./custom-acp"
import { createFakeAdapter } from "./fake"
import { antigravityPermissionLockAsync } from "./antigravity-config"
import { grokPermissionLockAsync } from "./grok-config"
import {
  ACP_ASK,
  ACP_ASK_ONLY_ID,
  ACP_EDIT,
  ACP_PLAN,
  CLAUDE_MODES,
  CODEX_MODES,
  COPILOT_BYPASS_MODE,
  CURSOR_MODE_NOTES,
  GROK_BYPASS_MODE,
  MIMO_MODE_NOTES,
  MINIMAX_MODE_NOTES,
  OPENCODE_MODES,
  PI_MODES,
  ZCODE_MODES,
  capabilityModes,
  modesForAutoApproval,
} from "./modes"
import { createOpencodeAdapter } from "./opencode"
import { createPiAdapter } from "./pi-rpc"
import { ProcessLifecycleLog } from "./process-supervisor"
import {
  type AgentAdapter,
  type AgentCapabilities,
  type Availability,
  type PermissionModeInfo,
  unavailable,
} from "./types"
import { upgradeCommandFor } from "./upgrade"
import type { UpstreamInteractionProvider } from "./upstream-interaction"
import { binaryStampCached, cachedCliVersion, type CliVersionTracker, invalidateBinaryCache, resolvedBinaryCached, versionArgv } from "./version"
import { createZCodeAdapter } from "./zcode"

export type AdapterRegistry = {
  get(agentId: string): AgentAdapter | undefined
  list(): AgentAdapter[]
  lifecycleLog?: ProcessLifecycleLog
}

export type CreateAdapterRegistryOptions = {
  /** Additional agent manifests appended after built-ins (e.g. local custom ACP configs). */
  extraManifests?: readonly AgentManifest[]
  /** Overrides `~/.config/rudder/agents.json`; pass `null` to skip reading local custom ACP configs. */
  customConfigPath?: string | null
  /** Optional per-agentId upstream interaction providers (disabled/undefined by default for all built-in agents). */
  upstreamInteractions?: Readonly<Record<string, UpstreamInteractionProvider | undefined>>
}

export const DETECT_TTL_MS = 60_000
export const NEGATIVE_DETECT_TTL_MS = 20_000
export const AVAILABLE_DETECT_TTL_MS = 30 * 60_000
// 2026-11-12 (perf-1112 R6): Claude's probe cold-starts a whole CLI (2.0–2.3 s, about 310 MB), and every hello and
// every turn asked again once the minute was up. A "yes" now holds for half an hour unless the binary or the
// credentials file changes, or a turn fails on sign-in (forgetDetect); a "no" still expires after a minute.
export const CLAUDE_DETECT_TTL_MS = AVAILABLE_DETECT_TTL_MS

const STAMP_FILE_TTL_MS = 15_000
const fileStampCache = new Map<string, { at: number; stamp: string }>()

function cachedFileStamp(path: string): string {
  const now = Date.now()
  const hit = fileStampCache.get(path)
  if (hit && now - hit.at < STAMP_FILE_TTL_MS) return hit.stamp
  let stamp = ""
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) TTL-cached stat stamp for detectCache invalidation
    const stat = statSync(path)
    stamp = `${stat.ino}:${stat.mtimeMs}:${stat.size}`
  } catch {
    stamp = ""
  }
  fileStampCache.delete(path)
  fileStampCache.set(path, { at: now, stamp })
  if (fileStampCache.size > 128) {
    const oldest = fileStampCache.keys().next().value
    if (oldest !== undefined) fileStampCache.delete(oldest)
  }
  return stamp
}

export function binaryAndFilesStamp(command: string, files: readonly string[] = []): () => string {
  return () => [
    binaryStampCached(command),
    ...files.map(cachedFileStamp),
  ].join("|")
}

/** Claude's credentials file (Linux, Windows; macOS keeps them in the Keychain) and binary, as one stamp. */
function claudeStamp(command: string): () => string {
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
  return binaryAndFilesStamp(command, [join(dir, ".credentials.json")])
}

function zcodeStamp(): string {
  const profile = join(process.env.ZCODE_DATA_BASE_DIR || homedir(), ".zcode", "v2")
  const files = [
    join(profile, "credentials.json"),
    process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || join(profile, "provider_config.json"),
  ]
  return binaryAndFilesStamp("zcode", files)()
}

// Starting point for ACP agents; each entry overrides what its recordings prove.
const ACP_BASE: AgentCapabilities = {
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

type BuiltinManifestSeed = Omit<
  AgentManifest,
  "loginCommand" | "upgradeRules" | "runtimePolicy" | keyof AgentBehaviorFlags | "source"
>

function withBuiltinMeta(manifest: BuiltinManifestSeed): AgentManifest {
  const meta = BUILTIN_AGENT_META[manifest.spec.id]
  return {
    ...manifest,
    spec: {
      ...manifest.spec,
      ...(meta?.monogram ? { monogram: meta.monogram } : {}),
      ...(meta?.brandColorHint ? { brandColorHint: meta.brandColorHint } : {}),
    },
    ...(meta?.loginCommand ? { loginCommand: meta.loginCommand } : {}),
    ...(meta?.upgradeRules ? { upgradeRules: meta.upgradeRules } : {}),
    ...(meta?.runtimePolicy ? { runtimePolicy: meta.runtimePolicy } : {}),
    ...(meta?.externalListNeedsWorkspaceScan ? { externalListNeedsWorkspaceScan: true } : {}),
    ...(meta?.rewindTracksResumeAt ? { rewindTracksResumeAt: true } : {}),
    ...(meta?.usesLegacyDefaultModel ? { usesLegacyDefaultModel: true } : {}),
    ...(meta?.compactionTokensAfterIsEstimate ? { compactionTokensAfterIsEstimate: true } : {}),
    source: "builtin",
  }
}

function acpAgent(
  id: string,
  label: string,
  command: string[],
  capabilities: AgentCapabilities,
  experimental: boolean,
  extra: Pick<
    AcpAdapterOptions,
    | "expectAgent"
    | "cumulativeUsage"
    | "chunkUsage"
    | "trailingUsageMs"
    | "sessionModelCatalog"
    | "requires"
    | "credentialFiles"
    | "credentialStamp"
    | "authMethod"
    | "permissionLock"
    | "authRetryMs"
    | "workspaceProcess"
    | "sessionProcess"
    | "externalHistory"
    | "preserveNativeIdentity"
    | "askModeIds"
    | "modeNotes"
    | "hiddenModes"
  > = {},
): AgentManifest {
  const dialect = builtinAcpDialect(id)
  const runtimePolicy = BUILTIN_AGENT_META[id]?.runtimePolicy
  return {
    ...withBuiltinMeta({
      spec: {
        id,
        label,
        transport: "acp",
        experimental,
        capabilities,
      },
      command,
      dialect,
      create: (spec, argv, deps) => {
        const policy = deps?.runtimePolicy ?? runtimePolicy
        return createAcpCoreAdapter({
          spec,
          command: argv,
          dialect,
          ...(policy ? { runtimePolicy: policy } : {}),
          ...extra,
          ...(deps?.upstreamInteraction ? { upstreamInteraction: deps.upstreamInteraction } : {}),
          diskVersion: deps?.diskVersion,
          lifecycleLog: deps?.lifecycleLog,
        })
      },
    }),
    detectCache: {
      ttlMs: DETECT_TTL_MS,
      availableTtlMs: AVAILABLE_DETECT_TTL_MS,
      stamp: binaryAndFilesStamp(command[0] ?? "", extra.credentialFiles),
    },
  }
}

const ACP_NATIVE: PermissionModeInfo = {
  id: "native",
  native: "CLI configuration",
  label: "Follow CLI",
  description: "Uses the CLI's configured permission rules.",
  risk: "caution",
}
const ACP_NATIVE_POLICY = capabilityModes([ACP_NATIVE])
// Cursor's three modes as it lists them (agent / plan / ask). None asks before an edit, so none is Rudder's "ask".
const CURSOR_POLICY = capabilityModes([
  { id: "agent", native: "agent", label: "Agent", fromAgent: true, ...CURSOR_MODE_NOTES.agent! },
  ACP_PLAN,
  { id: ACP_ASK_ONLY_ID, native: "ask", label: "Ask", fromAgent: true, ...CURSOR_MODE_NOTES.ask! },
])
// Native policy plus Plan, for agents that list a plan mode (minimax-code handshake).
const ACP_MIMO_POLICY = capabilityModes([ACP_NATIVE, ACP_PLAN])

function mainlandAcp(
  id: string,
  label: string,
  command: string[],
  expectAgent: RegExp | undefined,
  capabilities: Partial<AgentCapabilities> = {},
  extra: Pick<AcpAdapterOptions, "workspaceProcess" | "externalHistory" | "modeNotes" | "hiddenModes"> = {},
  experimental = true,
): AgentManifest {
  return {
    ...acpAgent(
      id,
      label,
      command,
      { ...ACP_BASE, reasoning: false, plan: false, ...capabilityModes([]), ...capabilities },
      experimental,
      { expectAgent, sessionModelCatalog: true, authRetryMs: 0, externalHistory: false, preserveNativeIdentity: true, ...extra },
    ),
    detectCache: {
      ttlMs: NEGATIVE_DETECT_TTL_MS,
      availableTtlMs: AVAILABLE_DETECT_TTL_MS,
      stamp: binaryAndFilesStamp(command[0] ?? ""),
    },
    deferInitialDetect: true,
  }
}

function cursorCommand(): string {
  if (resolvedBinaryCached("cursor-agent")) return "cursor-agent"
  const agent = resolvedBinaryCached("agent")
  // Grok also installs an `agent` alias, but does not serve Cursor ACP on `agent acp`.
  return agent && agent === resolvedBinaryCached("grok") ? "cursor-agent" : "agent"
}

export const BUILTIN_AGENTS: AgentManifest[] = [
  withBuiltinMeta({
    spec: {
      id: "claude",
      label: "Claude Code",
      transport: "claude",
      experimental: false,
      // The launch passes --permission-mode manual (CHANGELOG 2.1.200); every other flag and control request is older.
      minimumVersion: "2.1.200",
      capabilities: {
        reasoning: true,
        // stream-json takes another user line on the live turn (`steer()`), so the phone offers 插话.
        // A busy message.send still goes to the daemon queue: this flag only feeds steerControl.
        steer: true,
        interrupt: true,
        plan: true,
        question: true,
        usage: "both",
        models: "dynamic",
        efforts: true,
        modesNamedByAgent: false,
        historyPaging: "paged",
        ...capabilityModes(CLAUDE_MODES),
      },
    },
    command: [process.env.RUDDER_CLAUDE_BIN ?? "claude"],
    create: (spec, command, deps) =>
      createClaudeAdapter({
        spec,
        command: command[0],
        ...(deps?.runtimePolicy ? { runtimePolicy: deps.runtimePolicy } : {}),
        ...(deps?.upstreamInteraction ? { upstreamInteraction: deps.upstreamInteraction } : {}),
        diskVersion: deps?.diskVersion,
        lifecycleLog: deps?.lifecycleLog,
        credentialStamp: () =>
          !process.env.CLAUDE_CONFIG_DIR && process.platform === "darwin" ? keychainWrittenAtAsync("Claude Code-credentials") : 0,
      }),
    detectCache: { availableTtlMs: CLAUDE_DETECT_TTL_MS, stamp: claudeStamp(process.env.RUDDER_CLAUDE_BIN ?? "claude") },
  }),
  withBuiltinMeta({
    spec: {
      id: "codex",
      label: "Codex",
      transport: "codex",
      experimental: false,
      // thread/fork with excludeTurns (rust-v0.129.0, openai/codex 5affb7f9d5); thread/revert (0.148) is optional.
      minimumVersion: "0.129.0",
      capabilities: {
        reasoning: true,
        steer: true,
        interrupt: true,
        // turn/plan/updated {plan: [{step, status}]} is in the app-server v2 schema (0.163.0).
        plan: true,
        question: true,
        usage: "both",
        models: "dynamic",
        efforts: true,
        modesNamedByAgent: false,
        historyPaging: "paged",
        ...capabilityModes(CODEX_MODES),
      },
    },
    // Follow the user's ~/.codex/config.toml instead of forcing extra feature flags so tool schemas match CLI.
    command: ["codex", "app-server"],
    create: (spec, command, deps) =>
      createCodexAdapter({
        spec,
        command,
        catalogWindow: codexCatalogWindow,
        ...(deps?.runtimePolicy ? { runtimePolicy: deps.runtimePolicy } : {}),
        diskVersion: deps?.diskVersion,
        lifecycleLog: deps?.lifecycleLog,
      }),
    detectCache: {
      ttlMs: DETECT_TTL_MS,
      availableTtlMs: AVAILABLE_DETECT_TTL_MS,
      stamp: binaryAndFilesStamp("codex", [join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json")]),
    },
  }),
  acpAgent(
    "grok",
    "Grok",
    ["grok", "agent", "stdio"],
    {
      reasoning: true,
      steer: false,
      interrupt: true,
      plan: true,
      question: true,
      usage: "tokens",
      models: "dynamic",
      efforts: true,
      modesNamedByAgent: false,
      historyPaging: "whole",
      ...capabilityModes(modesForAutoApproval([ACP_PLAN, GROK_BYPASS_MODE])),
      autoApproval: true,
    },
    false,
    // `grok login` rewrites this; the agent process reads it only at launch.
    {
      credentialFiles: [join(homedir(), ".grok", "auth.json")],
      permissionLock: () => grokPermissionLockAsync(),
    },
  ),
  acpAgent(
    "copilot",
    "Copilot",
    ["copilot", "--acp", "--stdio", "--no-auto-update"],
    {
      reasoning: true,
      steer: false,
      interrupt: true,
      plan: true,
      question: false,
      usage: "both",
      models: "static",
      // reasoning_effort (thought_level): low · medium · high · xhigh · max.
      efforts: true,
      // initialize says promptCapabilities.image: true (1.0.105).
      images: true,
      modesNamedByAgent: false,
      historyPaging: "whole",
      ...capabilityModes([{ ...ACP_ASK, native: "agent" }, ACP_PLAN, COPILOT_BYPASS_MODE]),
    },
    false,
    // PromptResponse.usage is cumulative over the live session; the adapter diffs it per turn.
    // Copilot publishes its model catalog on session/new.
    { cumulativeUsage: true, sessionModelCatalog: true, credentialStamp: () => keychainWrittenAt("copilot-cli") },
    // Copilot keeps one "copilot-cli" item per account and `security` reads one of them: a new account may go unseen
    // here, and a usage limit still replaces the process (`limitedAt` in acp/core.ts).
  ),
  // `agent` is also Grok's alias (~/.grok/bin/agent -> grok); only a self-reported Cursor counts.
  acpAgent("cursor", "Cursor", [cursorCommand(), "acp"], { ...ACP_BASE, ...CURSOR_POLICY }, true, {
    expectAgent: /cursor/i,
    credentialStamp: () => keychainWrittenAt("cursor-access-token"),
    askModeIds: [],
    modeNotes: CURSOR_MODE_NOTES,
  }),
  withBuiltinMeta({
    // 2026-11-28: native `opencode serve` HTTP + SSE (adapter/opencode.ts), no longer `opencode acp`. An ACP session id
    // is the opencode session id (ses_…), so sessions made before the switch resume as they are.
    spec: {
      id: "opencode",
      label: "opencode",
      transport: "opencode",
      experimental: false,
      minimumVersion: "1.14.19",
      capabilities: {
        reasoning: true,
        steer: true,
        interrupt: true,
        plan: true,
        question: true,
        // todos -> plan event; plan mode is opencode's `plan` agent. variants -> efforts.
        usage: "both",
        models: "dynamic",
        efforts: true,
        // File parts in the prompt (adapter/images.ts); not recorded live.
        images: true,
        modesNamedByAgent: false,
        historyPaging: "paged",
        ...capabilityModes(OPENCODE_MODES),
      },
    },
    command: ["opencode"],
    create: (spec, command, deps) =>
      createOpencodeAdapter({
        spec,
        command,
        ...(deps?.runtimePolicy ? { runtimePolicy: deps.runtimePolicy } : {}),
        diskVersion: deps?.diskVersion,
        lifecycleLog: deps?.lifecycleLog,
      }),
    detectCache: {
      ttlMs: DETECT_TTL_MS,
      availableTtlMs: AVAILABLE_DETECT_TTL_MS,
      stamp: binaryAndFilesStamp("opencode", [join(homedir(), ".local", "share", "opencode", "auth.json")]),
    },
  }),
  {
    ...acpAgent("kimi", "Kimi", ["kimi", "acp"], { ...ACP_BASE, usage: "context", images: true, question: true, ...capabilityModes([ACP_ASK, ACP_PLAN]) }, false, {
      expectAgent: /kimi/i,
      sessionModelCatalog: true,
      authRetryMs: 0,
      trailingUsageMs: 1_000,
    }),
    detectCache: { ttlMs: NEGATIVE_DETECT_TTL_MS, availableTtlMs: AVAILABLE_DETECT_TTL_MS, stamp: binaryAndFilesStamp("kimi") },
    deferInitialDetect: true,
  },
  acpAgent("gemini", "Gemini CLI", ["gemini", "--acp"], { ...ACP_BASE, images: true }, true, {
    expectAgent: /gemini/i,
    authMethod: () => (process.env.GEMINI_API_KEY ? "gemini-api-key" : undefined),
    credentialStamp: () => keychainWrittenAt("gemini-cli-api-key"),
  }),
  {
    ...acpAgent(
      "antigravity",
      "Antigravity",
      ["agy", "acp", "--stdio"],
      { ...ACP_BASE, usage: "context", images: true, efforts: true, question: true, ...capabilityModes([ACP_ASK, ACP_EDIT, ACP_PLAN]) },
      false,
      // `agy` keeps its sign-in in the Keychain item "gemini" and rewrites it on every sign-in.
      { expectAgent: /^antigravity acp server\b/i, sessionModelCatalog: true, authRetryMs: 0, sessionProcess: true,
        credentialStamp: () => keychainWrittenAt("gemini"),
        permissionLock: () => antigravityPermissionLockAsync() },
    ),
    // Re-probe promptly if Keychain credentials change; otherwise bound negative retries against spawn storms.
    detectCache: {
      ttlMs: NEGATIVE_DETECT_TTL_MS,
      availableTtlMs: AVAILABLE_DETECT_TTL_MS,
      stamp: () => `${binaryAndFilesStamp("agy")()}|${keychainWrittenAt("gemini")}`,
    },
    deferInitialDetect: true,
  },
  acpAgent("goose", "goose", ["goose", "acp"], { ...ACP_BASE, usage: "both", efforts: true, images: true }, false, {
    expectAgent: /goose/i,
  }),
  {
    ...acpAgent(
      "qwen",
      "Qwen Code",
      ["qwen", "--acp"],
      { ...ACP_BASE, usage: "both", images: true, question: true, ...capabilityModes([ACP_ASK, ACP_PLAN, ACP_EDIT]) },
      true,
      { expectAgent: /qwen/i, sessionModelCatalog: true, authRetryMs: 0, chunkUsage: true },
    ),
    detectCache: { ttlMs: NEGATIVE_DETECT_TTL_MS, availableTtlMs: AVAILABLE_DETECT_TTL_MS, stamp: binaryAndFilesStamp("qwen") },
    deferInitialDetect: true,
  },
  mainlandAcp(
    "codebuddy",
    "CodeBuddy Code",
    ["codebuddy", "--acp", "--permission-mode", "default"],
    undefined,
    { images: true, reasoning: true, usage: "context", efforts: true },
    { workspaceProcess: true, externalHistory: true },
    false,
  ),
  mainlandAcp(
    "deepseek-harness",
    "DeepSeek Harness",
    ["dsh", "--profile", "acp"],
    /^deepseek-harness-acp\b/i,
    {
      reasoning: true,
      usage: "context",
      efforts: true,
      ...ACP_NATIVE_POLICY,
    },
    { externalHistory: true },
  ),
  mainlandAcp(
    "minimax-code",
    "MiniMax Code",
    ["mcode", "acp"],
    /^minimax-code\b/i,
    { images: true, reasoning: true, usage: "tokens", question: true, ...ACP_MIMO_POLICY },
    { externalHistory: true, modeNotes: MINIMAX_MODE_NOTES },
  ),
  mainlandAcp(
    "mimo-code",
    "MiMo Code",
    ["mimo", "acp"],
    /^OpenCode\b/i,
    { images: true, usage: "both", ...ACP_NATIVE_POLICY },
    { workspaceProcess: true, externalHistory: true, hiddenModes: ["plan"], modeNotes: MIMO_MODE_NOTES },
    false,
  ),
  withBuiltinMeta({
    spec: {
      id: "zcode",
      label: "ZCode",
      transport: "zcode",
      experimental: false,
      capabilities: {
        reasoning: true,
        steer: false,
        interrupt: true,
        plan: true,
        question: true,
        images: true,
        usage: "context",
        models: "dynamic",
        efforts: true,
        modesNamedByAgent: false,
        historyPaging: "whole",
        ...capabilityModes(ZCODE_MODES),
      },
    },
    command: ["zcode", "app-server", "--stdio"],
    create: (spec, command, deps) =>
      createZCodeAdapter({
        spec,
        command,
        ...(deps?.runtimePolicy ? { runtimePolicy: deps.runtimePolicy } : {}),
        diskVersion: deps?.diskVersion,
        lifecycleLog: deps?.lifecycleLog,
      }),
    deferInitialDetect: true,
    detectCache: { ttlMs: NEGATIVE_DETECT_TTL_MS, availableTtlMs: AVAILABLE_DETECT_TTL_MS, stamp: zcodeStamp },
  }),
  withBuiltinMeta({
    // 2026-11-28: native `pi --mode rpc` (adapter/pi-rpc.ts adds the flags and the approval extension), no longer the
    // pinned pi-acp bridge. The native id is now the session file path; pi-acp's was a session UUID (phoneCopy.piLegacySession).
    spec: {
      id: "pi",
      label: "pi",
      transport: "pi",
      experimental: true,
      minimumVersion: "0.80.5",
      capabilities: {
        reasoning: true,
        steer: true,
        interrupt: true,
        // pi has no plan mode and no todo tool (ruling P3-R10).
        plan: false,
        // Only through extensions (select / input / editor); pi's own tools never ask.
        question: true,
        usage: "both",
        models: "dynamic",
        efforts: true,
        // Model input lists "image" and the prompt takes `images`; not recorded live.
        images: true,
        modesNamedByAgent: false,
        historyPaging: "paged",
        ...capabilityModes(PI_MODES),
      },
    },
    command: ["pi"],
    create: (spec, command, deps) =>
      createPiAdapter({
        spec,
        command,
        ...(deps?.runtimePolicy ? { runtimePolicy: deps.runtimePolicy } : {}),
        diskVersion: deps?.diskVersion,
        lifecycleLog: deps?.lifecycleLog,
      }),
    detectCache: {
      ttlMs: DETECT_TTL_MS,
      availableTtlMs: AVAILABLE_DETECT_TTL_MS,
      stamp: binaryAndFilesStamp("pi", [join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "auth.json")]),
    },
  }),
]

export const BUILTIN_MANIFESTS = BUILTIN_AGENTS

function behaviorFlagsOf(manifest: AgentManifest): AgentBehaviorFlags | undefined {
  const flags: AgentBehaviorFlags = {}
  if (manifest.externalListNeedsWorkspaceScan) flags.externalListNeedsWorkspaceScan = true
  if (manifest.rewindTracksResumeAt) flags.rewindTracksResumeAt = true
  if (manifest.usesLegacyDefaultModel) flags.usesLegacyDefaultModel = true
  if (manifest.compactionTokensAfterIsEstimate) flags.compactionTokensAfterIsEstimate = true
  return Object.keys(flags).length ? flags : undefined
}

// RUDDER_ADAPTER=fake resolves every built-in agent to the fake adapter (dev and simulator demos).
export function createAdapterRegistry(
  mode = process.env.RUDDER_ADAPTER,
  options?: CreateAdapterRegistryOptions,
): AdapterRegistry {
  const lifecycleLog = new ProcessLifecycleLog()
  const extraManifests = options?.extraManifests ?? []
  const reservedIds = new Set([
    ...BUILTIN_AGENTS.map((entry) => entry.spec.id),
    ...extraManifests.map((entry) => entry.spec.id),
  ])
  const explicitCustomPath = options?.customConfigPath
  const hasEnvCustomPath = Boolean(process.env.RUDDER_AGENTS_CONFIG?.trim())
  const shouldLoadCustom =
    explicitCustomPath !== null &&
    (mode !== "fake" || typeof explicitCustomPath === "string" || hasEnvCustomPath)
  const customManifests = shouldLoadCustom
    ? loadCustomAcpManifests({ path: explicitCustomPath, reservedIds })
    : []
  const manifests = [...BUILTIN_AGENTS, ...extraManifests, ...customManifests]
  const adapters = manifests.map((entry) => {
    if (entry.source === "custom") registerLoginCommand(entry.spec.id, entry.loginCommand)
    const flags = behaviorFlagsOf(entry)
    if (mode === "fake") {
      const fake = createFakeAdapter({
        ...entry.spec,
        transport: "fake",
        capabilities: { ...entry.spec.capabilities, autoApproval: false },
      })
      if (flags) fake.manifest = flags
      return fake
    }
    const argv = versionArgv(entry.command)
    const versionTracker = argv.length > 0 ? cachedCliVersion(argv) : undefined
    const upstreamInteractions = options?.upstreamInteractions
    const upstreamInteraction =
      upstreamInteractions && Object.hasOwn(upstreamInteractions, entry.spec.id)
        ? upstreamInteractions[entry.spec.id]
        : undefined
    const deps: AgentManifestDeps = {
      ...(versionTracker ? { diskVersion: () => versionTracker.peek() } : {}),
      ...(entry.runtimePolicy ? { runtimePolicy: entry.runtimePolicy } : {}),
      ...(upstreamInteraction ? { upstreamInteraction } : {}),
      lifecycleLog,
    }
    const adapter = withCachedVersion(
      withCachedDetect(entry.create(entry.spec, entry.command, deps), entry.command[0], entry.detectCache),
      entry.command,
      versionTracker,
      entry.upgradeRules,
    )
    if (flags) adapter.manifest = flags
    const binary = entry.command[0]
    if (entry.deferInitialDetect && binary) adapter.initialAvailability = () => commandAvailability(binary)
    return adapter
  })
  const byId = new Map(adapters.map((adapter) => [adapter.spec.id, adapter]))
  return {
    get: (agentId) => byId.get(agentId),
    list: () => adapters,
    lifecycleLog,
  }
}

// One adapter answers for every agent id.
export function singleAdapterRegistry(adapter: AgentAdapter): AdapterRegistry {
  return { get: () => adapter, list: () => [adapter] }
}

export function commandAvailability(command: string): Availability {
  return resolvedBinaryCached(command) ? { available: true } : unavailable(phoneCopy.commandMissing(command))
}

export function cachedDetect(detect: () => Promise<Availability>, options: DetectCacheOptions = {}): CachedDetect {
  const ttlMs = options.ttlMs ?? DETECT_TTL_MS
  const availableTtlMs = options.availableTtlMs ?? ttlMs
  let cached: { stamp: string; value: Promise<Availability>; settled?: { at: number; result: Availability } } | undefined
  const read = () => {
    const now = Date.now()
    const stamp = options.stamp?.() ?? ""
    const ttl = cached?.settled?.result.available ? availableTtlMs : ttlMs
    if (!cached || cached.stamp !== stamp || (cached.settled && now - cached.settled.at >= ttl)) {
      const entry: NonNullable<typeof cached> = {
        stamp,
        value: detect().catch((error: unknown) => ({
          available: false,
          reason: error instanceof Error ? error.message : String(error),
        })),
      }
      void entry.value.then((value) => {
        entry.settled = { at: Date.now(), result: value }
      })
      cached = entry
    }
    return cached.value
  }
  return Object.assign(read, {
    forget() {
      cached = undefined
    },
  })
}

function withCachedDetect(adapter: AgentAdapter, command: string | undefined, cache: DetectCacheOptions = {}): AgentAdapter {
  const own = adapter.detect?.bind(adapter)
  const detect = own ?? (command ? async () => commandAvailability(command) : undefined)
  if (detect) {
    const resolvedCache: DetectCacheOptions = cache.availableTtlMs !== undefined
      ? cache
      : {
          ...cache,
          availableTtlMs: AVAILABLE_DETECT_TTL_MS,
          stamp: cache.stamp ?? (command ? binaryAndFilesStamp(command) : undefined),
        }
    const cached = cachedDetect(detect, resolvedCache)
    const ownForget = adapter.forgetDetect?.bind(adapter)
    adapter.detect = cached
    adapter.forgetDetect = () => {
      if (command) invalidateBinaryCache(command)
      cached.forget()
      ownForget?.()
    }
  }
  return adapter
}

// Attaches a lazy `--version` probe. Nothing is spawned until hello asks; the first hello does not wait for it.
function withCachedVersion(
  adapter: AgentAdapter,
  command: string[],
  prewarmed?: CliVersionTracker,
  upgradeRules?: readonly UpgradeRule[],
): AgentAdapter {
  if (adapter.version || command.length === 0) return adapter
  const argv = versionArgv(command)
  if (argv.length > 0) adapter.version = prewarmed ?? cachedCliVersion(argv)
  const bin = command[0]
  if (bin && bin !== "npx") adapter.upgradeCommand = () => upgradeCommandFor(adapter.spec.id, resolvedBinaryCached(bin), upgradeRules)
  return adapter
}
