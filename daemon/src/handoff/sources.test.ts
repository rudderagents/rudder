// Session handoff P2a / P3 at the adapter boundary: Codex threads and ACP sessions listed and read back as history,
// against the offline fakes (fixtures/codex/fake-app-server.ts, fixtures/acp/fake-agent.ts) fed with shapes recorded
// from the real CLIs (fixtures/codex/handoff-thread.json, fixtures/acp/handoff-replays.json). No real agent runs.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { zstdCompressSync } from "node:zlib"
import { createAcpAdapter, type AcpDialect } from "../adapter/acp"
import { listCodeBuddyJournals } from "../adapter/codebuddy-session-store"
import { codexHistoryEntries, createCodexAdapter } from "../adapter/codex"
import { listDeepSeekJournals, readDeepSeekJournal } from "../adapter/deepseek-session-store"
import { piAcpLegacyDialect } from "../adapter/fixtures/pi-acp-legacy-dialect"
import { BUILTIN_AGENTS } from "../adapter/index"
import { BackgroundListSkipped, HandoffUnsupported, type AgentAdapter, type HistoryEntry } from "../adapter/types"
import { ACP_REPLAYS, ADAPTER_FIXTURES as ADAPTER, acpScenario, CODEX_THREAD, codexScript, codexThread, type Json, withCwd } from "./agent-fixtures"
import { harness } from "./test-kit"

const CODEX_SPEC = BUILTIN_AGENTS.find((entry) => entry.spec.id === "codex")!.spec
const GROK_SPEC = BUILTIN_AGENTS.find((entry) => entry.spec.id === "grok")!.spec
const COPILOT_SPEC = BUILTIN_AGENTS.find((entry) => entry.spec.id === "copilot")!.spec
const DAY = 86_400_000

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "rudder-handoff-src-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function codex(script: string, holders: (ids: string[], own: number, codexHome?: string) => Map<string, number[]> = () => new Map()) {
  const dir = tempRoot()
  const log = join(dir, "log.jsonl")
  let own = 0
  const adapter: AgentAdapter = createCodexAdapter({
    spec: CODEX_SPEC,
    command: [process.execPath, join(ADAPTER, "codex", "fake-app-server.ts"), script, log],
    lockHolders: async (ids, codexHome) => {
      own = adapter.processes?.()[0]?.pid ?? 0
      return holders(ids, own, codexHome)
    },
  })
  cleanup.push(async () => {
    await adapter.dispose?.()
  })
  const sent = (method: string) =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Json)
          .filter((entry) => entry.msg?.method === method)
          .map((entry) => entry.msg.params as Json)
      : []
  return { adapter, sent }
}

describe("Codex history mapping", () => {
  test("items map the way the live turn maps them, plus the user's own messages", () => {
    const threadId = CODEX_THREAD.thread.id as string
    const entries = CODEX_THREAD.items.flatMap((entry) => codexHistoryEntries(threadId, entry.item))
    const id = (item: string) => `codex:${threadId}:${item}`
    expect(entries.map((entry) => entry.type)).toEqual(["user", "reasoning", "text", "tool", "tool", "tool", "text", "user", "tool", "compaction", "text"])
    expect(entries[0]).toEqual({ type: "user", id: id("01a1867f-a3e7-7281-8eed-be7384adec08"), text: "USER asks one", at: 1793257874408 })
    expect(entries[1]).toMatchObject({ type: "reasoning", text: "THOUGHT summary", done: true, startedAt: 1793257876900, at: 1793257877000 })
    expect(entries[2]).toMatchObject({ type: "text", id: id("msg_0ec0dbc145d1cde3016ae34418"), text: "REPLY commentary", phase: "commentary" })
    expect(entries[3]).toMatchObject({ type: "tool", tool: "Shell", status: "completed", detail: "cat README.md", output: "OUTPUT of the command\n", exitCode: 0 })
    expect(entries[4]).toMatchObject({ type: "tool", tool: "mem.session_start_context", output: "MCP RESULT", status: "completed" })
    expect(entries[5]).toMatchObject({ type: "tool", tool: "WebSearch", detail: "SEARCH query", status: "completed" })
    expect(entries[6]).toMatchObject({ type: "text", text: "REPLY final one", phase: "final" })
    expect(entries[8]).toMatchObject({ type: "tool", tool: "Edit", diffs: [{ path: "/tmp/ws/a.txt", patch: "@@ -1 +1 @@\n-old\n+new\n" }] })
    expect(entries[9]).toMatchObject({ type: "compaction", id: id("compact-c1"), state: "done" })
  })
})

describe("Codex listExternal / readExternal", () => {
  test("lists interactive threads newest first, without Rudder's own, gone folders, old ones; marks loaded elsewhere", async () => {
    const root = tempRoot()
    const cwd = join(root, "proj")
    mkdirSync(cwd)
    const now = Date.now()
    const at = (ms: number) => Math.floor(ms / 1000)
    const page1 = [
      codexThread({ id: "thr-a", cwd, updatedAt: at(now - 1000), name: "Named A", preview: "first A" }),
      codexThread({ id: "thr-rudder", cwd, updatedAt: at(now - 2000), originator: "rudder" }),
      codexThread({ id: "thr-gone", cwd: join(root, "removed"), updatedAt: at(now - 3000) }),
      codexThread({ id: "thr-busy", cwd, updatedAt: at(now - 4000), preview: "busy preview" }),
      codexThread({ id: "thr-ours", cwd, updatedAt: at(now - 5000), preview: "" }),
    ]
    const page2 = [codexThread({ id: "thr-old", cwd, updatedAt: at(now - 20 * DAY) })]
    const script = codexScript(root, [
      { expect: "thread/list", result: { data: page1, nextCursor: "p2", backwardsCursor: null } },
      { expect: "thread/list", result: { data: page2, nextCursor: "p3", backwardsCursor: null } },
    ])
    const { adapter, sent } = codex(script, (ids, own) => new Map([["thr-busy", [99_999]], ["thr-ours", [own]], ["thr-a", []]].filter(([id]) => ids.includes(id as string)) as [string, number[]][]))
    const found = await adapter.listExternal!({ since: now - 14 * DAY, limit: 50 })
    expect(found.map((entry) => entry.nativeId)).toEqual(["thr-a", "thr-busy", "thr-ours"])
    expect(found[0]).toMatchObject({ title: "Named A", cwd, preview: "first A", updatedAt: at(now - 1000) * 1000 })
    expect(found[0]!.inUse).toBeUndefined()
    expect(found[1]).toMatchObject({ title: "busy preview", inUse: true })
    expect(found[2]!.inUse).toBeUndefined()
    const lists = sent("thread/list")
    expect(lists[0]).toMatchObject({ sourceKinds: ["cli", "vscode"], sortKey: "updated_at" })
    expect(lists[1]).toMatchObject({ cursor: "p2" })
    // The second page reached past the window: no third request.
    expect(lists).toHaveLength(2)
  })

  test("readExternal pages thread/items/list across the whole thread", async () => {
    const root = tempRoot()
    const threadId = CODEX_THREAD.thread.id as string
    const script = codexScript(root, [
      { expect: "thread/items/list", result: { data: CODEX_THREAD.items.slice(0, 8), nextCursor: "c1", backwardsCursor: null } },
      { expect: "thread/items/list", result: { data: CODEX_THREAD.items.slice(8), nextCursor: null, backwardsCursor: null } },
    ])
    const { adapter, sent } = codex(script)
    const entries = (await adapter.readExternal!(threadId, "/tmp/ws")).entries
    expect(entries.filter((entry) => entry.type === "user").map((entry) => (entry as { text: string }).text)).toEqual(["USER asks one", "USER asks two"])
    expect(entries).toHaveLength(11)
    const reads = sent("thread/items/list")
    expect(reads[0]).toMatchObject({ threadId })
    expect(reads[0]!.turnId).toBeUndefined()
    expect(reads[1]).toMatchObject({ threadId, cursor: "c1" })
    // Reading never loads the thread into this process.
    expect(sent("thread/resume")).toEqual([])
  })

  test("readExternal refuses a thread another process opened since the list", async () => {
    const root = tempRoot()
    const { adapter, sent } = codex(codexScript(root, []), (ids) => new Map(ids.map((id) => [id, [99_999]])))
    const error = await adapter.readExternal!("thr-x", "/tmp/ws").catch((caught: unknown) => caught)
    expect((error as { code?: string }).code).toBe("in_use")
    expect(sent("thread/items/list")).toEqual([])
  })
})

test("Codex checks writer locks in the app-server's reported configuration directory", async () => {
  const cwd = tempRoot()
  const script = codexScript(cwd, [{ expect: "thread/list", result: {
    data: [codexThread({ id: "held", cwd, updatedAt: Math.floor(Date.now() / 1000) })],
  } }])
  const { adapter } = codex(script, (_ids, own, root) =>
    root === "/tmp/codex-home" ? new Map([["held", [own + 1]]]) : new Map())
  expect(await adapter.listExternal!({ since: 0, limit: 5 })).toMatchObject([{ nativeId: "held", inUse: true }])
  expect(await adapter.externalInUse!("held")).toBe(true)
})

function acp(spec: typeof GROK_SPEC, scenario: string, geminiProjectsDir?: string, dialect?: AcpDialect) {
  const log = join(tempRoot(), "acp.jsonl")
  const adapter = createAcpAdapter({ spec, command: [process.execPath, join(ADAPTER, "acp", "fake-agent.ts"), scenario, log], geminiProjectsDir, dialect })
  cleanup.push(async () => {
    await adapter.dispose?.()
  })
  const received = (method: string) =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Json)
          .filter((message) => message.method === method)
      : []
  return { adapter, received }
}

describe("ACP listExternal / readExternal", () => {

  test("pi list is independent of the previous session cwd", async () => {
    const root = tempRoot()
    const first = join(root, "first")
    const second = join(root, "second")
    mkdirSync(first)
    mkdirSync(second)
    const now = Date.now()
    const updatedAt = new Date(now).toISOString()
    const scenario = acpScenario(root, "grok", {
      listPages: [[{ sessionId: "p1", cwd: first, updatedAt }, { sessionId: "p2", cwd: second, updatedAt }]],
      listByWorkspace: "last-opened",
    })
    const { adapter } = acp(BUILTIN_AGENTS.find((entry) => entry.spec.id === "pi")!.spec, scenario, undefined, piAcpLegacyDialect)
    await adapter.readExternal!("p2", second)
    const found = await adapter.listExternal!({ since: now - DAY, limit: 50 })
    expect(found.map((entry) => entry.nativeId)).toEqual(["p1", "p2"])
  })

  test("Grok: session/list pages, gone folders and old sessions left out", async () => {
    const root = tempRoot()
    const cwd = join(root, "proj")
    mkdirSync(cwd)
    const now = Date.now()
    const iso = (ms: number) => new Date(ms).toISOString()
    const base = withCwd(ACP_REPLAYS.grok.session, cwd)
    const scenario = acpScenario(root, "grok", {
      listPages: [
        [
          { ...base, sessionId: "g-1", updatedAt: iso(now - 1000) },
          { ...base, sessionId: "g-gone", cwd: join(root, "gone"), updatedAt: iso(now - 2000) },
        ],
        [
          { ...base, sessionId: "g-2", title: null, updatedAt: iso(now - 3000) },
          { ...base, sessionId: "g-old", updatedAt: iso(now - 30 * DAY) },
        ],
      ],
    })
    const { adapter, received } = acp(GROK_SPEC, scenario)
    const found = await adapter.listExternal!({ since: now - 14 * DAY, limit: 50 })
    expect(found.map((entry) => entry.nativeId)).toEqual(["g-1", "g-2"])
    expect(found[0]).toMatchObject({ title: base.title, cwd, updatedAt: now - 1000 })
    expect(found[1]!.title).toBe("")
    expect(received("session/list").map((message) => message.params.cursor ?? null)).toEqual([null, "page-1"])
    expect(received("session/new")).toEqual([])
  })

  test("Gemini discovers native CLI history when its ACP server only exposes load", async () => {
    const root = tempRoot()
    const cwd = join(root, "workspace")
    const other = join(root, "another-workspace")
    const projects = join(root, "gemini", "tmp")
    const chat = join(projects, "workspace", "chats")
    mkdirSync(cwd)
    mkdirSync(other)
    mkdirSync(chat, { recursive: true })
    writeFileSync(join(chat, "..", ".project_root"), cwd)
    const nativeId = "12a22b00-1528-4325-8d31-103bc232bcd3"
    const now = new Date().toISOString()
    const file = (id: string, kind = "main") => [
      { sessionId: id, startTime: now, lastUpdated: now, kind },
      { id: "prompt", type: "user", content: [{ text: "Native Gemini history" }] },
      { $set: { lastUpdated: now } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n"
    writeFileSync(join(chat, "session-recent.jsonl"), file(nativeId))
    writeFileSync(join(chat, "session-assistant.jsonl"), file("12a22b00-1528-4325-8d31-103bc232bcd4", "subagent"))
    writeFileSync(join(chat, "session-invalid.jsonl"), file("not-a-session"))
    const scenario = acpScenario(root, "grok", { loadReplayFrames: withCwd(ACP_REPLAYS.grok.replay, cwd) })
    const raw = JSON.parse(readFileSync(scenario, "utf8")) as Json
    raw.initialize.agentCapabilities.sessionCapabilities = {}
    writeFileSync(scenario, JSON.stringify(raw))
    const gemini = BUILTIN_AGENTS.find((entry) => entry.spec.id === "gemini")!.spec
    const { adapter, received } = acp(gemini, scenario, projects)
    const found = await adapter.listExternal!({ since: Date.now() - DAY, limit: 50 })
    expect(found).toMatchObject([{ nativeId, cwd, title: "Native Gemini history", hasHistory: true }])
    expect(await adapter.listExternal!({ since: Date.now() - DAY, limit: 50, cwd: other })).toEqual([])
    expect(await adapter.listExternal!({ since: Date.now() + DAY, limit: 50 })).toEqual([])
    const replay = (await adapter.readExternal!(found[0]!.nativeId, found[0]!.cwd)).entries
    expect(replay[0]?.type).toBe("user")
    expect(received("session/load")[0]?.params).toMatchObject({ sessionId: nativeId, cwd })
    expect(received("session/list")).toEqual([])
  })

  test("CodeBuddy discovers actual user messages by native ID and requested workspace", async () => {
    const root = tempRoot()
    const cwd = join(root, "workspace")
    const other = join(root, "another-workspace")
    const projects = join(root, "projects")
    const directory = join(projects, "workspace")
    mkdirSync(cwd)
    mkdirSync(other)
    mkdirSync(directory, { recursive: true })
    const nativeId = "12a22b00-1528-4325-8d31-103bc232bcd3"
    const row = { type: "message", role: "user", sessionId: nativeId, cwd, content: [{ type: "input_text", text: "CodeBuddy desktop history" }] }
    writeFileSync(join(directory, `${nativeId}.jsonl`), `${"long header".repeat(7000)}\n${JSON.stringify(row)}\n`)
    writeFileSync(join(directory, "12a22b00-1528-4325-8d31-103bc232bcd4.jsonl"), JSON.stringify(row))
    const query = { since: Date.now() - DAY, limit: 50 }
    expect(await listCodeBuddyJournals(query, projects)).toMatchObject([{ nativeId, cwd, title: "CodeBuddy desktop history", hasHistory: true }])
    expect(await listCodeBuddyJournals({ ...query, cwd: other }, projects)).toEqual([])
    row.content[0]!.text = "x".repeat(2 * 1024 * 1024) + "\\n\\\"trailing quote"
    writeFileSync(join(directory, `${nativeId}.jsonl`), JSON.stringify(row))
    expect((await listCodeBuddyJournals(query, projects))[0]?.title).toBe("x".repeat(160))
    row.content = []
    writeFileSync(join(directory, `${nativeId}.jsonl`), JSON.stringify(row))
    expect((await listCodeBuddyJournals(query, projects))[0]?.title).toBe("workspace")
  })

  test("DeepSeek Harness reads compressed v4 dialog without exposing its runtime-context messages", async () => {
    const root = tempRoot()
    const cwd = join(root, "workspace")
    const other = join(root, "another-workspace")
    const journals = join(root, "sessions")
    const nativeId = "12a22b00-1528-4325-8d31-103bc232bcd3"
    const directory = join(journals, "workspace", nativeId)
    mkdirSync(cwd)
    mkdirSync(other)
    mkdirSync(directory, { recursive: true })
    const content = (text: string) => [{ type: "text", text }]
    const rows = [
      { type: "session", version: 4, id: nativeId, cwd },
      { type: "user/message", seq: 2, time: 1000, data: { source: { kind: "user" }, content: content("Question") } },
      { type: "user/message", seq: 3, time: 1000, data: { source: { kind: "runtime-context" }, content: content("Internal prompt") } },
      { type: "assistant/message", seq: 4, time: 2000, data: { message: { content: content("Answer") } } },
    ]
    writeFileSync(join(directory, "session.v4.jsonl.zstd"), zstdCompressSync(rows.map((row) => JSON.stringify(row)).join("\n")))
    const query = { since: Date.now() - DAY, limit: 50 }
    expect(await listDeepSeekJournals([{ sessionId: nativeId, cwd }], query, journals)).toMatchObject([{ nativeId, cwd }])
    expect(await listDeepSeekJournals([], query, join(directory, "session.v4.jsonl.zstd"))).toEqual([])
    expect(await listDeepSeekJournals([{ sessionId: nativeId, cwd: other }], { ...query, cwd }, join(directory, "session.v4.jsonl.zstd"))).toEqual([])
    expect(await readDeepSeekJournal(nativeId, cwd, journals)).toMatchObject([
      { type: "user", text: "Question", at: 1000 },
      { type: "text", text: "Answer", at: 2000 },
    ])
    await expect(readDeepSeekJournal(nativeId, other, journals)).rejects.toThrow("did not match")
  })

  test("a signed-out ACP session list reports login_required", async () => {
    const scenario = acpScenario(tempRoot(), "grok", { listError: { code: -32000, message: "Authentication required" } })
    const { adapter } = acp(GROK_SPEC, scenario)
    await expect(adapter.listExternal!({ since: 0, limit: 1 })).rejects.toMatchObject({ reason: "login_required" })
  })

  test("an agent without session/list or loadSession says no_session_list", async () => {
    const root = tempRoot()
    const scenario = acpScenario(root, "grok", {})
    const raw = JSON.parse(readFileSync(scenario, "utf8")) as Json
    raw.initialize.agentCapabilities.sessionCapabilities = { resume: {} }
    writeFileSync(scenario, JSON.stringify(raw))
    const { adapter } = acp(GROK_SPEC, scenario)
    const error = await adapter.listExternal!({ since: 0, limit: 50 }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(HandoffUnsupported)
    expect((error as HandoffUnsupported).reason).toBe("no_session_list")
  })

  test("a missing command says not_installed", async () => {
    const adapter = createAcpAdapter({ spec: GROK_SPEC, command: ["rudder-no-such-agent-binary"] })
    cleanup.push(async () => {
      await adapter.dispose?.()
    })
    const error = await adapter.listExternal!({ since: 0, limit: 50 }).catch((caught: unknown) => caught)
    expect((error as HandoffUnsupported).reason).toBe("not_installed")
  })

  test("Grok: session/load's replay becomes history; the session is closed after", async () => {
    const root = tempRoot()
    const cwd = join(root, "proj")
    mkdirSync(cwd)
    const replay = withCwd(ACP_REPLAYS.grok.replay, cwd)
    const scenario = acpScenario(root, "grok", { loadReplayFrames: replay })
    const { adapter, received } = acp(GROK_SPEC, scenario)
    const entries = (await adapter.readExternal!("g-1", cwd)).entries
    expect(received("session/load")[0].params).toMatchObject({ sessionId: "g-1", cwd })
    expect(received("session/close").map((message) => message.params.sessionId)).toEqual(["g-1"])
    const kinds = entries.map((entry) => entry.type)
    expect(kinds[0]).toBe("user")
    expect((entries[0] as { text: string }).text).toContain("order_pizza")
    expect(kinds.filter((kind) => kind === "tool")).toHaveLength(3)
    expect(kinds).toContain("reasoning")
    const reply = entries.filter((entry): entry is Extract<HistoryEntry, { type: "text" }> => entry.type === "text").at(-1)!
    expect(reply.text).toContain("probe__order_pizza")
    // Deterministic ids: importing the same replay twice gives the same rows.
    const again = (await adapter.readExternal!("g-1", cwd)).entries
    expect(again.map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id))
    expect(entries[0]!.id).toBe("grok:g-1:0")
    // Grok stamps each frame: rows keep the agent's own time.
    expect(entries[0]!.at).toBeGreaterThan(1_700_000_000_000)
    for (const entry of entries) if (entry.type === "tool") expect(entry.status).toBe("completed")
  })

  test("Copilot: chunks merge per message, Info lines drop, a tool left open ends cancelled", async () => {
    const root = tempRoot()
    const cwd = join(root, "proj")
    mkdirSync(cwd)
    const scenario = acpScenario(root, "copilot", { loadReplay: [], loadReplayFrames: withCwd(ACP_REPLAYS.copilot.replay, cwd) })
    const { adapter } = acp(COPILOT_SPEC, scenario)
    const entries = (await adapter.readExternal!("c-1", cwd)).entries
    const brief = entries.map((entry) => (entry.type === "tool" ? `tool:${entry.title}:${entry.status}` : `${entry.type}:${(entry as { text: string }).text}`))
    expect(brief).toEqual([
      "user:USER hello",
      "text:REPLY part one, part two.",
      "user:USER make a file",
      "tool:Create rudder.txt:completed",
      "tool:Still running:cancelled",
      "text:REPLY made it.",
    ])
  })

  test("handoff.list AbortSignal poisons a wedged ACP connection so the next list recovers", async () => {
    const root = tempRoot()
    const spawnsFile = join(root, "spawns.txt")
    const script = join(root, "wedged-list.ts")
    writeFileSync(
      script,
      `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnsFile)}, process.pid + "\\n");
const spawnNo = readFileSync(${JSON.stringify(spawnsFile)}, "utf8").trim().split("\\n").length;
const dec = new TextDecoder();
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.22" }, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } } } });
    } else if (msg.method === "session/list") {
      if (spawnNo === 1) continue; // Hang past handoff.list timeout!
      send({ id: msg.id, result: { sessions: [{ sessionId: "recovered-1", cwd: ${JSON.stringify(root)}, title: "Recovered", updatedAt: new Date().toISOString() }], nextCursor: null } });
    }
  }
}
`,
    )
    const agySpec = BUILTIN_AGENTS.find((entry) => entry.spec.id === "antigravity")!.spec
    const agy = createAcpAdapter({ spec: agySpec, command: [process.execPath, script], requestTimeoutMs: 60_000 })
    cleanup.push(async () => {
      await agy.dispose?.()
    })
    const k = harness({ root, agents: [agy], handoffExtra: { listTimeoutMs: 120 } })
    cleanup.push(async () => {
      await k.cleanup()
    })

    const first = await k.ok<{ entries: Json[]; unsupported: Array<{ agent: string; reason: string }> }>("handoff.list", { agents: "all", agent: "antigravity" })
    expect(first.entries).toEqual([])
    expect(first.unsupported).toEqual([{ agent: "antigravity", reason: "unavailable" }])
    // Wedged process #1 must be poisoned and removed from the reusable pool immediately, then reaped promptly.
    expect(agy.processStats!().filter((p) => !p.poisoned)).toEqual([])
    const reapDeadline = Date.now() + 2_000
    while (agy.processes!().length > 0 && Date.now() < reapDeadline) await Bun.sleep(10)
    expect(agy.processes!()).toEqual([])

    const second = await k.ok<{ entries: Json[]; unsupported: Array<{ agent: string; reason: string }> }>("handoff.list", { agents: "all", agent: "antigravity" })
    expect(second.entries).toHaveLength(1)
    expect(second.entries[0]?.title).toBe("Recovered")
  })

  test("Gemini reads local journals with zero ACP spawns in background and caches load-only caps afterwards", async () => {
    const root = tempRoot()
    const cwd = join(root, "workspace")
    const projects = join(root, "gemini", "tmp")
    const chat = join(projects, "workspace", "chats")
    mkdirSync(cwd)
    mkdirSync(chat, { recursive: true })
    writeFileSync(join(chat, "..", ".project_root"), cwd)
    const nativeId = "12a22b00-1528-4325-8d31-103bc232bcd5"
    const now = new Date().toISOString()
    writeFileSync(join(chat, "session-bg.jsonl"), [
      JSON.stringify({ sessionId: nativeId, startTime: now, lastUpdated: now, kind: "main" }),
      JSON.stringify({ id: "prompt", type: "user", content: [{ text: "Zero-spawn Gemini" }] }),
    ].join("\n") + "\n")
    const scenario = acpScenario(root, "grok", { loadReplayFrames: withCwd(ACP_REPLAYS.grok.replay, cwd) })
    const raw = JSON.parse(readFileSync(scenario, "utf8")) as Json
    raw.initialize.agentCapabilities.sessionCapabilities = {}
    writeFileSync(scenario, JSON.stringify(raw))
    const gemini = BUILTIN_AGENTS.find((entry) => entry.spec.id === "gemini")!.spec
    const { adapter, received } = acp(gemini, scenario, projects)

    const bgFound = await (adapter.listExternal as (o: { since: number; limit: number; background?: boolean }) => Promise<Json[]>)({
      since: Date.now() - DAY,
      limit: 50,
      background: true,
    })
    expect(bgFound).toMatchObject([{ nativeId, cwd, title: "Zero-spawn Gemini", hasHistory: true }])
    expect(adapter.processes!()).toEqual([])
    expect(received("session/list")).toEqual([])

    // First foreground call probes initialize once, then subsequent calls after recycle reuse cachedInitCaps without respawning.
    await adapter.listExternal!({ since: Date.now() - DAY, limit: 50 })
    const pid = adapter.processes!()[0]!.pid
    await adapter.recycleProcess?.(pid, "idle_retired")
    expect(adapter.processes!()).toEqual([])
    await adapter.listExternal!({ since: Date.now() - DAY, limit: 50 })
    expect(adapter.processes!()).toEqual([])
  })

  test("background listExternal does not refresh idle timers on open Codex or ACP connections", async () => {
    const root = tempRoot()
    const cwd = join(root, "proj")
    mkdirSync(cwd)
    const now = Date.now()
    const at = (ms: number) => Math.floor(ms / 1000)

    const codexScriptPath = codexScript(root, Array.from({ length: 6 }, () => (
      { expect: "thread/list", result: { data: [codexThread({ id: "thr-idle", cwd, updatedAt: at(now - 1000) })], nextCursor: null, backwardsCursor: null } }
    )))
    const codexLog = join(root, "codex-idle.jsonl")
    const codexAdapter = createCodexAdapter({
      spec: CODEX_SPEC,
      command: [process.execPath, join(ADAPTER, "codex", "fake-app-server.ts"), codexScriptPath, codexLog],
      runtimePolicy: { processIdleMs: 120 },
    })
    cleanup.push(async () => { await codexAdapter.dispose?.() })
    await codexAdapter.listExternal!({ since: now - DAY, limit: 10 })
    expect(codexAdapter.processes!()).toHaveLength(1)
    for (let i = 0; i < 4; i += 1) {
      await Bun.sleep(45)
      if (codexAdapter.processes!().length === 0) break
      await (codexAdapter.listExternal as (o: { since: number; limit: number; background?: boolean }) => Promise<unknown>)({
        since: now - DAY,
        limit: 10,
        background: true,
      })
    }
    await Bun.sleep(60)
    expect(codexAdapter.processes!()).toEqual([])

    const grokScenario = acpScenario(root, "grok", { listPages: [[{ ...withCwd(ACP_REPLAYS.grok.session, cwd), sessionId: "g-idle", updatedAt: new Date(now).toISOString() }]] })
    const grokLog = join(root, "grok-idle.jsonl")
    const grokAdapter = createAcpAdapter({
      spec: GROK_SPEC,
      command: [process.execPath, join(ADAPTER, "acp", "fake-agent.ts"), grokScenario, grokLog],
      sessionProcess: false,
      runtimePolicy: { processIdleMs: 120 },
    })
    cleanup.push(async () => { await grokAdapter.dispose?.() })
    await grokAdapter.listExternal!({ since: now - DAY, limit: 10 })
    expect(grokAdapter.processes!()).toHaveLength(1)
    for (let i = 0; i < 4; i += 1) {
      await Bun.sleep(45)
      if (grokAdapter.processes!().length === 0) break
      await (grokAdapter.listExternal as (o: { since: number; limit: number; background?: boolean }) => Promise<unknown>)({
        since: now - DAY,
        limit: 10,
        background: true,
      })
    }
    await Bun.sleep(60)
    expect(grokAdapter.processes!()).toEqual([])
  })

  test("a background poll never replaces an aged Codex or ACP process and never retries into a spawn", async () => {
    const root = tempRoot()
    const cwd = join(root, "proj")
    mkdirSync(cwd)
    const now = Date.now()
    const at = (ms: number) => Math.floor(ms / 1000)
    type BackgroundList = (o: { since: number; limit: number; background?: boolean }) => Promise<unknown>

    const codexScriptPath = codexScript(root, Array.from({ length: 3 }, () => (
      { expect: "thread/list", result: { data: [codexThread({ id: "thr-aged", cwd, updatedAt: at(now - 1000) })], nextCursor: null, backwardsCursor: null } }
    )))
    const codexLog = join(root, "codex-aged.jsonl")
    const codexAdapter = createCodexAdapter({
      spec: CODEX_SPEC,
      command: [process.execPath, join(ADAPTER, "codex", "fake-app-server.ts"), codexScriptPath, codexLog],
      runtimePolicy: { maxAgeMs: 40 },
    })
    cleanup.push(async () => { await codexAdapter.dispose?.() })
    await codexAdapter.listExternal!({ since: now - DAY, limit: 10 })
    const codexPid = codexAdapter.processes!()[0]!.pid
    await Bun.sleep(80)
    await expect((codexAdapter.listExternal as BackgroundList)({ since: now - DAY, limit: 10, background: true }))
      .rejects.toBeInstanceOf(BackgroundListSkipped)
    expect(codexAdapter.processes!().map((p) => p.pid)).toEqual([codexPid])

    const grokScenario = acpScenario(root, "grok", { listPages: [[{ ...withCwd(ACP_REPLAYS.grok.session, cwd), sessionId: "g-aged", updatedAt: new Date(now).toISOString() }]] })
    const grokLog = join(root, "grok-aged.jsonl")
    const grokAdapter = createAcpAdapter({
      spec: GROK_SPEC,
      command: [process.execPath, join(ADAPTER, "acp", "fake-agent.ts"), grokScenario, grokLog],
      sessionProcess: false,
      runtimePolicy: { maxAgeMs: 40 },
    })
    cleanup.push(async () => { await grokAdapter.dispose?.() })
    await grokAdapter.listExternal!({ since: now - DAY, limit: 10 })
    const grokPid = grokAdapter.processes!()[0]!.pid
    await Bun.sleep(80)
    await expect((grokAdapter.listExternal as BackgroundList)({ since: now - DAY, limit: 10, background: true }))
      .rejects.toBeInstanceOf(BackgroundListSkipped)
    expect(grokAdapter.processes!().map((p) => p.pid)).toEqual([grokPid])
  })
})
