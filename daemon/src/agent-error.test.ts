import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { classifyAgentFailure, loginCommand, parseResetInDurationMs, stderrTail, unavailableCode } from "./adapter/agent-error"
import { codexErrorInfo } from "./adapter/codex"
import { createFakeAdapter } from "./adapter/fake"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
import { Store } from "./store"
import { WORKSPACE_ROOT } from "./workspace"
import { scaled } from "./test-support/wait"

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(10)
  }
}

describe("classifyAgentFailure", () => {
  test("Claude's usage limit carries its reset time", () => {
    expect(classifyAgentFailure("claude", "Claude AI usage limit reached|1761944400")).toEqual({
      code: "usage_limit",
      resetsAt: 1761944400_000,
    })
    expect(classifyAgentFailure("codex", "You've hit your usage limit.")).toEqual({ code: "usage_limit" })
  })

  test("relative 'Resets in' durations resolve to resetsAt without false positives", () => {
    const now = 1_800_000_000_000
    expect(
      classifyAgentFailure(
        "antigravity",
        "Antigravity: Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 20h31m42s.",
        now,
      ),
    ).toEqual({
      code: "usage_limit",
      resetsAt: now + (20 * 3600 + 31 * 60 + 42) * 1000,
    })
    expect(
      classifyAgentFailure(
        "antigravity",
        "Antigravity: 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h36m51s.",
        now,
      ),
    ).toEqual({
      code: "usage_limit",
      resetsAt: now + (3600 + 36 * 60 + 51) * 1000,
    })
    expect(classifyAgentFailure("antigravity", "Individual quota reached. Resets in 73h", now)).toEqual({
      code: "usage_limit",
      resetsAt: now + 73 * 3_600_000,
    })
    expect(classifyAgentFailure("antigravity", "Quota exceeded. Resets in 2d 3h 15m.", now)).toEqual({
      code: "usage_limit",
      resetsAt: now + (2 * 86_400 + 3 * 3600 + 15 * 60) * 1000,
    })
    expect(parseResetInDurationMs("Quota reached. Resets in 0s.")).toBeUndefined()
    expect(classifyAgentFailure("antigravity", "Quota reached. Resets in 0s.", now)).toEqual({ code: "usage_limit" })
    expect(parseResetInDurationMs("Quota reached. Resets in 5 minutes")).toBeUndefined()
    expect(classifyAgentFailure("antigravity", "Quota reached. Resets in 5 minutes", now)).toEqual({ code: "usage_limit" })
    expect(parseResetInDurationMs("Quota reached. Resets in 1h 5minutes.")).toBeUndefined()
    expect(parseResetInDurationMs("Quota reached. Resets in 1h 2h.")).toBeUndefined()
    expect(parseResetInDurationMs("Quota reached. Resets in 400d.")).toBeUndefined()
    expect(parseResetInDurationMs(`Quota reached. Resets in ${"9".repeat(30)}h.`)).toBeUndefined()
    expect(parseResetInDurationMs("Quota reached. Resets in -5m.")).toBeUndefined()
    expect(parseResetInDurationMs("Quota reached. Resets in 5ms.")).toBeUndefined()
    expect(parseResetInDurationMs("Quota reached. Resets in 2H 15M.")).toBe((2 * 3600 + 15 * 60) * 1000)
    expect(classifyAgentFailure("antigravity", "Your quota has been reached. Resets in 2h.", now)).toEqual({
      code: "usage_limit",
      resetsAt: now + 2 * 3_600_000,
    })
    expect(classifyAgentFailure("antigravity", "Rate limit has been exceeded.", now)).toEqual({ code: "usage_limit" })
    expect(classifyAgentFailure("antigravity", "Antigravity: Unauthenticated")).toEqual({
      code: "auth_required",
      command: "agy acp --login",
    })
  })

  test("a signed-out agent names its login command when it is certain", () => {
    expect(classifyAgentFailure("codex", "401 Unauthorized")).toEqual({ code: "auth_required", command: "codex login" })
    expect(classifyAgentFailure("claude", "Invalid API key · Please run /login")).toEqual({ code: "auth_required" })
    expect(loginCommand("copilot", "Not signed in. Run `copilot login` first")).toBe("copilot login")
  })

  test("a process that died keeps its exit code and the tail of stderr", () => {
    const stderr = Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join("\n")
    expect(classifyAgentFailure("claude", `Claude exited with code 1 before the turn finished: ${stderr}`)).toEqual({
      code: "agent_exited",
      exitCode: 1,
      detail: "line 4\nline 5\nline 6\nline 7\nline 8\nline 9",
    })
    expect(classifyAgentFailure("codex", "codex exited (code 137): killed")).toEqual({
      code: "agent_exited",
      exitCode: 137,
      detail: "killed",
    })
    expect(classifyAgentFailure("opencode", "opencode exited early (code 2): bad config")).toEqual({
      code: "agent_exited",
      exitCode: 2,
      detail: "bad config",
    })
    expect(stderrTail("\n\n")).toBeUndefined()
  })

  test("anything else stays a plain error", () => {
    expect(classifyAgentFailure("claude", "ENOENT: no such file")).toBeUndefined()
  })

  test("Antigravity auth errors name the native terminal login command", () => {
    expect(classifyAgentFailure("antigravity", "Authentication required")).toEqual({
      code: "auth_required",
      command: "agy acp --login",
    })
    expect(unavailableCode("Authentication required")).toBe("auth_required")
  })

  test("detect reasons map to unavailableCode", () => {
    expect(unavailableCode("未找到命令 codex")).toBe("not_installed")
    expect(unavailableCode("Codex 未登录：在电脑上运行 codex login")).toBe("auth_required")
    expect(unavailableCode('403 "unauthorized: not authorized to use Copilot CLI"')).toBe("auth_required")
    expect(unavailableCode("spawn failed")).toBe("failed")
  })

  test("Codex codexErrorInfo, as a string or a one-key object", () => {
    expect(codexErrorInfo({ message: "limit", codexErrorInfo: "usageLimitExceeded" })).toEqual({ code: "usage_limit" })
    expect(codexErrorInfo({ codexErrorInfo: { unauthorized: {} } })).toEqual({ code: "auth_required", command: "codex login" })
    expect(codexErrorInfo({ codexErrorInfo: "other" })).toBeUndefined()
    expect(codexErrorInfo(null)).toBeUndefined()
  })
})

describe("SessionService agent errors", () => {
  async function failedTurn(text: string) {
    const store = new Store(":memory:")
    const frames: Frame[] = []
    const service = new SessionService(store, createFakeAdapter(), (frame) => frames.push(frame))
    const created = await service.invoke("session.create", { title: "t" }, "c")
    const sessionId = (created.result as { session: { id: string } }).session.id
    await service.invoke("message.send", { sessionId, text }, "s")
    const isError = (frame: Frame) =>
      frame.name === "message.append" && (frame.payload as { kind?: string } | undefined)?.kind === "error"
    await waitFor(() => frames.some(isError))
    return (frames.find(isError)?.payload ?? {}) as { text: string; error?: Record<string, unknown> }
  }

  test("a usage limit goes out as a structured error block", async () => {
    const message = await failedTurn("fail-usage")
    expect(message.error?.code).toBe("usage_limit")
    expect(typeof message.error?.resetsAt).toBe("number")
  })

  test("a process exit keeps its exit code and stderr", async () => {
    const message = await failedTurn("fail-exit")
    expect(message.error).toMatchObject({ code: "agent_exited", exitCode: 1 })
    expect(String(message.error?.detail)).toContain("heap out of memory")
  })

  test("an unavailable signed-out agent fails the turn as auth_required", async () => {
    const store = new Store(":memory:")
    const frames: Frame[] = []
    const adapter = createFakeAdapter()
    adapter.detect = async () => ({ available: false, reason: "401 unauthorized" })
    const service = new SessionService(store, adapter, (frame) => frames.push(frame))
    const hello = (await service.invoke("hello", {}, "h")).result as { agents: { unavailableCode?: string }[] }
    expect(hello.agents[0]?.unavailableCode).toBe("auth_required")
    const created = await service.invoke("session.create", { title: "t" }, "c")
    const sessionId = (created.result as { session: { id: string } }).session.id
    await service.invoke("message.send", { sessionId, text: "hi" }, "s")
    await waitFor(() => frames.some((frame) => (frame.payload as { kind?: string } | undefined)?.kind === "error"))
    const error = frames.find((frame) => (frame.payload as { kind?: string } | undefined)?.kind === "error")
    expect(((error?.payload ?? {}) as { error?: unknown }).error).toEqual({ code: "auth_required" })
  })

  test("session.create refuses a folder that is gone", async () => {
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {})
    const folder = mkdtempSync(join(WORKSPACE_ROOT, "r48-"))
    try {
      const ok = await service.invoke("session.create", { cwd: folder }, "ok")
      expect(ok.type).toBe("result")
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
    const gone = await service.invoke("session.create", { cwd: folder }, "gone")
    expect(gone.error?.code).toBe("not_found")
  })
})
