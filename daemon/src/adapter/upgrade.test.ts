import { describe, expect, test } from "bun:test"
import { upgradeCommandFor } from "./upgrade"

describe("upgrade command by install", () => {
  test("each known install of Claude Code and Codex; anything else gets none", () => {
    expect(upgradeCommandFor("claude", "/Users/a/.local/share/claude/versions/2.1.312")).toBe("claude update")
    expect(upgradeCommandFor("claude", "/opt/homebrew/Caskroom/claude-code/2.1.311/claude")).toBe("brew upgrade --cask claude-code")
    // The desktop app's cask is not the CLI.
    expect(upgradeCommandFor("claude", "/opt/homebrew/Caskroom/claude/1.0/Claude.app/x")).toBeUndefined()
    expect(upgradeCommandFor("claude", "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js")).toBe(
      "npm install -g @anthropic-ai/claude-code@latest",
    )
    expect(upgradeCommandFor("codex", "/Users/a/.codex/packages/standalone/releases/0.165.0-aarch64-apple-darwin/bin/codex")).toBe("codex update")
    expect(upgradeCommandFor("codex", "/opt/homebrew/Caskroom/codex/0.167.0/codex")).toBe("brew upgrade codex")
    expect(upgradeCommandFor("codex", "/usr/local/lib/node_modules/@openai/codex/bin/codex.js")).toBe("npm install -g @openai/codex@latest")
    expect(upgradeCommandFor("codex", "/usr/bin/codex")).toBeUndefined()
    expect(upgradeCommandFor("grok", "/x/node_modules/grok")).toBeUndefined()
    expect(upgradeCommandFor("claude", undefined)).toBeUndefined()
  })

  test("known npm/Homebrew/bun installs of additional built-in agents resolve an upgrade command; unknown paths stay undefined", () => {
    expect(upgradeCommandFor("copilot", "/opt/homebrew/lib/node_modules/@github/copilot/npm-loader.js")).toBe(
      "npm install -g @github/copilot@latest",
    )
    expect(upgradeCommandFor("opencode", "/opt/homebrew/lib/node_modules/opencode-ai/bin/opencode.exe")).toBe(
      "npm install -g opencode-ai@latest",
    )
    expect(upgradeCommandFor("kimi", "/opt/homebrew/lib/node_modules/@moonshot-ai/kimi-code/dist/main.mjs")).toBe(
      "npm install -g @moonshot-ai/kimi-code@latest",
    )
    expect(upgradeCommandFor("gemini", "/opt/homebrew/lib/node_modules/@google/gemini-cli/bundle/gemini.js")).toBe(
      "npm install -g @google/gemini-cli@latest",
    )
    expect(upgradeCommandFor("goose", "/opt/homebrew/Cellar/block-goose-cli/1.57.0/bin/goose")).toBe("brew upgrade block-goose-cli")
    expect(
      upgradeCommandFor("qwen", "/opt/homebrew/Cellar/qwen-code/0.26.3/libexec/lib/node_modules/@qwen-code/qwen-code/cli-entry.js"),
    ).toBe("brew upgrade qwen-code")
    expect(upgradeCommandFor("qwen", "/opt/homebrew/lib/node_modules/@qwen-code/qwen-code/cli-entry.js")).toBe(
      "npm install -g @qwen-code/qwen-code@latest",
    )
    expect(upgradeCommandFor("codebuddy", "/opt/homebrew/lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy")).toBe(
      "npm install -g @tencent-ai/codebuddy-code@latest",
    )
    expect(upgradeCommandFor("deepseek-harness", "/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js")).toBe(
      "npm install -g @deepseek-ai/dsh@latest",
    )
    expect(upgradeCommandFor("minimax-code", "/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js")).toBe(
      "npm install -g @minimax-ai/code@latest",
    )
    expect(upgradeCommandFor("mimo-code", "/opt/homebrew/lib/node_modules/@mimo-ai/cli/mimo.js")).toBe(
      "npm install -g @mimo-ai/cli@latest",
    )
    expect(
      upgradeCommandFor("pi", "/Users/a/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
    ).toBe("bun add -g @earendil-works/pi-coding-agent@latest")
    expect(upgradeCommandFor("pi", "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js")).toBe(
      "npm install -g @earendil-works/pi-coding-agent@latest",
    )
    expect(upgradeCommandFor("opencode", "/usr/local/bin/opencode")).toBeUndefined()
    expect(upgradeCommandFor("cursor", "/Users/a/.local/share/cursor-agent/versions/2026.11.22-e9042b2/cursor-agent")).toBeUndefined()
    expect(upgradeCommandFor("antigravity", "/Users/a/.local/bin/agy")).toBeUndefined()
    expect(upgradeCommandFor("zcode", "/Users/a/.local/bin/zcode")).toBeUndefined()
  })
})
