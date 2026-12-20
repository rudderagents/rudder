import type { AgentStaticMeta } from "./manifest"

const GiB = 1024 ** 3

/**
 * Leaf single-point metadata table for all 17 built-in agents: presentation hints, terminal login commands,
 * package upgrade rules, and daemon behavioral flags. Kept free of adapter runtime imports so `agent-error.ts`,
 * `upgrade.ts`, `handoff/index.ts`, and `session-service.ts` can read it without circular dependencies.
 */
export const BUILTIN_AGENT_META: Readonly<Record<string, AgentStaticMeta>> = {
  claude: {
    monogram: "C",
    brandColorHint: "amber",
    rewindTracksResumeAt: true,
    usesLegacyDefaultModel: true,
    upgradeRules: [
      ["/Caskroom/claude-code/", "brew upgrade --cask claude-code"],
      ["/node_modules/@anthropic-ai/claude-code", "npm install -g @anthropic-ai/claude-code@latest"],
      // The native installer (~/.local/bin/claude → ~/.local/share/claude/versions/<v>).
      ["/.local/share/claude/versions/", "claude update"],
    ],
  },
  codex: {
    monogram: "Cx",
    brandColorHint: "blue",
    loginCommand: "codex login",
    runtimePolicy: { memorySoftBytes: 4 * GiB, memoryHardBytes: 10 * GiB },
    upgradeRules: [
      ["/Caskroom/codex/", "brew upgrade codex"],
      ["/node_modules/@openai/codex", "npm install -g @openai/codex@latest"],
      // The standalone installer (~/.codex/packages/standalone/releases/<v>-<target>/bin/codex).
      ["/.codex/packages/standalone/", "codex update"],
    ],
  },
  grok: {
    monogram: "G",
    brandColorHint: "purple",
  },
  copilot: {
    monogram: "Cp",
    brandColorHint: "magenta",
    upgradeRules: [["/node_modules/@github/copilot", "npm install -g @github/copilot@latest"]],
  },
  cursor: {
    monogram: "Cu",
    brandColorHint: "teal",
  },
  opencode: {
    monogram: "oc",
    brandColorHint: "olive",
    upgradeRules: [["/node_modules/opencode-ai", "npm install -g opencode-ai@latest"]],
  },
  kimi: {
    monogram: "K",
    brandColorHint: "rose",
    upgradeRules: [["/node_modules/@moonshot-ai/kimi-code", "npm install -g @moonshot-ai/kimi-code@latest"]],
  },
  gemini: {
    monogram: "Gm",
    brandColorHint: "green",
    upgradeRules: [["/node_modules/@google/gemini-cli", "npm install -g @google/gemini-cli@latest"]],
  },
  antigravity: {
    monogram: "A",
    brandColorHint: "neutral",
    loginCommand: "agy acp --login",
    runtimePolicy: { memorySoftBytes: 4 * GiB, memoryHardBytes: 8 * GiB },
  },
  goose: {
    monogram: "gs",
    brandColorHint: "bronze",
    upgradeRules: [["/Cellar/block-goose-cli/", "brew upgrade block-goose-cli"]],
  },
  qwen: {
    monogram: "Q",
    brandColorHint: "indigo",
    externalListNeedsWorkspaceScan: true,
    upgradeRules: [
      // Homebrew qwen-code wraps an embedded node_modules tree, so match Cellar before generic node_modules.
      ["/Cellar/qwen-code/", "brew upgrade qwen-code"],
      ["/node_modules/@qwen-code/qwen-code", "npm install -g @qwen-code/qwen-code@latest"],
    ],
  },
  codebuddy: {
    monogram: "C",
    brandColorHint: "neutral",
    loginCommand: "codebuddy",
    upgradeRules: [["/node_modules/@tencent-ai/codebuddy-code", "npm install -g @tencent-ai/codebuddy-code@latest"]],
  },
  "deepseek-harness": {
    monogram: "D",
    brandColorHint: "neutral",
    upgradeRules: [["/node_modules/@deepseek-ai/dsh", "npm install -g @deepseek-ai/dsh@latest"]],
  },
  "minimax-code": {
    monogram: "M",
    brandColorHint: "neutral",
    loginCommand: "mcode login",
    upgradeRules: [["/node_modules/@minimax-ai/code", "npm install -g @minimax-ai/code@latest"]],
  },
  "mimo-code": {
    monogram: "M",
    brandColorHint: "neutral",
    loginCommand: "mimo",
    upgradeRules: [["/node_modules/@mimo-ai/cli", "npm install -g @mimo-ai/cli@latest"]],
  },
  zcode: {
    monogram: "Z",
    brandColorHint: "neutral",
    loginCommand: "zcode login",
  },
  pi: {
    monogram: "π",
    brandColorHint: "slate",
    compactionTokensAfterIsEstimate: true,
    upgradeRules: [
      // Bun global installs also contain /node_modules/@earendil-works/pi-coding-agent, so match /.bun/install/global/node_modules/ first.
      ["/.bun/install/global/node_modules/@earendil-works/pi-coding-agent", "bun add -g @earendil-works/pi-coding-agent@latest"],
      ["/node_modules/@earendil-works/pi-coding-agent", "npm install -g @earendil-works/pi-coding-agent@latest"],
    ],
  },
}
