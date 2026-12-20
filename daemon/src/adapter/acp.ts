import type { AgentAdapter, HistoryEntry } from "./types"
import { createAcpCoreAdapter } from "./acp/core"
import type { AcpDialect } from "./acp/dialect"
import { builtinAcpDialect } from "./acp/dialects"
import { acpReplayEntries as replayEntries } from "./acp/replay"
import type { AcpAdapterOptions, ReplayFrame } from "./acp/types"

export { DEFAULT_ACP_DIALECT, type AcpDialect } from "./acp/dialect"
export { createAcpCoreAdapter } from "./acp/core"
export { antigravityQuota } from "./acp/dialects/antigravity"
export { COPILOT_CAPABILITIES_META, copilotLostSession, copilotQuota } from "./acp/dialects/copilot"
export { grokAccountUsage, grokQuota } from "./acp/dialects/grok"
export { builtinAcpDialect } from "./acp/dialects"
export {
  ACP_IDLE_CLOSE_MS,
  acpCallMatch,
  checkInitShape,
  wantedMode,
  type AcpAdapterOptions,
} from "./acp/types"

/**
 * Create an ACP adapter wired with `options.dialect` or the built-in vendor dialect for `options.spec.id`.
 */
export function createAcpAdapter(options: AcpAdapterOptions): AgentAdapter {
  return createAcpCoreAdapter({
    ...options,
    dialect: options.dialect ?? builtinAcpDialect(options.spec.id),
  })
}

/**
 * Convert recorded or replayed ACP `session/load` frames into history entries using the dialect for `agentId`.
 */
export function acpReplayEntries(
  agentId: string,
  nativeId: string,
  frames: ReplayFrame[],
  dialect?: AcpDialect,
): HistoryEntry[] {
  return replayEntries(agentId, nativeId, frames, dialect ?? builtinAcpDialect(agentId))
}
