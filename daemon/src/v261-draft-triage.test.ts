import { describe, expect, test } from "bun:test"
import { isSameQuotaFamily, quotaFamilyForAgent } from "./adapter/model-vendor"
import { suggestWorktreeBranch } from "./git-worktree"
import { Handoff } from "./handoff/index"

describe("v261 suggestWorktreeBranch", () => {
  test("infers fix/ and feat/ prefixes while stripping stop words", () => {
    expect(suggestWorktreeBranch("Fix the login redirect race in auth middleware")).toBe("fix/login-redirect-race-auth")
    expect(suggestWorktreeBranch("Add rate limit middleware for API")).toBe("feat/add-rate-limit-middleware")
    expect(suggestWorktreeBranch("修复登录后跳回首页")).toBe("task/work")
    expect(suggestWorktreeBranch("排查 auth 报错", "custom")).toBe("fix/auth")
  })
})

describe("v261 quotaFamilyForAgent", () => {
  test("groups claude variants and copilot-hosted claude models under anthropic", () => {
    expect(quotaFamilyForAgent("claude")).toBe("anthropic")
    expect(quotaFamilyForAgent("copilot", "claude-sonnet-4.5")).toBe("anthropic")
    expect(quotaFamilyForAgent("codex", "gpt-5.4")).toBe("openai")
    expect(quotaFamilyForAgent("gemini", "gemini-2.5-pro")).toBe("google")
    expect(quotaFamilyForAgent("grok")).toBe("xai")
    expect(isSameQuotaFamily({ agent: "claude", model: "opus-4.6" }, { agent: "copilot", model: "claude-haiku-4" })).toBe(true)
    expect(isSameQuotaFamily({ agent: "claude" }, { agent: "codex", model: "gpt-5.4" })).toBe(false)
  })
})

describe("v261 handoff.list.updated event", () => {
  test("broadcasts only when live unimported terminal registry changes", async () => {
    const events: Array<{ type: string; data: unknown }> = []
    let entries: Array<[string, { pid: number; sessionId: string; cwd: string; startedAt: number; status: "busy" | "idle" }]> = [
      ["s1", { pid: 1001, sessionId: "s1", cwd: "/tmp", startedAt: 1, status: "busy" }],
    ]
    const handoff = new Handoff(
      {
        store: {
          getMeta: () => null,
          setMeta: () => {},
          getSession: () => null,
          findByNative: () => null,
        } as never,
        activeSessions: () => [],
        hasAgentProcess: () => false,
        isGenerating: () => false,
        releaseAgent: () => {},
        holderReleased: () => {},
        publicSession: () => null,
        broadcast: (frame: { name?: string; payload?: unknown }) => {
          if (frame.name) events.push({ type: frame.name, data: frame.payload })
        },
        workspaceRoot: "/tmp",
      } as never,
      {
        sessionsDir: "/tmp/nonexistent-rudder-v261-sessions",
        projectsDir: "/tmp/nonexistent-rudder-v261-projects",
        probe: {
          alive: () => true,
          commandLine: async () => null,
          isTerminalClaude: async () => false,
        },
      } as never,
    )
    // Inject registry snapshot directly so the test exercises runTick() change detection without filesystem I/O.
    ;(handoff as unknown as { refreshRegistry: () => Promise<void>; registry: () => Map<string, { status: string }> }).refreshRegistry = async () => {}
    ;(handoff as unknown as { registry: () => Map<string, { status: string }> }).registry = () => new Map(entries)

    // Initial baseline tick does not broadcast spuriously.
    await handoff.tick()
    expect(events.length).toBe(0)

    // New live unimported terminal session triggers broadcast.
    entries = [
      ...entries,
      ["s2", { pid: 1002, sessionId: "s2", cwd: "/tmp", startedAt: 2, status: "idle" }],
    ]
    await handoff.tick()
    expect(events).toEqual([{ type: "handoff.list.updated", data: { readyCount: 2 } }])

    // Identical tick does not re-broadcast.
    await handoff.tick()
    expect(events.length).toBe(1)
  })
})
