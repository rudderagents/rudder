import { DEFAULT_ACP_DIALECT, type AcpDialect } from "../dialect"
import { antigravityDialect } from "./antigravity"
import { codebuddyDialect } from "./codebuddy"
import { copilotDialect } from "./copilot"
import { deepseekDialect } from "./deepseek"
import { geminiDialect } from "./gemini"
import { gooseDialect } from "./goose"
import { grokDialect } from "./grok"
import { kimiDialect } from "./kimi"
import { mimoDialect } from "./mimo"
import { minimaxDialect } from "./minimax"
import { qwenDialect } from "./qwen"

/** Built-in ACP dialects indexed by agent id (legacy production `pi-acp` is retired). */
export const BUILTIN_ACP_DIALECTS: Readonly<Record<string, AcpDialect>> = {
  grok: grokDialect,
  copilot: copilotDialect,
  qwen: qwenDialect,
  goose: gooseDialect,
  kimi: kimiDialect,
  antigravity: antigravityDialect,
  "deepseek-harness": deepseekDialect,
  "mimo-code": mimoDialect,
  "minimax-code": minimaxDialect,
  codebuddy: codebuddyDialect,
  gemini: geminiDialect,
}

/** Resolve the built-in dialect for `agentId`, falling back to pure standard ACP v1. */
export function builtinAcpDialect(agentId: string): AcpDialect {
  return BUILTIN_ACP_DIALECTS[agentId] ?? DEFAULT_ACP_DIALECT
}
