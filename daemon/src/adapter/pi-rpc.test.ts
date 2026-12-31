import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { copyOf } from "../phone-copy"
import { recordedSpawn } from "./fixtures/recorded"
import { createPiAdapter, piThinkingLevels } from "./pi-rpc"
import { ProcessLifecycleLog, ProcessWatchdog } from "./process-supervisor"
import type { AdapterContext, AgentAdapter, AgentEvent, AgentSpec } from "./types"

const spec: AgentSpec = {
  id: "pi", label: "pi", transport: "pi", experimental: true,
  capabilities: { reasoning: true, steer: true, interrupt: true, plan: false, question: true, usage: "both", models: "dynamic", efforts: true, modes: [], permissionModes: ["ask"] },
}
const FAKE = join(import.meta.dir, "fixtures/pi-rpc/fake-pi.ts")
const cleanup: Array<() => Promise<void>> = []
const savedAgentDir = process.env.PI_CODING_AGENT_DIR
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()))
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir
})

function fixture(flags: string[] = []) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-pi-test-")))
  const log = join(cwd, "log")
  writeFileSync(log, "")
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent")
  const adapter: AgentAdapter = createPiAdapter({ spec, command: [process.execPath, FAKE, log, ...flags] })
  cleanup.push(async () => {
    await adapter.dispose?.()
    rmSync(cwd, { recursive: true, force: true })
  })
  const controller = new AbortController()
  const events: AgentEvent[] = []
  const ctx: AdapterContext = {
    sessionId: "rudder", cwd, permissionMode: "ask", signal: controller.signal,
    emit: (event) => { events.push(event) },
    askPermission: async () => null, askQuestion: async () => null,
  }
  const sent = () => readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
  return { adapter, ctx, events, controller, log, cwd, sent }
}

const of = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) => events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type)
const lastText = (events: AgentEvent[]) => of(events, "text").filter((e) => !e.notice).at(-1)?.text
const terminals = (events: AgentEvent[]) => of(events, "lifecycle").filter((e) => e.phase === "terminal")

/** The final assistant text of a recorded turn. */
function recordedText(scenario: string, n: number): string {
  const lines = recordedSpawn(join(import.meta.dir, "fixtures/pi-rpc/recorded", `${scenario}.jsonl`))
  let turn = 0
  let text = ""
  for (const line of lines) {
    if (!("frame" in line)) continue
    const frame = line.frame
    if (line.dir === "in" && frame.type === "prompt" && !frame.streamingBehavior) turn += 1
    if (turn === n && line.dir === "out" && frame.type === "message_end" && frame.message?.role === "assistant") {
      const found = (frame.message.content as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text).join("")
      if (found) text = found
    }
  }
  return text
}

test("streams thinking and text, reports the session file and usage", async () => {
  const { adapter, ctx, events, sent } = fixture()
  await adapter.reply("replay:think#1", ctx)
  const reasoning = of(events, "reasoning")
  expect(reasoning.length).toBeGreaterThan(1)
  expect(reasoning.at(-1)).toMatchObject({ done: true })
  expect(reasoning.at(-1)!.text.length).toBeGreaterThan(10)
  expect(lastText(events)).toBe(recordedText("think", 1))
  const native = of(events, "native")
  expect(native).toHaveLength(1)
  expect(native[0]!.nativeId).toEndWith(".jsonl")
  expect(of(events, "usage").at(-1)?.usage).toMatchObject({
    inputTokens: 1191,
    outputTokens: 43,
    cacheReadTokens: 384,
    reasoningTokens: 41,
    contextUsed: 1568,
    contextSize: 1_000_000,
  })
  expect(terminals(events)).toEqual([expect.objectContaining({ terminalStatus: "completed", transport: "open" })])
  expect(sent().find((frame) => frame.type === "prompt")).toMatchObject({ message: "replay:think#1", streamingBehavior: "steer" })
})

test("a settled turn finishes despite its missing prompt ACK and retires that process", async () => {
  const { adapter, ctx, events } = fixture()
  await adapter.reply("script:settled-without-ack", ctx)
  expect(lastText(events)).toBe("settled without an ACK")
  expect(terminals(events)).toEqual([expect.objectContaining({ terminalStatus: "completed", transport: "closed" })])
  await adapter.reply("next prompt", ctx)
  expect(lastText(events)).toBe("next prompt")
  expect(terminals(events).at(-1)).toMatchObject({ terminalStatus: "completed", transport: "open" })
})

test("tool cards carry approval, exit code and diff", async () => {
  const { adapter, ctx, events, sent, log } = fixture()
  const asked: string[] = []
  const requests: Parameters<AdapterContext["askPermission"]>[0][] = []
  const answers = ["allow", "deny", "allow", "allow"]
  const run = { ...ctx, askPermission: async (request: Parameters<AdapterContext["askPermission"]>[0]) => {
    requests.push(request)
    asked.push(`${request.tool}:${request.toolId}`)
    return answers[asked.length - 1]!
  } }
  for (const n of [1, 2, 3, 4]) await adapter.reply(`replay:approval#${n}`, run)
  expect(readFileSync(log, "utf8")).toContain('"--extension"')
  expect(asked.map((entry) => entry.split(":")[0])).toEqual(["write", "bash", "bash", "edit"])
  const tools = new Map(of(events, "tool").map((tool) => [tool.id, tool]))
  const final = [...tools.values()]
  expect(final.map((tool) => [tool.tool, tool.status])).toEqual([["write", "completed"], ["bash", "declined"], ["bash", "failed"], ["edit", "completed"]])
  expect(final[2]).toMatchObject({ exitCode: 3, kind: "execute", detail: "echo exit-code && exit 3" })
  expect(final[3]!.diffs?.[0]?.patch).toContain("+goodbye")
  expect(asked[0]).toBe(`write:${final[0]!.id}`)
  // The recorded titles carry no call id: paired by guess, so no diff is shown.
  expect(requests.every((request) => request.diffs === undefined)).toBeTrue()
  expect(requests[1]).toMatchObject({ title: "echo denied-run > denied.txt", detail: "echo denied-run > denied.txt" })
  const replies = sent().filter((frame) => frame.type === "extension_ui_response")
  expect(replies.map((frame) => frame.confirmed)).toEqual([true, false, true, true])
  expect(replies[0]!.id).toBe("84064c93-26bb-4d29-9c5a-500a060d3886")
  expect(terminals(events).map((e) => e.terminalStatus)).toEqual(["completed", "completed", "completed", "completed"])
})

test("confirms pair with their tool call exactly, in any order", async () => {
  const { adapter, ctx, events } = fixture()
  const requests: Parameters<AdapterContext["askPermission"]>[0][] = []
  await adapter.reply("script:parallel", { ...ctx, askPermission: async (request) => {
    requests.push(request)
    return request.tool === "edit" ? "allow" : "deny"
  } })
  expect(requests.map((request) => request.toolId)).toEqual(["e2", "b1"])
  const command = `echo ${"x".repeat(600)}`
  expect(requests[1]).toMatchObject({ tool: "bash", detail: command, title: `${command.slice(0, 500)}\u2026` })
  expect(requests[1]!.title).not.toContain("rudder-call")
  expect(requests[0]!.diffs).toEqual([{ path: "f.txt", oldText: "a", newText: "b" }])
  const final = new Map(of(events, "tool").map((tool) => [tool.id, tool.status]))
  expect(Object.fromEntries(final)).toEqual({ w0: "completed", b1: "declined", e2: "completed" })
})

test("a purged extension file is written again before the next gated launch", async () => {
  const { adapter, ctx, events, log } = fixture()
  await adapter.reply("one", ctx)
  const argv = JSON.parse(readFileSync(log, "utf8").split("\n").find((line) => line.startsWith("argv "))!.slice(5)) as string[]
  const path = argv[argv.indexOf("--extension") + 1]!
  rmSync(join(path, ".."), { recursive: true, force: true })
  adapter.release!("rudder")
  await adapter.reply("two", ctx)
  expect(lastText(events)).toBe("two")
  expect(existsSync(path)).toBeTrue()
})

test("forget during a live turn ends it as stopped", async () => {
  const { adapter, ctx, events } = fixture()
  await adapter.reply("script:hang", { ...ctx, emit: (event) => {
    events.push(event)
    if (event.type === "text" && event.text === "working") adapter.forget!("rudder")
  } })
  expect(terminals(events)).toEqual([expect.objectContaining({ terminalStatus: "interrupted" })])
})

test("bypassPermissions starts pi without the approval extension", async () => {
  const { adapter, ctx, log } = fixture()
  await adapter.reply("hello", { ...ctx, permissionMode: "bypassPermissions" })
  expect(readFileSync(log, "utf8")).not.toContain("--extension")
  expect(await adapter.setMode!("rudder", "ask")).toBeFalse()
})

test("ui request without a turn cancels", async () => {
  const { adapter, ctx, events, sent } = fixture(["startup-ui"])
  await adapter.reply("script:say hi", ctx)
  expect(sent()).toContainEqual({ type: "extension_ui_response", id: "startup-1", cancelled: true })
  expect(lastText(events)).toBe("hi")
})

test("select card round trip and notify notice", async () => {
  const { adapter, ctx, events, sent } = fixture()
  await adapter.reply("script:select", { ...ctx, askQuestion: async (request) => {
    expect(request.questions[0]).toMatchObject({ question: "Pick a color", options: [{ label: "red" }, { label: "blue" }], allowsOther: false })
    return { "Pick a color": "blue" }
  } })
  expect(sent()).toContainEqual({ type: "extension_ui_response", id: "sel-1", value: "blue" })
  expect(lastText(events)).toBe("picked blue")
  // The extension's notify is its own wording: plain text, not a Rudder notice.
  expect(of(events, "text").find((e) => e.text === "Heads up from an extension")?.notice).toBeUndefined()
})

test("select timeout withdraws the card and cancels", async () => {
  const { adapter, ctx, events, sent } = fixture()
  let withdrawn = false
  await adapter.reply("script:select-timeout", { ...ctx, askQuestion: (_request, withdraw) => new Promise((resolve) => {
    withdraw?.addEventListener("abort", () => {
      withdrawn = true
      resolve(null)
    })
  }) })
  expect(withdrawn).toBeTrue()
  expect(sent()).toContainEqual({ type: "extension_ui_response", id: "sel-2", cancelled: true })
  expect(lastText(events)).toBe("picked nothing")
})

test("steer mid-turn keeps one turn", async () => {
  const { adapter, ctx, events, sent } = fixture()
  let steered: Promise<boolean> | undefined
  await adapter.reply("replay:steer#1", { ...ctx, emit: (event) => {
    events.push(event)
    if (event.type === "tool" && !steered) steered = adapter.steer!("rudder", "Also finish your final answer with the word banana.")
  } })
  expect(await steered).toBeTrue()
  expect(terminals(events)).toEqual([expect.objectContaining({ terminalStatus: "completed" })])
  expect(lastText(events)).toBe(recordedText("steer", 1))
  expect(lastText(events)?.toLowerCase()).toContain("banana")
  expect(sent().filter((frame) => frame.type === "prompt").map((frame) => frame.streamingBehavior)).toEqual(["steer", "steer"])
  expect(await adapter.steer!("rudder", "late")).toBeFalse()
})

test("steer sends image attachments as base64 image blocks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-pi-steer-img-"))
  const path = join(dir, "shot.png")
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  writeFileSync(path, bytes)
  cleanup.push(async () => { rmSync(dir, { recursive: true, force: true }) })
  const { adapter, ctx, events, sent } = fixture()
  let steered: Promise<boolean> | undefined
  await adapter.reply("replay:steer#1", { ...ctx, emit: (event) => {
    events.push(event)
    if (event.type === "tool" && !steered) {
      steered = adapter.steer!("rudder", "Also look at this.", [{ path, mediaType: "image/png", bytes: bytes.length }])
    }
  } })
  expect(await steered).toBeTrue()
  const steerPrompt = sent().filter((frame) => frame.type === "prompt")[1]
  expect(steerPrompt).toMatchObject({
    type: "prompt",
    message: "Also look at this.",
    streamingBehavior: "steer",
    images: [{ type: "image", mimeType: "image/png", data: bytes.toString("base64") }],
  })
})

test("clear_queue before abort, and the abort answer after agent_settled", async () => {
  const { adapter, ctx, events, controller, sent } = fixture()
  let stopped: Promise<void> | undefined
  await adapter.reply("replay:interrupt#1", { ...ctx, emit: (event) => {
    events.push(event)
    if (event.type === "tool" && !stopped) {
      stopped = (async () => {
        expect(await adapter.steer!("rudder", "After that, also say banana.")).toBeTrue()
        controller.abort()
      })()
    }
  } })
  await stopped
  const types = sent().map((frame) => frame.type)
  expect(types.indexOf("clear_queue")).toBeGreaterThan(-1)
  expect(types.indexOf("clear_queue")).toBeLessThan(types.indexOf("abort"))
  expect(terminals(events)).toEqual([expect.objectContaining({ terminalStatus: "interrupted" })])
  expect(of(events, "tool").at(-1)).toMatchObject({ status: "cancelled" })
  expect(of(events, "text").some((e) => /banana/i.test(e.text))).toBeFalse()
})

test("compaction holds a prompt and sends it again after compaction_end", async () => {
  const { adapter, ctx, events, sent } = fixture()
  await adapter.reply("script:compact-race", ctx)
  const before = sent().filter(frame => frame.type === "get_session_stats").length
  events.length = 0
  await adapter.reply("script:say second", ctx)
  expect(sent().filter(frame => frame.type === "get_session_stats").length - before).toBe(2)
  expect(lastText(events)).toBe("second")
  expect(of(events, "compaction").map((e) => e.state)).toEqual(["running", "done"])
  expect(of(events, "compaction").at(-1)).toMatchObject({ trigger: "auto", tokensBefore: 5000, tokensAfter: 800 })
  expect(sent().filter((frame) => frame.message === "script:say second")).toHaveLength(2)
  expect(terminals(events)).toEqual([expect.objectContaining({ terminalStatus: "completed" })])
})

test("resume goes through switch_session with the session file as native id", async () => {
  const { adapter, ctx, events, sent } = fixture()
  await adapter.reply("hello", ctx)
  const nativeId = of(events, "native")[0]!.nativeId
  adapter.release!("rudder")
  events.length = 0
  await adapter.reply("again", { ...ctx, nativeId })
  expect(sent()).toContainEqual(expect.objectContaining({ type: "switch_session", sessionPath: nativeId }))
  expect(of(events, "native")).toEqual([])
  expect(lastText(events)).toBe("again")
})

test("a session pi-acp opened (UUID native id) fails with the phone's start-a-new-session copy before starting pi", async () => {
  const { adapter, ctx, events, sent, log } = fixture()
  const error = await adapter.reply("hello", { ...ctx, nativeId: "00000000-0000-4000-8000-000000000001" }).catch((caught: unknown) => caught)
  expect(copyOf(error)?.code).toBe("pi_legacy_session")
  expect((error as Error).message).toBe("此会话由旧版协议创建，请新建会话继续")
  expect(sent()).toEqual([])
  // fake-pi logs its argv first thing: no pi process was started.
  expect(readFileSync(log, "utf8")).toBe("")
  expect(of(events, "native")).toEqual([])
})

test("resume hands switch_session only a session file under pi's sessions folder", async () => {
  const { adapter, ctx, log, cwd } = fixture()
  const outside = join(cwd, "elsewhere.jsonl")
  writeFileSync(outside, "{}\n")
  const error = await adapter.reply("hello", { ...ctx, nativeId: outside }).catch((caught: unknown) => caught)
  expect(copyOf(error)?.code).toBe("pi_legacy_session")
  expect(readFileSync(log, "utf8")).toBe("")
  // A link inside the folder that points outside it is refused too (realpath).
  const sessions = join(cwd, "agent", "sessions", "--x--")
  mkdirSync(sessions, { recursive: true })
  symlinkSync(outside, join(sessions, "link.jsonl"))
  const linked = await adapter.reply("hello", { ...ctx, nativeId: join(sessions, "link.jsonl") }).catch((caught: unknown) => caught)
  expect(copyOf(linked)?.code).toBe("pi_legacy_session")
  expect(readFileSync(log, "utf8")).toBe("")
})

test("reading the models saves no session; a conversation does", async () => {
  const { adapter, ctx, log } = fixture()
  const argvs = () => readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("argv ")).map((line) => JSON.parse(line.slice(5)) as string[])
  await adapter.listModels!()
  expect(argvs().map((argv) => argv.includes("--no-session"))).toEqual([true])
  await adapter.reply("hello", ctx)
  expect(argvs().map((argv) => argv.includes("--no-session"))).toEqual([true, false])
})

test("models carry per-model thinking levels; turns set and restore model and effort", async () => {
  const { adapter, ctx, sent } = fixture()
  const models = await adapter.listModels!()
  expect(models).toEqual([
    expect.objectContaining({ id: "deepseek/deepseek-flash", efforts: ["off", "low", "high", "max"], isDefault: true, defaultEffort: "high", contextWindows: [1_000_000] }),
    expect.objectContaining({ id: "deepseek/deepseek-v4-pro", efforts: ["off", "high", "max"] }),
  ])
  expect(piThinkingLevels({ reasoning: true })).toEqual(["off", "minimal", "low", "medium", "high"])
  expect(piThinkingLevels({ reasoning: false })).toEqual([])
  await adapter.reply("one", { ...ctx, model: "deepseek/deepseek-v4-pro", effort: "max" })
  await adapter.reply("two", ctx)
  const sets = sent().filter((frame) => frame.type.startsWith("set_")).map(({ id: _id, ...frame }) => frame)
  expect(sets).toEqual([
    { type: "set_model", provider: "deepseek", modelId: "deepseek-v4-pro" },
    { type: "set_thinking_level", level: "max" },
    { type: "set_model", provider: "deepseek", modelId: "deepseek-flash" },
    { type: "set_thinking_level", level: "high" },
  ])
  await expect(adapter.reply("three", { ...ctx, model: "deepseek/no-such-model" })).rejects.toThrow("Model not found")
})

test("CRLF line ends and U+2028 inside a JSON string parse correctly", async () => {
  const { adapter, ctx, events } = fixture()
  await adapter.reply("script:crlf", ctx)
  expect(lastText(events)).toBe("a b c")
  expect(terminals(events)).toHaveLength(1)
})

test("a model error fails the turn", async () => {
  const { adapter, ctx, events } = fixture()
  await expect(adapter.reply("script:error", ctx)).rejects.toThrow("provider said 500")
  expect(terminals(events)).toEqual([expect.objectContaining({ terminalStatus: "failed" })])
})

test("stop then an immediate reply waits for the stopped turn", async () => {
  const { adapter, ctx, events, controller, sent } = fixture()
  const first = adapter.reply("script:hang", { ...ctx, emit: (event) => {
    events.push(event)
    if (event.type === "text" && event.text === "working") controller.abort()
  } })
  while (!controller.signal.aborted) await Bun.sleep(10)
  const after: AgentEvent[] = []
  const second = adapter.reply("script:say after", { ...ctx, signal: new AbortController().signal, emit: (event) => { after.push(event) } })
  await Promise.all([first, second])
  expect(terminals(events)).toEqual([expect.objectContaining({ terminalStatus: "interrupted" })])
  expect(lastText(after)).toBe("after")
  const types = sent().map((frame) => frame.message ?? frame.type)
  expect(types.indexOf("abort")).toBeLessThan(types.indexOf("script:say after"))
})

test("lists and reads pi session files on the current branch", async () => {
  const { adapter, cwd } = fixture()
  const folder = join(cwd, "agent", "sessions", "--project--")
  mkdirSync(folder, { recursive: true })
  const file = join(folder, "2026-11-28T00-00-00-000Z_abc.jsonl")
  const line = (entry: object) => JSON.stringify(entry)
  writeFileSync(file, [
    line({ type: "session", version: 3, id: "abc", timestamp: "2026-11-28T00:00:00.000Z", cwd }),
    line({ type: "message", id: "u1", parentId: null, timestamp: "2026-11-28T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Fix the bug\nplease" }] } }),
    line({ type: "message", id: "a0", parentId: "u1", timestamp: "2026-11-28T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "abandoned branch" }] } }),
    line({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-28T00:00:03.000Z", message: { role: "assistant", content: [
      { type: "thinking", thinking: "look first" }, { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }] } }),
    line({ type: "message", id: "t1", parentId: "a1", timestamp: "2026-11-28T00:00:04.000Z", message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "a.txt" }], isError: false } }),
    line({ type: "message", id: "a2", parentId: "t1", timestamp: "2026-11-28T00:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } }),
  ].join("\n"))
  const list = await adapter.listExternal!({ since: 0, limit: 10, cwd })
  expect(list).toEqual([expect.objectContaining({ nativeId: file, title: "Fix the bug", cwd, hasHistory: true })])
  const history = (await adapter.readExternal!(file, cwd)).entries
  expect(history.map((entry) => entry.type === "user" || entry.type === "text" || entry.type === "reasoning" ? entry.text : `${entry.type}:${entry.type === "tool" ? entry.status : ""}`))
    .toEqual(["Fix the bug\nplease", "look first", "tool:completed", "Done."])
  expect(history[2]).toMatchObject({ id: "call-1", tool: "bash", detail: "ls", output: "a.txt", at: Date.parse("2026-11-28T00:00:04.000Z") - 1000 })
  await expect(adapter.readExternal!(join(cwd, "log"), cwd)).rejects.toThrow("Not a pi session file")
  const big = join(folder, "big.jsonl")
  writeFileSync(big, "")
  truncateSync(big, 33 * 1024 * 1024)
  await expect(adapter.readExternal!(big, cwd)).rejects.toThrow("at most 32 MB")
})

test("a session open in Rudder is in use under any spelling of its path", async () => {
  const { adapter, ctx, events, cwd } = fixture()
  await adapter.reply("hello", ctx)
  const nativeId = of(events, "native")[0]!.nativeId
  const link = join(cwd, "agent-link")
  symlinkSync(join(cwd, "agent"), link)
  const spelled = nativeId.replace(join(cwd, "agent"), link)
  await expect(adapter.readExternal!(spelled, cwd)).rejects.toMatchObject({ code: "in_use" })
})

test("replaces idle pi process on binary/diskVersion upgrade via switch_session and retires on idle", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-pi-upgrade-")))
  const sessionsDir = join(cwd, "agent", "sessions", "--proj--")
  mkdirSync(sessionsDir, { recursive: true })
  const sessionFile = join(sessionsDir, "2026-12-03T00-00-00-000Z_s1.jsonl")
  writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-03T00:00:00.000Z", cwd })}\n`)
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent")

  const watched = join(cwd, "pi-bin")
  writeFileSync(watched, "v1")
  utimesSync(watched, 1_000, 1_000)
  const script = join(cwd, "mock-pi.ts")
  writeFileSync(
    script,
    `const dec = new TextDecoder();
let buf = "";
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      write({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionFile: ${JSON.stringify(sessionFile)}, model: { provider: "openai", id: "gpt-5" }, thinkingLevel: "low" } });
    } else if (msg.type === "switch_session") {
      write({ type: "response", id: msg.id, command: "switch_session", success: true, data: { cancelled: false } });
    } else if (msg.type === "set_model" || msg.type === "set_thinking_level") {
      write({ type: "response", id: msg.id, command: msg.type, success: true, data: {} });
    } else if (msg.type === "get_session_stats") {
      write({ type: "response", id: msg.id, command: "get_session_stats", success: true, data: {} });
    } else if (msg.type === "prompt") {
      write({ type: "response", id: msg.id, command: "prompt", success: true, data: {} });
      write({ type: "agent_start" });
      write({ type: "message_start", message: { role: "assistant" } });
      write({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok-" + msg.message } });
      write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok-" + msg.message }] } });
      write({ type: "agent_end" });
      write({ type: "agent_settled" });
    }
  }
}
`,
  )
  let diskVer = "0.80.5"
  const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
  const adapter = createPiAdapter({
    spec,
    command: [process.execPath, script],
    watchedBinaryFiles: () => [watched],
    diskVersion: () => diskVer,
    runtimePolicy: { processIdleMs: 60 },
    lifecycleLog,
  })
  cleanup.push(async () => {
    await adapter.dispose?.()
    rmSync(cwd, { recursive: true, force: true })
  })

  const mkCtx = (): AdapterContext => ({
    sessionId: "rudder",
    cwd,
    permissionMode: "bypassPermissions",
    signal: new AbortController().signal,
    emit: () => {},
    askPermission: async () => null,
    askQuestion: async () => null,
  })

  await adapter.reply("first", mkCtx())
  const pid1 = adapter.processes!()[0]!.pid
  writeFileSync(watched, "v2-updated")
  diskVer = "0.81.0"
  await adapter.reply("second", mkCtx())
  const pid2 = adapter.processes!()[0]!.pid
  expect(pid2).not.toBe(pid1)
  expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "cli_upgraded")).toBe(true)

  const deadline = Date.now() + 3_000
  while (adapter.processes!().length > 0 && Date.now() < deadline) await Bun.sleep(10)
  expect(adapter.processes!()).toEqual([])
  expect(lifecycleLog.recent().some((e) => e.pid === pid2 && e.reason === "idle_retired")).toBe(true)
})

test("poisons reused pi process on control timeout (set_model) and retries cleanly on fresh process", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-pi-timeout-")))
  const sessionsDir = join(cwd, "agent", "sessions", "--proj--")
  mkdirSync(sessionsDir, { recursive: true })
  const sessionFile = join(sessionsDir, "2026-12-03T00-00-00-000Z_s2.jsonl")
  writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "s2", timestamp: "2026-12-03T00:00:00.000Z", cwd })}\n`)
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent")

  const spawnsFile = join(cwd, "spawns.txt")
  const script = join(cwd, "hang-model.ts")
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnsFile)}, process.pid + "\\n");
const spawnNo = readFileSync(${JSON.stringify(spawnsFile)}, "utf8").trim().split("\\n").length;
const dec = new TextDecoder();
let buf = "";
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      write({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionFile: ${JSON.stringify(sessionFile)}, model: { provider: "openai", id: "gpt-5" }, thinkingLevel: "low" } });
    } else if (msg.type === "switch_session") {
      write({ type: "response", id: msg.id, command: "switch_session", success: true, data: { cancelled: false } });
    } else if (msg.type === "set_model") {
      if (spawnNo === 1) continue; // Hang!
      write({ type: "response", id: msg.id, command: "set_model", success: true, data: {} });
    } else if (msg.type === "set_thinking_level" || msg.type === "get_session_stats") {
      write({ type: "response", id: msg.id, command: msg.type, success: true, data: {} });
    } else if (msg.type === "prompt") {
      write({ type: "response", id: msg.id, command: "prompt", success: true, data: {} });
      write({ type: "agent_start" });
      write({ type: "message_start", message: { role: "assistant" } });
      write({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "spawn-" + spawnNo } });
      write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "spawn-" + spawnNo }] } });
      write({ type: "agent_end" });
      write({ type: "agent_settled" });
    }
  }
}
`,
  )
  const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
  const adapter = createPiAdapter({
    spec,
    command: [process.execPath, script],
    requestTimeoutMs: 120,
    lifecycleLog,
  })
  cleanup.push(async () => {
    await adapter.dispose?.()
    rmSync(cwd, { recursive: true, force: true })
  })

  const events: AgentEvent[] = []
  const ctx1: AdapterContext = {
    sessionId: "rudder",
    cwd,
    permissionMode: "bypassPermissions",
    signal: new AbortController().signal,
    emit: (e) => { events.push(e) },
    askPermission: async () => null,
    askQuestion: async () => null,
  }
  await adapter.reply("one", ctx1)
  const pid1 = adapter.processes!()[0]!.pid

  const events2: AgentEvent[] = []
  await adapter.reply("two", { ...ctx1, model: "openai/gpt-6", emit: (e) => { events2.push(e) } })
  expect(of(events2, "text").map((e) => e.text)).toContain("spawn-2")
  const pid2 = adapter.processes!()[0]!.pid
  expect(pid2).not.toBe(pid1)
  expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "control_timeout" && e.action === "poisoned")).toBe(true)
  expect(adapter.processStats!()[0]?.pid).toBe(pid2)
  expect(await adapter.recycleProcess!(pid2, "high_memory_soft")).toBe("closed")
})


test("a quiet approval wait survives repeated hard-memory samples", async () => {
  const { adapter, ctx, events } = fixture()
  const prompt = "replay:approval#1"
  const approved = "allow"
  const asked = Promise.withResolvers<void>()
  const approval = Promise.withResolvers<string>()
  let first = true
  const active = adapter.reply(prompt, { ...ctx, askPermission: () => {
    if (!first) return Promise.resolve(approved)
    first = false
    asked.resolve()
    return approval.promise
  } })
  await asked.promise
  const pid = adapter.processes!()[0]!.pid
  const watchdog = new ProcessWatchdog({
    adapters: () => [adapter],
    log: new ProcessLifecycleLog({ quiet: true }),
    now: () => Date.now() + 20 * 60_000,
    samplePs: async () => [{ pid, ppid: 1, rssBytes: 8 * 1024 ** 3, cpuPercent: 0, elapsedSec: 10, cpuSec: 0 }],
  })
  try {
    await watchdog.tick()
    await watchdog.tick()
    expect(adapter.processStats!().find((stat) => stat.pid === pid)).toMatchObject({ busy: true, draining: true })
    expect(adapter.processStats!().find((stat) => stat.pid === pid)?.lastTurnProgress?.kind).toBe("tool")
  } finally {
    approval.resolve(approved)
    await active
    watchdog.stop()
  }
  expect(terminals(events).at(-1)?.terminalStatus).toBe("completed")
})

test("listModels coalesces overlapping probes and forgetDetect resets in-flight coalescing", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rudder-pi-coalesce-")))
  const countFile = join(dir, "count.txt")
  const gateFile = join(dir, "gate.txt")
  writeFileSync(countFile, "0")
  const script = join(dir, "slow-pi.ts")
  writeFileSync(
    script,
    `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const countFile = ${JSON.stringify(countFile)};
const gateFile = ${JSON.stringify(gateFile)};
const n = Number(readFileSync(countFile, "utf8")) + 1;
writeFileSync(countFile, String(n));
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      while (!existsSync(gateFile)) await Bun.sleep(5);
      send({ id: msg.id, type: "response", command: "get_state", success: true, data: { model: { provider: "p", id: "m-" + n }, thinkingLevel: "high" } });
    } else if (msg.type === "get_available_models") {
      send({ id: msg.id, type: "response", command: "get_available_models", success: true, data: { models: [{ provider: "p", id: "m-" + n, name: "M " + n, reasoning: true }] } });
    }
  }
}
`,
  )
  const adapter = createPiAdapter({ spec, command: [process.execPath, script] })
  cleanup.push(async () => {
    await adapter.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  })

  const first = adapter.listModels!()
  const second = adapter.listModels!()
  while (Number(readFileSync(countFile, "utf8")) < 1) await Bun.sleep(5)
  expect(Number(readFileSync(countFile, "utf8"))).toBe(1)

  adapter.forgetDetect!()
  const afterForget = adapter.listModels!()
  while (Number(readFileSync(countFile, "utf8")) < 2) await Bun.sleep(5)
  writeFileSync(gateFile, "go")
  const [a, b, c] = await Promise.all([first, second, afterForget])
  expect(a.map((m) => m.id)).toEqual(["p/m-1"])
  expect(b.map((m) => m.id)).toEqual(["p/m-1"])
  expect(c.map((m) => m.id)).toEqual(["p/m-2"])
  expect(Number(readFileSync(countFile, "utf8"))).toBe(2)
})

test("listCommands discovers project/user skills, respects trust boundary, coalesces, invalidates on dir change, and caps LRU at 64", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rudder-pi-cmds-")))
  const proj = join(root, "proj")
  mkdirSync(proj, { recursive: true })
  const countFile = join(root, "count.txt")
  const argvLog = join(root, "argv.jsonl")
  const failFile = join(root, "fail.txt")
  writeFileSync(countFile, "0")
  writeFileSync(argvLog, "")
  writeFileSync(failFile, "")
  process.env.PI_CODING_AGENT_DIR = join(root, "agent")

  const script = join(root, "fake-pi-cmds.ts")
  writeFileSync(
    script,
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const countFile = ${JSON.stringify(countFile)};
const argvLog = ${JSON.stringify(argvLog)};
const failFile = ${JSON.stringify(failFile)};
const n = Number(readFileSync(countFile, "utf8")) + 1;
writeFileSync(countFile, String(n));
appendFileSync(argvLog, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
const hasProjSkill = existsSync(process.cwd() + "/.pi/skills/new-sk/SKILL.md");
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_commands") {
      if (readFileSync(failFile, "utf8").trim() === "1") {
        send({ id: msg.id, type: "response", command: "get_commands", success: true, data: { commands: "bad" } });
        continue;
      }
      await Bun.sleep(20);
      const commands = [
        { name: "mcp", description: "Manage MCP", source: "extension", sourceInfo: { scope: "temporary" } },
        { name: "skill:user-sk", description: "User skill", source: "skill", sourceInfo: { scope: "user" } },
        { name: "proj-prompt", description: "Proj prompt", source: "prompt", sourceInfo: { scope: "project" } },
        ...(hasProjSkill ? [{ name: "skill:new-sk", description: "New proj skill", source: "skill", sourceInfo: { scope: "project" } }] : []),
      ];
      send({ id: msg.id, type: "response", command: "get_commands", success: true, data: { commands } });
    }
  }
}
`,
  )
  const adapter = createPiAdapter({ spec, command: [process.execPath, script] })
  cleanup.push(async () => {
    await adapter.dispose?.()
    rmSync(root, { recursive: true, force: true })
  })

  // Concurrent calls coalesce onto one --no-session probe without --approve.
  const [first, second] = await Promise.all([adapter.listCommands!(proj), adapter.listCommands!(proj)])
  expect(first).toEqual(second)
  expect(Number(readFileSync(countFile, "utf8"))).toBe(1)
  const spawned = JSON.parse(readFileSync(argvLog, "utf8").trim())
  expect(spawned.argv).toContain("--no-session")
  expect(spawned.argv).not.toContain("--approve")
  expect(first).toEqual([
    { name: "mcp", insert: "/mcp", kind: "command", description: "Manage MCP", source: "agent" },
    { name: "proj-prompt", insert: "/proj-prompt", kind: "command", description: "Proj prompt", source: "project" },
    { name: "skill:user-sk", insert: "/skill:user-sk", kind: "skill", description: "User skill", source: "user" },
  ])

  // Cache hit avoids respawn.
  expect(await adapter.listCommands!(proj)).toEqual(first)
  expect(Number(readFileSync(countFile, "utf8"))).toBe(1)

  // Adding a project skill invalidates immediately.
  mkdirSync(join(proj, ".pi", "skills", "new-sk"), { recursive: true })
  writeFileSync(join(proj, ".pi", "skills", "new-sk", "SKILL.md"), "---\nname: new-sk\ndescription: New proj skill\n---\n")
  const updated = await adapter.listCommands!(proj)
  expect(Number(readFileSync(countFile, "utf8"))).toBe(2)
  expect(updated).toContainEqual({
    name: "skill:new-sk",
    insert: "/skill:new-sk",
    kind: "skill",
    description: "New proj skill",
    source: "project",
  })

  // Failed probe is evicted (no negative cache poisoning).
  const badProj = join(root, "bad-proj")
  mkdirSync(badProj, { recursive: true })
  writeFileSync(failFile, "1")
  await expect(adapter.listCommands!(badProj)).rejects.toThrow("get_commands")
  writeFileSync(failFile, "")
  expect((await adapter.listCommands!(badProj))?.length ?? 0).toBeGreaterThan(0)

  // LRU cache cap at 64: inserting 66 distinct dirs evicts the oldest entry (`proj`).
  const beforeCap = Number(readFileSync(countFile, "utf8"))
  for (let i = 0; i < 66; i++) {
    const d = join(root, `cap-${i}`)
    mkdirSync(d, { recursive: true })
    await adapter.listCommands!(d)
  }
  const afterCap = Number(readFileSync(countFile, "utf8"))
  expect(afterCap - beforeCap).toBe(66)
  await adapter.listCommands!(proj)
  expect(Number(readFileSync(countFile, "utf8"))).toBe(afterCap + 1)
})

test("refreshes stale approval-extension.mjs whenever embedded source differs", async () => {
  const tempHome = mkdtempSync(join(tmpdir(), "rudder-pi-ext-"))
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-pi-cwd-")))
  const log = join(cwd, "log")
  writeFileSync(log, "")
  try {
    const extDir = join(tempHome, "pi")
    const extPath = join(extDir, "approval-extension.mjs")
    mkdirSync(extDir, { recursive: true, mode: 0o700 })
    writeFileSync(extPath, "// stale extension\n")
    const script = [
      `import { createPiAdapter } from ${JSON.stringify(join(import.meta.dir, "pi-rpc.ts"))};`,
      `import { piApprovalExtensionSource } from ${JSON.stringify(join(import.meta.dir, "pi-approval-extension.ts"))};`,
      `import { readFileSync } from "node:fs";`,
      `const adapter = createPiAdapter({ spec: ${JSON.stringify(spec)}, command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(FAKE)}, ${JSON.stringify(log)}] });`,
      `await adapter.reply("hi", { sessionId: "s1", cwd: ${JSON.stringify(cwd)}, permissionMode: "ask", signal: new AbortController().signal, emit() {}, askPermission: async () => null, askQuestion: async () => null });`,
      `await adapter.dispose?.();`,
      `if (readFileSync(${JSON.stringify(extPath)}, "utf8") !== piApprovalExtensionSource()) process.exit(2);`,
    ].join("\n")
    const proc = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...process.env, RUDDER_HOME: tempHome, PI_CODING_AGENT_DIR: join(cwd, "agent") },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(proc.exitCode, proc.stderr.toString()).toBe(0)
  } finally {
    rmSync(tempHome, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})
