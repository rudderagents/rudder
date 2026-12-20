export type { AgentAdapter, AgentEvent } from "./types"
export type {
  AgentBehaviorFlags,
  AgentManifest,
  AgentManifestDeps,
  AgentStaticMeta,
  CachedDetect,
  DetectCacheOptions,
  UpgradeRule,
} from "./core/manifest"
export { BUILTIN_AGENT_META } from "./core/builtin-metadata"
export {
  DEFAULT_CUSTOM_AGENTS_PATH,
  loadCustomAcpManifests,
  resolveCustomAgentsPath,
  type CustomAcpLoadOptions,
} from "./custom-acp"
export {
  AVAILABLE_DETECT_TTL_MS,
  BUILTIN_AGENTS,
  BUILTIN_MANIFESTS,
  CLAUDE_DETECT_TTL_MS,
  DETECT_TTL_MS,
  binaryAndFilesStamp,
  cachedDetect,
  commandAvailability,
  createAdapterRegistry,
  singleAdapterRegistry,
  type AdapterRegistry,
  type CreateAdapterRegistryOptions,
} from "./registry"
export {
  NOOP_UPSTREAM_INTERACTION_PROVIDER,
  routeUpstreamInteraction,
  type UpstreamAttachContext,
  type UpstreamAttachment,
  type UpstreamInteractionContext,
  type UpstreamInteractionProvider,
  type UpstreamToolCall,
  type UpstreamToolResult,
} from "./upstream-interaction"
