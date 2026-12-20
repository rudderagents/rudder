// Session handoff P2a (Codex) and P3 (ACP) through SessionService: handoff.list with and without the new phones' flag,
// handoff.inspect / import, and the first phone turn resuming the same native session. The Codex and Grok adapters
// are the real ones, talking to the offline fakes with recorded shapes (see sources.test.ts); Claude is test-kit's.
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAcpAdapter } from "../adapter/acp"
import { createCodexAdapter } from "../adapter/codex"
import { createFakeAdapter } from "../adapter/fake"
import { BUILTIN_AGENTS } from "../adapter/index"
import { BackgroundListSkipped, type AgentAdapter } from "../adapter/types"
import { ACP_REPLAYS, ADAPTER_FIXTURES, acpScenario, CODEX_THREAD, codexScript, codexThread, type Json, withCwd } from "./agent-fixtures"
import type { HandoffHost } from "./index"
import { harness, waitFor } from "./test-kit"

const spec = (id: string) => BUILTIN_AGENTS.find((entry) => entry.spec.id === id)!.spec

type Kit = ReturnType<typeof harness>

const kits: Kit[] = []
const adapters: AgentAdapter[] = []
afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose?.()
  for (const made of kits.splice(0)) await made.cleanup()
})

const at = (ms: number) => Math.floor(ms / 1000)
const iso = (ms: number) => new Date(ms).toISOString()

/** Everything a fake received, by method (the codex fake logs {dir, msg}; the ACP fake logs messages). */
function sentTo(log: string, method: string): Json[] {
  if (!existsSync(log)) return []
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Json)
    .map((entry) => (entry.dir ? entry.msg : entry))
    .filter((message) => message?.method === method)
}

/**
 * A kit whose registry has the fake Claude, a real Codex adapter on `codexSteps` (after the handshake), a real Grok
 * adapter with `grok` sessions and the recorded replay, and a Copilot that cannot list (its capabilities trimmed).
 */
function setup(codexSteps: (cwd: string, now: number, root: string) => Json[], grokOverrides: Json = {}, occupied = new Set(["thr-busy"])) {
  const now = Date.now()
  const root = mkdtempSync(join(tmpdir(), "rudder-handoff-"))
  const cwd = join(root, "work", "agents")
  mkdirSync(cwd, { recursive: true })
  const codexLog = join(root, "codex.jsonl")
  const codex = createCodexAdapter({
    spec: spec("codex"),
    command: [process.execPath, join(ADAPTER_FIXTURES, "codex", "fake-app-server.ts"), codexScript(root, codexSteps(cwd, now, root), root), codexLog],
    lockHolders: async (ids) => new Map(ids.filter((id) => occupied.has(id)).map((id) => [id, [424_242]])),
  })
  const grokLog = join(root, "grok.jsonl")
  const session = withCwd(ACP_REPLAYS.grok.session, cwd)
  const grokScenario = acpScenario(root, "grok", {
    listPages: [[{ ...session, sessionId: "g-1", updatedAt: iso(now - 60_000) }]],
    loadReplayFrames: withCwd(ACP_REPLAYS.grok.replay, cwd),
    ...grokOverrides,
  })
  const grok = createAcpAdapter({ spec: spec("grok"), command: [process.execPath, join(ADAPTER_FIXTURES, "acp", "fake-agent.ts"), grokScenario, grokLog] })
  // A Copilot whose initialize lacks session/list: it cannot be listed.
  const copilotScenario = acpScenario(root, "copilot", {})
  const raw = JSON.parse(readFileSync(copilotScenario, "utf8")) as Json
  raw.initialize.agentCapabilities.sessionCapabilities = { close: {} }
  writeFileSync(copilotScenario, JSON.stringify(raw))
  const copilot = createAcpAdapter({
    spec: spec("copilot"),
    command: [process.execPath, join(ADAPTER_FIXTURES, "acp", "fake-agent.ts"), copilotScenario, join(root, "copilot.jsonl")],
  })
  adapters.push(codex, grok, copilot)
  const k = harness({ root, agents: [codex, grok, copilot] })
  kits.push(k)
  return { k, cwd, now, codexLog, grokLog, grokScenario }
}

const codexList = (cwd: string, now: number) => ({
  expect: "thread/list",
  result: {
    data: [
      codexThread({ id: "thr-a", cwd, updatedAt: at(now - 30_000), name: "Codex thread A" }),
      codexThread({ id: "thr-busy", cwd, updatedAt: at(now - 90_000), preview: "busy one" }),
    ],
    nextCursor: null,
    backwardsCursor: null,
  },
})
const codexItems = { expect: "thread/items/list", result: { data: CODEX_THREAD.items, nextCursor: null, backwardsCursor: null } }

/** A Claude transcript the terminal has left, newest of the three agents' entries by a little. */
function claudeTranscript(k: Kit) {
  const nativeId = crypto.randomUUID()
  const term = k.terminal(nativeId)
  term.writer.title("Claude one")
  term.writer.turn("prompt", "reply")
  term.exit()
  return nativeId
}

describe("handoff.list across agents", () => {

  test("Qwen finds a terminal session only with a project cwd", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-handoff-qwen-"))
    const cwd = join(root, "project")
    const olderDirectory = join(root, "older")
    mkdirSync(cwd)
    mkdirSync(olderDirectory)
    const log = join(root, "qwen.jsonl")
    const scenario = acpScenario(root, "grok", {
      listPages: [[
        { sessionId: "native-one", cwd, title: "Existing session", updatedAt: iso(Date.now()) },
        { sessionId: "native-one", cwd: olderDirectory, title: "Older entry", updatedAt: iso(Date.now() - 1000) },
      ]],
      listByWorkspace: "explicit",
    })
    const qwen = createAcpAdapter({
      spec: spec("qwen"),
      command: [process.execPath, join(ADAPTER_FIXTURES, "acp", "fake-agent.ts"), scenario, log],
    })
    adapters.push(qwen)
    const sharedNativeId = {
      spec: spec("copilot"),
      reply: async () => {},
      listExternal: async () => [{ nativeId: "native-one", cwd, title: "Other agent", updatedAt: Date.now() }],
    } satisfies AgentAdapter
    const k = harness({ root, agents: [qwen, sharedNativeId] })
    kits.push(k)

    const scoped = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "qwen", cwd })
    expect(scoped.entries).toMatchObject([{ agent: "qwen", cwd, title: "Existing session" }])
    expect(sentTo(log, "session/list").map((message) => message.params.cwd)).toEqual([cwd])
    const global = await k.ok<{ entries: Json[] }>("handoff.list", { agents: "all" })
    expect(global.entries.map((entry) => entry.agent).sort()).toEqual(["copilot", "qwen"])
    expect(global.entries.find((entry) => entry.agent === "qwen")).toMatchObject({ cwd, title: "Existing session" })
  })

  test("overlapping history lists share only the same agent, folder and limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-handoff-shared-list-"))
    let release!: () => void
    const ready = new Promise<void>((resolve) => { release = resolve })
    const calls: number[] = []
    const adapter: AgentAdapter = {
      spec: spec("copilot"),
      reply: async () => {},
      listExternal: async ({ limit }) => {
        calls.push(limit)
        await ready
        return []
      },
    }
    const k = harness({ root, agents: [adapter] })
    kits.push(k)
    const list = (limit: number) => k.ok("handoff.list", { agent: "copilot", cwd: root, limit })
    const pending = [list(1), list(1), list(2)]
    release()
    await Promise.all(pending)
    expect(calls.sort()).toEqual([1, 2])
    await list(1)
    expect(calls).toHaveLength(3)
  })

  test("scope retains good agents when one times out", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-handoff-timeout-"))
    const good = {
      spec: spec("grok"),
      reply: async () => {},
      listExternal: async () => [{ nativeId: "found", cwd: root, title: "Found", updatedAt: Date.now() }],
    } satisfies AgentAdapter
    const slow = {
      spec: spec("copilot"),
      reply: async () => {},
      listExternal: async () => { throw new Error("ACP request timed out") },
    } satisfies AgentAdapter
    const k = harness({ root, agents: [good, slow] })
    kits.push(k)
    const result = await k.ok<{ entries: Json[]; unsupported: Json[] }>("handoff.list", { agents: "all", cwd: root })
    expect(result.entries).toMatchObject([{ agent: "grok", title: "Found" }])
    expect(result.unsupported).toEqual([{ agent: "copilot", reason: "unavailable" }])
  })

  test("the modern list explains readable sources with no matching sessions without changing legacy callers", async () => {
    const { k } = setup((cwd, now) => [codexList(cwd, now), codexList(cwd, now)])
    const cwd = join(k.root, "no-matching-session")
    const params = { agent: "codex", cwd }
    const legacy = await k.ok<{ entries: Json[]; unsupported: Json[] }>("handoff.list", params)
    expect(legacy).toEqual({ entries: [], unsupported: [] })
    const modern = await k.ok<{ entries: Json[]; unsupported: Json[] }>("handoff.list", { ...params, explainMissing: true })
    expect(modern).toEqual({ entries: [], unsupported: [{ agent: "codex", reason: "no_recent_history" }] })
  })

  test("old phones (no flag) get exactly the Claude list; new phones get every agent with `agent` on each entry", async () => {
    const { k, cwd } = setup((cwd, now) => [codexList(cwd, now)])
    claudeTranscript(k)
    const old = await k.ok<{ entries: Json[]; unsupported: Json[] }>("handoff.list")
    expect(old.entries.map((entry) => entry.agent)).toEqual(["claude"])
    expect(old.unsupported).toEqual([])
    // Old phones never start the other agents.
    expect(sentTo(join(k.root, "codex.jsonl"), "thread/list")).toEqual([])

    const all = await k.ok<{ entries: Json[]; unsupported: Json[] }>("handoff.list", { agents: "all" })
    expect(all.entries.map((entry) => `${entry.agent}:${entry.title}`)).toEqual([
      "claude:Claude one",
      "codex:Codex thread A",
      "grok:MultiSelect pizza toppings cheese mushroom olive",
      "codex:busy one",
    ])
    const [claude, codexA, grok, busy] = all.entries
    expect(Object.keys(claude!).sort()).toEqual(Object.keys(old.entries[0]!).sort())
    expect(codexA).toMatchObject({ agent: "codex", cwd, live: null, importable: true, writable: true })
    expect(codexA!.closeFirst).toBeUndefined()
    expect(busy).toMatchObject({ agent: "codex", importable: false, reason: "in_use" })
    expect(grok).toMatchObject({ agent: "grok", cwd, live: null, importable: true, closeFirst: true })
    expect(all.unsupported).toEqual([{ agent: "copilot", reason: "no_session_list" }])
  })

  test("`agent` filters to one agent", async () => {
    const { k } = setup((cwd, now) => [codexList(cwd, now)])
    claudeTranscript(k)
    const codex = await k.ok<{ entries: Json[]; unsupported: Json[] }>("handoff.list", { agent: "codex" })
    expect(codex.entries.map((entry) => entry.agent)).toEqual(["codex", "codex"])
    expect(codex.unsupported).toEqual([])
    const claude = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "claude", agents: "all" })
    expect(claude.entries.map((entry) => entry.agent)).toEqual(["claude"])
  })
})

describe("handoff.import for Codex", () => {

  test("idempotent import returns the same native binding", async () => {
    const { k } = setup((cwd, now) => [codexList(cwd, now), codexItems, codexItems])
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const ref = entries[0]!.ref
    const first = await k.ok<{ session: Json }>("handoff.import", { ref })
    const duplicate = await k.ok<{ session: Json }>("handoff.import", { ref })
    expect(duplicate.session.id).toBe(first.session.id)
    expect(k.store.findByNative("codex", "thr-a")?.id).toBe(first.session.id)
  })

  test("continuing a followed Codex session keeps newly saved desktop rows on the same binding", async () => {
    const item = (id: string, text: string) => ({ item: { id, type: "agentMessage", text, phase: "final_answer" } })
    const initial = item("initial", "Previously imported")
    const desktop = item("desktop", "Newly saved on the computer")
    const { k } = setup((cwd, now) => [
      codexList(cwd, now),
      { expect: "thread/items/list", result: { data: [initial] } },
      { expect: "thread/items/list", result: { data: [desktop, initial] } },
      { expect: "thread/items/list", result: { data: [initial, desktop] } },
      { expect: "thread/items/list", result: { data: [initial, desktop] } },
    ], {}, new Set())
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const ref = entries[0]!.ref
    const first = await k.ok<{ session: Json }>("handoff.import", { ref })
    const observed = await k.ok<{ rows: Json[] }>("handoff.observe", { ref })
    const resumed = await k.ok<{ session: Json }>("handoff.import", { ref, observed: true })
    await k.ok("handoff.import", { ref, observed: true })
    expect(resumed.session.id).toBe(first.session.id)
    expect(k.store.getSession(first.session.id)?.native_id).toBe("thr-a")
    const replies = k.store.listMessages(first.session.id).filter((row) => row.role === "assistant" && row.kind === "text")
    expect(replies.map((row) => row.id)).toEqual(observed.rows.map((row) => row.id))
    expect(replies.map((row) => row.text)).toEqual(["Previously imported", "Newly saved on the computer"])
  })

  test("refreshing a Codex binding copies new pictures after an imported image and keeps retries idempotent", async () => {
    const item = (id: string) => ({ item: { id, type: "agentMessage", text: `![preview](.preview/${id}.png)`, phase: "final_answer" } })
    const initial = item("initial")
    const tail = item("tail")
    const page = (data: Json[]) => ({ expect: "thread/items/list", result: { data } })
    const occupied = new Set<string>()
    const { k, cwd } = setup((cwd, now) => [codexList(cwd, now), page([initial]), page([initial, tail]), page([initial, tail]), page([initial, tail])], {}, occupied)
    const dir = join(cwd, ".preview")
    mkdirSync(dir)
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64")
    for (const id of ["initial", "tail"]) writeFileSync(join(dir, `${id}.png`), png)
    const host = (k.handoff as unknown as { host: Pick<HandoffHost, "replyImages"> }).host
    const copy = host.replyImages.bind(host)
    const protectedCopies: number[] = []
    spyOn(host, "replyImages").mockImplementation(async (...args) => {
      const result = await copy(...args)
      await k.service.pruneAgentImages(0)
      protectedCopies.push(k.store.pendingAgentImages().length)
      return result
    })
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const ref = entries[0]!.ref
    const { session } = await k.ok<{ session: Json }>("handoff.import", { ref })
    const stage = k.store.stageAgentImage.bind(k.store)
    spyOn(k.store, "stageAgentImage").mockImplementationOnce((...args) => {
      stage(...args)
      occupied.add("thr-a")
    })
    expect((await k.call("handoff.import", { ref })).error?.code).toBe("in_use")
    expect(k.store.pendingAgentImages()).toHaveLength(0)
    expect(readdirSync(join(cwd, ".rudder", "attachments", session.id))).toHaveLength(1)
    occupied.clear()
    await k.ok("handoff.import", { ref })
    await k.ok("handoff.import", { ref })
    const rows = k.store.listMessages(session.id).filter(row => row.kind !== "handoff")
    expect(rows.map(row => row.kind)).toEqual(["text", "image", "text", "image"])
    for (const row of rows.filter(row => row.kind === "image")) {
      const payload = JSON.parse(row.payload!)
      expect(readFileSync(join(cwd, ".rudder", "attachments", session.id, `${payload.id}-${payload.name}`))).toEqual(png)
    }
    expect(protectedCopies).toEqual([1, 1, 1])
    expect(k.store.pendingAgentImages()).toHaveLength(0)
  })

  test("reimporting a released Codex thread appends fresh desktop rows without duplicating the phone's turn", async () => {
    const item = (id: string, text: string, user = false) => ({ item: user
      ? { id, type: "userMessage", content: [{ type: "text", text }] }
      : { id, type: "agentMessage", text, phase: "final_answer" } })
    const initial = item("initial", "First desktop reply")
    const phone = item("native-phone", "Phone prompt", true)
    const reply = item("phone-reply", "Phone reply")
    const later = item("desktop-later", "New desktop reply")
    const items = [initial, phone, reply, later]
    const { k } = setup((cwd, now) => [
      codexList(cwd, now), { expect: "thread/items/list", result: { data: [initial] } },
      codexList(cwd, now), { expect: "thread/items/list", result: { data: items } },
      { expect: "thread/items/list", result: { data: items } },
    ], {}, new Set())
    const find = async () => (await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })).entries[0]!.ref
    const { session } = await k.ok<{ session: Json }>("handoff.import", { ref: await find() })
    k.store.insertMessage({ id: "phone-local", session_id: session.id, kind: "text", role: "user", text: "Phone prompt", created_at: Date.now() })
    k.store.insertMessage({ id: "codex:thr-a:phone-reply", session_id: session.id, kind: "text", role: "assistant", text: "Phone reply", created_at: Date.now() })
    const ref = await find()
    const returned = await k.ok<{ session: Json }>("handoff.import", { ref })
    await k.ok("handoff.import", { ref })
    expect(returned.session.id).toBe(session.id)
    expect(k.store.listMessages(session.id).filter((row) => row.kind === "text").map((row) => row.text))
      .toEqual(["First desktop reply", "Phone prompt", "Phone reply", "New desktop reply"])
  })

  test("a native preview is not silently imported as empty history", async () => {
    const { k } = setup((cwd, now) => [
      { expect: "thread/list", result: { data: [codexThread({ id: "known", cwd, updatedAt: at(now), preview: "Existing exchange" })] } },
      { expect: "thread/items/list", result: { data: [] } },
    ])
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    expect((await k.call("handoff.import", { ref: entries[0]!.ref })).error?.code).toBe("unavailable")
    expect(k.store.findByNative("codex", "known")).toBeNull()
  })

  test("a genuinely empty thread remains importable", async () => {
    const { k } = setup((cwd, now) => [
      { expect: "thread/list", result: { data: [codexThread({ id: "empty", cwd, updatedAt: at(now), preview: "", name: "Blank workspace" })] } },
      { expect: "thread/items/list", result: { data: [] } },
    ])
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const { session } = await k.ok<{ session: Json }>("handoff.import", { ref: entries[0]!.ref })
    expect(k.store.findByNative("codex", "empty")?.id).toBe(session.id)
  })

  test("a thread comes over as history bound to its thread id; the phone's next turn resumes that thread", async () => {
    const { k, codexLog } = setup((cwd, now, root) => {
      const path = join(root, "sessions", "rollout-thr-a.jsonl")
      mkdirSync(join(root, "sessions"))
      const context = (model: string, effort: string, approval_policy: string, sandbox_policy: Json) =>
        JSON.stringify({ type: "turn_context", payload: { model, effort, approval_policy, sandbox_policy, approvals_reviewer: "user" } })
      writeFileSync(path, [
        context("gpt-6-luna", "low", "untrusted", { type: "workspace-write" }),
        context("gpt-6.2-sol", "high", "never", { type: "danger-full-access" }),
        "",
      ].join("\n"))
      const list = codexList(cwd, now)
      list.result.data[0] = { ...list.result.data[0], path, model: "gpt-6-luna", reasoningEffort: "low" }
      return [
        list,
        codexItems,
        codexItems,
        codexItems,
        { expect: "thread/list", result: { data: [codexThread({ id: "thr-a", cwd, updatedAt: at(now - 30_000), name: "Codex thread A" })], nextCursor: null, backwardsCursor: null } },
        { expect: "account/read", result: { account: { type: "chatgpt", email: null, planType: "plus" }, requiresOpenaiAuth: true } },
        { expect: "thread/resume", result: { thread: { id: "thr-a", status: { type: "idle" }, turns: [] }, model: "gpt-6-luna", cwd, approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: { type: "workspaceWrite" }, reasoningEffort: "low" } },
        { expect: "turn/start", result: { turn: { id: "turn-p1", rootTurnId: "turn-p1", items: [], itemsView: "notLoaded", status: "inProgress", error: null } } },
        { send: { method: "item/completed", params: { threadId: "thr-a", turnId: "turn-p1", item: { type: "agentMessage", id: "msg-p1", text: "phone reply", phase: "final_answer", memoryCitation: null, delivery: null, questions: null } } } },
        { send: { method: "turn/completed", params: { threadId: "thr-a", turn: { id: "turn-p1", rootTurnId: "turn-p1", items: [{ type: "agentMessage", id: "msg-p1", text: "phone reply", phase: "final_answer" }], itemsView: "full", status: "completed", error: null } } } },
      ]
    })
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const ref = entries.find((entry) => entry.title === "Codex thread A")!.ref
    const inspect = await k.ok<Json>("handoff.inspect", { ref })
    expect(inspect).toMatchObject({ title: "Codex thread A", messages: 5, earlier: 0, live: null })
    expect(inspect.closeFirst).toBeUndefined()
    const { session } = await k.ok<{ session: Json }>("handoff.import", { ref, inheritSettings: true })
    const row = k.store.getSession(session.id)!
    expect(row).toMatchObject({ agent: "codex", native_id: "thr-a", origin: "terminal", permission_mode: "fullAccess", title: "Codex thread A", model: "gpt-6.2-sol", effort: "high" })
    const rows = k.store.listMessages(session.id)
    expect(rows.map((message) => message.kind)).toEqual(["handoff", "text", "reasoning", "text", "tool", "tool", "tool", "text", "text", "tool", "compaction", "text"])
    expect(rows[1]).toMatchObject({ role: "user", text: "USER asks one", id: "codex:thr-a:01a1867f-a3e7-7281-8eed-be7384adec08" })
    expect(JSON.parse(rows[4]!.payload!)).toMatchObject({ tool: "Shell", status: "completed", imported: true })
    // The confirmation reads the saved history again in case the desktop ran another turn after the preview.
    expect(sentTo(codexLog, "thread/items/list")).toHaveLength(2)
    // Again: the same binding and only native rows beyond the imported tail.
    const again = await k.ok<{ session: Json }>("handoff.import", { ref, inheritSettings: true })
    expect(again.session.id).toBe(session.id)
    const relisted = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    expect(relisted.entries[0]).toMatchObject({ sessionId: session.id })

    await k.ok("message.send", { sessionId: session.id, text: "from the phone" })
    await waitFor(() => k.store.listMessages(session.id).some((message) => message.text === "phone reply"), 5000)
    expect(sentTo(codexLog, "thread/resume")[0]!.params).toMatchObject({
      threadId: "thr-a", model: "gpt-6.2-sol", approvalPolicy: "never", sandbox: "danger-full-access",
    })
    expect(sentTo(codexLog, "turn/start")[0]!.params).toMatchObject({
      threadId: "thr-a", model: "gpt-6.2-sol", effort: "high", approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" },
    })
    const texts = k.store.listMessages(session.id).map((message) => message.text)
    expect(texts.slice(-3)).toEqual(["以下在手机上", "from the phone", "phone reply"])
  })

  test("a custom Codex approval and sandbox combination keeps the agent's import default", async () => {
    const { k } = setup((cwd, now, root) => {
      const path = join(root, "sessions", "rollout-thr-a.jsonl")
      mkdirSync(join(root, "sessions"))
      writeFileSync(path, JSON.stringify({
        type: "turn_context",
        payload: {
          model: "gpt-6.2-sol", effort: "medium", approval_policy: "never",
          sandbox_policy: { type: "read-only", network_access: false },
        },
      }) + "\n")
      const list = codexList(cwd, now)
      list.result.data[0] = { ...list.result.data[0], path }
      return [list, codexItems]
    })
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const { session } = await k.ok<{ session: Json }>("handoff.import", { ref: entries[0]!.ref, inheritSettings: true })
    expect(session).toMatchObject({ model: "gpt-6.2-sol", effort: "medium", permissionMode: "ask" })
  })

  test("a long thread keeps its last 200 turns; 「更早的」 brings the rest by reading the thread again", async () => {
    const turns = 205
    const items = Array.from({ length: turns }, (_, n) => [
      { turnId: `t${n}`, item: { type: "userMessage", id: `u${n}`, content: [{ type: "text", text: `ask ${n}`, text_elements: [] }], startedAtMs: 1_790_000_000_000 + n * 10 } },
      { turnId: `t${n}`, item: { type: "agentMessage", id: `a${n}`, text: `answer ${n}`, phase: "final_answer", startedAtMs: 1_790_000_000_000 + n * 10 + 1 } },
    ]).flat()
    const page = { expect: "thread/items/list", result: { data: items, nextCursor: null, backwardsCursor: null } }
    const { k, codexLog } = setup((cwd, now) => [codexList(cwd, now), page, page])
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const { session } = await k.ok<{ session: Json }>("handoff.import", { ref: entries[0]!.ref })
    expect(session.importedEarlier).toBe(10)
    const rows = k.store.listMessages(session.id)
    expect(rows[0]).toMatchObject({ kind: "handoff", seq: 1 })
    expect(rows.filter((row) => row.role === "user")).toHaveLength(200)
    const { session: after } = await k.ok<{ session: Json }>("handoff.importEarlier", { id: session.id })
    expect(after.importedEarlier).toBeUndefined()
    expect(k.store.listMessages(session.id).filter((row) => row.role === "user").map((row) => row.text).slice(0, 2)).toEqual(["ask 0", "ask 1"])
    expect(sentTo(codexLog, "thread/items/list")).toHaveLength(2)
  })


  test("revision polling preserves full legacy pages, state and the final page cursor", async () => {
    const item = (text: string) => ({ item: { id: "latest", type: "agentMessage", text, phase: "final_answer" } })
    const page = (text: string, nextCursor: string | null) => ({
      expect: "thread/items/list", result: { data: [item(text)], nextCursor },
    })
    const original = page("alpha".repeat(100), "older-1")
    const changed = page("bravo".repeat(100), "older-1")
    const shifted = page("bravo".repeat(100), "older-2")
    const occupied = new Set(["thr-busy"])
    const { k, codexLog } = setup((cwd, now) => [
      codexList(cwd, now), original, original, original, changed, shifted, shifted, shifted,
      page("earlier", null), shifted,
    ], {}, occupied)
    const host = (k.handoff as unknown as { host: Pick<HandoffHost, "writable"> }).host
    let writable = true
    const permission = spyOn(host, "writable").mockImplementation(async () => writable)
    try {
      const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
      const ref = entries.find((entry) => entry.reason === "in_use")!.ref
      const read = async (params: Record<string, unknown> = {}) => {
        const frame = await k.service.invoke("handoff.observe", { ref, ...params }, "observe", { frameBytes: 1100 })
        expect(frame.type).toBe("result")
        const size = Buffer.byteLength(JSON.stringify(frame))
        expect(size).toBeLessThanOrEqual(1100)
        return { result: frame.result as { rows?: Json[]; olderCursor?: string; revision?: string; unchanged?: boolean; inUse: boolean; writable: boolean }, size }
      }
      const legacy = await read()
      expect(legacy.result.rows?.map((row) => row.text)).toEqual(["alpha".repeat(100)])
      const full = await read()
      const expectedRows = legacy.result.rows
      expect(full.result.rows).toEqual(expectedRows)
      expect(full.result.revision).toBeDefined()
      expect(full.result.unchanged).toBe(false)
      writable = false
      const unchanged = await read({ ifRevision: full.result.revision })
      expect(unchanged.result.rows).toBeUndefined()
      expect(unchanged.result).toMatchObject({ revision: full.result.revision, unchanged: true, inUse: true, writable: false, olderCursor: "older-1" })
      expect(unchanged.size).toBeLessThan(full.size)
      const revised = await read({ ifRevision: full.result.revision })
      expect(revised.result.unchanged).toBe(false)
      expect(revised.result.revision).not.toBe(full.result.revision)
      expect(revised.result.rows?.map((row) => row.text)).toEqual(["bravo".repeat(100)])
      const cursorChanged = await read({ ifRevision: revised.result.revision })
      expect(cursorChanged.result.unchanged).toBe(false)
      expect(cursorChanged.result.revision).not.toBe(revised.result.revision)
      expect(cursorChanged.result.olderCursor).toBe("older-2")
      expect(cursorChanged.result.rows).toEqual(revised.result.rows)
      occupied.clear()
      writable = true
      const released = await read({ ifRevision: cursorChanged.result.revision })
      expect(released.result.rows).toBeUndefined()
      expect(released.result).toMatchObject({ revision: cursorChanged.result.revision, unchanged: true, inUse: false, writable: true, olderCursor: "older-2" })
      const oldClient = await read()
      expect(oldClient.result.rows).toEqual(cursorChanged.result.rows)
      const older = await read({ olderCursor: "older-2", ifRevision: cursorChanged.result.revision })
      expect(older.result.rows?.map((row) => row.text)).toEqual(["earlier"])
      expect(older.result.unchanged).toBe(false)
      const oversized = await k.service.invoke("handoff.observe", { ref }, "observe", { frameBytes: 400 })
      expect(oversized.error?.code).toBe("response_too_large")
      expect(sentTo(codexLog, "thread/items/list")).toHaveLength(9)
      console.log(`handoff wire bytes: full=${full.size} unchanged=${unchanged.size} released=${released.size} legacy=${legacy.size}; reads=9`)
    } finally {
      permission.mockRestore()
    }
  })

  test("reserves revision bytes before trimming and hashes only the final response page", async () => {
    const item = (id: string, text: string) => ({ item: { id, type: "agentMessage", text, phase: "final_answer" } })
    const upstream = "u".repeat(256)
    const response = { expect: "thread/items/list", result: {
      data: [item("latest", "夏".repeat(200)), item("prior", "海".repeat(200))], nextCursor: upstream,
    } }
    const { k } = setup((cwd, now) => [codexList(cwd, now), response, response, response])
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const ref = entries.find((entry) => entry.reason === "in_use")!.ref
    const read = async (bytes: number, ifRevision?: string) => {
      const frame = await k.service.invoke("handoff.observe", { ref, ifRevision }, "tight", { frameBytes: bytes })
      expect(frame.type).toBe("result")
      const size = Buffer.byteLength(JSON.stringify(frame))
      expect(size).toBeLessThanOrEqual(bytes)
      return { size, result: frame.result as { rows?: Json[]; olderCursor?: string; revision: string; unchanged: boolean } }
    }
    const full = await read(4096)
    expect(full.result.rows).toHaveLength(2)
    expect(full.result.olderCursor).toBe(upstream)
    // The upstream cursor is longer than the reserved local one. One byte below the full frame
    // therefore has to omit a row; measuring only the original fields would incorrectly return both.
    const trimmed = await read(full.size - 1, full.result.revision)
    expect(trimmed.result.unchanged).toBe(false)
    expect(trimmed.result.revision).not.toBe(full.result.revision)
    expect(trimmed.result.rows).toEqual(full.result.rows?.slice(-1))
    expect(trimmed.result.olderCursor).not.toBe(upstream)
    const matching = await read(full.size - 1, trimmed.result.revision)
    expect(matching.result.rows).toBeUndefined()
    expect(matching.result.unchanged).toBe(true)
    expect(matching.result.olderCursor).toBe(trimmed.result.olderCursor)
    console.log(`handoff exact frame: full=${full.size} tightBudget=${full.size - 1} trimmed=${trimmed.size} unchanged=${matching.size}`)
  })

  test("observation resumes inside an adapter page before advancing its upstream cursor", async () => {
    const item = (id: string, text: string) => ({ item: { id, type: "agentMessage", text, phase: "final_answer" } })
    const latest = item("latest", "夏".repeat(200))
    const previous = item("previous", "海".repeat(200))
    const ownPage = { expect: "thread/items/list", result: { data: [latest, previous], nextCursor: "upstream" } }
    const { k } = setup((cwd, now) => [
      codexList(cwd, now), ownPage, ownPage,
      { expect: "thread/items/list", result: { data: [item("earlier", "earlier")], nextCursor: null } },
    ])
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const ref = entries.find((entry) => entry.reason === "in_use")!.ref
    const load = async (olderCursor?: string) => {
      const frame = await k.service.invoke("handoff.observe", { ref, olderCursor }, "observe", { frameBytes: 1100 })
      expect(frame.type).toBe("result")
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(1100)
      return frame.result as { rows: Array<{ id: string }>; olderCursor?: string }
    }
    const first = await load()
    expect(first.rows).toHaveLength(1)
    expect(first.olderCursor).not.toBe("upstream")
    const second = await load(first.olderCursor)
    expect(second.rows).toHaveLength(1)
    expect(second.rows[0]!.id).not.toBe(first.rows[0]!.id)
    expect(second.olderCursor).toBe("upstream")
    const older = await load(second.olderCursor)
    expect(older.rows).toHaveLength(1)
    expect(older.olderCursor).toBeUndefined()
  })

  test("observes an active Codex thread without importing or taking ownership", async () => {
    const item = (id: string, text: string) => ({ item: { id, type: "agentMessage", text, phase: "final_answer" } })
    const occupied = new Set(["thr-busy"])
    const { k, codexLog } = setup((cwd, now) => [
      codexList(cwd, now),
      { expect: "thread/items/list", result: { data: [item("latest", "Newest saved reply"), item("previous", "Prior reply")], nextCursor: "older-1" } },
      { expect: "thread/items/list", result: { data: [item("older", "Earlier saved reply")], nextCursor: null } },
      { expect: "thread/items/list", result: { data: [item("latest", "Newest saved reply")], nextCursor: null } },
      { expect: "thread/items/list", result: { data: [item("latest", "Newest saved reply")], nextCursor: null } },
    ], {}, occupied)
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const busy = entries.find((entry) => entry.reason === "in_use")!
    expect(busy).toMatchObject({ observable: true, importable: false })
    const first = await k.ok<{ rows: Json[]; olderCursor?: string; inUse: boolean }>("handoff.observe", { ref: busy.ref })
    expect(first.inUse).toBe(true)
    expect(first.rows.map((row) => row.text)).toEqual(["Prior reply", "Newest saved reply"])
    expect(first.rows[0]).toMatchObject({ sessionId: busy.ref, kind: "text", role: "assistant", imported: true })
    expect(first.olderCursor).toBe("older-1")
    const older = await k.ok<{ rows: Json[] }>("handoff.observe", { ref: busy.ref, olderCursor: first.olderCursor })
    expect(older.rows.map((row) => row.text)).toEqual(["Earlier saved reply"])
    expect(sentTo(codexLog, "thread/items/list").map((message) => message.params)).toEqual([
      { threadId: "thr-busy", sortDirection: "desc", limit: 20 },
      { threadId: "thr-busy", sortDirection: "desc", limit: 20, cursor: "older-1" },
    ])
    expect(sentTo(codexLog, "thread/resume")).toEqual([])
    expect(sentTo(codexLog, "turn/start")).toEqual([])
    expect(k.store.findByNative("codex", "thr-busy")).toBeNull()
    expect((await k.call("handoff.import", { ref: busy.ref })).error?.code).toBe("in_use")
    expect((await k.call("handoff.observe", { ref: "unknown" })).error?.code).toBe("not_found")
    expect((await k.call("handoff.observe", { ref: busy.ref, olderCursor: 123 })).error?.code).toBe("invalid")
    occupied.delete("thr-busy")
    const released = await k.ok<{ inUse: boolean }>("handoff.observe", { ref: busy.ref })
    expect(released.inUse).toBe(false)
    occupied.add("thr-busy")
    expect((await k.call("handoff.import", { ref: busy.ref })).error?.code).toBe("in_use")
    occupied.delete("thr-busy")
    const { session } = await k.ok<{ session: Json }>("handoff.import", { ref: busy.ref })
    expect(k.store.getSession(session.id)?.native_id).toBe("thr-busy")
    occupied.add("thr-busy")
    expect((await k.call("handoff.import", { ref: busy.ref })).error?.code).toBe("in_use")
  })

  test("an imported Codex thread reopened on the desktop cannot start a phone turn", async () => {
    const occupied = new Set<string>()
    const { k, codexLog } = setup((cwd, now) => [
      codexList(cwd, now),
      codexItems,
      { expect: "thread/list", result: { data: [] } },
      { expect: "account/read", result: { account: { type: "chatgpt", email: null, planType: "plus" }, requiresOpenaiAuth: true } },
      { expect: "thread/items/list", result: { data: [...CODEX_THREAD.items,
        { item: { id: "desktop-after-rejected-send", type: "agentMessage", text: "Desktop continued after the rejected phone turn" } },
      ] } },
      { expect: "thread/resume", result: { thread: { id: "thr-a" } } },
      { expect: "turn/start", result: { turn: { id: "t-phone", status: "completed" } } },
    ], {}, occupied)
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const { session } = await k.ok<{ session: Json }>("handoff.import", { ref: entries[0]!.ref })
    await k.ok("handoff.list", { agent: "codex" })
    occupied.add("thr-a")
    await k.ok("message.send", { sessionId: session.id, text: "must wait" })
    await waitFor(() =>
      sentTo(codexLog, "thread/resume").length > 0
      || k.store.listMessages(session.id).some((msg) => msg.text.includes("仍在电脑的其他客户端中打开")), 3500)
    expect(sentTo(codexLog, "thread/resume")).toEqual([])
    expect(sentTo(codexLog, "turn/start")).toEqual([])
    expect(k.store.getSession(session.id)?.native_id).toBe("thr-a")

    occupied.delete("thr-a")
    await waitFor(() => k.store.getSession(session.id)?.status === "idle")
    const reimported = await k.ok<{ session: Json }>("handoff.import", { ref: entries[0]!.ref })
    expect(reimported.session.id).toBe(session.id)
    expect(k.store.listMessages(session.id).some((message) => message.text === "Desktop continued after the rejected phone turn")).toBe(true)
    await k.ok("message.send", { sessionId: session.id, text: "continue after release" })
    await waitFor(() => sentTo(codexLog, "turn/start").length > 0, 3500)
    expect(sentTo(codexLog, "thread/resume")).toMatchObject([{ params: { threadId: "thr-a" } }])
    expect(sentTo(codexLog, "turn/start")).toMatchObject([{ params: { threadId: "thr-a" } }])
  })

  test("a thread another process has loaded is refused", async () => {
    const { k } = setup((cwd, now) => [codexList(cwd, now)])
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "codex" })
    const busy = entries.find((entry) => entry.reason === "in_use")!
    const frame = await k.call("handoff.import", { ref: busy.ref })
    expect(frame.error?.code).toBe("in_use")
    expect(k.store.findByNative("codex", "thr-busy")).toBeNull()
  })
})

describe("handoff.import for ACP", () => {
  test("concurrent imports share one replay and one native binding", async () => {
    const { k, grokLog } = setup(() => [])
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "grok" })
    const ref = entries[0]!.ref
    const [left, right] = await Promise.all([
      k.ok<{ session: Json }>("handoff.import", { ref }),
      k.ok<{ session: Json }>("handoff.import", { ref }),
    ])
    expect(left.session.id).toBe(right.session.id)
    expect(sentTo(grokLog, "session/load")).toHaveLength(1)
  })


  test("a different resumed ID fails handoff without sending or rebinding", async () => {
    const { k, grokLog } = setup(() => [], { resumeResult: { sessionId: "replacement" } })
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "grok" })
    const { session } = await k.ok<{ session: Json }>("handoff.import", { ref: entries[0]!.ref })
    await k.ok("message.send", { sessionId: session.id, text: "hello again" })
    await waitFor(() => sentTo(grokLog, "session/prompt").length > 0 || k.store.listMessages(session.id).some((msg) => msg.text.includes("different session")), 3500)
    expect(sentTo(grokLog, "session/prompt")).toEqual([])
    expect(sentTo(grokLog, "session/new")).toEqual([])
    expect(k.store.getSession(session.id)?.native_id).toBe("g-1")
  })

  test("Grok: the replay comes over, the session is closed after the read, and the phone's turn resumes it", async () => {
    const { k, grokLog, grokScenario } = setup(() => [])
    const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "grok" })
    const ref = entries[0]!.ref
    const inspect = await k.ok<Json>("handoff.inspect", { ref })
    expect(inspect).toMatchObject({ closeFirst: true, live: null, earlier: 0 })
    const scenario = JSON.parse(readFileSync(grokScenario, "utf8")) as Json
    scenario.loadResult = { configOptions: [{ id: "thought", category: "thought_level", currentValue: "high" }] }
    scenario.loadReplayFrames.push({ method: "session/update", update: {
      sessionUpdate: "user_message_chunk", content: { type: "text", text: "Saved after the preview" },
    } })
    writeFileSync(grokScenario, JSON.stringify(scenario))
    const { session } = await k.ok<{ session: Json }>("handoff.import", { ref, inheritSettings: true })
    const row = k.store.getSession(session.id)!
    expect(row).toMatchObject({ agent: "grok", native_id: "g-1", origin: "terminal", permission_mode: "autoApproval", effort: "high" })
    const rows = k.store.listMessages(session.id)
    expect(rows[0]!.kind).toBe("handoff")
    expect(rows[1]).toMatchObject({ kind: "text", role: "user", id: "grok:g-1:0" })
    expect(rows.filter((message) => message.kind === "tool")).toHaveLength(3)
    expect(rows.some((message) => message.text.includes("Saved after the preview"))).toBe(true)
    expect(sentTo(grokLog, "session/load")).toHaveLength(2)
    expect(sentTo(grokLog, "session/close").map((message) => message.params.sessionId)).toEqual(["g-1", "g-1"])

    await k.ok("message.send", { sessionId: session.id, text: "hello again" })
    await waitFor(() => k.store.listMessages(session.id).some((message) => message.text === "ok"), 5000)
    expect(sentTo(grokLog, "session/resume")[0]!.params).toMatchObject({ sessionId: "g-1" })
    expect(sentTo(grokLog, "session/new")).toEqual([])
  })
})

// opencode (GET /session/{id}/message) and pi (reads the session file) read a saved session with no side effect on it,
// so an earlier page is an ordinary re-read like Codex's: no "close it on the computer first", and old turns stay paged.
describe("handoff for the native opencode and pi adapters", () => {
  for (const id of ["opencode", "pi"]) {
    test(`${id}: recent turns import, older ones page, and the phone is not asked to close the session`, async () => {
      const root = mkdtempSync(join(tmpdir(), "rudder-handoff-"))
      const cwd = join(root, "work")
      mkdirSync(cwd, { recursive: true })
      const turns = Array.from({ length: 205 }, (_, i) => i)
      const adapter: AgentAdapter = {
        ...createFakeAdapter(spec(id)),
        listExternal: async () => [{ nativeId: `${id}-1`, title: "Saved", cwd, updatedAt: Date.now() - 1000, hasHistory: true }],
        readExternal: async () => ({ entries: turns.flatMap((i) => [
          { type: "user" as const, id: `u${i}`, text: `question ${i}` },
          { type: "text" as const, id: `a${i}`, text: `answer ${i}` },
        ]) }),
      }
      const k = harness({ root, agents: [adapter] })
      kits.push(k)
      const { entries } = await k.ok<{ entries: Json[] }>("handoff.list", { agent: id })
      expect(entries[0]!.closeFirst).toBeUndefined()
      const inspect = await k.ok<Json>("handoff.inspect", { ref: entries[0]!.ref })
      expect(inspect.closeFirst).toBeUndefined()
      expect(inspect.earlier).toBeGreaterThan(0)
    })
  }

  test("handoff.inspect honors capabilities.historyPaging over transport", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-handoff-paging-"))
    const cwd = join(root, "work")
    mkdirSync(cwd, { recursive: true })
    const turns = Array.from({ length: 205 }, (_, i) => i)
    const acpSpec = spec("kimi")
    const makePaged: AgentAdapter = {
      ...createFakeAdapter({
        ...acpSpec,
        id: "paged-custom-acp",
        label: "Paged ACP",
        capabilities: { ...acpSpec.capabilities, historyPaging: "paged" },
      }),
      listExternal: async () => [{ nativeId: "p-1", title: "Saved", cwd, updatedAt: Date.now() - 1000, hasHistory: true }],
      readExternal: async () => ({ entries: turns.flatMap((i) => [{ type: "user" as const, id: `u${i}`, text: `q ${i}` }, { type: "text" as const, id: `a${i}`, text: `a ${i}` }]) }),
    }
    const baseClaude = spec("claude")
    const makeWhole: AgentAdapter = {
      ...createFakeAdapter({
        ...baseClaude,
        id: "whole-custom",
        label: "Whole Custom",
        capabilities: { ...baseClaude.capabilities, historyPaging: "whole" },
      }),
      listExternal: async () => [{ nativeId: "w-1", title: "Saved", cwd, updatedAt: Date.now() - 1000, hasHistory: true }],
      readExternal: async () => ({ entries: turns.flatMap((i) => [{ type: "user" as const, id: `u${i}`, text: `q ${i}` }, { type: "text" as const, id: `a${i}`, text: `a ${i}` }]) }),
    }
    const k = harness({ root, agents: [makePaged, makeWhole] })
    kits.push(k)

    const pagedList = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "paged-custom-acp" })
    const pagedInspect = await k.ok<Json>("handoff.inspect", { ref: pagedList.entries[0]!.ref })
    expect(pagedInspect.closeFirst).toBeUndefined()
    expect(pagedInspect.earlier).toBeGreaterThan(0)

    const wholeList = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "whole-custom" })
    const wholeInspect = await k.ok<Json>("handoff.inspect", { ref: wholeList.entries[0]!.ref })
    expect(wholeInspect.closeFirst).toBe(true)
    expect(wholeInspect.earlier).toBe(0)
  })
})

describe("handoff.list background polling and ref bounding", () => {
  test("handoff.list with background: true skips cold process-backed adapters, keeps file-backed adapters, and preserves externalCache", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-handoff-bg-"))
    const cwd = join(root, "work")
    mkdirSync(cwd, { recursive: true })
    const now = Date.now()
    const codexLog = join(root, "codex.jsonl")
    const grokLog = join(root, "grok.jsonl")
    const codex = createCodexAdapter({
      spec: spec("codex"),
      command: [process.execPath, join(ADAPTER_FIXTURES, "codex", "fake-app-server.ts"), codexScript(root, [codexList(cwd, now), codexList(cwd, now)], root), codexLog],
    })
    const grokSession = withCwd(ACP_REPLAYS.grok.session, cwd)
    const grokScenario = acpScenario(root, "grok", {
      listPages: [[{ ...grokSession, sessionId: "g-1", updatedAt: iso(now - 60_000) }]],
    })
    const grok = createAcpAdapter({
      spec: spec("grok"),
      command: [process.execPath, join(ADAPTER_FIXTURES, "acp", "fake-agent.ts"), grokScenario, grokLog],
    })
    let piCalls = 0
    const piFileBacked: AgentAdapter = {
      ...createFakeAdapter(spec("pi")),
      listExternalIsFileBacked: true,
      listExternal: async (opts) => {
        piCalls += 1
        expect((opts as { background?: boolean }).background).toBe(true)
        return [{ nativeId: "pi-file-1", title: "Pi disk session", cwd, updatedAt: now - 10_000 }]
      },
    }
    adapters.push(codex, grok, piFileBacked)
    const k = harness({ root, agents: [codex, grok, piFileBacked] })
    kits.push(k)
    claudeTranscript(k)

    // Cold background poll: zero Codex / Grok spawns, yet Claude + file-backed Pi return.
    const coldBg = await k.ok<{ entries: Json[] }>("handoff.list", { agents: "all", background: true })
    expect(sentTo(codexLog, "thread/list")).toEqual([])
    expect(sentTo(grokLog, "session/list")).toEqual([])
    expect(codex.processes!()).toEqual([])
    expect(grok.processes!()).toEqual([])
    expect(piCalls).toBe(1)
    expect(coldBg.entries.map((e) => e.agent).sort()).toEqual(["claude", "pi"])

    // Foreground refresh populates externalCache for Codex and Grok.
    const fg = await k.ok<{ entries: Json[] }>("handoff.list", { agents: "all" })
    expect(sentTo(codexLog, "thread/list")).toHaveLength(1)
    expect(sentTo(grokLog, "session/list")).toHaveLength(1)
    expect(fg.entries.some((e) => e.agent === "codex" && e.title === "Codex thread A")).toBe(true)
    expect(fg.entries.some((e) => e.agent === "grok")).toBe(true)

    // Even after both warm processes exit, a later background poll still serves preserved externalCache without spawning.
    await codex.dispose?.()
    await grok.dispose?.()
    expect(codex.processes!()).toEqual([])
    expect(grok.processes!()).toEqual([])
    const warmCachedBg = await k.ok<{ entries: Json[] }>("handoff.list", { agents: "all", background: true })
    expect(sentTo(codexLog, "thread/list")).toHaveLength(1)
    expect(sentTo(grokLog, "session/list")).toHaveLength(1)
    expect(codex.processes!()).toEqual([])
    expect(grok.processes!()).toEqual([])
    expect(warmCachedBg.entries.some((e) => e.agent === "codex" && e.title === "Codex thread A")).toBe(true)
    expect(warmCachedBg.entries.some((e) => e.agent === "grok")).toBe(true)
  })

  test("a background poll that cannot answer without a spawn keeps the cached list instead of emptying it", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-handoff-bg-skip-"))
    const cwd = join(root, "work")
    mkdirSync(cwd, { recursive: true })
    const now = Date.now()
    let backgroundCalls = 0
    const warmButAged: AgentAdapter = {
      ...createFakeAdapter(spec("pi")),
      hasLiveProcess: () => true,
      listExternal: async (opts) => {
        if ((opts as { background?: boolean }).background) {
          backgroundCalls += 1
          throw new BackgroundListSkipped("pi has no warm process to answer a background poll")
        }
        return [{ nativeId: "pi-1", title: "Pi kept session", cwd, updatedAt: now - 10_000 }]
      },
    }
    adapters.push(warmButAged)
    const k = harness({ root, agents: [warmButAged] })
    kits.push(k)

    const coldBg = await k.ok<{ entries: Json[]; unsupported: Json[] }>("handoff.list", { agent: "pi", background: true })
    expect(coldBg.entries).toEqual([])
    expect(coldBg.unsupported).toEqual([])

    const fg = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "pi" })
    expect(fg.entries.map((e) => e.title)).toEqual(["Pi kept session"])

    const warmBg = await k.ok<{ entries: Json[]; unsupported: Json[] }>("handoff.list", { agent: "pi", background: true })
    expect(backgroundCalls).toBe(2)
    expect(warmBg.entries.map((e) => e.title)).toEqual(["Pi kept session"])
    expect(warmBg.unsupported).toEqual([])
  })

  test("Handoff evicts oldest entries in refs beyond MAX_HANDOFF_REFS", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-handoff-refs-"))
    const cwd = join(root, "work")
    mkdirSync(cwd, { recursive: true })
    let batch = 0
    const manyAdapter: AgentAdapter = {
      ...createFakeAdapter(spec("pi")),
      listExternal: async () => {
        const current = batch++
        return Array.from({ length: 50 }, (_, index) => ({
          nativeId: `ext-${current}-${index}`,
          title: `Item ${current}-${index}`,
          cwd,
          updatedAt: Date.now() - index,
          hasHistory: true,
        }))
      },
      readExternal: async (nativeId) => ({ entries: [{ type: "user", id: nativeId, text: nativeId }] }),
    }
    adapters.push(manyAdapter)
    const k = harness({ root, agents: [manyAdapter] })
    kits.push(k)

    let firstRef = ""
    let lastRef = ""
    for (let i = 0; i < 42; i += 1) {
      const page = await k.ok<{ entries: Json[] }>("handoff.list", { agent: "pi", limit: 50 })
      if (i === 0) firstRef = String(page.entries[0]!.ref)
      if (i === 41) lastRef = String(page.entries[0]!.ref)
    }
    const oldest = await k.call("handoff.inspect", { ref: firstRef })
    expect(oldest.error?.code).toBe("not_found")
    const newest = await k.ok<{ messages: number }>("handoff.inspect", { ref: lastRef })
    expect(newest.messages).toBe(1)
  })
})
