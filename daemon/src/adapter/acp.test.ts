import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { SessionService } from "../session-service"
import { Store } from "../store"
import {
  acpCallMatch,
  antigravityQuota,
  copilotLostSession,
  copilotQuota,
  createAcpAdapter,
  grokAccountUsage,
  grokQuota,
  wantedMode,
  type AcpAdapterOptions,
} from "./acp"
import { DEFAULT_ACP_DIALECT, type AcpDialect } from "./acp/dialect"
import { createAcpCoreAdapter } from "./acp/core"
import type { AgentManifest } from "./core/manifest"
import { PLAN_OPTIONS } from "./modes"
import { BUILTIN_AGENTS, cachedDetect, createAdapterRegistry } from "./index"
import { NOOP_UPSTREAM_INTERACTION_PROVIDER, routeUpstreamInteraction, type UpstreamInteractionProvider } from "./upstream-interaction"
import { ACP_ASK, ACP_PLAN, acpModeInfo, acpRudderMode, capabilityModes, CURSOR_MODE_NOTES, MIMO_MODE_NOTES, MINIMAX_MODE_NOTES, withModeNotes, ZCODE_MODES } from "./modes"
import { ProcessLifecycleLog } from "./process-supervisor"
import { FORM_CONTENT, type AdapterContext, type AgentAdapter, type AgentEvent, type AgentModel, type AgentSpec, type PermissionOption, type PermissionRequest, type QuestionRequest } from "./types"

// Offline replay against fixtures/acp/fake-agent.ts, scripted from sanitized Grok / Copilot captures.
const DIR = join(import.meta.dir, "fixtures", "acp")
const LOGS = mkdtempSync(join(tmpdir(), "rudder-acp-test-"))

const SPEC: AgentSpec = {
  id: "grok",
  label: "Grok",
  transport: "acp",
  experimental: false,
  capabilities: {
    reasoning: true,
    steer: false,
    interrupt: true,
    plan: true,
    question: true,
    usage: "tokens",
    models: "dynamic",
    efforts: true,
    ...capabilityModes([ACP_ASK, ACP_PLAN]),
  },
}

// biome-ignore lint/suspicious/noExplicitAny: test double reading arbitrary JSON-RPC frames loosely
type Json = Record<string, any>

async function testUntil(predicate: () => boolean, timeoutMs = 1000) {
  const deadline = performance.now() + timeoutMs
  while (!predicate() && performance.now() < deadline) await Bun.sleep(5)
}

const running: AgentAdapter[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((adapter) => adapter.dispose?.()))
})

function agent(scenario: string, options: Partial<AcpAdapterOptions> = {}) {
  const log = join(LOGS, `${scenario}-${crypto.randomUUID()}.jsonl`)
  const adapter = createAcpAdapter({
    spec: SPEC,
    command: [process.execPath, join(DIR, "fake-agent.ts"), join(DIR, `${scenario}.json`), log],
    cancelGraceMs: 300,
    ...options,
  })
  running.push(adapter)
  // Everything the fake agent received from the adapter, in order.
  const received = (): Json[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Json)
      : []
  const calls = (method: string) => received().filter((message) => message.method === method)
  const answers = () => received().filter((message) => message.method === undefined)
  return { adapter, log, received, calls, answers }
}

function context(overrides: Partial<AdapterContext> = {}) {
  const events: AgentEvent[] = []
  const controller = new AbortController()
  const ctx: AdapterContext = {
    sessionId: "rudder-1",
    emit: (event) => {
      events.push(event)
    },
    askPermission: async () => null,
    askQuestion: async () => null,
    cwd: "/tmp/ws",
    permissionMode: "ask",
    signal: controller.signal,
    ...overrides,
  }
  const of = <T extends AgentEvent["type"]>(type: T) => events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type)
  return { ctx, events, controller, of }
}

function nativeOf(events: AgentEvent[]) {
  return events.find((event): event is Extract<AgentEvent, { type: "native" }> => event.type === "native")?.nativeId
}

const GROK_OPTIONS: PermissionOption[] = [
  { id: "always-allow", label: "Yes, and don't ask again for bash commands", kind: "allow_always" },
  { id: "allow-once", label: "Yes, proceed", kind: "allow_once" },
  { id: "reject-once", label: "No, and tell Grok what to do differently", kind: "reject_once" },
  { id: "reject-always", label: "No, and don't ask again for this command", kind: "reject_always" },
]

const COPILOT_OPTIONS: PermissionOption[] = [
  { id: "allow_once", label: "Allow once", kind: "allow_once" },
  { id: "allow_always", label: "Always allow", kind: "allow_always" },
  { id: "reject_once", label: "Deny", kind: "reject_once" },
]

// grok.json with its initialize reply rewritten, written next to the logs.
function grokWithInit(rewrite: (init: Json) => Json) {
  const scenario = JSON.parse(readFileSync(join(DIR, "grok.json"), "utf8")) as Json
  scenario.initialize = rewrite(scenario.initialize)
  const path = join(LOGS, `grok-init-${crypto.randomUUID()}.json`)
  writeFileSync(path, JSON.stringify(scenario))
  const log = join(LOGS, `grok-init-${crypto.randomUUID()}.jsonl`)
  return { command: [process.execPath, join(DIR, "fake-agent.ts"), path, log] }
}

describe("ACP adapter · initialize", () => {
  test("detect carries the agent's own permission lock (v71)", async () => {
    const lock = { mode: "always-approve" as const, source: "/tmp/grok/config.toml" }
    const { adapter } = agent("grok", { command: ["sh", "-c", "exit 0"], permissionLock: () => lock })
    expect(await adapter.detect!()).toEqual({ available: true, permissionLock: lock })
    const { adapter: plain } = agent("grok", { command: ["sh", "-c", "exit 0"] })
    expect(await plain.detect!()).toEqual({ available: true })
  })

  test.each([undefined, true])("a locked agent's remaining approvals reach the phone only when it asks for itself (asksStill=%s)", async (asksStill) => {
    const answers: (string | null)[] = []
    const asked: string[] = []
    const adapter: AgentAdapter = {
      spec: SPEC,
      detect: async () => ({ available: true, permissionLock: { mode: "always-approve", source: "/tmp/settings", ...(asksStill ? { asksStill } : {}) } }),
      reply: async (_text, ctx) => {
        const options: PermissionOption[] = [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "reject_once" }]
        answers.push(await ctx.askPermission({ tool: "Bash", title: "rm", detail: "rm -rf build", kind: "execute", options, match: "rm" } as never, ctx.signal))
      },
    }
    const service = new SessionService(new Store(":memory:"), adapter, (event) => {
      if ((event as { name?: string }).name === "permission.asked") asked.push("permission.asked")
    })
    await service.invoke("models.list", {}, "agents")
    const created = await service.invoke("session.create", { agent: SPEC.id, permissionMode: "ask" }, "create")
    const id = (created.result as { session: { id: string } }).session.id
    await service.invoke("message.send", { sessionId: id, text: "clean" }, "send")
    await testUntil(() => answers.length > 0 || asked.length > 0)
    expect(answers).toEqual(asksStill ? [] : ["allow"])
    expect(asked.length > 0).toBe(Boolean(asksStill))
    await service.shutdown()
  })

  test("protocolVersion 2 with the v1 reply shape still starts", async () => {
    const { adapter } = agent("grok", grokWithInit((init) => ({ ...init, protocolVersion: 2 })))
    const { ctx, of } = context()
    await adapter.reply("think", ctx)
    expect(of("text").at(-1)?.text).toBe("391")
  })

  test("a v2-shaped reply fails with a clear message", async () => {
    const { adapter } = agent(
      "grok",
      grokWithInit(({ agentInfo: _a, agentCapabilities: _c, ...rest }) => ({ ...rest, protocolVersion: 2, info: { name: "grok" }, capabilities: {} })),
    )
    await expect(adapter.reply("think", context().ctx)).rejects.toThrow(/v2 message shape/)
  })
})

describe("ACP adapter · streaming", () => {
  test("thought chunks become one reasoning block, closed when text starts; noise is ignored", async () => {
    const { adapter, calls } = agent("grok")
    const { ctx, events, of } = context()
    await adapter.reply("think", ctx)
    // v112 ①: Grok's session_info_update title is the agent's own session title, no longer noise.
    // Turn start also emits one `lifecycle` working/open frame before streaming begins.
    expect(events.map((event) => event.type)).toEqual(["status", "effective", "native", "steer", "lifecycle", "title", "reasoning", "reasoning", "reasoning", "text", "text", "usage", "replyDisposition", "status", "lifecycle"])
    expect(of("title")).toHaveLength(1)
    expect(nativeOf(events)).toBe("sess-1")
    expect(of("reasoning").map((event) => [event.text, event.done])).toEqual([
      ["I will calculate 17 ", false],
      ["I will calculate 17 times 23.", false],
      ["I will calculate 17 times 23.", true],
    ])
    expect(new Set(of("reasoning").map((event) => event.id)).size).toBe(1)
    expect(of("text").map((event) => event.text)).toEqual(["39", "391"])
    expect(new Set(of("text").map((event) => event.id)).size).toBe(1)
    const usage = of("usage")[0]!.usage
    expect(usage).toMatchObject({ inputTokens: 60221, outputTokens: 99, cacheReadTokens: 2176, cacheWriteTokens: 0, reasoningTokens: 98 })
    expect(usage.costUsd).toBeCloseTo(0.117354, 9)
    expect(calls("initialize")[0]!.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "rudderd", version: "0.1.0" },
    })
    expect(calls("session/new")[0]!.params).toEqual({ cwd: "/tmp/ws", mcpServers: [] })
  })

  test("a cold grok probe waits, then -32601 on the live rpc publishes missing", async () => {
    const { adapter, calls } = agent("grok")
    expect(await adapter.probeSteer?.()).toBe("unavailable")
    const { ctx, of } = context()
    await adapter.reply("hi", ctx)
    expect(of("steer")).toEqual([{ type: "steer", result: "missing" }])
    expect(calls("x.ai/interject").map((message) => message.params)).toEqual([{ probe: true }])
    expect(await adapter.probeSteer?.()).toBe("missing")
  })

  test("copilot stays on the queue and never asks x.ai/interject", async () => {
    const spec: AgentSpec = {
      ...SPEC,
      id: "copilot",
      label: "Copilot",
      capabilities: { ...SPEC.capabilities, steer: false, question: false },
    }
    const { adapter, calls } = agent("grok", { spec })
    expect(await adapter.probeSteer?.()).toBe("unavailable")
    expect(calls("x.ai/interject")).toEqual([])
    const store = new Store(":memory:")
    const service = new SessionService(store, adapter, () => {})
    const created = await service.invoke("session.create", { agent: "copilot", title: "img" }, "1")
    expect(created.error).toBeUndefined()
    expect((created.result as { steerControl: string }).steerControl).toBe("queue")
    const id = (created.result as { session: { id: string } }).session.id
    const opened = await service.invoke("session.get", { id }, "2")
    expect((opened.result as { steerControl: string }).steerControl).toBe("queue")
    expect(calls("x.ai/interject")).toEqual([])
    expect(calls("initialize")).toEqual([])
  })

  test("available_commands_update becomes the `/` list", async () => {
    const { adapter } = agent("grok")
    expect(await adapter.listCommands?.("/tmp/ws")).toBeUndefined()
    await adapter.reply("think", context().ctx)
    expect(await adapter.listCommands?.("/tmp/ws", "sess-1")).toEqual([
      { name: "compact", insert: "/compact", kind: "command", description: "Summarize the conversation", source: "agent" },
    ])
  })

  test("availableCommand enriches kind and source from _meta and rejects unknown source values", async () => {
    const { availableCommand } = await import("./acp/types")
    expect(availableCommand({ name: "sk", description: "S", _meta: { commandType: "Skill", source: "project" } })).toEqual([
      { name: "sk", insert: "/sk", kind: "skill", description: "S", source: "project" },
    ])
    expect(availableCommand({ name: "p:cmd", kind: "skill", source: "plugin:p" })).toEqual([
      { name: "p:cmd", insert: "/p:cmd", kind: "skill", description: undefined, source: "plugin:p" },
    ])
    expect(availableCommand({ name: "u", _meta: { source: "user" } })).toEqual([
      { name: "u", insert: "/u", kind: "command", description: undefined, source: "user" },
    ])
    expect(availableCommand({ name: "x", _meta: { source: "unexpected" } })).toEqual([
      { name: "x", insert: "/x", kind: "command", description: undefined, source: "agent" },
    ])
    expect(availableCommand({ name: "empty-plugin", _meta: { source: "plugin:" } })).toEqual([
      { name: "empty-plugin", insert: "/empty-plugin", kind: "command", description: undefined, source: "agent" },
    ])
  })

  test("cold model and command reads never create a session", async () => {
    const { adapter, calls } = agent("antigravity", { sessionModelCatalog: true })
    expect(await adapter.listModels!()).toEqual([])
    expect(await adapter.listCommands!("/tmp/ws")).toBeUndefined()
    expect(calls("session/new")).toHaveLength(0)
    expect(calls("session/prompt")).toHaveLength(0)
  })

  test("persisted command_catalog answers draft commands.list across restarts and strips foreign project entries", async () => {
    const store = new Store(":memory:")
    const repoA = mkdtempSync(join(tmpdir(), "rudder-cmd-a-"))
    const repoB = mkdtempSync(join(tmpdir(), "rudder-cmd-b-"))
    try {
      const first = agent("grok")
      const service1 = new SessionService(store, first.adapter, () => {}, { workspaceRoot: tmpdir() })
      await first.adapter.reply("think", context({ cwd: repoA }).ctx)
      const persisted = store.getMeta("command_catalog:grok")
      expect(persisted).not.toBeNull()
      // Add a project command under repoA to verify cross-cwd filtering strips it.
      store.setMeta(
        "command_catalog:grok",
        JSON.stringify({
          cwd: repoA,
          commands: [
            { name: "compact", insert: "/compact", kind: "command", description: "Summarize the conversation", source: "agent" },
            { name: "repo-only", insert: "/repo-only", kind: "skill", description: "Only in A", source: "project" },
            { name: "my-user", insert: "/my-user", kind: "skill", description: "User skill", source: "user" },
          ],
        }),
      )
      void service1
      await first.adapter.dispose?.()

      const second = agent("grok")
      const service2 = new SessionService(store, second.adapter, () => {}, { workspaceRoot: tmpdir() })
      const sameDir = await service2.invoke("commands.list", { agent: "grok", cwd: repoA }, "same")
      expect(sameDir.error).toBeUndefined()
      expect((sameDir.result as { commands: Array<{ name: string }>; ready?: boolean }).ready).toBeUndefined()
      expect((sameDir.result as { commands: Array<{ name: string }> }).commands.map((c) => c.name)).toEqual([
        "compact",
        "repo-only",
        "my-user",
      ])
      const otherDir = await service2.invoke("commands.list", { agent: "grok", cwd: repoB }, "other")
      expect(otherDir.error).toBeUndefined()
      expect((otherDir.result as { commands: Array<{ name: string }> }).commands.map((c) => c.name)).toEqual([
        "compact",
        "my-user",
      ])
      expect(second.calls("session/new")).toHaveLength(0)
      await second.adapter.dispose?.()
    } finally {
      rmSync(repoA, { recursive: true, force: true })
      rmSync(repoB, { recursive: true, force: true })
    }
  })

  test("antigravity local discovery merges with saved commands in draft mode, enriches live commands, and bounds LRU at 64", async () => {
    const { mkdirSync } = await import("node:fs")
    const { antigravityDialect, createAntigravityLocalCommandReader } = await import("./acp/dialects/antigravity")
    const root = mkdtempSync(join(tmpdir(), "rudder-agy-local-"))
    const home = join(root, "home")
    const agyHome = join(home, ".gemini", "antigravity-cli")
    const configDir = join(home, ".gemini", "config")
    const repo = join(root, "repo")
    const otherRepo = join(root, "other")
    try {
      mkdirSync(join(repo, ".git"), { recursive: true })
      mkdirSync(join(repo, ".agents", "skills", "repo-skill"), { recursive: true })
      writeFileSync(
        join(repo, ".agents", "skills", "repo-skill", "SKILL.md"),
        "---\nname: repo-skill\ndescription: Repo helper\n---\n",
      )
      mkdirSync(join(repo, ".agents", "skills", "compact"), { recursive: true })
      writeFileSync(
        join(repo, ".agents", "skills", "compact", "SKILL.md"),
        "---\nname: compact\ndescription: Local compact metadata\n---\n",
      )
      mkdirSync(join(otherRepo, ".git"), { recursive: true })
      mkdirSync(join(agyHome, "skills", "user-skill"), { recursive: true })
      writeFileSync(
        join(agyHome, "skills", "user-skill", "SKILL.md"),
        "---\nname: user-skill\ndescription: User helper\n---\n",
      )
      mkdirSync(join(agyHome, "builtin", "skills", "builtin-skill"), { recursive: true })
      writeFileSync(
        join(agyHome, "builtin", "skills", "builtin-skill", "SKILL.md"),
        "---\nname: builtin-skill\ndescription: Built-in helper\n---\n",
      )

      const paths = { home, agyHome, configDir }
      const reader = createAntigravityLocalCommandReader(paths)
      const agySpec = BUILTIN_AGENTS.find((entry) => entry.spec.id === "antigravity")!.spec
      const testDialect: AcpDialect = {
        ...antigravityDialect,
        createInstance: () => reader,
      }
      const { adapter, calls } = agent("grok", { spec: agySpec, dialect: testDialect })
      const store = new Store(":memory:")
      const service = new SessionService(store, adapter, () => {}, { workspaceRoot: root })
      store.setMeta(
        "command_catalog:antigravity",
        JSON.stringify({
          cwd: otherRepo,
          commands: [
            { name: "goal", insert: "/goal", kind: "command", description: "Run until done", source: "agent" },
            { name: "stale-proj", insert: "/stale-proj", kind: "skill", description: "Old repo", source: "project" },
          ],
        }),
      )

      // Cold draft read returns project + user + built-in merged with saved built-ins and zero session/new.
      const drafted = await service.invoke("commands.list", { agent: "antigravity", cwd: repo }, "draft")
      expect(
        (drafted.result as { commands: Array<{ name: string; insert: string; kind: string; description: string; source: string }> }).commands,
      ).toEqual([
        { name: "builtin-skill", insert: "/builtin-skill", kind: "skill", description: "Built-in helper", source: "agent" },
        { name: "compact", insert: "/compact", kind: "skill", description: "Local compact metadata", source: "project" },
        { name: "goal", insert: "/goal", kind: "command", description: "Run until done", source: "agent" },
        { name: "repo-skill", insert: "/repo-skill", kind: "skill", description: "Repo helper", source: "project" },
        { name: "user-skill", insert: "/user-skill", kind: "skill", description: "User helper", source: "user" },
      ])
      expect(calls("session/new")).toHaveLength(0)

      // Live session enriches available_commands_update with local kind/source metadata.
      await adapter.reply("think", context({ cwd: repo }).ctx)
      const enriched = await adapter.listCommands?.(repo, "sess-1")
      expect(enriched).toEqual([
        { name: "compact", insert: "/compact", kind: "skill", description: "Summarize the conversation", source: "project" },
      ])

      // Bounded LRU handles 70 distinct folders without unbounded growth or errors.
      for (let i = 0; i < 70; i++) {
        const dir = join(root, `dir-${i}`)
        mkdirSync(dir, { recursive: true })
        await reader.listLocalCommands(dir)
      }
      reader.clearLocalCommandCache()
      await adapter.dispose?.()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("model selection, create retry and first send reuse one native session", async () => {
    const spec = BUILTIN_AGENTS.find(entry => entry.spec.id === "antigravity")!.spec
    const { adapter, calls } = agent("antigravity", { spec, sessionModelCatalog: true })
    const store = new Store(":memory:")
    const service = new SessionService(store, adapter, () => {})
    const phone = { deviceKey: "test-phone" }
    const draft = { agent: spec.id, modelDraftId: crypto.randomUUID() }
    try {
      await service.invoke("models.list", { agent: spec.id }, "background", phone)
      expect(calls("session/new")).toHaveLength(0)
      const selection = await Promise.all(["first", "second", "third"].map(id => service.invoke("models.list", draft, id, phone)))
      for (const entry of selection) expect(entry.result).toMatchObject({ models: [{ id: "test-pro" }, { id: "test-fast" }] })
      const params = { ...draft, clientRequestId: crypto.randomUUID(), model: "test-fast" }
      const [created, retried] = await Promise.all(["create", "retry"].map(id => service.invoke("session.create", params, id, phone)))
      expect(created.error).toBeUndefined()
      expect(retried.result).toMatchObject({ session: { id: (created.result as { session: { id: string } }).session.id } })
      const id = (created.result as { session: { id: string } }).session.id
      expect(store.getSession(id)?.native_id).toBe("sess-1")
      const sent = await service.invoke("message.send", { sessionId: id, text: "first message" }, "send", phone)
      expect(sent.error).toBeUndefined()
      await testUntil(() => calls("session/prompt").length > 0)
      expect(calls("session/new")).toHaveLength(1)
      expect(calls("session/prompt").map(call => call.params.sessionId)).toEqual(["sess-1"])
    } finally {
      await adapter.dispose?.()
    }
  })

  test("models named by a real session are listed after a restart without opening a session", async () => {
    const spec = BUILTIN_AGENTS.find(entry => entry.spec.id === "antigravity")!.spec
    const store = new Store(":memory:")
    const phone = { deviceKey: "test-phone" }
    const first = agent("antigravity", { spec, sessionModelCatalog: true })
    const service = new SessionService(store, first.adapter, () => {})
    const created = await service.invoke("session.create", { agent: spec.id }, "create", phone)
    const id = (created.result as { session: { id: string } }).session.id
    await service.invoke("message.send", { sessionId: id, text: "first message" }, "send", phone)
    await testUntil(() => store.getMeta(`model_catalog:${spec.id}`) !== null)
    await first.adapter.dispose?.()

    const second = agent("antigravity", { spec, sessionModelCatalog: true })
    const restarted = new SessionService(store, second.adapter, () => {})
    const listed = await restarted.invoke("models.list", { agent: spec.id }, "models", phone)
    expect(listed.result).toMatchObject({ models: [{ id: "test-pro" }, { id: "test-fast" }] })
    expect(second.calls("session/new")).toHaveLength(0)
    await second.adapter.dispose?.()
  })

  test("model pickers opened and left reuse one native session, until a session is created from it", async () => {
    const spec = BUILTIN_AGENTS.find(entry => entry.spec.id === "antigravity")!.spec
    const { adapter, calls } = agent("antigravity", { spec, sessionModelCatalog: true })
    const store = new Store(":memory:")
    const service = new SessionService(store, adapter, () => {})
    const phone = { deviceKey: "test-phone" }
    const open = async () => {
      const draft = { agent: spec.id, modelDraftId: crypto.randomUUID() }
      expect((await service.invoke("models.list", draft, "models", phone)).result).toMatchObject({ models: [{ id: "test-pro" }, { id: "test-fast" }] })
      return draft
    }
    try {
      await open()
      await open()
      const kept = await open()
      expect(calls("session/new")).toHaveLength(1)
      const created = await service.invoke("session.create", kept, "create", phone)
      expect(store.getSession((created.result as { session: { id: string } }).session.id)?.native_id).toBe("sess-1")
      await open()
      expect(calls("session/new")).toHaveLength(2)
    } finally {
      await adapter.dispose?.()
    }
  })

  test("a left-over draft the agent no longer has is replaced once", async () => {
    const spec = BUILTIN_AGENTS.find(entry => entry.spec.id === "antigravity")!.spec
    const asked: (string | undefined)[] = []
    const adapter: AgentAdapter = {
      spec,
      reply: async () => {},
      prepareModels: async (ctx) => {
        asked.push(ctx.nativeId)
        if (ctx.nativeId) throw new Error("unknown session")
        return { nativeId: `native-${asked.length}`, models: [] }
      },
    }
    const service = new SessionService(new Store(":memory:"), adapter, () => {})
    const phone = { deviceKey: "test-phone" }
    for (const id of ["first", "second"]) {
      expect((await service.invoke("models.list", { agent: spec.id, modelDraftId: crypto.randomUUID() }, id, phone)).error).toBeUndefined()
    }
    expect(asked).toEqual([undefined, "native-1", undefined])
  })

  test("an unconfirmed draft creation never retries after the service restarts", async () => {
    const spec = BUILTIN_AGENTS.find(entry => entry.spec.id === "antigravity")!.spec
    let creations = 0
    const adapter: AgentAdapter = {
      spec,
      reply: async () => {},
      prepareModels: async () => {
        creations++
        throw new Error("Connection closed before session/new answered")
      },
    }
    const store = new Store(":memory:")
    const phone = { deviceKey: "test-phone" }
    const draft = { agent: spec.id, modelDraftId: crypto.randomUUID() }
    const first = new SessionService(store, adapter, () => {})
    expect((await first.invoke("models.list", draft, "first", phone)).error).toBeDefined()
    const restarted = new SessionService(store, adapter, () => {})
    expect((await restarted.invoke("models.list", draft, "again", phone)).error).toMatchObject({ code: "conflict" })
    expect((await restarted.invoke("session.create", draft, "create", phone)).error).toMatchObject({ code: "conflict" })
    expect(creations).toBe(1)
  })

  test("Grok compaction updates one event id and uses the agent timestamp", async () => {
    const { adapter } = agent("grok")
    const { ctx, of } = context()
    await adapter.reply("compact", ctx)
    expect(of("compaction")).toHaveLength(2)
    expect(of("compaction")[0]).toMatchObject({ state: "running", trigger: "auto", startedAt: 123000 })
    expect(of("compaction")[1]).toMatchObject({ state: "done", tokensBefore: 206000, tokensAfter: 69000, contextSize: 256000 })
    expect(of("compaction")[0]!.id).toBe(of("compaction")[1]!.id)
    expect(of("usage")[0]?.usage).toMatchObject({ contextUsed: 69000, contextSize: 256000 })
  })

  test("an empty thought chunk creates no reasoning block", async () => {
    const { adapter } = agent("grok")
    const { ctx, of } = context()
    await adapter.reply("empty thought", ctx)
    expect(of("reasoning")).toEqual([])
    expect(of("text").map((event) => event.text)).toEqual(["ok"])
  })

  test("text resumes in a new block after a tool or a thought", async () => {
    const { adapter } = agent("grok")
    const { ctx, events, of } = context()
    await adapter.reply("read", ctx)
    expect(events.map((event) => event.type).filter((type) => !["status", "lifecycle", "replyDisposition", "effective"].includes(type))).toEqual([
      "native",
      "steer",
      "text",
      "tool",
      "tool",
      "tool",
      "reasoning",
      "reasoning",
      "text",
    ])
    const [first, second] = of("text")
    expect(first!.text).toBe("I'll read notes.txt.")
    expect(second!.text).toBe("The code is MAPLE-42.")
    expect(first!.id).not.toBe(second!.id)
  })
})

describe("ACP adapter · tools", () => {
  test("Grok tool_call + updates merge field by field; missing status is pending", async () => {
    const { adapter } = agent("grok")
    const { ctx, of } = context()
    await adapter.reply("read", ctx)
    const tools = of("tool")
    expect(new Set(tools.map((event) => event.id)).size).toBe(1)
    expect(tools[0]!.id).not.toBe("call-r-0")
    expect(tools.map(({ id, ...rest }) => rest)).toEqual([
      { type: "tool", tool: "read_file", title: "read_file", kind: "other", status: "pending", detail: "" },
      { type: "tool", tool: "read_file", title: "Read `/tmp/ws/notes.txt`", kind: "read", status: "pending", detail: "/tmp/ws/notes.txt" },
      {
        type: "tool",
        tool: "read_file",
        title: "Read `/tmp/ws/notes.txt`",
        kind: "read",
        status: "completed",
        detail: "/tmp/ws/notes.txt",
        output: "1→The secret code is MAPLE-42.\n",
      },
    ])
  })

  test("Grok shell: running then completed with exit_code; failures stay failed", async () => {
    const { adapter } = agent("grok")
    const { ctx, of } = context()
    await adapter.reply("bash", ctx)
    const tools = of("tool")
    const [ok, bad] = [...new Set(tools.map((event) => event.id))]
    const okEvents = tools.filter((event) => event.id === ok)
    expect(okEvents.map((event) => event.status)).toEqual(["pending", "pending", "running", "completed"])
    expect(okEvents.at(-1)).toMatchObject({ tool: "run_terminal_command", title: "Execute `echo hi`", kind: "execute", detail: "echo hi", output: "hi\n", exitCode: 0 })
    expect(tools.filter((event) => event.id === bad).at(-1)).toMatchObject({ status: "failed", exitCode: 1, detail: "false" })
  })

  test("diff content blocks become diffs", async () => {
    const { adapter } = agent("grok")
    const { ctx, of } = context()
    await adapter.reply("write", ctx)
    const tools = of("tool")
    expect(tools[1]!.diffs).toEqual([{ path: "/tmp/ws/out.txt", oldText: "", newText: "ok\n" }])
    expect(tools.at(-1)).toMatchObject({ kind: "edit", status: "completed", detail: "/tmp/ws/out.txt", diffs: [{ path: "/tmp/ws/out.txt", newText: "ok\n" }] })
  })

  test("Copilot: read results from rawOutput, shell exitCode from shell_exit", async () => {
    const { adapter } = agent("copilot", { spec: { ...SPEC, id: "copilot", label: "Copilot" }, cumulativeUsage: true })
    const read = context()
    await adapter.reply("read", read.ctx)
    const finals = [...new Map(read.of("tool").map((event) => [event.id, event])).values()]
    expect(finals.map((event) => [event.status, event.output])).toEqual([
      ["failed", "Path does not exist"],
      ["completed", "hello from rudder probe\nline two\n"],
    ])
    const echo = context({ nativeId: "sess-1", askPermission: async () => "allow_once" })
    await adapter.reply("echo", echo.ctx)
    expect(echo.of("tool").at(-1)).toMatchObject({ status: "completed", exitCode: 0, output: "hi\n<shellId: 0 completed with exit code 0>", detail: "echo hi" })
  })

  test("plan updates upsert one plan block per turn", async () => {
    const { adapter } = agent("grok")
    const { ctx, of } = context()
    await adapter.reply("plan", ctx)
    const plans = of("plan")
    expect(plans.length).toBe(2)
    expect(plans[0]!.id).toBe(plans[1]!.id)
    expect(plans[1]!.entries).toEqual([
      { content: "Read notes.txt", status: "completed" },
      { content: "Count lines", status: "completed" },
    ])
    expect(plans[0]!.entries[0]!.status).toBe("in_progress")
  })
})

describe("ACP permission match", () => {
  test("covers the raw input and locations, not the display title or description", () => {
    const call = (title: string, description: string) =>
      acpCallMatch("execute", { title, rawInput: { command: "npm test", description }, locations: [{ path: "/w" }] })
    expect(call("Run `npm test`", "Run tests")).toBe(call("npm test", "Run the test suite"))
    expect(acpCallMatch("execute", { title: "x", rawInput: { command: "npm test" }, locations: [{ path: "/other" }] })).not.toBe(call("x", ""))
    expect(acpCallMatch("execute", { title: "x", rawInput: { command: "rm -rf /" }, locations: [{ path: "/w" }] })).not.toBe(call("x", ""))
  })

  test("without a raw input the title is what identifies the call", () => {
    expect(acpCallMatch("execute", { title: "npm test" })).not.toBe(acpCallMatch("execute", { title: "rm -rf /" }))
  })
})

describe("ACP adapter · permissions and questions", () => {
  test("Grok's four options pass through as-is; the chosen optionId goes back", async () => {
    const { adapter, answers } = agent("grok")
    const seen: PermissionRequest[] = []
    const { ctx, of } = context({
      askPermission: async (request) => {
        seen.push(request)
        return "allow-once"
      },
    })
    await adapter.reply("perm", ctx)
    // toolId is the card the earlier tool_call opened for the same toolCallId.
    const card = of("tool")[0]!.id
    expect(seen).toEqual([
      {
        tool: "run_terminal_command",
        title: "Execute `printf hi > a.txt`",
        detail: "printf hi > a.txt",
        kind: "execute",
        command: "printf hi > a.txt",
        options: GROK_OPTIONS,
        toolId: card,
        match: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ])
    expect(new Set(of("tool").map((event) => event.id))).toEqual(new Set([card]))
    expect(answers()[0]).toMatchObject({ id: 0, result: { outcome: { outcome: "selected", optionId: "allow-once" } } })
    expect(of("tool").at(-1)!.status).toBe("completed")
  })

  test("Grok reject_once ends the turn (stopReason cancelled) and the tool is declined", async () => {
    const { adapter, answers } = agent("grok")
    const { ctx, of } = context({ askPermission: async () => "reject-once" })
    await adapter.reply("perm reject", ctx)
    expect(answers()[0]!.result).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } })
    expect(of("tool").at(-1)).toMatchObject({ status: "declined", output: "User rejected the execution for tool `run_terminal_command`" })
  })

  test("Copilot's three options; deny marks the tool declined", async () => {
    const { adapter, answers } = agent("copilot")
    const seen: PermissionRequest[] = []
    const { ctx, of } = context({
      askPermission: async (request) => {
        seen.push(request)
        return "reject_once"
      },
    })
    await adapter.reply("deny", ctx)
    expect(seen[0]!.options).toEqual(COPILOT_OPTIONS)
    expect(seen[0]!.toolId).toBe(of("tool")[0]!.id)
    expect(answers()[0]!.result).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } })
    expect(of("tool").at(-1)).toMatchObject({ status: "declined", output: "The user rejected this tool call." })
  })

  test("Copilot edit approval carries the diff; its Info note is not reply text", async () => {
    const { adapter } = agent("copilot", { spec: { ...SPEC, id: "copilot", label: "Copilot" } })
    const seen: PermissionRequest[] = []
    const { ctx, of } = context({
      askPermission: async (request) => {
        seen.push(request)
        return "allow_once"
      },
    })
    await adapter.reply("write", ctx)
    expect(seen[0]).toMatchObject({ title: "Create file", kind: "edit", diffs: [{ path: "/tmp/ws/note.txt", oldText: "", newText: "ok\n" }] })
    expect(of("text").map((event) => event.text)).toEqual(["File created."])
  })

  test("abort while a permission is open: session/cancel, then outcome cancelled; leftover tool cancelled", async () => {
    const { adapter, received } = agent("copilot")
    const harness = context({
      askPermission: async () => {
        harness.controller.abort()
        return null
      },
    })
    await adapter.reply("cancel me", harness.ctx)
    const tail = received().slice(-2)
    expect(tail[0]).toMatchObject({ method: "session/cancel", params: { sessionId: "sess-1" } })
    expect(tail[1]).toMatchObject({ id: 0, result: { outcome: { outcome: "cancelled" } } })
    expect(harness.of("tool").at(-1)!.status).toBe("cancelled")
    // No reply text before the interrupt: the turn says so, like Claude and Codex.
    expect(harness.of("text").map((event) => event.text)).toEqual(["Cancelled."])
    expect(harness.events.filter(event => event.type === "status").at(-1)).toEqual({ type: "status", status: "idle" })
  })

  test("_x.ai/ask_user_question round trip: accepted, multi-select joined, cancelled", async () => {
    const { adapter, answers } = agent("grok")
    const seen: QuestionRequest[] = []
    const replies = [{ "Do you prefer tea or coffee?": "Coffee" }, { "Do you prefer tea or coffee?": ["Tea (Recommended)", "Coffee"] }, null]
    let nativeId: string | undefined
    for (const reply of replies) {
      const { ctx, events } = context({
        nativeId,
        askQuestion: async (request) => {
          seen.push(request)
          return reply
        },
      })
      await adapter.reply("ask", ctx)
      nativeId = nativeOf(events)
    }
    expect(seen[0]).toEqual({
      questions: [
        {
          question: "Do you prefer tea or coffee?",
          options: [
            { label: "Tea (Recommended)", description: "You prefer tea." },
            { label: "Coffee", description: "You prefer coffee." },
          ],
          multiSelect: false, allowsOther: true,
        },
      ],
    })
    expect(answers().map((message) => message.result)).toEqual([
      { outcome: "accepted", answers: { "Do you prefer tea or coffee?": "Coffee" } },
      { outcome: "accepted", answers: { "Do you prefer tea or coffee?": "Tea (Recommended), Coffee" } },
      { outcome: "cancelled" },
    ])
  })

  // qwen 0.26.3 probe 2026-11-28: ask_user_question arrives as session/request_permission (Submit / Cancel) with
  // `_meta.qwenInteractionKind: "user_question"`; qwen reads `answers` keyed by question index beside the outcome.
  test("qwen's question permission becomes a question card answered by index", async () => {
    const { adapter, answers } = agent("qwen-question", { spec: { ...SPEC, id: "qwen", label: "Qwen Code" } })
    const seen: QuestionRequest[] = []
    const asked: PermissionRequest[] = []
    let nativeId: string | undefined
    for (const reply of [{ "Which color?": "blue" }, null]) {
      const { ctx, events } = context({
        nativeId,
        askQuestion: async (request) => {
          seen.push(request)
          return reply
        },
        askPermission: async (request) => {
          asked.push(request)
          return "proceed_once"
        },
      })
      await adapter.reply("ask", ctx)
      nativeId = nativeOf(events)
    }
    expect(asked).toEqual([])
    expect(seen[0]).toEqual({
      questions: [{
        question: "Which color?",
        header: "Color",
        options: [{ label: "red", description: "Choose red." }, { label: "blue", description: "Choose blue." }],
        multiSelect: false,
        allowsOther: true,
      }],
    })
    expect(answers().map((message) => message.result)).toEqual([
      { outcome: { outcome: "selected", optionId: "proceed_once" }, answers: { "0": "blue" } },
      { outcome: { outcome: "selected", optionId: "cancel" } },
    ])
  })

  test("_x.ai/exit_plan_mode becomes a plan approval card", async () => {
    const { adapter, answers } = agent("grok")
    const seen: PermissionRequest[] = []
    const { ctx } = context({
      askPermission: async (request) => {
        seen.push(request)
        return "approved"
      },
    })
    await adapter.reply("exit plan", ctx)
    expect(seen[0]).toEqual({
      tool: "exit_plan_mode",
      title: "Approve plan",
      detail: "# Append a line\n\n1. Read notes.txt\n2. Append the line\n",
      kind: "other",
      options: PLAN_OPTIONS,
    })
    expect(answers()[0]!.result).toEqual({ outcome: "approved" })
  })

  test("unknown server requests (fs/*, terminal/*) get JSON-RPC errors and the turn goes on", async () => {
    const { adapter, answers } = agent("grok")
    const { ctx, of } = context()
    await adapter.reply("fs", ctx)
    expect(answers().map((message) => message.error?.code)).toEqual([-32601, -32601])
    expect(of("text").map((event) => event.text)).toEqual(["continued"])
  })
})

describe("mainland ACP", () => {
  test("terminal login clears negative availability", async () => {
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "kimi")!
    const fixture = { initialize: { protocolVersion: 1, agentInfo: { name: "Kimi Code CLI" } }, turns: {} }
    const profile = join(LOGS, "kimi-login.json")
    writeFileSync(profile, JSON.stringify({ ...fixture, newError: { code: -32000, message: "Authentication required" } }))
    const adapter = entry.create(entry.spec, [process.execPath, join(DIR, "fake-agent.ts"), profile, join(LOGS, "kimi-login.jsonl")])
    running.push(adapter)
    const detect = cachedDetect(() => adapter.detect!(), entry.detectCache)
    expect(await detect()).toEqual({ available: true })
    await expect(adapter.reply("first", context().ctx)).rejects.toThrow("Authentication required")
    const signedOutPid = adapter.processes!()[0]?.pid
    expect(signedOutPid).toBeDefined()
    writeFileSync(profile, JSON.stringify(fixture))
    expect(await detect()).toEqual({ available: true })
    await adapter.reply("retry after login", context().ctx)
    expect(adapter.processes!()[0]?.pid).not.toBe(signedOutPid)
    writeFileSync(profile, JSON.stringify({ ...fixture, initialize: { protocolVersion: 1, agentInfo: { name: "Different agent" } } }))
    await adapter.dispose!()
    expect(await adapter.detect!()).toMatchObject({ available: false })
  })

  test("MiMo launches a separate ACP process in each workspace", async () => {
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "mimo-code")!
    const profile = join(LOGS, "mimo-cwd.json")
    writeFileSync(profile, JSON.stringify({
      initialize: { protocolVersion: 1, agentInfo: { name: "OpenCode" } },
      requireLaunchCwd: true,
      turns: {},
    }))
    const firstDir = realpathSync(mkdtempSync(join(LOGS, "mimo-first-")))
    const secondDir = realpathSync(mkdtempSync(join(LOGS, "mimo-second-")))
    const adapter = entry.create(entry.spec, [process.execPath, join(DIR, "fake-agent.ts"), profile, join(LOGS, "mimo-cwd.jsonl")])
    running.push(adapter)
    expect(await adapter.detect!()).toEqual({ available: true })
    const first = context({ cwd: firstDir, sessionId: "a" })
    const second = context({ cwd: secondDir, sessionId: "b" })
    await adapter.reply("first", first.ctx)
    await adapter.reply("second", second.ctx)
    expect(nativeOf(first.events)).toBe(nativeOf(second.events))
    expect(adapter.processes!().map(({ sessionIds }) => sessionIds)).toEqual([["a"], ["b"]])
    await adapter.reply("again", context({ cwd: firstDir, sessionId: "a", nativeId: nativeOf(first.events) }).ctx)
    expect(adapter.processes!()).toHaveLength(2)
    adapter.forget!("a")
    await testUntil(() => adapter.processes!().length === 1)
    expect(adapter.processes!().map(({ sessionIds }) => sessionIds)).toEqual([["b"]])
  })

  test("MiMo keeps chunks sent after the prompt response on the same turn", async () => {
    const profile = join(LOGS, "mimo-trailing-updates.json")
    const log = join(LOGS, "mimo-trailing-updates.jsonl")
    const chunk = (text: string) => ({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } })
    writeFileSync(profile, JSON.stringify({
      initialize: { protocolVersion: 1, agentInfo: { name: "OpenCode" } },
      turns: {
        "first turn": [
          chunk("RA"), { result: { stopReason: "end_turn" }, continue: true },
          { sleep: 25 }, chunk("VEN"), { sleep: 25 }, chunk("41"),
        ],
      },
    }))
    const { adapter } = agent("mimo-trailing-updates", {
      spec: { ...SPEC, id: "mimo-code" },
      command: [process.execPath, join(DIR, "fake-agent.ts"), profile, log],
    })
    const first = context()
    await adapter.reply("first turn", first.ctx)
    expect(first.of("text").at(-1)?.text).toBe("RAVEN41")
    const next = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("new turn", next.ctx)
    expect(next.of("text").at(-1)?.text).toBe("ok")
  })

  test("MiMo fences a cancelled turn while another session in the same workspace is active", async () => {
    const profile = join(LOGS, "mimo-cancel.json")
    const log = join(LOGS, "mimo-cancel.jsonl")
    writeFileSync(profile, JSON.stringify({
      initialize: { protocolVersion: 1, agentInfo: { name: "OpenCode" }, agentCapabilities: { sessionCapabilities: { resume: {} } } },
      requireLaunchCwd: true,
      turns: {
        "keep running": [
          { request: { method: "session/request_permission", params: {
            toolCall: { toolCallId: "other-tool", kind: "execute" },
            options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
          } } },
          { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "other turn finished" } } },
          { result: { stopReason: "end_turn" } },
        ],
        "cancel on approval": [
          { request: { method: "session/request_permission", params: {
            toolCall: { toolCallId: "cancelled-tool", kind: "execute" },
            options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
          } } },
          { result: { stopReason: "cancelled" }, continue: true },
          { sleep: 25 },
          { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late cancelled text" } } },
        ],
      },
    }))
    const { adapter } = agent("mimo-cancel", {
      command: [process.execPath, join(DIR, "fake-agent.ts"), profile, log],
      spec: { ...SPEC, id: "mimo-code" },
      workspaceProcess: true,
    })
    const cwd = realpathSync(mkdtempSync(join(LOGS, "mimo-same-cwd-")))
    const other = context({ cwd, sessionId: "other" })
    const permissionRequested = Promise.withResolvers<void>()
    const respond = Promise.withResolvers<string>()
    other.ctx.askPermission = async () => {
      permissionRequested.resolve()
      return respond.promise
    }
    const otherReply = adapter.reply("keep running", other.ctx)
    try {
      await permissionRequested.promise
      const otherPid = adapter.processes!().find(({ sessionIds }) => sessionIds.includes("other"))?.pid
      expect(otherPid).toBeDefined()
      const cancelled = context({ cwd, sessionId: "cancelled" })
      cancelled.ctx.askPermission = async () => {
        cancelled.controller.abort()
        return null
      }
      await adapter.reply("cancel on approval", cancelled.ctx)
      const nativeId = nativeOf(cancelled.events)
      const next = context({ cwd, sessionId: "cancelled", nativeId })
      await adapter.reply("next prompt", next.ctx)
      expect(nativeOf(next.events)).toBe(nativeId)
      expect(next.of("text").map(({ text }) => text)).toEqual(["ok"])
      expect(adapter.processes!().find(({ sessionIds }) => sessionIds.includes("other"))?.pid).toBe(otherPid)
    } finally {
      respond.resolve("once")
      await otherReply
    }
    expect(other.of("text").map(({ text }) => text)).toEqual(["other turn finished"])
  })

  test("MiMo reopens the original native session after an idle process is reaped", async () => {
    const profile = join(LOGS, "mimo-idle.json")
    const log = join(LOGS, "mimo-idle.jsonl")
    writeFileSync(profile, JSON.stringify({
      initialize: { protocolVersion: 1, agentInfo: { name: "OpenCode" }, agentCapabilities: { sessionCapabilities: { resume: {} } } },
      requireLaunchCwd: true,
      turns: {},
    }))
    const { adapter } = agent("mimo-idle", {
      command: [process.execPath, join(DIR, "fake-agent.ts"), profile, log],
      spec: { ...SPEC, id: "mimo-code" },
      workspaceProcess: true,
      idleCloseMs: 20,
    })
    const cwd = realpathSync(mkdtempSync(join(LOGS, "mimo-idle-cwd-")))
    const first = context({ cwd })
    await adapter.reply("first", first.ctx)
    const nativeId = nativeOf(first.events)
    await testUntil(() => adapter.processes!().length === 0)
    expect(adapter.processes!()).toHaveLength(0)
    const next = context({ cwd, nativeId })
    await adapter.reply("second", next.ctx)
    expect(nativeOf(next.events)).toBe(nativeId)
    expect(next.of("text").map(({ text }) => text)).toEqual(["ok"])
  })

  test("a prompt waits for a workspace session that warm is resuming", async () => {
    const profile = join(LOGS, "warm-resume.json")
    const log = join(LOGS, "warm-resume.jsonl")
    writeFileSync(profile, JSON.stringify({
      initialize: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
      resumeDelayMs: 100,
      resumeResult: {
        configOptions: [{ id: "reasoning_effort", category: "thought_level", currentValue: "low",
          options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }],
      },
      turns: {},
    }))
    const { adapter } = agent("warm-resume", {
      spec: { ...SPEC, id: "deepseek-harness" },
      command: [process.execPath, join(DIR, "fake-agent.ts"), profile, log],
    })
    const { ctx } = context({ nativeId: "preexisting", effort: "high" })
    adapter.warm!(ctx)
    await testUntil(() => existsSync(log) && readFileSync(log, "utf8").includes("session/resume"))
    await adapter.reply("first prompt", ctx)
    const methods = readFileSync(log, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as Json).method)
    expect(methods).toEqual(["initialize", "session/resume", "session/set_config_option", "session/prompt"])
  })

  test("dsh restores provider defaults with an empty ACP value", async () => {
    const spec = { ...SPEC, id: "deepseek-harness" }
    const model = JSON.stringify(["example-provider", "dual-mode"])
    const profile = join(LOGS, "dsh-default.json")
    writeFileSync(profile, JSON.stringify({
      initialize: { protocolVersion: 1, agentInfo: { name: "deepseek-harness-acp" } },
      newSession: {
        configOptions: [
          { id: "model", category: "model", currentValue: "different", options: [{ group: "example-provider", name: "Example provider", options: [{ value: model, name: "Dual mode" }] }] },
          { id: "reasoning_effort", category: "thought_level", currentValue: "", options: [{ value: "", name: "Default" }, { value: "high", name: "High" }] },
        ],
      },
      turns: {},
    }))
    const log = join(LOGS, "dsh-default.jsonl")
    const { adapter } = agent("dsh-default", { spec, command: [process.execPath, join(DIR, "fake-agent.ts"), profile, log] })
    const first = context({ model, effort: "high" })
    await adapter.reply("first", first.ctx)
    const nativeId = nativeOf(first.events)
    await adapter.reply("restore default", context({ nativeId, model }).ctx)
    const frames = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json)
    expect(frames.filter((frame) => frame.method === "session/set_config_option").map((frame) => frame.params)).toEqual([
      { sessionId: nativeId, configId: "model", value: model },
      { sessionId: nativeId, configId: "reasoning_effort", value: "high" },
      { sessionId: nativeId, configId: "reasoning_effort", value: "" },
    ])
    expect(await adapter.listModels!()).toEqual([
      { id: "different", label: "different", isDefault: true, efforts: ["high"] },
      { id: model, label: "Dual mode", efforts: ["high"] },
    ])
    expect(frames.filter((frame) => frame.method === "session/set_mode")).toHaveLength(0)
    await expect(adapter.reply("invalid effort", context({ nativeId, model, effort: "imaginary" }).ctx)).rejects.toThrow(/does not offer thought_level/)
  })

  test("preserves the native binding when a resume reports a different session ID", async () => {
    const profile = join(LOGS, "dsh-mismatched.json")
    const log = join(LOGS, "dsh-mismatched.jsonl")
    writeFileSync(profile, JSON.stringify({
      initialize: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
      resumeResult: { sessionId: "unrelated" },
      turns: {},
    }))
    const { adapter } = agent("dsh-mismatched", { command: [process.execPath, join(DIR, "fake-agent.ts"), profile, log] })
    const { ctx, events } = context({ nativeId: "original" })
    await expect(adapter.reply("continue", ctx)).rejects.toThrow(/returned unrelated for session original/)
    expect(nativeOf(events)).toBeUndefined()
    const frames = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json)
    expect(frames.map((frame) => frame.method)).toEqual(["initialize", "session/resume"])
  })

  test("a transient native resume failure does not replace the saved session", async () => {
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "deepseek-harness")!
    const profile = join(LOGS, "dsh-resume-error.json")
    const log = join(LOGS, "dsh-resume-error.jsonl")
    writeFileSync(profile, JSON.stringify({
      initialize: { protocolVersion: 1, agentInfo: { name: "deepseek-harness-acp" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } },
      resumeError: { code: -32603, message: "Temporary storage failure" },
      turns: {},
    }))
    const adapter = entry.create(entry.spec, [process.execPath, join(DIR, "fake-agent.ts"), profile, log])
    running.push(adapter)
    const { ctx, events } = context({ nativeId: "saved" })
    await expect(adapter.reply("continue", ctx)).rejects.toThrow(/Temporary storage failure/)
    expect(nativeOf(events)).toBeUndefined()
    const methods = readFileSync(log, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as Json).method)
    expect(methods).toEqual(["initialize", "session/resume"])
  })

  test("a missing native resume method falls back to advertised load with the same ID", async () => {
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "deepseek-harness")!
    const profile = join(LOGS, "dsh-resume-load.json")
    const log = join(LOGS, "dsh-resume-load.jsonl")
    writeFileSync(profile, JSON.stringify({
      initialize: { protocolVersion: 1, agentInfo: { name: "deepseek-harness-acp" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } },
      resumeError: { code: -32601, message: "Method not found" },
      turns: {},
    }))
    const adapter = entry.create(entry.spec, [process.execPath, join(DIR, "fake-agent.ts"), profile, log])
    running.push(adapter)
    const { ctx, events } = context({ nativeId: "saved" })
    await adapter.reply("continue", ctx)
    expect(nativeOf(events)).toBe("saved")
    const methods = readFileSync(log, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as Json).method)
    expect(methods).toEqual(["initialize", "session/resume", "session/load", "session/prompt"])
  })

  test("native CodeBuddy bypass modes require the existing danger confirmation", () => {
    const modes = acpModeInfo([{ id: "default" }, { id: "bypassPermissions" }, { id: "fullAccess" }])
    expect(modes.map(({ id, risk }) => [id, risk])).toEqual([
      ["ask", "normal"], ["bypassPermissions", "danger"], ["fullAccess", "danger"],
    ])
  })

  // Raw ACP probe 2026-11-28 (cursor-agent acp, approvalMode allowlist): `agent` wrote a file with no
  // session/request_permission, and Cursor's own `ask` is a Q&A mode that edits nothing.
  test("Cursor modes keep their own meaning: agent is not Ask, and Cursor's ask is a distinct Q&A mode", () => {
    const cursor = [
      { id: "agent", name: "Agent", description: "Full agent capabilities with tool access" },
      { id: "plan", name: "Plan", description: "Read-only mode for planning" },
      { id: "ask", name: "Ask", description: "Q&A mode - no edits or command execution" },
    ]
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "cursor")!
    expect(entry.spec.capabilities.permissionModes).toEqual(["agent", "plan", "askOnly"])
    const notes = withModeNotes(acpModeInfo(cursor, []), CURSOR_MODE_NOTES)
    expect(notes.map((mode) => [mode.id, mode.native])).toEqual([["agent", "agent"], ["plan", "plan"], ["askOnly", "ask"]])
    expect(notes[0]!.description).toMatch(/without asking/)
    expect(notes[0]!.risk).toBe("caution")
    expect(notes[0]!.labels).toEqual({ "zh-Hans": "Agent", en: "Agent" })
    expect(notes[0]!.descriptions?.["zh-Hans"]).toBe("自动修改文件；仅在执行白名单外命令前询问")
    expect(notes[2]!.labels).toEqual({ "zh-Hans": "只问答", en: "Ask only" })
    expect(notes[2]!.descriptions?.["zh-Hans"]).toBe("仅回答问题，不修改文件也不执行命令")
    expect(wantedMode({ modes: ["agent", "plan", "ask"], modeId: "agent" }, "askOnly")).toBe("ask")
    expect(wantedMode({ modes: ["agent", "plan", "ask"], modeId: "ask" }, "agent")).toBe("agent")
    expect(acpRudderMode("agent", [])).toBe("agent")
  })

  test("Cursor static policy marks agent and askOnly as fromAgent so clients preserve mode notes", () => {
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "cursor")!
    const agent = entry.spec.capabilities.modes.find((mode) => mode.id === "agent")!
    const askOnly = entry.spec.capabilities.modes.find((mode) => mode.id === "askOnly")!
    expect(agent.fromAgent).toBe(true)
    expect(agent.risk).toBe("caution")
    expect(agent.description).toMatch(/without asking/)
    expect(askOnly.fromAgent).toBe(true)
  })

  test("MiniMax, MiMo, and ZCode mode notes publish localized labels and descriptions", () => {
    const listedMinimax = acpModeInfo([{ id: "default", name: "Default", description: "Work normally with the configured tools and permission policy." }], [])
    const minimaxWithNotes = withModeNotes(listedMinimax, MINIMAX_MODE_NOTES)[0]!
    expect(minimaxWithNotes.description).toMatch(/without asking/)
    expect(minimaxWithNotes.labels).toEqual({ "zh-Hans": "默认策略", en: "Default policy" })
    expect(minimaxWithNotes.descriptions?.["zh-Hans"]).toBe("按 MiniMax 权限策略运行：自动修改文件，部分命令仍会询问")

    const listedMimo = acpModeInfo([{ id: "build", name: "build" }], [])
    const mimoWithNotes = withModeNotes(listedMimo, MIMO_MODE_NOTES)[0]!
    expect(mimoWithNotes.labels).toEqual({ "zh-Hans": "构建", en: "Build" })

    const guarded = ZCODE_MODES.find((mode) => mode.id === "guarded")!
    expect(guarded.labels).toEqual({ "zh-Hans": "受控执行", en: "Guarded" })
    expect(guarded.descriptions?.["zh-Hans"]).toBe("常规操作自动执行，危险命令每次均会询问")
  })

  test("missing native permission is not reported as Ask", () => {
    for (const id of ["codebuddy", "deepseek-harness", "minimax-code", "mimo-code"]) {
      const adapter = BUILTIN_AGENTS.find(({ spec }) => spec.id === id)!
      expect(adapter.spec.capabilities.permissionModes).not.toContain("ask")
    }
    expect(BUILTIN_AGENTS.find(({ spec }) => spec.id === "deepseek-harness")!.spec.capabilities.permissionModes).toEqual(["native"])
    // MiniMax lists a plan mode (handshake fixture). MiMo's plan hangs on plan_exit over ACP (probe 2026-11-28): hidden.
    expect(BUILTIN_AGENTS.find(({ spec }) => spec.id === "minimax-code")!.spec.capabilities.permissionModes).toEqual(["native", "plan"])
    expect(BUILTIN_AGENTS.find(({ spec }) => spec.id === "mimo-code")!.spec.capabilities.permissionModes).toEqual(["native"])
  })
})

describe("Antigravity ACP", () => {
  test("reopens a signed-out process to pick up a later terminal login", async () => {
    const entry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "antigravity")!
    const fixture = readFileSync(join(DIR, "antigravity.json"), "utf8")
    const profile = join(LOGS, "antigravity-login.json")
    writeFileSync(profile, JSON.stringify({ ...JSON.parse(fixture), newError: { code: -32000, message: "Authentication required" } }))
    const adapter = entry.create(entry.spec, [process.execPath, join(DIR, "fake-agent.ts"), profile, join(LOGS, "antigravity-login.jsonl")])
    running.push(adapter)

    const detect = cachedDetect(() => adapter.detect!(), entry.detectCache)
    expect(await detect()).toMatchObject({ available: true })
    await expect(adapter.reply("first", context().ctx)).rejects.toThrow("Authentication required")
    const signedOut = adapter.processes!().map((entry) => entry.pid)
    expect(signedOut.length).toBeGreaterThan(0)
    writeFileSync(profile, fixture)
    expect(await detect()).toMatchObject({ available: true })
    const prepared = await adapter.prepareModels!(context().ctx)
    expect(prepared.models).toHaveLength(2)
    expect(adapter.processes!().some((entry) => !signedOut.includes(entry.pid))).toBe(true)
  })

  // agy 1.5.22: each `<model>-<effort>` id in availableModels is a level that model takes; Orchestrator takes none.
  test.each([
    ["gemini-4-neon", ["low", "medium", "high", "xhigh"]],
    ["gemini-pro-orchestrator", undefined],
  ])("lists each model's own efforts while %s is current", async (currentValue, shared) => {
    const fixture = JSON.parse(readFileSync(join(DIR, "antigravity.json"), "utf8"))
    const ids = ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"]
    fixture.newSession.configOptions = [
      { id: "model", category: "model", type: "select", currentValue, options: ids.map((value) => ({ value, name: value })) },
      ...(shared
        ? [{ id: "thought_level", category: "thought_level", type: "select", currentValue: "high", options: shared.map((value) => ({ value, name: value })) }]
        : []),
    ]
    fixture.newSession.models = {
      currentModelId: "gemini-4-neon-high",
      availableModels: [
        "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
        "gemini-4-carbon-medium", "gemini-4-carbon-high", "gemini-4-carbon-low",
        "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator",
      ].map((modelId) => ({ modelId, name: modelId })),
    }
    const profile = join(LOGS, `antigravity-efforts-${crypto.randomUUID()}.json`)
    writeFileSync(profile, JSON.stringify(fixture))
    const { adapter } = agent("antigravity", {
      spec: BUILTIN_AGENTS.find((entry) => entry.spec.id === "antigravity")!.spec,
      command: [process.execPath, join(DIR, "fake-agent.ts"), profile, `${profile}l`],
      sessionModelCatalog: true,
    })
    const { models } = await adapter.prepareModels!(context().ctx)
    expect(Object.fromEntries(models.map(({ id, efforts }) => [id, efforts]))).toEqual({
      "gemini-4-neon": ["low", "medium", "high", "xhigh"],
      "gemini-4-carbon": ["low", "medium", "high"],
      "gemini-pro-orchestrator-neon": [],
      "gemini-pro-orchestrator": [],
    })
  })

  test("reports the model and thought_level options' currentValue as the turn's effective settings (#3)", async () => {
    const spec = BUILTIN_AGENTS.find((entry) => entry.spec.id === "antigravity")!.spec
    const { adapter, calls } = agent("antigravity", { spec, sessionModelCatalog: true })
    const prepared = await adapter.prepareModels!(context().ctx)
    const unset = context({ nativeId: prepared.nativeId })
    await adapter.reply("defaults", unset.ctx)
    const defaults = unset.of("effective")
    expect(defaults).toHaveLength(1)
    const listed = await adapter.listModels!()
    // The agent's own current values: the model it marks default in the list, under the live agent's name.
    expect(defaults[0]!.model).toBe(listed.find((model) => model.isDefault)?.id)
    expect(adapter.catalogDefaultSource).toBe("agent")
    const chosen = context({ nativeId: prepared.nativeId, model: "test-fast", effort: "high" })
    await adapter.reply("chosen", chosen.ctx)
    expect(chosen.of("effective")).toEqual([{ type: "effective", model: "test-fast", modelLabel: "Test Fast", effort: "high" }])
    // Back to following: the options Rudder set go back to what the session opened with (owner decision 2026-12-13).
    const followed = context({ nativeId: prepared.nativeId })
    await adapter.reply("follow", followed.ctx)
    expect(followed.of("effective")).toEqual(defaults)
    const sets = calls("session/set_config_option").map(({ params }) => [params.configId, params.value])
    expect(sets.slice(0, 2)).toEqual([["model", "test-fast"], ["thought_level", "high"]])
    expect(sets.slice(2)).toEqual([["model", defaults[0]!.model], ["thought_level", defaults[0]!.effort]])
    // Following again sends nothing more.
    await adapter.reply("again", context({ nativeId: prepared.nativeId }).ctx)
    expect(calls("session/set_config_option")).toHaveLength(4)
    await adapter.dispose!()
  })

  test("probes native controls, forwards permission choices, and resumes before cancelling", async () => {
    // Discovery shapes follow agy 1.5.13. The turns below are synthetic ACP traffic.
    const spec = BUILTIN_AGENTS.find((entry) => entry.spec.id === "antigravity")!.spec
    const first = agent("antigravity", { spec, sessionModelCatalog: true })
    expect(await first.adapter.detect!()).toEqual({ available: true })
    expect(first.calls("session/new")).toHaveLength(0)
    const prepared = await first.adapter.prepareModels!(context().ctx)
    expect(first.calls("session/close")).toHaveLength(0)
    expect(first.adapter.listPermissionModes!()?.map(({ id }) => id)).toEqual(["ask", "acceptEdits", "auto", "plan"])
    expect(await first.adapter.listModels!()).toMatchObject([
      { id: "test-pro", efforts: ["medium", "high"] },
      { id: "test-fast", efforts: ["medium", "high"] },
    ])

    const plan = context({ nativeId: prepared.nativeId, permissionMode: "plan", model: "test-fast", effort: "high" })
    await first.adapter.reply("plan", plan.ctx)
    const nativeId = nativeOf(plan.events)
    expect(nativeId).toBe("sess-1")
    expect(first.calls("session/set_config_option").map(({ params }) => [params.configId, params.value])).toEqual([
      ["model", "test-fast"],
      ["thought_level", "high"],
    ])

    const approved = context({ nativeId, askPermission: async ({ options }) => options[0]?.id ?? null })
    await first.adapter.reply("approve", approved.ctx)
    expect(approved.of("text").at(-1)?.text).toBe("All done.")
    await first.adapter.reply("deny", context({ nativeId, askPermission: async () => "reject_once" }).ctx)
    expect(first.calls("session/set_mode").map(({ params }) => params.modeId)).toEqual(["plan", "default"])
    expect(first.answers().map(({ result }) => result.outcome.optionId)).toEqual(["allow-once", "reject_once"])
    await first.adapter.dispose!()

    const reopened = agent("antigravity", { spec })
    const cancelled = context({ nativeId, permissionMode: "plan", model: "test-fast", effort: "high" })
    cancelled.ctx.emit = (event) => {
      if (event.type === "text") cancelled.controller.abort()
    }
    await reopened.adapter.reply("cancel", cancelled.ctx)
    expect(reopened.calls("session/new")).toHaveLength(0)
    expect(reopened.calls("session/resume")[0]?.params.sessionId).toBe(nativeId)
    expect(reopened.received().map(({ method }) => method)).toEqual([
      "initialize", "session/resume", "session/set_mode", "session/set_config_option", "session/set_config_option", "session/prompt", "session/cancel",
    ])
    expect(reopened.calls("session/cancel")[0]?.params.sessionId).toBe(nativeId)
  })
})

describe("ACP adapter · interrupt", () => {
  test("abort mid-turn sends session/cancel, keeps late chunks, cancels running tools", async () => {
    const { adapter, calls } = agent("grok")
    const harness = context({
      emit: (event) => {
        harness.events.push(event)
        if (event.type === "tool") harness.controller.abort()
      },
    })
    await adapter.reply("long", harness.ctx)
    expect(calls("session/cancel").length).toBe(1)
    expect(harness.of("reasoning").at(-1)).toMatchObject({ text: " about ships.", done: true })
    expect(harness.of("tool").map((event) => event.status)).toEqual(["running", "cancelled"])
  })

  test("an agent that never answers the cancel is given up on after the grace period", async () => {
    const { adapter, calls } = agent("grok", { cancelGraceMs: 200 })
    const harness = context({
      emit: (event) => {
        harness.events.push(event)
        if (event.type === "text") harness.controller.abort()
      },
    })
    const started = Date.now()
    await adapter.reply("hang", harness.ctx)
    expect(Date.now() - started).toBeLessThan(3000)
    expect(calls("session/cancel").length).toBe(1)
    expect(harness.events.filter(event => event.type === "status").at(-1)).toEqual({ type: "status", status: "idle" })
  })
})

describe("ACP adapter · abandoned prompts", () => {
  const abortOnText = (harness: ReturnType<typeof context>) => (event: AgentEvent) => {
    harness.events.push(event)
    if (event.type === "text") harness.controller.abort()
  }

  test("late updates of an abandoned prompt never land in the next turn", async () => {
    const { adapter, calls } = agent("grok", { cancelGraceMs: 300 })
    const first = context()
    first.ctx.emit = abortOnText(first)
    await adapter.reply("slow cancel", first.ctx)
    const second = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("pause", second.ctx)
    expect(second.of("text").map((event) => event.text)).toEqual(["after pause"])
    expect(first.of("text").map((event) => event.text)).toEqual(["thinking"])
    expect(calls("initialize").length).toBe(1)
  })

  test("a prompt that never ends is cut off: the agent restarts and the session resumes", async () => {
    const { adapter, calls } = agent("grok", { cancelGraceMs: 200 })
    const first = context()
    first.ctx.emit = abortOnText(first)
    await adapter.reply("hang", first.ctx)
    const second = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("hello", second.ctx)
    expect(second.of("text").map((event) => event.text)).toEqual(["ok"])
    expect(calls("initialize").length).toBe(2)
    expect(calls("session/resume").map((message) => message.params.sessionId)).toEqual(["sess-1"])
  })

  test("a prompt that never ends waits for other sessions' turns on the same process before the restart", async () => {
    const { adapter, calls } = agent("grok", { cancelGraceMs: 200 })
    const first = context()
    first.ctx.emit = abortOnText(first)
    await adapter.reply("hang", first.ctx)
    const other = context({ sessionId: "rudder-2" })
    const otherDone = adapter.reply("busy", other.ctx)
    while (!other.of("text").length) await Bun.sleep(10)
    const second = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("hello", second.ctx)
    await otherDone
    expect(other.of("text").map((event) => event.text)).toEqual(["working", "working done"])
    expect(other.events.filter(event => event.type === "status").at(-1)).toEqual({ type: "status", status: "idle" })
    expect(second.of("text").map((event) => event.text)).toEqual(["ok"])
    expect(calls("initialize").length).toBe(2)
  })

  test("an abort while waiting out other sessions ends the turn and leaves the process up", async () => {
    const { adapter, calls } = agent("grok", { cancelGraceMs: 200 })
    const first = context()
    first.ctx.emit = abortOnText(first)
    await adapter.reply("hang", first.ctx)
    const other = context({ sessionId: "rudder-2" })
    const otherDone = adapter.reply("busy", other.ctx)
    while (!other.of("text").length) await Bun.sleep(10)
    const second = context({ nativeId: nativeOf(first.events) })
    setTimeout(() => second.controller.abort(), 400)
    await adapter.reply("hello", second.ctx)
    expect(second.of("text").map((event) => event.text)).toEqual(["Cancelled."])
    await otherDone
    expect(other.of("text").map((event) => event.text)).toEqual(["working", "working done"])
    await Bun.sleep(100)
    expect(calls("initialize").length).toBe(1)
    expect(calls("session/prompt").length).toBe(2)
  })

  test("Copilot: an abandoned turn's late cumulative usage is not billed to the next turn", async () => {
    const { adapter } = agent("copilot", { cumulativeUsage: true, cancelGraceMs: 300 })
    const first = context()
    first.ctx.emit = abortOnText(first)
    await adapter.reply("slow cancel", first.ctx)
    expect(first.of("usage").map((event) => event.usage.inputTokens)).toEqual([undefined])
    const second = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("again", second.ctx)
    expect(second.of("usage")[0]!.usage).toMatchObject({ inputTokens: 50085 - 30000, outputTokens: 464 - 400, cacheReadTokens: 39785 - 20000 })
  })

  test("an abort during session setup ends the turn without a prompt", async () => {
    const { adapter, calls } = agent("grok")
    const harness = context()
    harness.ctx.emit = (event) => {
      harness.events.push(event)
      if (event.type === "native") harness.controller.abort()
    }
    await adapter.reply("hello", harness.ctx)
    expect(harness.of("text").map((event) => event.text)).toEqual(["Cancelled."])
    expect(harness.events.filter(event => event.type === "status").at(-1)).toEqual({ type: "status", status: "idle" })
    await Bun.sleep(100)
    expect(calls("session/prompt")).toEqual([])
  })

  test("an abort before the session is ready ends the turn without a prompt", async () => {
    const { adapter, calls } = agent("grok")
    const harness = context()
    harness.controller.abort()
    await adapter.reply("hello", harness.ctx)
    expect(harness.of("text").map((event) => event.text)).toEqual(["Cancelled."])
    expect(calls("session/prompt")).toEqual([])
  })

  test.each([
    ["refuse", /refused/],
    ["long reply", /max_tokens/],
  ])("stopReason of %p fails the turn", async (prompt, pattern) => {
    const { adapter } = agent("grok")
    const harness = context()
    await expect(adapter.reply(prompt, harness.ctx)).rejects.toThrow(pattern)
    expect(harness.of("text").length).toBe(1)
  })

  test("forget drops the live session, so the next turn resumes it", async () => {
    const { adapter, calls } = agent("grok")
    const first = context()
    await adapter.reply("hello", first.ctx)
    adapter.forget!("rudder-1")
    await adapter.reply("hello", context({ nativeId: nativeOf(first.events) }).ctx)
    expect(calls("session/resume").map((message) => message.params.sessionId)).toEqual(["sess-1"])
  })
})

describe("ACP adapter · usage sources", () => {
  test("chunk usage sums per call", async () => {
    const { adapter } = agent("usage-sources", { chunkUsage: true })
    const { ctx, of } = context()
    await adapter.reply("chunks", ctx)
    expect(of("usage")[0]!.usage).toEqual({ inputTokens: 220, outputTokens: 15, reasoningTokens: 2, cacheReadTokens: 150 })
  })

  test("prompt usage wins over chunk sums", async () => {
    const { adapter } = agent("usage-sources", { chunkUsage: true })
    const { ctx, of } = context()
    await adapter.reply("chunks-and-result", ctx)
    expect(of("usage")[0]!.usage).toEqual({ inputTokens: 7, outputTokens: 3 })
  })

  test("usage_update cost becomes costUsd per turn", async () => {
    const { adapter } = agent("usage-sources")
    const first = context()
    await adapter.reply("cost-1", first.ctx)
    const second = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("cost-2", second.ctx)
    expect(first.of("usage")[0]!.usage.costUsd).toBeCloseTo(0.01, 9)
    expect(second.of("usage")[0]!.usage.costUsd).toBeCloseTo(0.02, 9)
  })

  test("a cost update after the turn ended moves the baseline for the next turn", async () => {
    const { adapter } = agent("usage-sources")
    const first = context()
    await adapter.reply("cost-1-late", first.ctx)
    await Bun.sleep(100)
    const second = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("cost-2", second.ctx)
    expect(first.of("usage")[0]!.usage.costUsd).toBeCloseTo(0.01, 9)
    expect(second.of("usage")[0]!.usage.costUsd).toBeCloseTo(0.015, 9)
  })

  test("trailingUsageMs: a usage_update right after the PromptResponse is the turn's (Kimi 2.8.1)", async () => {
    const { adapter } = agent("usage-sources", { trailingUsageMs: 500 })
    const first = context()
    await adapter.reply("context-late", first.ctx)
    expect(first.of("usage").at(-1)!.usage).toEqual({ contextUsed: 12, contextSize: 100 })
  })

  test("without trailingUsageMs the turn ends on its PromptResponse and a later usage_update is not its", async () => {
    const { adapter } = agent("usage-sources")
    const first = context()
    await adapter.reply("context-late", first.ctx)
    expect(first.of("usage")).toEqual([])
  })

  test("a reopened session with no cost baseline reports no cost for its first turn, then per turn again", async () => {
    const { adapter, calls } = agent("usage-sources")
    const first = context()
    await adapter.reply("cost-1", first.ctx)
    adapter.forget!("rudder-1")
    const second = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("cost-2", second.ctx)
    expect(calls("session/load")).toHaveLength(1)
    expect(second.of("usage")[0]!.usage.costUsd).toBeUndefined()
    const third = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("cost-3", third.ctx)
    expect(third.of("usage")[0]!.usage.costUsd).toBeCloseTo(0.03, 9)
  })
})

describe("ACP adapter · sessions", () => {
  test("same live session is reused; Copilot cumulative usage is diffed per turn", async () => {
    const { adapter, calls } = agent("copilot", { cumulativeUsage: true })
    const first = context({ askPermission: async () => "allow_once" })
    await adapter.reply("echo", first.ctx)
    expect(first.of("usage")[0]!.usage).toEqual({
      inputTokens: 29758,
      outputTokens: 371,
      cacheReadTokens: 19940,
      cacheWriteTokens: 0,
      contextUsed: 9334,
      contextSize: 60000,
    })
    const second = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("again", second.ctx)
    expect(second.of("usage")[0]!.usage).toEqual({
      inputTokens: 50085 - 29758,
      outputTokens: 464 - 371,
      cacheReadTokens: 39785 - 19940,
      cacheWriteTokens: 0,
      contextUsed: 9500,
      contextSize: 60000,
    })
    expect(calls("session/new").length).toBe(1)
    expect(calls("session/load").length).toBe(0)
  })

  test("Grok resumes a session that is not live in this process", async () => {
    const { adapter, calls } = agent("grok")
    const { ctx, events } = context({ nativeId: "old-1" })
    await adapter.reply("hello", ctx)
    expect(calls("session/resume")[0]!.params).toEqual({ sessionId: "old-1", cwd: "/tmp/ws", mcpServers: [] })
    expect(calls("session/new").length).toBe(0)
    expect(nativeOf(events)).toBe("old-1")
  })

  test("Copilot loads instead; the replayed history is not re-emitted", async () => {
    const { adapter, calls } = agent("copilot")
    const { ctx, of } = context({ nativeId: "old-2" })
    await adapter.reply("hello", ctx)
    expect(calls("session/load").length).toBe(1)
    expect(of("tool")).toEqual([])
    expect(of("text").map((event) => event.text)).toEqual(["ok"])
  })

  test("a reopen that times out fails the turn instead of silently starting a new session", async () => {
    const { adapter, calls } = agent("grok", { requestTimeoutMs: 300 })
    const { ctx, events } = context({ nativeId: "slow-1" })
    await expect(adapter.reply("hello", ctx)).rejects.toThrow(/did not answer session\/resume/)
    expect(calls("session/new")).toEqual([])
    expect(nativeOf(events)).toBeUndefined()
  })

  // perf-1112 round two (R6): every session a turn ran on stayed open in the agent until rudderd exited.
  test("a session idle past idleCloseMs is closed where the agent advertises close, and the next turn resumes it", async () => {
    const { adapter, calls } = agent("grok", { idleCloseMs: 50 })
    const first = context()
    await adapter.reply("hello", first.ctx)
    const native = nativeOf(first.events)
    expect(adapter.processes!()[0]?.sessionIds).toEqual(["rudder-1"])
    const started = Date.now()
    while (calls("session/close").length === 0) {
      if (Date.now() - started > 2000) throw new Error("idle session was not closed")
      await Bun.sleep(10)
    }
    expect(calls("session/close").map((message) => message.params)).toEqual([{ sessionId: native }])
    expect(adapter.processes!()[0]?.sessionIds).toEqual([])
    await adapter.reply("hello", context({ nativeId: native }).ctx)
    expect(calls("session/resume").map((message) => message.params.sessionId)).toEqual([native])
  })

  test("an agent without session/close (or a way to reopen) keeps its idle sessions", async () => {
    for (const rewrite of [
      (init: Json) => ({ ...init, agentCapabilities: { ...(init.agentCapabilities as Json), sessionCapabilities: { list: {}, resume: {} } } }),
      (init: Json) => ({ ...init, agentCapabilities: { ...(init.agentCapabilities as Json), loadSession: false, sessionCapabilities: { close: {} } } }),
    ]) {
      const { adapter } = agent("grok", { ...grokWithInit(rewrite), idleCloseMs: 20 })
      await adapter.reply("hello", context().ctx)
      await Bun.sleep(120)
      expect(adapter.processes!()[0]?.sessionIds).toEqual(["rudder-1"])
    }
  })

  test("a session the agent no longer knows falls back to a new one", async () => {
    const { adapter, calls } = agent("grok")
    const { ctx, events } = context({ nativeId: "missing-1" })
    await adapter.reply("hello", ctx)
    expect(calls("session/resume").length).toBe(1)
    expect(nativeOf(events)).toBe("sess-1")
  })

  test("bypass moves one session onto --always-approve and leaves the sibling on the plain process", async () => {
    const { adapter, calls, log } = agent("grok")
    const sibling = context({ sessionId: "rudder-sib" })
    const mover = context({ sessionId: "rudder-move" })
    await adapter.reply("hello", sibling.ctx)
    await adapter.reply("hello", mover.ctx)
    const siblingNative = nativeOf(sibling.events)
    const moverNative = nativeOf(mover.events)
    const plainPid = adapter.processes!()[0]!.pid

    const running = context({ sessionId: "rudder-sib", nativeId: siblingNative })
    const hung = adapter.reply("long", running.ctx)
    const started = Date.now()
    while (running.of("tool").length === 0) {
      if (Date.now() - started > 2000) throw new Error("sibling turn did not start")
      await Bun.sleep(10)
    }

    await adapter.reply("hello", context({ sessionId: "rudder-move", nativeId: moverNative, permissionMode: "bypassPermissions" }).ctx)
    const listed = adapter.processes!()
    expect(listed).toHaveLength(2)
    expect(listed.find((entry) => entry.pid === plainPid)?.sessionIds).toEqual(["rudder-sib"])
    expect(() => process.kill(plainPid, 0)).not.toThrow()
    expect(listed.find((entry) => entry.pid !== plainPid)?.sessionIds).toEqual(["rudder-move"])

    const argvs = readFileSync(`${log}.argv`, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
    expect(argvs).toHaveLength(2)
    expect(argvs[0]).not.toContain("--always-approve")
    expect(argvs[1]!.at(-1)).toBe("--always-approve")
    expect(calls("session/close").map((message) => message.params.sessionId)).toEqual([moverNative])
    expect(calls("session/resume").map((message) => message.params.sessionId)).toEqual([moverNative])
    expect(calls("session/set_mode").map((message) => message.params.modeId)).not.toContain("bypassPermissions")

    await adapter.reply("hello", context({ sessionId: "rudder-move", nativeId: moverNative, permissionMode: "autoApproval" }).ctx)
    const after = adapter.processes!()
    expect(after.map((entry) => entry.pid)).toEqual([plainPid])
    expect(new Set(after[0]!.sessionIds)).toEqual(new Set(["rudder-sib", "rudder-move"]))
    expect(
      readFileSync(`${log}.argv`, "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(2)
    expect(calls("session/resume").map((message) => message.params.sessionId)).toEqual([moverNative, moverNative])

    running.controller.abort()
    await hung
  })

  test("the last plain session moving to --always-approve keeps the plain process warm for its return", async () => {
    const { adapter, log } = agent("grok")
    const first = context({ sessionId: "rudder-only" })
    await adapter.reply("hello", first.ctx)
    const native = nativeOf(first.events)
    const plainPid = adapter.processes!()[0]!.pid
    await adapter.reply("hello", context({ sessionId: "rudder-only", nativeId: native, permissionMode: "bypassPermissions" }).ctx)
    expect(adapter.processes!().map((entry) => entry.pid)).toContain(plainPid)
    await adapter.reply("hello", context({ sessionId: "rudder-only", nativeId: native, permissionMode: "autoApproval" }).ctx)
    const started = Date.now()
    while (adapter.processes!().length > 1) {
      if (Date.now() - started > 3000) throw new Error("always-approve process still running")
      await Bun.sleep(10)
    }
    expect(adapter.processes!().map((entry) => entry.pid)).toEqual([plainPid])
    expect(readFileSync(`${log}.argv`, "utf8").trim().split("\n")).toHaveLength(2)
  })

  test("concurrent sessions share one process and never share event ids", async () => {
    const { adapter, calls } = agent("grok")
    const a = context({ sessionId: "rudder-a" })
    const b = context({ sessionId: "rudder-b" })
    await Promise.all([adapter.reply("bash", a.ctx), adapter.reply("bash", b.ctx)])
    expect(calls("initialize").length).toBe(1)
    expect(new Set([nativeOf(a.events), nativeOf(b.events)])).toEqual(new Set(["sess-1", "sess-2"]))
    const ids = (events: AgentEvent[]) => new Set(events.flatMap((event) => ("id" in event ? [event.id] : [])))
    const shared = [...ids(a.events)].filter((id) => ids(b.events).has(id))
    expect(shared).toEqual([])
  })

  test("a crashed agent fails the turn, closes its tools, and restarts for the next turn", async () => {
    const { adapter, calls } = agent("grok")
    const first = context()
    await expect(adapter.reply("crash", first.ctx)).rejects.toThrow(/exited \(code 3\)/)
    expect(first.of("tool").at(-1)!.status).toBe("cancelled")
    const second = context({ nativeId: nativeOf(first.events) })
    await adapter.reply("hello", second.ctx)
    expect(calls("initialize").length).toBe(2)
    expect(calls("session/resume")[0]!.params.sessionId).toBe("sess-1")
  })

  test("dispose stops the agent process", async () => {
    const { adapter, calls } = agent("grok")
    await adapter.reply("hello", context().ctx)
    await adapter.dispose!()
    await adapter.reply("hello", context().ctx)
    expect(calls("initialize").length).toBe(2)
  })
})

describe("ACP adapter · modes, models, availability", () => {
  test("Qwen edit-only mode maps to acceptEdits", () => {
    const qwen = ["plan", "default", "auto-edit", "auto", "yolo"].map((id) => ({ id }))
    const info = acpModeInfo(qwen)
    expect(info.map((mode) => mode.id)).toEqual(["plan", "ask", "acceptEdits", "auto", "yolo"])
    expect(info.map((mode) => mode.risk)).toEqual(["normal", "normal", "normal", "caution", "caution"])
    expect(wantedMode({ modes: qwen.map((mode) => mode.id), modeId: "default" }, "acceptEdits")).toBe("auto-edit")
  })

  test("acceptEdits without a native mode is a no-op", () => {
    expect(wantedMode({ modes: ["auto", "approve", "smart_approve", "chat"], modeId: "auto" }, "acceptEdits")).toBeUndefined()
  })

  test("permission modes map to the agent's own mode ids and are applied only on change", async () => {
    const grok = agent("grok")
    let nativeId: string | undefined
    for (const permissionMode of ["plan", "ask", "ask", "autoApproval"] as const) {
      const { ctx, events } = context({ nativeId, permissionMode })
      await grok.adapter.reply("hello", ctx)
      nativeId = nativeOf(events)
    }
    expect(grok.calls("session/set_mode").map((message) => message.params.modeId)).toEqual(["plan", "default"])
    expect(grok.calls("initialize").length).toBe(1)
    expect(wantedMode({ modes: [], modeId: undefined }, "bypassPermissions")).toBeUndefined()
    expect(wantedMode({ modes: ["default", "plan"], modeId: "default" }, "bypassPermissions")).toBeUndefined()

    const copilot = agent("copilot")
    await copilot.adapter.reply("hello", context({ permissionMode: "plan" }).ctx)
    expect(copilot.calls("session/set_mode").map((message) => message.params.modeId)).toEqual([
      "https://agentclientprotocol.com/protocol/session-modes#plan",
    ])
    expect(wantedMode({ modes: [], modeId: undefined }, "ask")).toBeUndefined()
    expect(wantedMode({ modes: [], modeId: undefined }, "acceptEdits")).toBeUndefined()
    expect(wantedMode({ modes: ["default", "plan"], modeId: "plan" }, "autoApproval")).toBe("default")
    expect(wantedMode({ modes: ["default", "plan"], modeId: "default" }, "autoApproval")).toBeUndefined()
  })

  test("goose's approve is Always ask: a new ask session leaves goose's own auto mode (2026-10-30)", () => {
    const goose = ["auto", "approve", "smart_approve", "chat"]
    expect(wantedMode({ modes: goose, modeId: "auto" }, "ask")).toBe("approve")
    expect(wantedMode({ modes: goose, modeId: "approve" }, "ask")).toBeUndefined()
    expect(acpRudderMode("approve")).toBe("ask")
    // Antigravity's edit mode id (handshake fixture).
    expect(acpRudderMode("accept-edits")).toBe("acceptEdits")
    expect(acpModeInfo(goose.map((id) => ({ id }))).map((mode) => mode.id)).toEqual(["auto", "ask", "smart_approve", "chat"])
    // Qwen Code starts in its classifier mode "auto"; ask still lands on its "default".
    expect(wantedMode({ modes: ["plan", "default", "auto-edit", "auto", "yolo"], modeId: "auto" }, "ask")).toBe("default")
  })

  // goose and MiMo send their ids as names (handshake fixtures); the phone showed "approve" / "build" (plan 5.3).
  test("a mode named only by its id reads as Rudder's shared mode or a readable name", () => {
    const goose = acpModeInfo([
      { id: "auto", name: "auto", description: "Automatically approve tool calls" },
      { id: "approve", name: "approve", description: "Ask before every tool call" },
      { id: "smart_approve", name: "smart_approve", description: "Ask only for sensitive tool calls" },
      { id: "chat", name: "chat", description: "Chat only, no tool calls" },
    ])
    expect(goose.map((mode) => [mode.id, mode.label, mode.fromAgent])).toEqual([
      ["auto", "Auto", true],
      ["ask", "Always ask", false],
      ["smart_approve", "Smart approve", true],
      ["chat", "Chat", true],
    ])
    expect(goose[1]!.description).toBe("Ask before every tool call")
    const mimo = acpModeInfo([{ id: "build", name: "build" }, { id: "plan", name: "plan" }])
    expect(mimo.map((mode) => [mode.id, mode.label, mode.fromAgent])).toEqual([["build", "Build", true], ["plan", "Plan only", false]])
    // A real name stays the agent's own.
    expect(acpModeInfo([{ id: "default", name: "Default" }]).map((mode) => [mode.label, mode.fromAgent])).toEqual([["Default", true]])
  })

  test("the session's availableModes become the permission list, with the agent's names; its own modes are switchable", async () => {
    const copilot = agent("copilot")
    expect(copilot.adapter.listPermissionModes?.()).toBeUndefined()
    const first = context()
    await copilot.adapter.reply("hello", first.ctx)
    const AUTOPILOT = "https://agentclientprotocol.com/protocol/session-modes#autopilot"
    expect(copilot.adapter.listPermissionModes?.()).toEqual([
      { id: "ask", native: "#agent", label: "Agent", risk: "normal", fromAgent: true },
      { id: "plan", native: "#plan", label: "Plan", risk: "normal", fromAgent: true },
      { id: AUTOPILOT, native: "#autopilot", label: "Autopilot", risk: "danger", fromAgent: true },
    ])
    await copilot.adapter.reply("hello", context({ permissionMode: AUTOPILOT, nativeId: nativeOf(first.events) }).ctx)
    expect(copilot.calls("session/set_mode").map((message) => message.params.modeId)).toEqual([AUTOPILOT])
    expect(wantedMode({ modes: [AUTOPILOT], modeId: undefined }, "bypassPermissions")).toBeUndefined()
  })

  test("an agent leaving plan mode by itself (approved plan) reports the new mode once", async () => {
    const { adapter } = agent("grok", {
      spec: { ...SPEC, capabilities: { ...SPEC.capabilities, autoApproval: true } },
    })
    const { ctx, of } = context({ permissionMode: "plan", askPermission: async () => "approved" })
    await adapter.reply("exit plan", ctx)
    expect(of("mode")).toEqual([{ type: "mode", mode: "autoApproval" }])
  })

  test("model and effort go through set_config_option when they differ", async () => {
    const { adapter, calls } = agent("grok")
    const first = context({ model: "grok-4.5", effort: "low" })
    await adapter.reply("hello", first.ctx)
    await adapter.reply("hello", context({ nativeId: nativeOf(first.events), model: "grok-4.5", effort: "low" }).ctx)
    expect(calls("session/set_config_option").map((message) => [message.params.configId, message.params.value])).toEqual([
      ["model", "grok-4.5"],
      ["reasoning_effort", "low"],
    ])
    await expect(adapter.reply("hello", context({ model: "claude-opus" }).ctx)).rejects.toThrow(/does not offer model "claude-opus"/)
  })

  test("context windows are validated against the selected model and sent through set_model metadata", async () => {
    const { adapter, calls } = agent("grok")
    const { ctx, of } = context({ model: "grok-4.7", contextWindow: 500000 })
    await adapter.reply("hello", ctx)
    expect(calls("session/set_model").map((message) => message.params)).toEqual([
      { sessionId: "sess-1", modelId: "grok-4.7", _meta: { contextWindow: 500000 } },
    ])
    expect(of("contextWindow")).toEqual([{ type: "contextWindow", value: 500000 }])
    await expect(adapter.reply("hello", context({ model: "grok-4.7", contextWindow: 300000 }).ctx)).rejects.toThrow(/does not offer context window 300000/)
  })

  test("CLI default model marks isDefault (in place for Grok/Copilot) and is not overwritten by session switches", async () => {
    // Switching a session to grok-4.5 must not overwrite the CLI default grok-4.7.
    const minimax = agent("grok", { spec: { ...SPEC, id: "minimax-code", label: "MiniMax Code" } })
    await minimax.adapter.reply("hi", context({ model: "grok-4.5" }).ctx)
    expect((await minimax.adapter.listModels!()).map((m) => [m.id, m.isDefault ?? false])).toEqual([["grok-4.7", true], ["grok-4.5", false]])

    const grok = agent("grok")
    await grok.adapter.reply("hi", context({ model: "grok-4.5" }).ctx)
    expect((await grok.adapter.listModels!()).map((m) => [m.id, m.isDefault ?? false])).toEqual([["grok-4.7", true], ["grok-4.5", false]])

    // When the CLI's own initial default is non-first (grok-4.5), MiniMax moves it first while Grok keeps original order.
    const nonFirstScenario = join(LOGS, `grok-default-45-${crypto.randomUUID()}.json`)
    const scenarioData = JSON.parse(readFileSync(join(DIR, "grok.json"), "utf8")) as Json
    scenarioData.initialize._meta.modelState.currentModelId = "grok-4.5"
    scenarioData.newSession.configOptions[0].currentValue = "grok-4.5"
    writeFileSync(nonFirstScenario, JSON.stringify(scenarioData))

    const customMinimax = createAcpAdapter({
      spec: { ...SPEC, id: "minimax-code", label: "MiniMax Code" },
      command: [process.execPath, join(DIR, "fake-agent.ts"), nonFirstScenario, join(LOGS, `${crypto.randomUUID()}.jsonl`)],
      cancelGraceMs: 300,
    })
    running.push(customMinimax)
    await customMinimax.reply("hi", context().ctx)
    expect((await customMinimax.listModels!()).map((m) => [m.id, m.isDefault ?? false])).toEqual([["grok-4.5", true], ["grok-4.7", false]])

    const customGrok = createAcpAdapter({
      spec: SPEC,
      command: [process.execPath, join(DIR, "fake-agent.ts"), nonFirstScenario, join(LOGS, `${crypto.randomUUID()}.jsonl`)],
      cancelGraceMs: 300,
    })
    running.push(customGrok)
    expect((await customGrok.listModels!()).map((m) => [m.id, m.isDefault ?? false])).toEqual([["grok-4.7", false], ["grok-4.5", true]])
  })

  test("a current model the agent does not list (a BYOK provider) leads the list as the default and can be kept", async () => {
    const spec = { ...SPEC, id: "codebuddy", label: "CodeBuddy Code" }
    const { adapter, calls } = agent("byok-model", { spec })
    await adapter.reply("hi", context().ctx)
    const models = await adapter.listModels!()
    expect(models[0]).toMatchObject({ id: "deepseek-flash", label: "deepseek-flash", isDefault: true })
    expect(models.slice(1).map((m) => m.id)).toEqual(["grok-4.7", "grok-4.5"])
    expect(models.slice(1).some((m) => m.isDefault)).toBe(false)
    await adapter.reply("again", context({ nativeId: undefined, model: "deepseek-flash" }).ctx)
    expect(calls("session/set_config_option").filter((c) => c.params.configId === "model")).toEqual([])
  })

  test("listModels: Grok initialize metadata before any session; none for Copilot BYOK", async () => {
    const grok = agent("grok")
    const expected = [
      { id: "grok-4.7", label: "Grok 4.7", isDefault: true, efforts: ["xhigh", "high", "medium", "low"], defaultEffort: "high", contextWindows: [256000, 500000] },
      { id: "grok-4.5", label: "Grok 4.5", efforts: ["high", "medium", "low"], defaultEffort: "high", contextWindows: [256000, 500000] },
    ]
    expect(await grok.adapter.listModels!()).toEqual(expected)
    await grok.adapter.reply("hello", context().ctx)
    expect(await grok.adapter.listModels!()).toEqual(expected)
    const copilot = agent("copilot")
    expect(await copilot.adapter.listModels!()).toEqual([])
  })

  test("auth failure (Copilot 403) fails the turn and makes the agent unavailable, reason verbatim", async () => {
    const reason = '403 "unauthorized: not authorized to use this Copilot feature\\n"'
    const { adapter } = agent("copilot-403", { spec: { ...SPEC, id: "copilot", label: "Copilot" } })
    expect(await adapter.detect!()).toEqual({ available: true })
    await expect(adapter.reply("hello", context().ctx)).rejects.toThrow(reason)
    expect(await adapter.detect!()).toEqual({ available: false, reason })
    const retry = agent("copilot-403", { authRetryMs: 0 })
    await expect(retry.adapter.reply("hello", context().ctx)).rejects.toThrow(/403/)
    expect(await retry.adapter.detect!()).toEqual({ available: true })
  })

  test("directory reads never create a session; the first real creation reports the Copilot 403", async () => {
    const copilot = { ...SPEC, id: "copilot", label: "Copilot" }
    const { adapter, calls } = agent("copilot-403", { spec: copilot, sessionModelCatalog: true })
    expect(await adapter.detect!()).toEqual({ available: true })
    expect(calls("session/new")).toHaveLength(0)
    await expect(adapter.reply("first", context().ctx)).rejects.toThrow("403")
    expect(await adapter.detect!()).toMatchObject({ available: false, reason: expect.stringContaining("403") })
    expect(calls("session/new")).toHaveLength(1)
    expect(calls("session/prompt")).toHaveLength(0)
  })

  test("a working account creates only the user-owned first session", async () => {
    const { adapter, calls } = agent("copilot", { spec: { ...SPEC, id: "copilot" }, sessionModelCatalog: true })
    expect(await adapter.detect!()).toEqual({ available: true })
    const { ctx, events } = context()
    await adapter.reply("again", ctx)
    expect(nativeOf(events)).toBe("sess-1")
    expect(calls("session/new")).toHaveLength(1)
    expect(calls("session/prompt")).toHaveLength(1)
  })

  test("listModels: Copilot 1.0.105 carries multiplier, price tier, vendor, family and version (v53 B)", async () => {
    const { adapter, calls } = agent("copilot-models", { spec: { ...SPEC, id: "copilot", label: "Copilot" }, sessionModelCatalog: true })
    const { models } = await adapter.prepareModels!(context().ctx)
    expect(calls("session/new")).toHaveLength(1)
    // 26 ids; the doubled "auto" in the model option is listed once.
    expect(models).toHaveLength(26)
    expect(models.filter((model) => model.id === "auto")).toHaveLength(1)
    const by = (id: string) => models.find((model) => model.id === id)
    expect(by("auto")).toEqual({ id: "auto", label: "Auto", efforts: ["low", "medium", "high", "xhigh", "max"] })
    expect(models[0]?.id).toBe("auto")
    expect(by("claude-sonnet-5.5")).toEqual({
      id: "claude-sonnet-5.5",
      label: "Claude Sonnet 5.5",
      isDefault: true,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
      multiplier: 1,
      priceTier: "medium",
      vendor: "Anthropic",
      family: "claude-sonnet",
      version: "5.5",
    })
    const pick = ({ multiplier, priceTier, vendor, family, version }: AgentModel) => ({ multiplier, priceTier, vendor, family, version })
    expect(pick(by("claude-opus-4.8-fast")!)).toEqual({ multiplier: 30, priceTier: "very_high", vendor: "Anthropic", family: "claude-opus", version: "4.8" })
    expect(pick(by("claude-haiku-4.5")!)).toEqual({ multiplier: 0.33, priceTier: "low", vendor: "Anthropic", family: "claude-haiku", version: "4.5" })
    expect(pick(by("gemini-3.8-flash")!)).toEqual({ multiplier: 14, priceTier: "low", vendor: "Google", family: "gemini-flash", version: "3.8" })
    expect(pick(by("gpt-6.1-sol")!)).toEqual({ multiplier: 1, priceTier: "medium", vendor: "OpenAI", family: "gpt-sol", version: "6.1" })
    expect(pick(by("kimi-k3")!)).toEqual({ multiplier: 1, priceTier: "medium", vendor: "Moonshot", family: "kimi-k3", version: undefined })
    expect(pick(by("mai-code-1.1-flash")!)).toEqual({ multiplier: 0.33, priceTier: "low", vendor: "Microsoft", family: "mai-code-flash", version: "1.1" })
    expect([...new Set(models.flatMap((model) => (model.vendor ? [model.vendor] : [])))]).toEqual([
      "Anthropic",
      "OpenAI",
      "Google",
      "xAI",
      "Moonshot",
      "Microsoft",
    ])
  })

  test("Copilot refusing reasoning_effort: the turn runs, the model is reported once and lists no efforts (v57 A)", async () => {
    const { adapter, calls } = agent("copilot-models", { spec: { ...SPEC, id: "copilot", label: "Copilot" } })
    const first = context({ effort: "high" })
    await adapter.reply("hello", first.ctx)
    expect(first.of("effortRefused")).toEqual([{ type: "effortRefused", model: "claude-sonnet-5.5" }])
    expect(first.of("text").length).toBeGreaterThan(0)
    const second = context({ nativeId: nativeOf(first.events), effort: "high" })
    await adapter.reply("again", second.ctx)
    expect(second.of("effortRefused")).toEqual([])
    // Asked once; the second turn does not try again.
    expect(calls("session/set_config_option").filter((message) => message.params.configId === "reasoning_effort")).toHaveLength(1)
    const models = await adapter.listModels!()
    const sonnet = models.find((model) => model.id === "claude-sonnet-5.5")!
    expect(sonnet.efforts).toEqual([])
    expect(sonnet.defaultEffort).toBeUndefined()
    expect(models.find((model) => model.id === "auto")!.efforts).toEqual(["low", "medium", "high", "xhigh", "max"])
  })

  test("listModels: Grok's list gets no vendor fields", async () => {
    const models = await agent("grok").adapter.listModels!()
    expect(models.some((model) => "vendor" in model || "multiplier" in model)).toBe(false)
  })

  test("without probeSession detect never opens a session (Grok persists each one)", async () => {
    const { adapter, received } = agent("grok")
    expect(await adapter.detect!()).toEqual({ available: true })
    expect(received()).toEqual([])
  })

  test("identity check rejects the wrong agent behind an ambiguous command", async () => {
    const cursor = { ...SPEC, id: "cursor", label: "Cursor" }
    const wrong = agent("grok", { spec: cursor, expectAgent: /cursor/i })
    const detected = await wrong.adapter.detect!()
    expect(detected.available).toBe(false)
    expect(detected.reason).toContain("并非 Cursor")
    expect(detected.reason).toContain("grok.com")
    // Worded on the phone: the start failure carries the mismatch as copy, the agent's own report as is.
    const started = detected.reasonCopy
    expect(started?.code).toMatch(/^agent_start_failed(_at)?$/)
    expect(started?.text).toBe(detected.reason!)
    const mismatch = started?.args?.detail
    expect(typeof mismatch === "object" ? mismatch.code : mismatch).toBe("agent_mismatch")
    expect(typeof mismatch === "object" ? mismatch.args : undefined).toMatchObject({ agent: "Cursor" })
    await expect(wrong.adapter.reply("hello", context().ctx)).rejects.toThrow(/并非 Cursor/)
    expect(wrong.calls("session/new")).toEqual([])

    const exits = agent("exit-on-start", { spec: cursor, expectAgent: /cursor/i })
    const failed = await exits.adapter.detect!()
    expect(failed.available).toBe(false)
    expect(failed.reason).toContain("Device not configured")

    const right = agent("copilot", { expectAgent: /copilot/i })
    expect(await right.adapter.detect!()).toEqual({ available: true })
  })

  test("detect reports a missing command without spawning", async () => {
    const adapter = createAcpAdapter({ spec: SPEC, command: ["rudder-no-such-agent", "acp"] })
    running.push(adapter)
    expect(await adapter.detect!()).toEqual({ available: false, reason: "未找到命令 rudder-no-such-agent", reasonCopy: { code: "command_missing", args: { command: "rudder-no-such-agent" }, text: "未找到命令 rudder-no-such-agent" } })
  })

  test("a missing required command (pi-acp runs pi) blocks detect and the turn without spawning", async () => {
    const { adapter, received } = agent("grok", { requires: ["rudder-no-such-pi"] })
    expect(await adapter.detect!()).toEqual({ available: false, reason: "未找到命令 rudder-no-such-pi", reasonCopy: { code: "command_missing", args: { command: "rudder-no-such-pi" }, text: "未找到命令 rudder-no-such-pi" } })
    await expect(adapter.reply("hello", context().ctx)).rejects.toThrow("未找到命令 rudder-no-such-pi")
    expect(received()).toEqual([])
    expect(adapter.processes!()).toEqual([])
  })
})

describe("ACP adapter · processes", () => {
  test("one shared process per agent kind, listing its live sessions", async () => {
    const { adapter } = agent("grok")
    expect(adapter.processes!()).toEqual([])
    await adapter.reply("think", context().ctx)
    const listed = adapter.processes!()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ agent: "grok", sessionIds: ["rudder-1"], shared: true })
    expect(() => process.kill(listed[0]!.pid, 0)).not.toThrow()
    adapter.forget!("rudder-1")
    expect(adapter.processes!()).toEqual([{ agent: "grok", pid: listed[0]!.pid, sessionIds: [], shared: true }])
    await adapter.dispose!()
    expect(adapter.processes!()).toEqual([])
  })

  test("a sign-in written after launch replaces the idle process on its next turn", async () => {
    const auth = join(LOGS, `auth-${crypto.randomUUID()}.json`)
    writeFileSync(auth, "{}")
    utimesSync(auth, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const { adapter } = agent("grok", { credentialFiles: [auth] })
    await adapter.reply("hello", context({ sessionId: "rudder-1" }).ctx)
    const first = adapter.processes!()[0]!.pid
    await adapter.reply("again", context({ sessionId: "rudder-1" }).ctx)
    expect(adapter.processes!()[0]!.pid).toBe(first)
    writeFileSync(auth, '{"account":"b"}')
    await adapter.reply("after login", context({ sessionId: "rudder-1" }).ctx)
    const started = Date.now()
    while (adapter.processes!().some((entry) => entry.pid === first)) {
      if (Date.now() - started > 3000) throw new Error("old process still running")
      await Bun.sleep(10)
    }
    expect(adapter.processes!().map((entry) => entry.pid)).not.toContain(first)
    expect(adapter.processes!()).toHaveLength(1)
    await adapter.dispose!()
  })

  test("a sign-in kept in the Keychain replaces the idle process on its next turn", async () => {
    let signedIn = Date.now() - 60_000
    const { adapter } = agent("grok", { credentialStamp: () => signedIn })
    await adapter.reply("hello", context({ sessionId: "rudder-1" }).ctx)
    const first = adapter.processes!()[0]!.pid
    await adapter.reply("again", context({ sessionId: "rudder-1" }).ctx)
    expect(adapter.processes!()[0]!.pid).toBe(first)
    signedIn = Date.now()
    await adapter.reply("after login", context({ sessionId: "rudder-1" }).ctx)
    const started = Date.now()
    while (adapter.processes!().some((entry) => entry.pid === first)) {
      if (Date.now() - started > 3000) throw new Error("old process still running")
      await Bun.sleep(10)
    }
    expect(adapter.processes!()).toHaveLength(1)
    await adapter.dispose!()
  })

  test("a usage limit replaces the idle process before the next turn", async () => {
    const { adapter } = agent("usage-limit")
    await adapter.reply("hello", context({ sessionId: "rudder-1" }).ctx)
    const first = adapter.processes!()[0]!.pid
    await expect(adapter.reply("spend", context({ sessionId: "rudder-1" }).ctx)).rejects.toThrow(/quota reached/)
    await adapter.reply("after", context({ sessionId: "rudder-1" }).ctx)
    const started = Date.now()
    while (adapter.processes!().some((entry) => entry.pid === first)) {
      if (Date.now() - started > 3000) throw new Error("old process still running")
      await Bun.sleep(10)
    }
    expect(adapter.processes!()).toHaveLength(1)
    // The fresh process is kept: one limit does not restart every turn.
    const second = adapter.processes!()[0]!.pid
    await adapter.reply("again", context({ sessionId: "rudder-1" }).ctx)
    expect(adapter.processes!()[0]!.pid).toBe(second)
    await adapter.dispose!()
  })

  test("forgetting the last session on the --always-approve process stops that process", async () => {
    const { adapter } = agent("grok")
    await adapter.reply("hello", context({ sessionId: "rudder-plain" }).ctx)
    const plainPid = adapter.processes!()[0]!.pid
    await adapter.reply("hello", context({ sessionId: "rudder-bypass", permissionMode: "bypassPermissions" }).ctx)
    const listed = adapter.processes!()
    expect(listed).toHaveLength(2)
    const approvePid = listed.find((entry) => entry.pid !== plainPid)!.pid
    adapter.forget!("rudder-bypass")
    const started = Date.now()
    while (adapter.processes!().some((entry) => entry.pid === approvePid)) {
      if (Date.now() - started > 3000) throw new Error("always-approve process still running")
      await Bun.sleep(10)
    }
    expect(() => process.kill(approvePid, 0)).toThrow()
    expect(adapter.processes!().map((entry) => [entry.pid, entry.sessionIds])).toEqual([[plainPid, ["rudder-plain"]]])
    await adapter.dispose!()
  })
})

describe("ACP adapter · Grok background hold", () => {
  test("a cold warmed session routes late task text while suppressing load replay", async () => {
    const { adapter } = agent("grok-warm-late")
    const late: import("./types").LateAgentEvent[] = []
    adapter.setLateEventSink!(async event => { late.push(event) })
    // The task's link is in the database from before the restart (continuation turns: only registered tasks patch).
    adapter.setLateTaskLookup!(() => true)
    adapter.warm!({ sessionId: "rudder-1", cwd: "/tmp/ws", permissionMode: "ask", nativeId: "warm-native",
      executionIdentity: { sessionId: "rudder-1", turnId: "", generation: 2, agentId: "grok", nativeSessionId: "warm-native" } })
    await Bun.sleep(120)
    expect(late.map(event => event.text)).toEqual(["WARM_LATE"])
    expect(late[0]?.identity).toMatchObject({ sessionId: "rudder-1", generation: 2, nativeSessionId: "warm-native" })
  })

  test("Grok routes native task follow-up after prompt completion through the durable late sink", async () => {
    const { adapter } = agent("grok-late")
    const late: import("./types").LateAgentEvent[] = []
    adapter.setLateEventSink!(async event => { late.push(event) })
    const identity = { sessionId: "rudder-1", turnId: "old", generation: 0, agentId: "grok" }
    const { ctx, of } = context({ executionIdentity: identity })
    await adapter.reply("late", ctx)
    expect(late).toHaveLength(0)
    await Bun.sleep(120)
    expect(late).toHaveLength(1)
    expect(late[0]).toMatchObject({ identity: { ...identity, turnId: "", nativeSessionId: "sess-1" },
      eventId: "sess-1-late", nativeTaskId: "a2eb8f22-bb85-4674-991f-d877982ceb46", text: "LATE_FINAL" })
    expect(of("text").some(event => event.text.includes("LATE_FINAL"))).toBe(false)
  })

  test("Grok keeps the turn until the follow-up turn_completed", async () => {
    const { adapter } = agent("grok-background")
    const { ctx, events, of } = context()
    await adapter.reply("bg", ctx)
    expect(of("text").map((event) => event.text)).toEqual(["已经在后台开始", "后台任务已跑完，输出是 BG_DONE。"])
    const background = of("background")
    expect(background.map((event) => [event.open, event.paused])).toEqual([
      [1, false],
      [1, true],
      [0, true],
    ])
    expect(background[0]?.tasks).toEqual([
      expect.objectContaining({ id: "a2eb8f22-bb85-4674-991f-d877982ceb46", kind: "command", title: "sleep 20 && echo BG_DONE", status: "running" }),
    ])
    expect(background.at(-1)?.tasks[0]).toMatchObject({ status: "done", exitCode: 0 })
    const backgroundAt = events.findIndex((event) => event.type === "background" && event.paused)
    const resumedAt = events.findIndex((event, index) => index > backgroundAt && event.type === "status" && event.status === "running")
    const followAt = events.findIndex((event) => event.type === "text" && event.text.startsWith("后台任务已跑完"))
    expect(resumedAt).toBeGreaterThan(backgroundAt)
    expect(followAt).toBeGreaterThan(resumedAt)
    const tools = of("tool")
    expect(tools.at(-1)?.status).toBe("completed")
    expect(tools.some((event) => event.status === "cancelled")).toBe(false)
    expect(tools.some((event) => event.output?.includes("BG_DONE"))).toBe(true)
  })

  test("a Grok subagent holds the turn until its wake reply lands, and its result fills the spawn card", async () => {
    const { adapter } = agent("grok-subagent")
    const late: import("./types").LateAgentEvent[] = []
    adapter.setLateEventSink!(async event => { late.push(event) })
    const { ctx, of } = context({ executionIdentity: { sessionId: "rudder-1", turnId: "t1", generation: 0, agentId: "grok" } })
    await adapter.reply("sub", ctx)
    expect(of("text").map((event) => event.text)).toEqual(["派出子代理", "根据子代理：ALPHA"])
    expect(late).toEqual([])
    const background = of("background")
    expect(background[0]?.tasks).toEqual([
      expect.objectContaining({ id: "01a1e524-9515-7702-b598-5f633b9f0a7c", kind: "subagent", title: "Review perf hot paths", status: "running" }),
    ])
    expect(background.at(-1)?.tasks[0]).toMatchObject({ status: "done" })
    const spawn = of("tool").filter((event) => event.tool === "spawn_subagent")
    expect(spawn.at(-1)?.output).toBe("子代理结论 ALPHA")
    expect(background.at(-1)?.tasks[0]?.toolId).toBe(spawn[0]?.id)
  })

  test("Grok TaskOutput results show the subagent and command output", async () => {
    const { adapter } = agent("grok-subagent")
    const { ctx, of } = context()
    await adapter.reply("subwait", ctx)
    const tools = of("tool")
    expect(tools.filter((event) => event.title?.includes("get_command") || event.tool === "get_command_or_subagent_output").map((event) => event.output).filter(Boolean)).toEqual([
      "FOUND three files",
      "echo ONE\nONE\n\necho TWO\nTWO\n",
    ])
    expect(of("text").map((event) => event.text)).toEqual(["都找到了"])
  })

  test("a held Grok turn ends when its last subagent finishes without a wake", async () => {
    const { adapter } = agent("grok-subagent")
    const { ctx, of } = context()
    const winner = await Promise.race([
      adapter.reply("subcancel", ctx).then(() => "done" as const),
      Bun.sleep(2000).then(() => "stuck" as const),
    ])
    expect(winner).toBe("done")
    expect(of("background").at(-1)?.tasks[0]).toMatchObject({ kind: "subagent", status: "cancelled" })
  })

  test("a held Grok turn ends when its subagent finishes quietly after a command's wake reply", async () => {
    const { adapter } = agent("grok-subagent")
    const { ctx, of } = context()
    const winner = await Promise.race([
      adapter.reply("cmdsub", ctx).then(() => "done" as const),
      Bun.sleep(2000).then(() => "stuck" as const),
    ])
    expect(winner).toBe("done")
    expect(of("text").map((event) => event.text)).toEqual(["命令 A 跑完了"])
  })

  test("a held Grok turn takes its own command's wake reply and ignores another turn's subagent", async () => {
    const { adapter } = agent("grok-subagent")
    const late: import("./types").LateAgentEvent[] = []
    adapter.setLateEventSink!(async event => { late.push(event) })
    const { ctx, of } = context({ executionIdentity: { sessionId: "rudder-1", turnId: "t1", generation: 0, agentId: "grok" } })
    await adapter.reply("foreign", ctx)
    expect(of("text").map((event) => event.text)).toEqual(["命令 A 的结果"])
    expect(late).toEqual([])
  })

  // Plan 2026-11-17-agent-questions Task 4: Grok 1.0.88 `_x.ai/mcp/elicit` (shape from grok/recorded/elicit-form.jsonl)
  // is answered `{outcome, content}`; an MCP-style `action` reads as malformed there and the tool sees cancel.
  const elicitAnswers = (answers: () => Json[]) =>
    answers().filter((message) => ["accept", "decline", "cancel"].includes(message.result?.outcome)).map((message) => message.result)

  test("Grok mcp-elicit: the form is a question card, answered with outcome accept and the content", async () => {
    const { adapter, answers } = agent("grok")
    const asked: QuestionRequest[] = []
    const { ctx } = context({
      askQuestion: async (request) => {
      asked.push(request)
      return { [request.questions[0]!.question]: ["cheese", "olive"], [request.questions[1]!.question]: "Large" }
    },
    })
    await adapter.reply("mcp-elicit", ctx)
    expect(asked[0]!.questions.map((item) => item.header)).toEqual(["Toppings", "Size"])
    expect(elicitAnswers(answers)).toEqual([{ outcome: "accept", content: { toppings: ["cheese", "olive"], size: "l" } }])
  })

  test("Grok mcp-elicit retries invalid enum input and preserves cancellation", async () => {
    const {adapter,answers}=agent("grok")
    let count=0
    const {ctx}=context({askQuestion:async request => {
      count++
      return count===1 ? {[request.questions[0]!.question]:["invalid"],[request.questions[1]!.question]:"Large"} : null
    }})
    await adapter.reply("mcp-elicit",ctx)
    expect(count).toBe(2)
    expect(elicitAnswers(answers)).toEqual([{outcome:"cancel"}])
  })

  test("Grok mcp-elicit: no answer cancels, a form it cannot show declines", async () => {
    const first = agent("grok")
    await first.adapter.reply("mcp-elicit", context({ askQuestion: async () => null }).ctx)
    expect(elicitAnswers(first.answers)).toEqual([{ outcome: "cancel" }])
    const odd = agent("grok")
    await odd.adapter.reply("mcp-elicit-odd", context().ctx)
    expect(elicitAnswers(odd.answers)).toEqual([{ outcome: "decline" }])
  })

  describe("standard elicitation", () => {
    const replies = (answers: () => Json[]) =>
      answers().filter((message) => message.result && "action" in message.result || message.result && "content" in message.result).map((message) => message.result)
    const branch = (request: QuestionRequest) => ({ [request.questions[0]!.question]: "main" })

    const capabilities = async (id: string) => {
      const { adapter, received } = agent("elicitation", { spec: { ...SPEC, id, label: id } })
      await adapter.reply("form", context({ askQuestion: async (request) => branch(request) }).ctx)
      return received().find((message) => message.method === "initialize")?.params.clientCapabilities
    }

    test("an auth method the agent lists is chosen with authenticate before session/new; an unlisted one is not sent", async () => {
      const chosen = agent("gemini-auth", { authMethod: () => "gemini-api-key" })
      await chosen.adapter.reply("hi", context().ctx)
      const order = chosen.received().map((message) => message.method).filter((method) => method === "authenticate" || method === "session/new")
      expect(order).toEqual(["authenticate", "session/new"])
      expect(chosen.calls("authenticate")[0]?.params).toEqual({ methodId: "gemini-api-key" })
      const unlisted = agent("gemini-auth", { authMethod: () => "not-offered" })
      await unlisted.adapter.reply("hi", context().ctx)
      expect(unlisted.calls("authenticate")).toEqual([])
      const none = agent("gemini-auth")
      await none.adapter.reply("hi", context().ctx)
      expect(none.calls("authenticate")).toEqual([])
    })

    test("initialize advertises elicitation.form to agents other than Grok and Copilot", async () => {
      const caps = await capabilities("other-agent")
      expect(caps.elicitation).toEqual({ form: {} })
      expect(caps.fs).toEqual({ readTextFile: false, writeTextFile: false })
      expect(caps.terminal).toBe(false)
    })

    test("Grok and Copilot do not advertise elicitation", async () => {
      expect((await capabilities("grok")).elicitation).toBeUndefined()
      expect((await capabilities("copilot")).elicitation).toBeUndefined()
    })

    test("elicitation/create form becomes a question card; session/* methods wrap the action", async () => {
      const { adapter, answers } = agent("elicitation")
      const asked: QuestionRequest[] = []
      await adapter.reply("form", context({ askQuestion: async (request) => (asked.push(request), branch(request)) }).ctx)
      expect(asked).toHaveLength(3)
      const accepted = { action: "accept", content: { branch: "main" } }
      expect(replies(answers)).toEqual([accepted, { action: accepted }, { action: accepted }])
    })

    test("empty-schema form is a confirmation", async () => {
      const { adapter, answers } = agent("elicitation")
      const asked: string[] = []
      const tools: string[] = []
      await adapter.reply("empty", context({ askPermission: async (request) => (asked.push(request.title), tools.push(request.tool), "decline") }).ctx)
      expect(asked).toEqual(["Proceed?"])
      expect(tools).toEqual([`mcp__${SPEC.label}`])
      expect(replies(answers)).toEqual([{ action: "decline" }])
    })

    test("url mode declines with a notice", async () => {
      const { adapter, answers } = agent("elicitation")
      const { ctx, of } = context()
      await adapter.reply("url", ctx)
      const notices = of("text").filter((event) => event.notice === true)
      expect(notices).toHaveLength(1)
      expect(notices[0]!.text).toContain(SPEC.label)
      expect(replies(answers)).toEqual([{ action: "decline" }])
    })

    test("elicitation without a turn cancels", async () => {
      const { adapter, answers } = agent("elicitation")
      await adapter.reply("late", context().ctx)
      for (let i = 0; i < 40 && replies(answers).length < 2; i++) await Bun.sleep(50)
      expect(replies(answers)).toEqual([{ action: "cancel" }, { action: { action: "cancel" } }])
    })

    test("only antigravity groups verified ask_question elicitation schemas; other ACP agents keep flat fields", async () => {
      const antigravitySchema = {
        type: "object",
        properties: {
          q1: { type: "string", title: "Primary database?", oneOf: [{ const: "1", title: "PostgreSQL" }, { const: "2", title: "SQLite" }] },
          q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Primary database?" },
          q2: { type: "string", title: "Cache?", oneOf: [{ const: "1", title: "Redis" }, { const: "2", title: "Memory" }, { const: "3", title: "None" }] },
          q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Cache?" },
          q3: { type: "string", title: "Deploy?", oneOf: [{ const: "1", title: "Fly" }, { const: "2", title: "VPS" }] },
          q3_other: { type: "string", title: "Other", description: "Optional free-form answer to: Deploy?" },
        },
      }
      const uncontractedSchema = {
        type: "object",
        properties: {
          framework: { type: "string", title: "Framework", enum: ["Next.js", "Astro", "Other"] },
          other: { type: "string", title: "Other" },
        },
        required: ["framework"],
      }
      const base = JSON.parse(readFileSync(join(DIR, "elicitation.json"), "utf8")) as Json
      base.turns.agyForm = [
        { request: { method: "elicitation/create", params: { mode: "form", message: "The agent has 3 questions.", requestedSchema: antigravitySchema } } },
        { result: { stopReason: "end_turn" } },
      ]
      base.turns.plainOther = [
        { request: { method: "elicitation/create", params: { mode: "form", message: "The agent has 1 question.", requestedSchema: uncontractedSchema } } },
        { result: { stopReason: "end_turn" } },
      ]
      const scenarioPath = join(LOGS, `agy-elicit-${crypto.randomUUID()}.json`)
      writeFileSync(scenarioPath, JSON.stringify(base))
      const runWith = async (id: string, promptText: string, answer: (req: QuestionRequest) => Record<string, unknown> | null) => {
        const log = join(LOGS, `agy-elicit-${id}-${crypto.randomUUID()}.jsonl`)
        const adapter = createAcpAdapter({
          spec: { ...SPEC, id, label: id },
          command: [process.execPath, join(DIR, "fake-agent.ts"), scenarioPath, log],
          cancelGraceMs: 300,
        })
        running.push(adapter)
        const asked: QuestionRequest[] = []
        await adapter.reply(promptText, context({
          askQuestion: async (request) => {
            asked.push(request)
            const content = answer(request)
            return content ? { [FORM_CONTENT]: content } : null
          },
        }).ctx)
        const sent = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json)
        return { asked: asked[0]!, replies: replies(() => sent.filter((m) => m.method === undefined)) }
      }

      const agy = await runWith("antigravity", "agyForm", (req) => {
        const [item1, item2] = req.form!.spec.items
        return req.form!.decode({
          [item1!.id]: { optionIds: [item1!.options[1]!.id] },
          [item2!.id]: { text: "In-process LRU" },
        })
      })
      expect(agy.asked.form!.spec.items).toHaveLength(3)
      expect(agy.asked.form!.spec.items.every((item) => item.allowsOther && item.canOmit && item.input === "choice")).toBe(true)
      expect(agy.replies).toEqual([{ action: "accept", content: { q1: "2", q2_other: "In-process LRU" } }])

      for (const nonAgy of ["qwen", "kimi", "other-agent"]) {
        const other = await runWith(nonAgy, "agyForm", (req) => {
          const items = req.form!.spec.items
          return req.form!.decode({
            [items[0]!.id]: { optionIds: [items[0]!.options[1]!.id] },
            [items[3]!.id]: { text: "In-process LRU" },
          })
        })
        expect(other.asked.form!.spec.items).toHaveLength(6)
        expect(other.asked.form!.spec.items[0]!.allowsOther).toBe(false)
        expect(other.asked.form!.spec.items[1]!.input).toBe("text")
        expect(other.replies).toEqual([{ action: "accept", content: { q1: "2", q2_other: "In-process LRU" } }])
      }

      const plainOnAgy = await runWith("antigravity", "plainOther", (req) => {
        const items = req.form!.spec.items
        return req.form!.decode({
          [items[0]!.id]: { optionIds: [items[0]!.options[2]!.id] },
          [items[1]!.id]: { text: "Remix" },
        })
      })
      expect(plainOnAgy.asked.form!.spec.items).toHaveLength(2)
      expect(plainOnAgy.asked.form!.spec.items[0]!.allowsOther).toBe(false)
      expect(plainOnAgy.replies).toEqual([{ action: "accept", content: { framework: "Other", other: "Remix" } }])
    })
  })

  // Plan 2026-11-17-copilot-optimal Task 1: two background subagents, each with its own card and result.
  test("Copilot two-background: each subagent fills its own card; one ending leaves the other running", async () => {
    const { adapter } = agent("copilot", { spec: { ...SPEC, id: "copilot", label: "Copilot" } })
    const { ctx, of } = context()
    await adapter.reply("two-background", ctx)
    const tools = of("tool")
    expect(tools.some((tool) => tool.status === "completed" && tool.output?.startsWith("Agent started"))).toBe(false)
    const firstDone = tools.findIndex((tool) => tool.title === "first" && tool.status === "completed")
    const secondAfter = tools.slice(0, firstDone + 1).filter((tool) => tool.title === "second").at(-1)
    expect(secondAfter?.status).toBe("running")
    expect(tools.filter((tool) => tool.title === "first").at(-1)).toMatchObject({ status: "completed", output: "one" })
    expect(tools.filter((tool) => tool.title === "second").at(-1)).toMatchObject({ status: "completed", output: "two" })
    expect(of("text").map((event) => event.text)).toEqual(["both done"])
  })

  // Plan 2026-11-17 Task 4: output after the turn about no task an earlier turn tracked becomes a continuation.
  const continuationOwner = { sessionId: "rudder-1", turnId: "t1", generation: 0, agentId: "grok" }
  const offersOf = (adapter: AgentAdapter) => {
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => offers.push(offer) > 0)
    return offers
  }

  // Plan 2026-11-17-copilot-optimal Task 4: Copilot fails every prompt after losing a session until it is replaced.
  test("Copilot lost: a lost session before any output replaces the process and runs the turn again", async () => {
    const { adapter, log, calls } = agent("copilot", { spec: { ...SPEC, id: "copilot", label: "Copilot" } })
    const { ctx, of } = context()
    await adapter.reply("lost", ctx)
    expect(of("text").map((event) => event.text)).toEqual(["fresh"])
    expect(readFileSync(`${log}.argv`, "utf8").trim().split("\n")).toHaveLength(2)
    expect(calls("session/load").map((message) => (message.params as Json).sessionId)).toEqual(["sess-1"])
  })

  test("Copilot lost-after-speech: no retry once the agent spoke, but the next turn gets a new process", async () => {
    const { adapter, log, calls } = agent("copilot", { spec: { ...SPEC, id: "copilot", label: "Copilot" } })
    const first = context()
    await expect(adapter.reply("lost-after-speech", first.ctx)).rejects.toThrow("session not found")
    expect(calls("session/prompt")).toHaveLength(1)
    const next = context({ nativeId: "sess-1" })
    await adapter.reply("lost-after-speech", next.ctx)
    expect(readFileSync(`${log}.argv`, "utf8").trim().split("\n")).toHaveLength(2)
  })

  test("copilotLostSession knows both markers in message or data.details", () => {
    const rpcError = (message: string, data?: Json) => Object.assign(new Error(message), { code: -32603, ...(data ? { data } : {}) })
    expect(copilotLostSession(rpcError("session event delivery failed: session not found: s"))).toBe(true)
    expect(copilotLostSession(rpcError("x", { details: "session lock unavailable during is_session_generation_current: acquisition timed out" }))).toBe(true)
    expect(copilotLostSession(rpcError("Internal error"))).toBe(false)
  })

  // Plan 2026-11-17-copilot-optimal Task 3: Copilot's own Error line (no messageId) is a notice, not the reply.
  // Final review I2: a subagent this turn did not start (a stopped turn's background subagent) is not the reply.
  test("Copilot foreign-agent: output tagged with an agentId this turn never started stays out of the reply", async () => {
    const { adapter } = agent("copilot", { spec: { ...SPEC, id: "copilot", label: "Copilot" } })
    const { ctx, of } = context()
    await adapter.reply("foreign-agent", ctx)
    expect(of("text").map((event) => event.text)).toEqual(["fresh reply"])
    expect(of("tool")).toEqual([])
  })

  test("Copilot status-error: a root Error line without messageId is a notice", async () => {
    const { adapter } = agent("copilot", { spec: { ...SPEC, id: "copilot", label: "Copilot" } })
    const { ctx, of } = context()
    await adapter.reply("status-error", ctx)
    expect(of("text").map((event) => [event.text, event.notice ?? false])).toEqual([
      ["Error: Execution failed: 500 boom", true],
      ["after", false],
    ])
  })

  test("Copilot sql-other: an sql call that is not about todos stays a card", async () => {
    const { adapter } = agent("copilot", { spec: { ...SPEC, id: "copilot", label: "Copilot" } })
    const { ctx, of } = context()
    await adapter.reply("sql-other", ctx)
    expect(of("tool").at(-1)).toMatchObject({ title: "Count users", status: "completed" })
  })

  // Plan 2026-11-17-copilot-optimal Task 2: a stopped turn's background subagent keeps talking with no turn.
  test("Copilot: orphan subagent speech after a stop is not offered", async () => {
    const copilot = { ...SPEC, id: "copilot", label: "Copilot" }
    const { adapter } = agent("copilot", { spec: copilot, continuationQuietMs: 30 })
    const offers = offersOf(adapter)
    const owner = { ...continuationOwner, agentId: "copilot" }
    const first = context({ executionIdentity: owner })
    first.ctx.emit = ((emit) => (event: AgentEvent) => {
      emit(event)
      if (event.type === "background") first.controller.abort()
    })(first.ctx.emit)
    await adapter.reply("stop-background", first.ctx)
    for (let i = 0; i < 100 && offers.length === 0; i++) await Bun.sleep(10)
    await Bun.sleep(100)
    expect(offers).toHaveLength(1)
    const next = context({ executionIdentity: { ...owner, turnId: "t2" }, nativeId: "sess-1", continuation: { key: offers[0]!.key, delivery: "buffered" } })
    await adapter.reply("wake", next.ctx)
    const texts = next.of("text").map((event) => event.text).join("|")
    expect(texts).toContain("parent back")
    expect(texts).not.toContain("subagent internals")
  })

  // Plan 2026-11-17-copilot-optimal Task 5: like Claude's interrupt at its deadline (95249877).
  test("a continuation past its deadline cancels the agent", async () => {
    const copilot = { ...SPEC, id: "copilot", label: "Copilot" }
    const { adapter, calls } = agent("copilot", { spec: copilot, continuationQuietMs: 1000, continuationDeadlineMs: 200 })
    const offers = offersOf(adapter)
    const owner = { ...continuationOwner, agentId: "copilot" }
    await adapter.reply("endless-wake", context({ executionIdentity: owner }).ctx)
    for (let i = 0; i < 100 && offers.length === 0; i++) await Bun.sleep(10)
    expect(offers).toHaveLength(1)
    const next = context({ executionIdentity: { ...owner, turnId: "t2" }, nativeId: "sess-1", continuation: { key: offers[0]!.key, delivery: "buffered" } })
    const started = Date.now()
    await adapter.reply("wake", next.ctx)
    expect(Date.now() - started).toBeLessThan(1000)
    await Bun.sleep(50)
    expect(calls("session/cancel").map((message) => (message.params as Json).sessionId)).toEqual(["sess-1"])
    // What the agent still sends after the cancel opens no further continuation.
    await Bun.sleep(300)
    expect(offers).toHaveLength(1)
  })

  // recorded/background-done.jsonl's shape (Copilot 1.0.112): a detached shell, the turn ends, ~5 s later Copilot
  // reads the shell and speaks with no prompt. The replay tool keeps no gaps, so this is scripted.
  test("Copilot detached-shell: the follow-up after the turn opens a continuation with the read card", async () => {
    const { adapter } = agent("copilot", { spec: { ...SPEC, id: "copilot", label: "Copilot" }, continuationQuietMs: 50 })
    const offers = offersOf(adapter)
    const owner = { ...continuationOwner, agentId: "copilot" }
    const first = context({ executionIdentity: owner })
    await adapter.reply("detached-shell", first.ctx)
    expect(first.of("text").map((event) => event.text)).toEqual(["Started in the background."])
    for (let i = 0; i < 100 && offers.length === 0; i++) await Bun.sleep(10)
    expect(offers).toHaveLength(1)
    const next = context({ executionIdentity: { ...owner, turnId: "t2" }, nativeId: "sess-1", continuation: { key: offers[0]!.key, delivery: "buffered" } })
    await adapter.reply("wake", next.ctx)
    expect(next.of("text").map((event) => event.text)).toEqual(["The background command completed successfully."])
    expect(next.of("tool").at(-1)).toMatchObject({ kind: "read", status: "completed" })
  })

  test("a Grok wake after the turn ended becomes a continuation", async () => {
    const { adapter } = agent("grok-subagent")
    const late: import("./types").LateAgentEvent[] = []
    adapter.setLateEventSink!(async event => { late.push(event) })
    const offers = offersOf(adapter)
    const first = context({ executionIdentity: continuationOwner })
    await adapter.reply("orphan", first.ctx)
    for (let i = 0; i < 100 && offers.length === 0; i++) await Bun.sleep(10)
    expect(offers).toHaveLength(1)
    expect(offers[0]).toMatchObject({ key: "01a1ffff-1111-7000-8000-000000000000", delivery: "buffered", identity: { ...continuationOwner, nativeSessionId: "sess-1" } })
    const next = context({ executionIdentity: { ...continuationOwner, turnId: "t2" }, nativeId: "sess-1", continuation: { key: offers[0]!.key, delivery: "buffered" } })
    await adapter.reply("wake", next.ctx)
    expect(next.of("text").at(-1)?.text.trim()).toBe("没人登记的子代理回来了")
    expect(first.of("text").map((event) => event.text)).toEqual(["先结束这一轮"])
    expect(late).toEqual([])
  })

  test("a held Grok turn keeps its own wake reply and offers nothing", async () => {
    const { adapter } = agent("grok-subagent")
    const offers = offersOf(adapter)
    const { ctx, of } = context({ executionIdentity: continuationOwner })
    await adapter.reply("sub", ctx)
    await Bun.sleep(50)
    expect(of("text").map((event) => event.text)).toEqual(["派出子代理", "根据子代理：ALPHA"])
    expect(offers).toEqual([])
  })

  test("a non-Grok continuation ends after its quiet time", async () => {
    const { adapter } = agent("grok-subagent", { spec: { ...SPEC, id: "copilot", label: "Copilot" }, continuationQuietMs: 30 })
    const offers = offersOf(adapter)
    await adapter.reply("orphan", context({ executionIdentity: { ...continuationOwner, agentId: "copilot" } }).ctx)
    for (let i = 0; i < 100 && offers.length === 0; i++) await Bun.sleep(10)
    expect(offers).toHaveLength(1)
    const next = context({ executionIdentity: { ...continuationOwner, agentId: "copilot", turnId: "t2" }, nativeId: "sess-1", continuation: { key: offers[0]!.key, delivery: "buffered" } })
    const started = Date.now()
    await adapter.reply("wake", next.ctx)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(next.of("text").map((event) => event.text).join("")).toContain("回来了")
  })

  test("a prompt after a kept Grok wake replays it first in that prompt's turn", async () => {
    const { adapter } = agent("grok-subagent")
    const offers = offersOf(adapter)
    await adapter.reply("orphan", context({ executionIdentity: continuationOwner }).ctx)
    for (let i = 0; i < 100 && offers.length === 0; i++) await Bun.sleep(10)
    const next = context({ executionIdentity: { ...continuationOwner, turnId: "t2" }, nativeId: "sess-1" })
    await adapter.reply("anything", next.ctx)
    const texts = next.of("text").map((event) => event.text).join("|")
    expect(texts).toContain("没人登记的子代理回来了")
    expect(texts).toContain("ok")
  })

  test("stopping a continuation turn ends it at once and keeps the agent process", async () => {
    const { adapter, calls } = agent("grok-subagent")
    const offers = offersOf(adapter)
    await adapter.reply("orphan-open", context({ executionIdentity: continuationOwner }).ctx)
    for (let i = 0; i < 100 && offers.length === 0; i++) await Bun.sleep(10)
    // Nothing ends the replayed wake: drop its turn_completed so only the stop can.
    const next = context({ executionIdentity: { ...continuationOwner, turnId: "t2" }, nativeId: "sess-1", continuation: { key: offers[0]!.key, delivery: "buffered" } })
    const started = Date.now()
    const running = adapter.reply("wake", next.ctx)
    await Bun.sleep(20)
    next.controller.abort()
    await running
    expect(Date.now() - started).toBeLessThan(1000)
    await adapter.reply("anything", context({ executionIdentity: continuationOwner, nativeId: "sess-1" }).ctx)
    expect(calls("initialize")).toHaveLength(1)
  })

  test("cancelContinuation keeps a session quiet until its next prompt", async () => {
    const { adapter } = agent("grok-subagent")
    const offers = offersOf(adapter)
    const { ctx } = context({ executionIdentity: continuationOwner }, )
    let stopped = false
    const run = adapter.reply("orphan", { ...ctx, emit: (event) => {
      ctx.emit(event)
      if (!stopped && event.type === "text") {
        stopped = true
        adapter.cancelContinuation!("rudder-1")
      }
    } })
    await run
    await Bun.sleep(200)
    expect(offers).toEqual([])
  })

  test("a Grok turn with no background id still ends on session/prompt", async () => {
    const { adapter } = agent("grok")
    const quiet = context()
    await adapter.reply("empty thought", quiet.ctx)
    expect(quiet.of("background")).toEqual([])
    const bash = context()
    await adapter.reply("bash", bash.ctx)
    expect(bash.of("background")).toEqual([])
    expect(bash.of("tool").some((event) => event.status === "cancelled")).toBe(false)
  })

  for (const { spec } of BUILTIN_AGENTS.filter(({ spec }) => spec.transport === "acp" && spec.id !== "grok")) {
    test(`${spec.label} ends its prompt with unrelated background work still listed`, async () => {
      const { adapter } = agent("grok-queue", { spec: { ...SPEC, id: spec.id, label: spec.label } })
      const { ctx, of } = context()
      const winner = await Promise.race([
        adapter.reply("prior-background", ctx).then(() => "done" as const),
        Bun.sleep(1000).then(() => "stuck" as const),
      ])
      expect(winner).toBe("done")
      expect(of("background")).toEqual([])
      expect(of("text").map((event) => event.text)).toEqual(["Current reply is done."])
      expect(of("status").at(-1)).toMatchObject({ status: "idle" })
    })
  }
})

// Plan 2026-11-18 (turn end on the agent's own signal): a held Grok turn ends on Grok's `_x.ai/queue/changed` (shapes
// from grok/recorded/background-done.jsonl), every wait has a breaker in the process's exit, and a continuation that
// ended on quiet says so.
describe("ACP adapter · authoritative turn end", () => {
  const within = <T>(run: Promise<T>, ms = 2000) =>
    Promise.race([run.then(() => "done" as const, () => "failed" as const), Bun.sleep(ms).then(() => "stuck" as const)])
  const lifecycle = (events: AgentEvent[]) => events.filter((event): event is Extract<AgentEvent, { type: "lifecycle" }> => event.type === "lifecycle")

  test("Grok's session-wide background snapshot cannot hold a later turn", async () => {
    const { adapter } = agent("grok-queue")
    const { ctx, of } = context({ nativeId: "sess-1" })
    expect(await within(adapter.reply("prior-background", ctx), 500)).toBe("done")
    expect(of("text").map((event) => event.text)).toEqual(["Current reply is done."])
    expect(of("background")).toEqual([])
    expect(of("status").at(-1)).toMatchObject({ status: "idle" })
  })

  test("Grok's idle queue report ends a held turn whose wake sent no turn_completed", async () => {
    const { adapter } = agent("grok-queue")
    const { ctx, of } = context()
    expect(await within(adapter.reply("queue-settles", ctx))).toBe("done")
    expect(of("text").map((event) => event.text)).toEqual(["已经在后台开始", "后台任务跑完了"])
    expect(of("background").at(-1)?.tasks[0]).toMatchObject({ status: "done" })
  })

  test("a task_completed after the last turn_completed ends the held turn", async () => {
    const { adapter } = agent("grok-queue")
    const { ctx, of } = context()
    expect(await within(adapter.reply("late-task-end", ctx))).toBe("done")
    expect(of("text").map((event) => event.text)).toEqual(["已经在后台开始", "后台任务跑完了"])
  })

  test("a task Grok no longer lists as running does not hold the turn", async () => {
    const { adapter } = agent("grok-queue")
    expect(await within(adapter.reply("unknown-status", context().ctx))).toBe("done")
  })

  test("a wake Grok announced (will_wake) holds the turn past an idle queue report until it ran", async () => {
    const { adapter } = agent("grok-queue")
    const { ctx, of } = context()
    expect(await within(adapter.reply("announced-wake", ctx))).toBe("done")
    expect(of("text").map((event) => event.text)).toEqual(["已经在后台开始", "后台任务跑完了"])
  })

  // No recording has it: the frames are grok/recorded/wake-subagent.jsonl's, with the wake queued behind the running
  // prompt (an entry while `p-1` runs, still queued after it, then the dequeue's empty report before it runs).
  test("a wake Grok queued behind the running prompt keeps the turn open until it ran", async () => {
    const { adapter } = agent("grok-queue")
    const { ctx, of } = context()
    expect(await within(adapter.reply("queued-wake", ctx))).toBe("done")
    expect(of("text").at(-1)?.text).toBe("主任务也说完了子代理做完了")
  })

  // Same frames as queued-wake up to the dequeue's empty report; then neither the queue nor a turn_completed shows the
  // wake again. The owed wake is given up at the continuation deadline and the end recorded as inferred.
  test("a wake Grok took off its queue but never ran ends the held turn at the deadline, as inferred", async () => {
    const { adapter } = agent("grok-queue", { continuationDeadlineMs: 200 })
    const { ctx, events } = context()
    expect(await within(adapter.reply("dropped-wake", ctx))).toBe("done")
    expect(lifecycle(events).at(-1)).toMatchObject({ phase: "terminal", terminalStatus: "completed", inferred: { trigger: "long" } })
  })

  test("a queued wake Grok folds into the running prompt does not hold the turn past that prompt", async () => {
    const { adapter } = agent("grok-queue")
    const { ctx, of } = context()
    expect(await within(adapter.reply("folded-wake", ctx))).toBe("done")
    expect(of("text").at(-1)?.text).toBe("子代理也做完了")
  })

  test("the agent exiting while a Grok turn holds ends the turn with a closed transport", async () => {
    const { adapter } = agent("grok-queue")
    const { ctx, events } = context()
    let error: Error | undefined
    const run = adapter.reply("exit-held", ctx).catch((caught: Error) => {
      error = caught
      throw caught
    })
    expect(await within(run)).toBe("failed")
    expect(error?.message).toMatch(/exited \(code 1\)/)
    expect(lifecycle(events).at(-1)).toMatchObject({ transport: "closed" })
  })

  test("a prompt in flight when the agent exits ends the turn with a closed transport", async () => {
    const { adapter } = agent("grok")
    const { ctx, events } = context()
    await expect(adapter.reply("crash", ctx)).rejects.toThrow(/exited \(code 3\)/)
    const closed = lifecycle(events).find((event) => event.transport === "closed")
    expect(closed).toBeDefined()
    expect(closed?.detail).toMatch(/exited \(code 3\)/)
  })

  test("a Copilot continuation that ended on quiet is recorded as inferred, not as the agent's own end", async () => {
    const copilot = { ...SPEC, id: "copilot", label: "Copilot" }
    const { adapter } = agent("grok-subagent", { spec: copilot, continuationQuietMs: 30 })
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => {
      offers.push(offer)
      return true
    })
    const owner = { sessionId: "rudder-1", turnId: "t1", generation: 0, agentId: "copilot" }
    await adapter.reply("orphan", context({ executionIdentity: owner }).ctx)
    for (let i = 0; i < 100 && offers.length === 0; i++) await Bun.sleep(10)
    const next = context({ executionIdentity: { ...owner, turnId: "t2" }, nativeId: "sess-1", continuation: { key: offers[0]!.key, delivery: "buffered" } })
    await adapter.reply("wake", next.ctx)
    expect(lifecycle(next.events).at(-1)).toMatchObject({ phase: "terminal", terminalStatus: "completed", inferred: { trigger: "short", quietMs: 30 } })
  })

  // Plan 2026-11-18 step 4, frames from copilot/recorded/idle-background.jsonl: Copilot's own run after end_turn ends
  // with `session.idle`; its reply came 26 s after it started reading the command's output, far past the quiet window.
  test("a Copilot continuation ends on Copilot's session.idle, not on quiet", async () => {
    const copilot = { ...SPEC, id: "copilot", label: "Copilot" }
    const { adapter } = agent("copilot", { spec: copilot, continuationQuietMs: 100 })
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => {
      offers.push(offer)
      return true
    })
    const owner = { sessionId: "rudder-1", turnId: "t1", generation: 0, agentId: "copilot" }
    await adapter.reply("idle-wake", context({ executionIdentity: owner }).ctx)
    for (let i = 0; i < 100 && offers.length === 0; i++) await Bun.sleep(10)
    const next = context({ executionIdentity: { ...owner, turnId: "t2" }, nativeId: "sess-1", continuation: { key: offers[0]!.key, delivery: "buffered" } })
    expect(await within(adapter.reply("wake", next.ctx))).toBe("done")
    expect(next.of("text").map((event) => event.text)).toEqual(["Finished."])
    const end = lifecycle(next.events).at(-1)
    expect(end).toMatchObject({ phase: "terminal", terminalStatus: "completed" })
    expect(end?.inferred).toBeUndefined()
  })

  test("a Copilot continuation whose session.idle came before it started ends after the replay", async () => {
    const copilot = { ...SPEC, id: "copilot", label: "Copilot" }
    const { adapter } = agent("copilot", { spec: copilot, continuationQuietMs: 5000 })
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => {
      offers.push(offer)
      return true
    })
    const owner = { sessionId: "rudder-1", turnId: "t1", generation: 0, agentId: "copilot" }
    await adapter.reply("idle-wake", context({ executionIdentity: owner }).ctx)
    await Bun.sleep(600)
    const next = context({ executionIdentity: { ...owner, turnId: "t2" }, nativeId: "sess-1", continuation: { key: offers[0]!.key, delivery: "buffered" } })
    expect(await within(adapter.reply("wake", next.ctx), 1000)).toBe("done")
    expect(next.of("text").map((event) => event.text)).toEqual(["Finished."])
    expect(lifecycle(next.events).at(-1)?.inferred).toBeUndefined()
  })

  test("Copilot is asked for its idle and turn-start session events", async () => {
    const { adapter, received } = agent("copilot", { spec: { ...SPEC, id: "copilot", label: "Copilot" } })
    await adapter.reply("echo", context().ctx)
    const init = received().find((message) => message.method === "initialize")
    expect(init?.params.clientCapabilities._meta["github.com/copilot"].events).toEqual(
      expect.arrayContaining(["session.idle", "assistant.turn_start", "subagent.started"]),
    )
  })

  test("a continuation cut at its deadline is recorded as inferred too", async () => {
    const copilot = { ...SPEC, id: "copilot", label: "Copilot" }
    const { adapter } = agent("copilot", { spec: copilot, continuationQuietMs: 1000, continuationDeadlineMs: 200 })
    const offers: import("./types").ContinuationOffer[] = []
    adapter.setContinuationSink!((offer) => {
      offers.push(offer)
      return true
    })
    const owner = { sessionId: "rudder-1", turnId: "t1", generation: 0, agentId: "copilot" }
    await adapter.reply("endless-wake", context({ executionIdentity: owner }).ctx)
    for (let i = 0; i < 100 && offers.length === 0; i++) await Bun.sleep(10)
    const next = context({ executionIdentity: { ...owner, turnId: "t2" }, nativeId: "sess-1", continuation: { key: offers[0]!.key, delivery: "buffered" } })
    await adapter.reply("wake", next.ctx)
    expect(lifecycle(next.events).at(-1)).toMatchObject({ phase: "terminal", inferred: { trigger: "long" } })
  })

  test("a prompt's own answer is never recorded as inferred", async () => {
    const { adapter } = agent("grok")
    const { ctx, events } = context()
    await adapter.reply("hello", ctx)
    expect(lifecycle(events).at(-1)).toMatchObject({ phase: "terminal", terminalStatus: "completed" })
    expect(lifecycle(events).at(-1)?.inferred).toBeUndefined()
  })
})

describe("grok billing", () => {
  // A real `_x.ai/billing` answer (grok agent stdio, 2026-11-05).
  const BILLING = {
    config: {
      creditUsagePercent: 76.0,
      currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-10-31T17:05:36.858+00:00", end: "2026-11-07T17:05:36.858+00:00" },
      prepaidBalance: { val: 0 },
      isUnifiedBillingUser: true,
      billingPeriodStart: "2026-10-31T17:05:36.858+00:00",
      billingPeriodEnd: "2026-11-07T17:05:36.858+00:00",
    },
    subscription_tier: "SuperGrok Heavy",
  }

  test("the weekly credit share is one window with the period's end as its reset", () => {
    expect(grokQuota(BILLING, 5)).toEqual({
      plan: "SuperGrok Heavy",
      windows: [{ minutes: 10080, usedPercent: 76, resetsAt: Date.parse("2026-11-07T17:05:36.858+00:00") }],
      updatedAt: 5,
    })
  })

  test("no usage share, nothing to show; only quota-capable ACP dialects expose limits", () => {
    expect(grokQuota({ config: {}, subscription_tier: "SuperGrok" })).toBeUndefined()
    expect(createAcpAdapter({ spec: SPEC, command: ["rudder-no-such-agent"] }).limits).toBeDefined()
    expect(createAcpAdapter({ spec: { ...SPEC, id: "antigravity", label: "Antigravity" }, command: ["rudder-no-such-agent"] }).limits).toBeDefined()
    expect(createAcpAdapter({ spec: { ...SPEC, id: "copilot", label: "Copilot" }, command: ["rudder-no-such-agent"] }).limits).toBeDefined()
    expect(createAcpAdapter({ spec: { ...SPEC, id: "goose", label: "goose" }, command: ["rudder-no-such-agent"] }).limits).toBeUndefined()
  })
})

describe("native 5-agent quota parsers and transports", () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function writeCli(name: string, body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "rudder-quota-cli-"))
    dirs.push(dir)
    const file = join(dir, name)
    writeFileSync(file, `#!/usr/bin/env bun\n${body}`)
    chmodSync(file, 0o755)
    return file
  }

  function writeScenarioFile(data: Json): { scenarioPath: string; logPath: string } {
    const dir = mkdtempSync(join(tmpdir(), "rudder-grok-rpc-"))
    dirs.push(dir)
    const scenarioPath = join(dir, "scenario.json")
    writeFileSync(scenarioPath, JSON.stringify(data))
    return { scenarioPath, logPath: join(dir, "log.jsonl") }
  }

  test("grok 2.x _x.ai/account/usage parser handles planUsage and non-metered variants", () => {
    const reset = Date.parse("2026-12-20T00:00:00Z")
    expect(
      grokAccountUsage(
        { type: "planUsage", period: "monthly", usedPercent: 41.6, resetsAtMs: reset, plan: "SuperGrok" },
        10,
      ),
    ).toEqual({
      plan: "SuperGrok",
      windows: [{ kind: "monthly", minutes: 43200, usedPercent: 42, resetsAt: reset }],
      updatedAt: 10,
    })

    expect(
      grokAccountUsage({ type: "planUsage", period: "weekly", usedPercent: 120, resetsAtMs: 0 }, 20),
    ).toEqual({
      windows: [{ kind: "seven_day", minutes: 10080, usedPercent: 100 }],
      updatedAt: 20,
    })

    expect(grokAccountUsage({ type: "noBillingData" })).toBeUndefined()
    expect(grokAccountUsage({ type: "apiKey" })).toBeUndefined()
    expect(grokAccountUsage({ type: "managedByTeam" })).toBeUndefined()
    expect(grokAccountUsage({ type: "planUsage", partialFailure: true })).toBeUndefined()

    // Legacy 1.x monthly support
    expect(
      grokQuota(
        {
          config: {
            creditUsagePercent: 15,
            currentPeriod: { type: "USAGE_PERIOD_TYPE_MONTHLY", end: "2026-12-31T00:00:00Z" },
          },
        },
        30,
      ),
    ).toEqual({
      windows: [{ minutes: 43200, usedPercent: 15, resetsAt: Date.parse("2026-12-31T00:00:00Z") }],
      updatedAt: 30,
    })
  })

  test("grok prefers _x.ai/account/usage and falls back to _x.ai/billing only on -32601", async () => {
    const base = {
      initialize: { protocolVersion: 1, agentInfo: { name: "grok", version: "2.0.1" }, agentCapabilities: {} },
      newSession: {},
      turns: {},
    }

    const v2 = writeScenarioFile({
      ...base,
      rpc: {
        "_x.ai/account/usage": { result: { type: "planUsage", period: "weekly", usedPercent: 33, resetsAtMs: 1_800_000_000_000 } },
      },
    })
    const a2 = createAcpAdapter({
      spec: SPEC,
      command: [process.execPath, join(DIR, "fake-agent.ts"), v2.scenarioPath, v2.logPath],
    })
    running.push(a2)
    expect(await a2.limits!()).toMatchObject({ windows: [{ kind: "seven_day", minutes: 10080, usedPercent: 33 }] })
    const methods2 = readFileSync(v2.logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l).method)
    expect(methods2).toContain("_x.ai/account/usage")
    expect(methods2).not.toContain("_x.ai/billing")

    const v1 = writeScenarioFile({
      ...base,
      rpc: {
        "_x.ai/account/usage": { error: { code: -32601, message: "Method not found" } },
        "_x.ai/billing": {
          result: {
            config: {
              creditUsagePercent: 52,
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-12-10T00:00:00Z" },
            },
          },
        },
      },
    })
    const a1 = createAcpAdapter({
      spec: SPEC,
      command: [process.execPath, join(DIR, "fake-agent.ts"), v1.scenarioPath, v1.logPath],
    })
    running.push(a1)
    expect(await a1.limits!()).toMatchObject({ windows: [{ minutes: 10080, usedPercent: 52 }] })

    const unauth = writeScenarioFile({
      ...base,
      rpc: {
        "_x.ai/account/usage": { error: { code: -32000, message: "Authentication required" } },
        "_x.ai/billing": { result: { config: { creditUsagePercent: 99 } } },
      },
    })
    const a3 = createAcpAdapter({
      spec: SPEC,
      command: [process.execPath, join(DIR, "fake-agent.ts"), unauth.scenarioPath, unauth.logPath],
    })
    running.push(a3)
    await expect(a3.limits!()).rejects.toThrow(/Authentication required/i)
    await expect(a3.limits!()).rejects.toThrow(/Authentication required/i)
    const methods3 = readFileSync(unauth.logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l).method)
    expect(methods3.filter((m) => m === "_x.ai/account/usage")).toHaveLength(1)
    expect(methods3).not.toContain("_x.ai/billing")
  })

  test("antigravityQuota parses peer model groups, clamps fractions, and omits epoch-0 resets", async () => {
    const raw = {
      status: "SUCCESS",
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { window: "weekly", remaining_fraction: 0.99, reset_time: "2026-12-10T10:00:00Z" },
                { window: "5h", remaining_fraction: 1.0, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { window: "weekly", remaining_fraction: 0.25, reset_time: "2026-12-11T10:00:00Z" },
              ],
            },
          ],
        },
      },
    }
    expect(antigravityQuota(raw, 42)).toEqual({
      windows: [
        { limit: "Gemini Models", kind: "seven_day", minutes: 10080, usedPercent: 1, resetsAt: Date.parse("2026-12-10T10:00:00Z") },
        { limit: "Gemini Models", kind: "five_hour", minutes: 300, usedPercent: 0 },
        { limit: "Claude and GPT models", kind: "seven_day", minutes: 10080, usedPercent: 75, resetsAt: Date.parse("2026-12-11T10:00:00Z") },
      ],
      updatedAt: 42,
    })

    const cli = writeCli(
      "fake-agy",
      `if (process.argv.slice(2).join(" ") !== "usage --json") process.exit(2)
console.log("Warning: debug banner")
console.log(${JSON.stringify(JSON.stringify(raw))})`,
    )
    const adapter = createAcpAdapter({
      spec: { ...SPEC, id: "antigravity", label: "Antigravity" },
      command: [cli, "acp", "--stdio"],
    })
    running.push(adapter)
    expect(await adapter.limits!()).toMatchObject({
      windows: [
        { limit: "Gemini Models", kind: "seven_day", usedPercent: 1 },
        { limit: "Gemini Models", kind: "five_hour", usedPercent: 0 },
        { limit: "Claude and GPT models", kind: "seven_day", usedPercent: 75 },
      ],
    })
    expect(
      await createAcpAdapter({
        spec: { ...SPEC, id: "antigravity", label: "Antigravity" },
        command: ["rudder-no-such-agent"],
      }).limits!(),
    ).toBeUndefined()
  })

  test("copilotQuota handles Free no-quota premium bucket, Pro bucket preference, and LSP framing", async () => {
    const now = Date.parse("2026-12-03T15:20:00.000Z")
    const freeCapture = {
      quotaSnapshots: {
        chat: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 200,
          usedRequests: 0,
          remainingPercentage: 100,
          resetDate: "2026-12-03T15:20:00.000Z",
          hasQuota: true,
        },
        completions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 2000,
          usedRequests: 0,
          remainingPercentage: 100,
          hasQuota: true,
        },
        premium_interactions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 0,
          usedRequests: 0,
          remainingPercentage: 0,
          hasQuota: false,
        },
      },
    }
    expect(copilotQuota(freeCapture, now)).toEqual({
      windows: [{ kind: "monthly", minutes: 43200, usedPercent: 0 }],
      updatedAt: now,
    })

    const proFuture = "2027-01-01T00:00:00.000Z"
    const proCapture = {
      quotaSnapshots: {
        chat: { isUnlimitedEntitlement: true, entitlementRequests: 0, hasQuota: true },
        premium_interactions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 300,
          usedRequests: 90,
          remainingPercentage: 70,
          resetDate: proFuture,
          hasQuota: true,
        },
      },
    }
    expect(copilotQuota(proCapture, now)).toEqual({
      windows: [{ kind: "monthly", minutes: 43200, usedPercent: 30, resetsAt: Date.parse(proFuture) }],
      updatedAt: now,
    })

    const cli = writeCli(
      "fake-copilot",
      `function send(obj) {
  const s = JSON.stringify(obj)
  process.stdout.write("Content-Length: " + Buffer.byteLength(s, "utf8") + "\\r\\n\\r\\n" + s)
}
let buf = Buffer.alloc(0)
for await (const chunk of Bun.stdin.stream()) {
  buf = Buffer.concat([buf, chunk])
  const sep = buf.indexOf("\\r\\n\\r\\n")
  if (sep < 0) continue
  const len = Number(/content-length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("latin1"))[1])
  if (buf.length < sep + 4 + len) continue
  const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"))
  // Emit a notification first to verify the client ignores unrelated frames (even with multi-byte UTF-8).
  send({ jsonrpc: "2.0", method: "window/logMessage", params: { message: "准备就绪" } })
  if (msg.method === "account.getQuota") {
    send({ jsonrpc: "2.0", id: msg.id, result: ${JSON.stringify(proCapture)} })
  }
}`,
    )
    const adapter = createAcpAdapter({
      spec: { ...SPEC, id: "copilot", label: "Copilot" },
      command: [cli, "--acp", "--stdio", "--no-auto-update"],
    })
    running.push(adapter)
    expect(await adapter.limits!()).toMatchObject({
      windows: [{ kind: "monthly", minutes: 43200, usedPercent: 30, resetsAt: Date.parse(proFuture) }],
    })

    const errCli = writeCli(
      "fake-copilot-err",
      `function send(obj) {
  const s = JSON.stringify(obj)
  process.stdout.write("Content-Length: " + Buffer.byteLength(s, "utf8") + "\\r\\n\\r\\n" + s)
}
let buf = Buffer.alloc(0)
for await (const chunk of Bun.stdin.stream()) {
  buf = Buffer.concat([buf, chunk])
  const sep = buf.indexOf("\\r\\n\\r\\n")
  if (sep < 0) continue
  const len = Number(/content-length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("latin1"))[1])
  if (buf.length < sep + 4 + len) continue
  const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"))
  if (msg.method === "account.getQuota") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } })
    process.exit(0)
  }
}`,
    )
    const errCopilot = createAcpAdapter({
      spec: { ...SPEC, id: "copilot", label: "Copilot" },
      command: [errCli, "--acp", "--stdio"],
    })
    running.push(errCopilot)
    await expect(errCopilot.limits!()).rejects.toThrow(/Authentication required/i)

    const agyFailCli = writeCli(
      "fake-agy-fail",
      `console.error("Unauthorized: please sign in"); process.exit(1)`,
    )
    const errAgy = createAcpAdapter({
      spec: { ...SPEC, id: "antigravity", label: "Antigravity" },
      command: [agyFailCli, "acp", "--stdio"],
    })
    running.push(errAgy)
    await expect(errAgy.limits!()).rejects.toThrow(/Unauthorized/i)
  })
})

describe("ACP process supervision", () => {
  const AGY_SPEC: AgentSpec = { ...SPEC, id: "antigravity", label: "Antigravity" }

  function writeScenario(dir: string, name: string, version: string, extra: Json = {}) {
    const file = join(dir, `${name}.json`)
    writeFileSync(
      file,
      JSON.stringify({
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } },
        },
        newSession: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } },
        listPages: [[{ sessionId: "ext-1", cwd: dir, title: `from-${version}`, updatedAt: new Date().toISOString() }]],
        turns: {
          askOnce: [
            { request: { method: "session/request_permission", params: { toolCall: { toolCallId: "t-1", kind: "execute", title: "Run" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }] } } },
            { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok-${version}` } } },
            { result: { stopReason: "end_turn" } },
          ],
          hello: [
            { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok-${version}` } } },
            { result: { stopReason: "end_turn" } },
          ],
        },
        ...extra,
      }),
    )
    return file
  }

  function writeWrapper(bin: string, scenario: string, log: string) {
    writeFileSync(
      bin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(DIR, "fake-agent.ts"))} ${JSON.stringify(scenario)} ${JSON.stringify(log)} "$@"\n`,
      { mode: 0o755 },
    )
    chmodSync(bin, 0o755)
  }

  test("replaces an idle pooled process when binary or disk version upgrades (agy 1.5.20 -> 1.5.22)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-upgrade-"))
    try {
      const bin = join(dir, "agy")
      const log = join(dir, "agy.jsonl")
      const s1 = writeScenario(dir, "v1520", "1.5.20")
      const s2 = writeScenario(dir, "v1522", "1.5.22")
      writeWrapper(bin, s1, log)
      utimesSync(bin, 1_000, 1_000)

      let diskVer = "1.5.20"
      const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
      const adapter = createAcpAdapter({
        spec: AGY_SPEC,
        command: [bin, "acp", "--stdio"],
        diskVersion: () => diskVer,
        lifecycleLog,
        cancelGraceMs: 300,
      })
      running.push(adapter)

      const t1 = context({ cwd: dir })
      await adapter.reply("hello", t1.ctx)
      const pid1 = adapter.processes!()[0]!.pid
      expect(t1.of("text").map((e) => e.text)).toEqual(["ok-1.5.20"])

      // Case A: binary replaced on disk even with preserved mtime.
      writeWrapper(bin, s2, log)
      utimesSync(bin, 1_000, 1_000)
      diskVer = "1.5.22"

      const t2 = context({ cwd: dir, nativeId: nativeOf(t1.events) })
      await adapter.reply("hello", t2.ctx)
      const pid2 = adapter.processes!()[0]!.pid
      expect(pid2).not.toBe(pid1)
      expect(t2.of("text").map((e) => e.text)).toEqual(["ok-1.5.22"])

      // Case B: wrapper file untouched, only diskVersion bumps (external updater behind launcher).
      diskVer = "1.5.23"
      const listed = await adapter.listExternal!({ since: 0, limit: 10 })
      expect(listed).toHaveLength(1)
      const pid3 = adapter.processes!()[0]!.pid
      expect(pid3).not.toBe(pid2)
      expect(lifecycleLog.recent().filter((e) => e.reason === "cli_upgraded" && e.action === "closed").length).toBeGreaterThanOrEqual(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("drains a busy process on CLI upgrade without killing the active turn, and closes once idle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-drain-"))
    try {
      const bin = join(dir, "agy")
      const log = join(dir, "agy.jsonl")
      const s1 = writeScenario(dir, "v1520", "1.5.20")
      const s2 = writeScenario(dir, "v1522", "1.5.22")
      writeWrapper(bin, s1, log)

      let diskVer = "1.5.20"
      const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
      const adapter = createAcpAdapter({
        spec: AGY_SPEC,
        command: [bin, "acp", "--stdio"],
        diskVersion: () => diskVer,
        lifecycleLog,
        cancelGraceMs: 300,
      })
      running.push(adapter)

      let releasePermission!: (choice: string | null) => void
      let turnPromise!: Promise<void>
      const asked = new Promise<void>((resolve) => {
        const turnCtx = context({
          cwd: dir,
          askPermission: () => {
            resolve()
            return new Promise<string | null>((r) => {
              releasePermission = r
            })
          },
        })
        turnPromise = adapter.reply("askOnce", turnCtx.ctx)
      })
      await asked
      const pid1 = adapter.processes!()[0]!.pid

      // Upgrade while Turn 1 is still pending approval.
      writeWrapper(bin, s2, log)
      diskVer = "1.5.22"

      // listExternal must NOT wait on pid1 nor reuse pid1: it drains pid1 and starts pid2.
      const listed = await adapter.listExternal!({ since: 0, limit: 10 })
      expect(listed[0]?.title).toBe("from-1.5.22")
      const statsDuring = adapter.processStats!()
      const pid2 = statsDuring.find((p) => p.pid !== pid1)?.pid
      expect(pid2).toBeDefined()
      expect(statsDuring.find((p) => p.pid === pid1)).toMatchObject({ busy: true, draining: true })

      // Finish Turn 1; pid1 closes automatically once idle.
      releasePermission("allow_once")
      await turnPromise
      await testUntil(() => !adapter.processStats!().some((p) => p.pid === pid1))
      expect(adapter.processStats!().some((p) => p.pid === pid1)).toBe(false)
      expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "cli_upgraded" && e.action === "closed")).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("poisons a reused connection on control timeout and retries once on a fresh process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-timeout-"))
    try {
      const spawnsFile = join(dir, "spawns.txt")
      const script = join(dir, "hang-second-list.ts")
      writeFileSync(
        script,
        `import { appendFileSync, readFileSync } from "node:fs";
const count = (() => {
  appendFileSync(${JSON.stringify(spawnsFile)}, process.pid + "\\n");
  return readFileSync(${JSON.stringify(spawnsFile)}, "utf8").trim().split("\\n").length;
})();
let listCalls = 0;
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
      listCalls += 1;
      if (count === 1 && listCalls === 2) continue; // Hang on the reused connection!
      if (count >= 3) continue; // For bounded-retry verification when both hang.
      send({ id: msg.id, result: { sessions: [{ sessionId: "ext-" + count, cwd: ${JSON.stringify(dir)}, title: "ok", updatedAt: new Date().toISOString() }], nextCursor: null } });
    } else if (msg.method === "session/resume") {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
      )
      const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
      const adapter = createAcpAdapter({
        spec: AGY_SPEC,
        command: [process.execPath, script],
        requestTimeoutMs: 120,
        listTimeoutMs: 120,
        lifecycleLog,
      })
      running.push(adapter)

      // First call warms and uses spawn #1.
      const first = await adapter.listExternal!({ since: 0, limit: 10 })
      expect(first[0]?.nativeId).toBe("ext-1")
      const pid1 = adapter.processes!()[0]!.pid

      // Second call reuses spawn #1, hangs -> poisons pid1, retries once on spawn #2 and succeeds!
      const second = await adapter.listExternal!({ since: 0, limit: 10 })
      expect(second[0]?.nativeId).toBe("ext-2")
      const pid2 = adapter.processes!()[0]!.pid
      expect(pid2).not.toBe(pid1)
      expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "control_timeout")).toBe(true)

      // Bounded retry: when both reused pid2 (not hanging? wait: spawn #3 hangs, so after retiring pid2 we fail cleanly).
      // Force pid2 to hang on next spawn by checking spawns >= 3 only fails on cold start without infinite loop.
      await adapter.recycleProcess!(pid2, "idle_retired")
      await expect(adapter.listExternal!({ since: 0, limit: 10 })).rejects.toThrow(/did not answer session\/list/)
      expect(readFileSync(spawnsFile, "utf8").trim().split("\n")).toHaveLength(3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("retires an idle shared plain pool process after processIdleMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-idle-"))
    try {
      const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
      const { adapter, calls } = agent("grok", {
        idleCloseMs: 25,
        runtimePolicy: { processIdleMs: 60 },
        lifecycleLog,
      })
      await adapter.reply("hello", context({ cwd: dir }).ctx)
      const pid1 = adapter.processes!()[0]!.pid
      await testUntil(() => calls("session/close").length === 1 && adapter.processes!().length === 0)
      expect(adapter.processes!()).toEqual([])
      expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "idle_retired" && e.action === "closed")).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("proactively releases idle sessions when draining so another session hands off immediately", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-proactive-handoff-"))
    try {
      const bin = join(dir, "agy")
      const log = join(dir, "agy.jsonl")
      const scenario = writeScenario(dir, "v1523", "1.5.23")
      writeWrapper(bin, scenario, log)

      const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
      const adapter = createAcpAdapter({
        spec: AGY_SPEC,
        command: [bin, "acp", "--stdio"],
        lifecycleLog,
        idleCloseMs: 60_000,
        cancelGraceMs: 300,
      })
      running.push(adapter)

      const b1 = context({ sessionId: "b", cwd: dir })
      await adapter.reply("hello", b1.ctx)
      const nativeB = nativeOf(b1.events)!
      const pid1 = adapter.processes!()[0]!.pid

      let releaseA!: (choice: string | null) => void
      let aPromise!: Promise<void>
      await new Promise<void>((resolve) => {
        aPromise = adapter.reply(
          "askOnce",
          context({
            sessionId: "a",
            cwd: dir,
            askPermission: () => {
              resolve()
              return new Promise<string | null>((r) => {
                releaseA = r
              })
            },
          }).ctx,
        )
      })

      expect(await adapter.recycleProcess!(pid1, "high_memory_soft")).toBe("draining")

      const calls = (method: string) =>
        existsSync(log)
          ? readFileSync(log, "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as Json)
              .filter((m) => m.method === method)
          : []

      // Idle session B is closed proactively while A stays busy on pid1.
      await testUntil(() => calls("session/close").some((m) => m.params?.sessionId === nativeB))
      expect(adapter.processStats!().find((p) => p.pid === pid1)).toMatchObject({ busy: true, draining: true })

      // Sending to B starts immediately on a new process without waiting on A or the 60s handoff timeout.
      const b2 = context({ sessionId: "b", cwd: dir, nativeId: nativeB })
      await adapter.reply("hello", b2.ctx)
      expect(b2.of("text").map((e) => e.text)).toEqual(["ok-1.5.23"])
      const pid2 = adapter.processes!().find((p) => p.pid !== pid1)?.pid
      expect(pid2).toBeDefined()
      expect(calls("session/resume").some((m) => m.params?.sessionId === nativeB)).toBe(true)

      releaseA("allow_once")
      await aPromise
      await testUntil(() => !adapter.processStats!().some((p) => p.pid === pid1))
      expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "high_memory_soft" && e.action === "closed")).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("immediately closes a session that finishes on an already-draining connection before idleCloseMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-finish-draining-"))
    try {
      const bin = join(dir, "agy")
      const log = join(dir, "agy.jsonl")
      const scenario = writeScenario(dir, "v1523", "1.5.23")
      writeWrapper(bin, scenario, log)

      const adapter = createAcpAdapter({
        spec: AGY_SPEC,
        command: [bin, "acp", "--stdio"],
        idleCloseMs: 60_000,
        cancelGraceMs: 300,
      })
      running.push(adapter)

      let releaseA!: (choice: string | null) => void
      let releaseB!: (choice: string | null) => void
      let aPromise!: Promise<void>
      let bPromise!: Promise<void>
      await new Promise<void>((resolve) => {
        aPromise = adapter.reply(
          "askOnce",
          context({
            sessionId: "a",
            cwd: dir,
            askPermission: () => {
              resolve()
              return new Promise<string | null>((r) => {
                releaseA = r
              })
            },
          }).ctx,
        )
      })
      const bEvents: AgentEvent[] = []
      await new Promise<void>((resolve) => {
        const bCtx = context({
          sessionId: "b",
          cwd: dir,
          askPermission: () => {
            resolve()
            return new Promise<string | null>((r) => {
              releaseB = r
            })
          },
        })
        bCtx.ctx.emit = (ev) => {
          bEvents.push(ev)
        }
        bPromise = adapter.reply("askOnce", bCtx.ctx)
      })
      const nativeB = nativeOf(bEvents)!
      const pid1 = adapter.processes!()[0]!.pid

      expect(await adapter.recycleProcess!(pid1, "high_memory_soft")).toBe("draining")
      const calls = (method: string) =>
        readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Json)
          .filter((m) => m.method === method)
      expect(calls("session/close")).toEqual([])

      // B finishes while A still keeps pid1 busy -> B must close immediately, not wait 60s for idleCloseMs.
      releaseB("allow_once")
      await bPromise
      await testUntil(() => calls("session/close").some((m) => m.params?.sessionId === nativeB))
      expect(adapter.processStats!().find((p) => p.pid === pid1)).toMatchObject({ busy: true, draining: true })

      const b2 = context({ sessionId: "b", cwd: dir, nativeId: nativeB })
      await adapter.reply("hello", b2.ctx)
      expect(b2.of("text").map((e) => e.text)).toEqual(["ok-1.5.23"])

      releaseA("allow_once")
      await aPromise
      await testUntil(() => !adapter.processStats!().some((p) => p.pid === pid1))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("non-closeable draining sessions wait for old process exit, respect signal abort, and hand off on exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-no-close-"))
    try {
      const bin = join(dir, "agy")
      const log = join(dir, "agy.jsonl")
      const scenario = writeScenario(dir, "v1523", "1.5.23", {
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.23" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } },
        },
      })
      writeWrapper(bin, scenario, log)

      const adapter = createAcpAdapter({
        spec: AGY_SPEC,
        command: [bin, "acp", "--stdio"],
        cancelGraceMs: 300,
      })
      running.push(adapter)

      const b1 = context({ sessionId: "b", cwd: dir })
      await adapter.reply("hello", b1.ctx)
      const nativeB = nativeOf(b1.events)!
      const pid1 = adapter.processes!()[0]!.pid

      let releaseA!: (choice: string | null) => void
      let aPromise!: Promise<void>
      await new Promise<void>((resolve) => {
        aPromise = adapter.reply(
          "askOnce",
          context({
            sessionId: "a",
            cwd: dir,
            askPermission: () => {
              resolve()
              return new Promise<string | null>((r) => {
                releaseA = r
              })
            },
          }).ctx,
        )
      })
      expect(await adapter.recycleProcess!(pid1, "high_memory_soft")).toBe("draining")

      const calls = (method: string) =>
        readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Json)
          .filter((m) => m.method === method)
      const promptCountBefore = calls("session/prompt").length

      // Aborting while waiting on release cancels cleanly with zero session/prompt.
      const cancelled = context({ sessionId: "b", cwd: dir, nativeId: nativeB })
      const cancelledTurn = adapter.reply("hello", cancelled.ctx)
      await Bun.sleep(40)
      cancelled.controller.abort()
      await cancelledTurn
      expect(cancelled.of("text").map((e) => e.text)).toEqual(["Cancelled."])
      expect(calls("session/prompt")).toHaveLength(promptCountBefore)

      // Next send waits until A finishes and pid1 exits, then resumes same nativeB.
      const b2 = context({ sessionId: "b", cwd: dir, nativeId: nativeB })
      const b2Promise = adapter.reply("hello", b2.ctx)
      await Bun.sleep(40)
      expect(calls("session/resume")).toEqual([])

      releaseA("allow_once")
      await aPromise
      await b2Promise
      expect(b2.of("text").map((e) => e.text)).toEqual(["ok-1.5.23"])
      expect(calls("session/resume").map((m) => m.params?.sessionId)).toEqual([nativeB])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("falls back to waiting for process exit when session/close returns an RPC error and serializes slow close before resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-close-order-"))
    try {
      const eventsLog = join(dir, "events.jsonl")
      const script = join(dir, "custom-close.ts")
      writeFileSync(
        script,
        `import { appendFileSync } from "node:fs";
const mode = process.argv[2];
let seq = 0;
const dec = new TextDecoder();
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const logEvent = (ev) => appendFileSync(${JSON.stringify(eventsLog)}, JSON.stringify({ pid: process.pid, ...ev }) + "\\n");
const permWaiters = new Map();
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === undefined) {
      permWaiters.get(msg.id)?.();
      permWaiters.delete(msg.id);
      continue;
    }
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Custom", version: "1.0.0" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } } } });
    } else if (msg.method === "session/new") {
      seq += 1;
      send({ id: msg.id, result: { sessionId: "nat-" + seq, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
    } else if (msg.method === "session/resume") {
      logEvent({ op: "resume", sessionId: msg.params.sessionId });
      send({ id: msg.id, result: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
    } else if (msg.method === "session/close") {
      logEvent({ op: "close_start", sessionId: msg.params.sessionId });
      if (mode === "fail") {
        logEvent({ op: "close_error", sessionId: msg.params.sessionId });
        send({ id: msg.id, error: { code: -32603, message: "close refused" } });
      } else {
        setTimeout(() => {
          logEvent({ op: "close_done", sessionId: msg.params.sessionId });
          send({ id: msg.id, result: {} });
        }, 120);
      }
    } else if (msg.method === "session/prompt") {
      const sid = msg.params.sessionId;
      const text = msg.params.prompt[0]?.text ?? "";
      logEvent({ op: "prompt", sessionId: sid, text });
      if (text === "hold") {
        const rid = 9000 + seq;
        permWaiters.set(rid, () => {
          send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "held-done" } } } });
          send({ id: msg.id, result: { stopReason: "end_turn" } });
        });
        send({ id: rid, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "t1", kind: "execute", title: "Hold" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }] } });
      } else {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      }
    }
  }
}
`,
      )

      const makeAdapter = (mode: "fail" | "slow") => {
        const adapter = createAcpCoreAdapter({
          spec: { ...AGY_SPEC, id: `custom-${mode}`, label: `Custom ${mode}` },
          command: [process.execPath, script, mode],
          cancelGraceMs: 300,
        })
        running.push(adapter)
        return adapter
      }

      // 1. Failed session/close falls back to waiting for pid1 exit.
      const failAdapter = makeAdapter("fail")
      const fb1 = context({ sessionId: "b", cwd: dir })
      await failAdapter.reply("hi", fb1.ctx)
      const fNativeB = nativeOf(fb1.events)!
      const fPid1 = failAdapter.processes!()[0]!.pid

      let releaseFailA!: (c: string | null) => void
      let failAPromise!: Promise<void>
      await new Promise<void>((resolve) => {
        failAPromise = failAdapter.reply(
          "hold",
          context({
            sessionId: "a",
            cwd: dir,
            askPermission: () => {
              resolve()
              return new Promise((r) => {
                releaseFailA = r
              })
            },
          }).ctx,
        )
      })
      expect(await failAdapter.recycleProcess!(fPid1, "high_memory_soft")).toBe("draining")
      const fb2 = context({ sessionId: "b", cwd: dir, nativeId: fNativeB })
      const fb2Promise = failAdapter.reply("hi", fb2.ctx)
      await Bun.sleep(60)
      const beforeExit = readFileSync(eventsLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Json)
      expect(beforeExit.some((e) => e.op === "close_error" && e.pid === fPid1)).toBe(true)
      expect(beforeExit.some((e) => e.op === "resume" && e.pid !== fPid1)).toBe(false)

      releaseFailA("allow_once")
      await failAPromise
      await fb2Promise
      expect(fb2.of("text").map((e) => e.text)).toEqual(["ok"])

      // 2. Slow session/close must finish on pid1 strictly before session/resume on pid2.
      writeFileSync(eventsLog, "")
      const slowAdapter = makeAdapter("slow")
      const sb1 = context({ sessionId: "b", cwd: dir })
      await slowAdapter.reply("hi", sb1.ctx)
      const sNativeB = nativeOf(sb1.events)!
      const sPid1 = slowAdapter.processes!()[0]!.pid

      let releaseSlowA!: (c: string | null) => void
      let slowAPromise!: Promise<void>
      await new Promise<void>((resolve) => {
        slowAPromise = slowAdapter.reply(
          "hold",
          context({
            sessionId: "a",
            cwd: dir,
            askPermission: () => {
              resolve()
              return new Promise((r) => {
                releaseSlowA = r
              })
            },
          }).ctx,
        )
      })
      expect(await slowAdapter.recycleProcess!(sPid1, "high_memory_soft")).toBe("draining")
      const sb2 = context({ sessionId: "b", cwd: dir, nativeId: sNativeB })
      await slowAdapter.reply("hi", sb2.ctx)
      expect(sb2.of("text").map((e) => e.text)).toEqual(["ok"])

      const slowEvents = readFileSync(eventsLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Json)
      const closeDoneIdx = slowEvents.findIndex((e) => e.op === "close_done" && e.pid === sPid1 && e.sessionId === sNativeB)
      const resumeIdx = slowEvents.findIndex((e) => e.op === "resume" && e.pid !== sPid1 && e.sessionId === sNativeB)
      expect(closeDoneIdx).toBeGreaterThanOrEqual(0)
      expect(resumeIdx).toBeGreaterThan(closeDoneIdx)

      releaseSlowA("allow_once")
      await slowAPromise
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("protects in-flight applySettings from premature closure, guards warm(), and preserves readExternal/setMode on draining connections", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-setup-warm-"))
    try {
      const setModeGate = join(dir, "release-set-mode")
      const eventsLog = join(dir, "events.jsonl")
      const script = join(dir, "setup-agent.ts")
      writeFileSync(
        script,
        `import { appendFileSync, existsSync } from "node:fs";
const withClose = process.argv[2] === "with-close";
let seq = 0;
const dec = new TextDecoder();
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const logEvent = (ev) => appendFileSync(${JSON.stringify(eventsLog)}, JSON.stringify({ pid: process.pid, ...ev }) + "\\n");
const permWaiters = new Map();
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === undefined) {
      permWaiters.get(msg.id)?.();
      permWaiters.delete(msg.id);
      continue;
    }
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.24" }, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, ...(withClose ? { close: {} } : {}) } } } });
    } else if (msg.method === "session/new") {
      seq += 1;
      send({ id: msg.id, result: { sessionId: "nat-" + seq, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] } } });
    } else if (msg.method === "session/resume" || msg.method === "session/load") {
      logEvent({ op: msg.method, sessionId: msg.params.sessionId });
      send({ id: msg.id, result: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] } } });
    } else if (msg.method === "session/close") {
      logEvent({ op: "close", sessionId: msg.params.sessionId });
      send({ id: msg.id, result: {} });
    } else if (msg.method === "session/set_mode") {
      logEvent({ op: "set_mode", sessionId: msg.params.sessionId, modeId: msg.params.modeId });
      if (msg.params.modeId === "plan" && !existsSync(${JSON.stringify(setModeGate)})) {
        const timer = setInterval(() => {
          if (existsSync(${JSON.stringify(setModeGate)})) {
            clearInterval(timer);
            send({ id: msg.id, result: {} });
          }
        }, 10);
      } else {
        send({ id: msg.id, result: {} });
      }
    } else if (msg.method === "session/prompt") {
      const sid = msg.params.sessionId;
      const text = msg.params.prompt[0]?.text ?? "";
      if (text === "hold") {
        const rid = 8000 + seq;
        permWaiters.set(rid, () => {
          send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
          send({ id: msg.id, result: { stopReason: "end_turn" } });
        });
        send({ id: rid, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "t1", kind: "execute", title: "Hold" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }] } });
      } else {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      }
    }
  }
}
`,
      )

      // 1. Setup retirement protection during session/set_mode.
      const setupAdapter = createAcpAdapter({ spec: AGY_SPEC, command: [process.execPath, script, "with-close"], cancelGraceMs: 300 })
      running.push(setupAdapter)
      const setupTurnCtx = context({ sessionId: "setup", cwd: dir, permissionMode: "plan" })
      const setupPromise = setupAdapter.reply("hi", setupTurnCtx.ctx)
      const logged = () =>
        existsSync(eventsLog)
          ? readFileSync(eventsLog, "utf8")
              .split("\n")
              .filter((line) => line.trim() !== "")
              .map((l) => JSON.parse(l) as Json)
          : []
      await testUntil(() => logged().some((e) => e.op === "set_mode" && e.modeId === "plan"))
      const setupPid = setupAdapter.processes!()[0]!.pid
      expect(await setupAdapter.recycleProcess!(setupPid, "high_memory_soft")).toBe("draining")
      expect(setupAdapter.processStats!().find((p) => p.pid === setupPid)).toMatchObject({ busy: true, draining: true })

      writeFileSync(setModeGate, "go")
      await setupPromise
      expect(setupTurnCtx.of("text").map((e) => e.text)).toEqual(["ok"])
      await testUntil(() => !setupAdapter.processStats!().some((p) => p.pid === setupPid))

      // 2. warm() respects draining ownership (never dual-resumes non-closeable; closes idle before warming closeable)
      //    plus readExternal (in_use) and setMode on a draining connection.
      writeFileSync(eventsLog, "")
      const noCloseAdapter = createAcpAdapter({ spec: AGY_SPEC, command: [process.execPath, script, "no-close"], cancelGraceMs: 300 })
      running.push(noCloseAdapter)
      const nb1 = context({ sessionId: "b", cwd: dir })
      await noCloseAdapter.reply("hi", nb1.ctx)
      const nbNative = nativeOf(nb1.events)!

      let releaseNoCloseA!: (c: string | null) => void
      let noCloseAPromise!: Promise<void>
      await new Promise<void>((resolve) => {
        noCloseAPromise = noCloseAdapter.reply(
          "hold",
          context({
            sessionId: "a",
            cwd: dir,
            askPermission: () => {
              resolve()
              return new Promise((r) => {
                releaseNoCloseA = r
              })
            },
          }).ctx,
        )
      })
      const naNative = noCloseAdapter.processes!()[0]!.sessionIds.includes("a")
        ? nativeOf(nb1.events) // unused; query below via list/events
        : undefined
      void naNative
      const ncPid1 = noCloseAdapter.processes!()[0]!.pid
      try {
        expect(await noCloseAdapter.recycleProcess!(ncPid1, "high_memory_soft")).toBe("draining")

        // Non-closeable draining owner: warm() must NOT resume nbNative on a second process.
        noCloseAdapter.warm!({ sessionId: "b", cwd: dir, permissionMode: "ask", nativeId: nbNative })
        await Bun.sleep(60)
        expect(logged().some((e) => e.op === "session/resume" && e.sessionId === nbNative && e.pid !== ncPid1)).toBe(false)

        // readExternal sees open session on draining connection as in_use, and setMode works on draining turn.
        await expect(noCloseAdapter.readExternal!(nbNative, dir)).rejects.toMatchObject({ code: "in_use" })
        expect(await noCloseAdapter.setMode!("a", "plan")).toBe(true)
        expect(logged().some((e) => e.op === "set_mode" && e.pid === ncPid1 && e.modeId === "plan")).toBe(true)
      } finally {
        releaseNoCloseA("allow_once")
        await noCloseAPromise
      }
      await testUntil(() => !noCloseAdapter.processStats!().some((p) => p.pid === ncPid1))

      // Closeable draining owner: warm() closes idle session on pid1 before resuming on pid2.
      writeFileSync(eventsLog, "")
      const closeAdapter = createAcpAdapter({
        spec: AGY_SPEC,
        command: [process.execPath, script, "with-close"],
        idleCloseMs: 60_000,
        cancelGraceMs: 300,
      })
      running.push(closeAdapter)
      const cb1 = context({ sessionId: "b", cwd: dir })
      await closeAdapter.reply("hi", cb1.ctx)
      const cbNative = nativeOf(cb1.events)!

      let releaseCloseA!: (c: string | null) => void
      let closeAPromise!: Promise<void>
      await new Promise<void>((resolve) => {
        closeAPromise = closeAdapter.reply(
          "hold",
          context({
            sessionId: "a",
            cwd: dir,
            askPermission: () => {
              resolve()
              return new Promise((r) => {
                releaseCloseA = r
              })
            },
          }).ctx,
        )
      })
      try {
        const cPid1 = closeAdapter.processes!()[0]!.pid
        expect(await closeAdapter.recycleProcess!(cPid1, "high_memory_soft")).toBe("draining")
        closeAdapter.warm!({ sessionId: "b", cwd: dir, permissionMode: "ask", nativeId: cbNative })
        await testUntil(() => logged().some((e) => e.op === "session/resume" && e.sessionId === cbNative && e.pid !== cPid1))
        const evs = logged()
        const cCloseIdx = evs.findIndex((e) => e.op === "close" && e.sessionId === cbNative && e.pid === cPid1)
        const cResumeIdx = evs.findIndex((e) => e.op === "session/resume" && e.sessionId === cbNative && e.pid !== cPid1)
        expect(cCloseIdx).toBeGreaterThanOrEqual(0)
        expect(cResumeIdx).toBeGreaterThan(cCloseIdx)
      } finally {
        releaseCloseA("allow_once")
        await closeAPromise
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("reuses pooled ACP process when agentInfo.version differs from diskVersion until diskVersion changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-launch-disk-ver-"))
    try {
      const bin = join(dir, "dsh")
      const log = join(dir, "dsh.jsonl")
      const scenario = writeScenario(dir, "dsh", "0.0.1")
      writeWrapper(bin, scenario, log)
      utimesSync(bin, 1_000, 1_000)

      let diskVer = "0.2.2"
      const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
      const adapter = createAcpAdapter({
        spec: AGY_SPEC,
        command: [bin, "acp"],
        diskVersion: () => diskVer,
        lifecycleLog,
        cancelGraceMs: 300,
      })
      running.push(adapter)

      const t1 = context({ cwd: dir })
      await adapter.reply("hello", t1.ctx)
      const pid1 = adapter.processes!()[0]!.pid
      expect(t1.of("text").map((e) => e.text)).toEqual(["ok-0.0.1"])

      const t2 = context({ cwd: dir, nativeId: nativeOf(t1.events) })
      await adapter.reply("hello", t2.ctx)
      const pid2 = adapter.processes!()[0]!.pid
      expect(pid2).toBe(pid1)
      expect(t2.of("text").map((e) => e.text)).toEqual(["ok-0.0.1"])
      expect(lifecycleLog.recent().filter((e) => e.reason === "cli_upgraded")).toEqual([])

      diskVer = "0.2.3"
      const t3 = context({ cwd: dir, nativeId: nativeOf(t2.events) })
      await adapter.reply("hello", t3.ctx)
      const pid3 = adapter.processes!()[0]!.pid
      expect(pid3).not.toBe(pid1)
      expect(lifecycleLog.recent().filter((e) => e.reason === "cli_upgraded" && e.action === "closed").length).toBeGreaterThanOrEqual(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  describe("one process per session", () => {
    function isolated(options: Partial<AcpAdapterOptions> = {}, scenario: Json = {}) {
      const dir = mkdtempSync(join(LOGS, "session-process-"))
      const bin = join(dir, "agy")
      const log = join(dir, "agy.jsonl")
      writeWrapper(bin, writeScenario(dir, "agy", "1.5.24", { uniqueSessions: true, ...scenario }), log)
      const adapter = createAcpAdapter({ spec: AGY_SPEC, command: [bin, "acp"], cancelGraceMs: 300, sessionProcess: true, ...options })
      running.push(adapter)
      const pidOf = (sessionId: string) => adapter.processes!().find((entry) => entry.sessionIds.includes(sessionId))?.pid
      const count = (method: string) =>
        readFileSync(log, "utf8").trim().split("\n").filter((line) => (JSON.parse(line) as Json).method === method).length
      const say = async (sessionId: string, nativeId?: string) => {
        const turn = context({ sessionId, cwd: dir, ...(nativeId ? { nativeId } : {}) })
        await adapter.reply("hello", turn.ctx)
        return { texts: turn.of("text").map((event) => event.text), nativeId: nativeOf(turn.events)! }
      }
      /** A turn that waits on an approval until `release`. */
      const hold = async (sessionId: string) => {
        const asked = Promise.withResolvers<void>()
        const answer = Promise.withResolvers<string>()
        const turn = context({
          sessionId,
          cwd: dir,
          askPermission: () => {
            asked.resolve()
            return answer.promise
          },
        })
        const done = adapter.reply("askOnce", turn.ctx)
        await asked.promise
        return {
          turn,
          done,
          release: async () => {
            answer.resolve("allow_once")
            await done
          },
        }
      }
      return { adapter, dir, pidOf, count, say, hold }
    }

    test("a long turn's retiring process leaves other sessions alone", async () => {
      const { adapter, pidOf, say, hold } = isolated()
      const earlier = await say("next")
      const ownPid = pidOf("next")!
      const long = await hold("long")
      try {
        const longPid = pidOf("long")!
        expect(await adapter.recycleProcess!(longPid, "high_memory_soft")).toBe("draining")
        const next = await say("next", earlier.nativeId)
        expect(next).toEqual({ texts: ["ok-1.5.24"], nativeId: earlier.nativeId })
        expect(longPid).not.toBe(ownPid)
        expect(pidOf("next")).toBe(ownPid)
        expect(pidOf("long")).toBe(longPid)
      } finally {
        await long.release()
      }
    })

    test("a message after a stop reopens the same native session", async () => {
      const { count, say, hold } = isolated()
      const held = await hold("a")
      const nativeId = nativeOf(held.turn.events)!
      held.turn.controller.abort()
      await held.release()
      expect(await say("a", nativeId)).toEqual({ texts: ["ok-1.5.24"], nativeId })
      expect(count("session/new")).toBe(1)
    })

    test("a session whose process died reopens the same native session", async () => {
      const { pidOf, count, say } = isolated()
      const first = await say("a")
      const pid = pidOf("a")!
      process.kill(pid, "SIGKILL")
      await testUntil(() => pidOf("a") === undefined)
      expect((await say("a", first.nativeId)).nativeId).toBe(first.nativeId)
      expect(pidOf("a")).not.toBe(pid)
      expect(count("session/new")).toBe(1)
    })

    test("every session's signed-out process is replaced after a login, not only the first one used", async () => {
      const { adapter, dir, say } = isolated({ authRetryMs: 0, expectAgent: /antigravity/i })
      const signedIn = readFileSync(join(dir, "agy.json"), "utf8")
      writeFileSync(join(dir, "agy.json"), JSON.stringify({ ...JSON.parse(signedIn), newError: { code: -32000, message: "Authentication required" } }))
      for (const id of ["a", "b"]) await expect(say(id)).rejects.toThrow("Authentication required")
      writeFileSync(join(dir, "agy.json"), signedIn)
      expect(await adapter.detect!()).toEqual({ available: true })
      for (const id of ["a", "b"]) expect((await say(id)).texts).toEqual(["ok-1.5.24"])
    })

    test("only the three most recent idle session processes stay", async () => {
      const { adapter, say } = isolated({ turnSettleMs: 0 })
      for (const id of ["a", "b", "c", "d", "e"]) await say(id)
      await testUntil(() => adapter.processes!().length === 3, 3_000)
      expect(adapter.processes!().flatMap((entry) => entry.sessionIds).sort()).toEqual(["c", "d", "e"])
    })

    test("a process that just finished a turn stays through its settle time", async () => {
      const { adapter, say } = isolated({ turnSettleMs: 1_200 })
      for (const id of ["a", "b", "c", "d", "e"]) await say(id)
      expect(adapter.processes!()).toHaveLength(5)
      await testUntil(() => adapter.processes!().length === 3, 3_000)
      expect(adapter.processes!().flatMap((entry) => entry.sessionIds).sort()).toEqual(["c", "d", "e"])
    })

    test("a process waiting on an approval is never closed for being idle", async () => {
      const { pidOf, say, hold } = isolated({ turnSettleMs: 0 })
      const held = await hold("busy")
      try {
        const pid = pidOf("busy")
        for (const id of ["a", "b", "c", "d"]) await say(id)
        await testUntil(() => pidOf("a") === undefined)
        expect(pidOf("a")).toBeUndefined()
        expect(pidOf("busy")).toBe(pid)
      } finally {
        await held.release()
      }
    })

    test("a process with a background task still open is never closed for being idle", async () => {
      const { adapter, dir, pidOf, say } = isolated({ spec: { ...AGY_SPEC, id: "qwen", label: "Qwen" }, turnSettleMs: 0 })
      const scenario = JSON.parse(readFileSync(join(dir, "agy.json"), "utf8"))
      scenario.turns.background = [
        { update: { sessionUpdate: "tool_call", toolCallId: "t-1", kind: "other", title: "Agent", status: "in_progress" } },
        { update: { sessionUpdate: "tool_call_update", toolCallId: "t-1", status: "completed",
          rawOutput: { type: "task_execution", status: "background", taskDescription: "Build" },
          content: [{ type: "content", content: { type: "text", text: "task_id: task-1" } }] } },
        { result: { stopReason: "end_turn" } },
      ]
      writeFileSync(join(dir, "agy.json"), JSON.stringify(scenario))
      const turn = context({ sessionId: "bg", cwd: dir })
      const done = adapter.reply("background", turn.ctx)
      await testUntil(() => turn.of("background").length > 0)
      expect(turn.of("background").at(-1)?.open).toBe(1)
      expect(adapter.yieldHeldTurn!("bg")).toBe(true)
      await done
      const pid = pidOf("bg")
      expect(pid).toBeDefined()
      expect(await adapter.detect!()).toEqual({ available: true })
      for (const id of ["a", "b", "c", "d"]) await say(id)
      await testUntil(() => pidOf("a") === undefined)
      expect(pidOf("a")).toBeUndefined()
      expect(pidOf("bg")).toBe(pid!)
    })

    test.each(["recycled", "over the idle limit", "idle too long"])("a message while its %s process is still exiting continues the same native session", async (trigger) => {
      const { adapter, pidOf, count, say } = isolated(
        { turnSettleMs: 0, ...(trigger === "idle too long" ? { idleCloseMs: 30 } : {}) },
        { exitDelayMs: 300 },
      )
      const first = await say("a")
      const pid = pidOf("a")!
      if (trigger === "recycled") void adapter.recycleProcess!(pid, "cli_upgraded")
      else if (trigger === "over the idle limit") for (const id of ["b", "c", "d"]) await say(id)
      else await Bun.sleep(60)
      const opened = count("session/new")
      expect(await say("a", first.nativeId)).toEqual({ texts: ["ok-1.5.24"], nativeId: first.nativeId })
      expect(count("session/new")).toBe(opened)
      expect(pidOf("a")).not.toBe(pid)
    })

    test("a session the agent fails to resume is loaded instead, and never silently replaced", async () => {
      const readFailure = { code: -32603, message: "Failed to read session; retry, or load it with session/load" }
      const loads = isolated({}, { resumeError: readFailure })
      expect((await loads.say("a", "saved-1")).nativeId).toBe("saved-1")
      expect(loads.count("session/new")).toBe(0)
      const fails = isolated({}, { resumeError: readFailure, loadError: readFailure })
      await expect(fails.say("a", "saved-1")).rejects.toThrow("Failed to read session")
      expect(fails.count("session/new")).toBe(0)
      const gone = isolated({}, { resumeError: readFailure, loadError: { code: -32002, message: "Session not found: saved-1" } })
      expect((await gone.say("a", "saved-1")).texts).toEqual(["ok-1.5.24"])
      expect(gone.count("session/new")).toBe(1)
    })

    test("a process that opened no session closes", async () => {
      const signedOut = isolated({}, { newError: { code: -32000, message: "Authentication required" } })
      for (const id of ["a", "b", "c", "d", "e"]) await expect(signedOut.say(id)).rejects.toThrow("Authentication required")
      await testUntil(() => signedOut.adapter.processes!().length === 0)
      expect(signedOut.adapter.processes!()).toHaveLength(0)
      const warmed = isolated()
      for (const id of ["a", "b", "c", "d", "e"]) warmed.adapter.warm!(context({ sessionId: id, cwd: warmed.dir }).ctx)
      for (const id of ["f", "g", "h", "i", "j"]) warmed.adapter.warm!(context({ sessionId: id, nativeId: `missing-${id}`, cwd: warmed.dir }).ctx)
      await Bun.sleep(700)
      await testUntil(() => warmed.adapter.processes!().length === 0)
      expect(warmed.adapter.processes!()).toHaveLength(0)
    })

    test("opening chats under memory emergency starts no process", async () => {
      const { adapter, dir, pidOf, say } = isolated()
      await say("a")
      adapter.observeProcessMemory!(pidOf("a")!, false, "emergency")
      for (const id of ["b", "c"]) adapter.warm!(context({ sessionId: id, nativeId: `saved-${id}`, cwd: dir }).ctx)
      await Bun.sleep(400)
      expect(adapter.processes!()).toHaveLength(1)
    })

    test("a session moved to another folder and back has one process and no stale context", async () => {
      const { adapter, dir, count, say } = isolated()
      const other = realpathSync(mkdtempSync(join(LOGS, "session-process-other-")))
      adapter.warm!(context({ sessionId: "a", nativeId: "saved-1", cwd: dir }).ctx)
      await testUntil(() => adapter.processStats!().some((stat) => stat.activeSessions === 1 && !stat.busy))
      const moved = context({ sessionId: "a", nativeId: "saved-1", cwd: other })
      await adapter.reply("hello", moved.ctx)
      expect(adapter.processes!()).toHaveLength(1)
      await say("a", "saved-1")
      expect(adapter.processes!()).toHaveLength(1)
      expect(count("session/resume")).toBe(3)
    })

    test("under memory emergency idle processes close first and the message still runs", async () => {
      const { adapter, pidOf, say } = isolated({ turnSettleMs: 0 })
      await say("idle")
      adapter.observeProcessMemory!(pidOf("idle")!, false, "emergency")
      expect((await say("next")).texts).toEqual(["ok-1.5.24"])
      expect(pidOf("idle")).toBeUndefined()
      expect(adapter.processes!()).toHaveLength(1)
    })

    test("warming many chats keeps at most three processes", async () => {
      const { adapter, dir } = isolated()
      for (const id of ["a", "b", "c", "d", "e", "f"]) adapter.warm!(context({ sessionId: id, nativeId: `saved-${id}`, cwd: dir }).ctx)
      await testUntil(() => adapter.processes!().length > 3)
      await testUntil(() => adapter.processes!().length === 3, 3_000)
      expect(adapter.processes!()).toHaveLength(3)
    })

    test("a shared process with a background task still open survives a detection", async () => {
      const { adapter, dir } = isolated(
        { spec: { ...AGY_SPEC, id: "qwen", label: "Qwen" }, sessionProcess: false, expectAgent: /antigravity/i, runtimePolicy: { processIdleMs: 50 } },
        { turns: { background: [
          { update: { sessionUpdate: "tool_call", toolCallId: "t-1", kind: "other", title: "Agent", status: "in_progress" } },
          { update: { sessionUpdate: "tool_call_update", toolCallId: "t-1", status: "completed",
            rawOutput: { type: "task_execution", status: "background", taskDescription: "Build" },
            content: [{ type: "content", content: { type: "text", text: "task_id: task-1" } }] } },
          { result: { stopReason: "end_turn" } },
        ] } },
      )
      const turn = context({ sessionId: "bg", cwd: dir })
      const done = adapter.reply("background", turn.ctx)
      await testUntil(() => turn.of("background").length > 0)
      expect(adapter.yieldHeldTurn!("bg")).toBe(true)
      await done
      const pids = adapter.processes!().map((entry) => entry.pid)
      expect(await adapter.detect!()).toEqual({ available: true })
      await Bun.sleep(200)
      expect(adapter.processes!().map((entry) => entry.pid)).toEqual(pids)
    })

    test("the control process closes after its idle time", async () => {
      const { adapter } = isolated({ expectAgent: /antigravity/i, controlIdleMs: 20 })
      expect(await adapter.detect!()).toEqual({ available: true })
      expect(adapter.processes!()).toHaveLength(1)
      await testUntil(() => adapter.processes!().length === 0)
      expect(adapter.processes!()).toHaveLength(0)
    })

    test("a message during its process's shutdown waits for the exit", async () => {
      const { adapter, pidOf, count, say } = isolated()
      const first = await say("a")
      const old = pidOf("a")!
      void adapter.recycleProcess!(old, "cli_upgraded")
      expect((await say("a", first.nativeId)).nativeId).toBe(first.nativeId)
      expect(adapter.processes!().map((entry) => entry.pid)).toEqual([pidOf("a")!])
      expect(pidOf("a")).not.toBe(old)
      expect(count("session/new")).toBe(1)
    })
  })

  test("keeps serving sessions from a retiring process when two long turns hold every replacement slot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-slots-full-"))
    const releases: ((choice: string | null) => void)[] = []
    const turns: Promise<void>[] = []
    try {
      const bin = join(dir, "agy")
      const scenario = writeScenario(dir, "agy", "1.5.24")
      writeWrapper(bin, scenario, join(dir, "agy.jsonl"))
      const adapter = createAcpAdapter({ spec: AGY_SPEC, command: [bin, "acp"], idleCloseMs: 60_000, cancelGraceMs: 300 })
      running.push(adapter)

      await adapter.reply("hello", context({ sessionId: "earlier", cwd: dir, nativeId: "saved-1" }).ctx)
      const pids: number[] = []
      for (const sessionId of ["long-1", "long-2"]) {
        await new Promise<void>((asked) => {
          turns.push(
            adapter.reply(
              "askOnce",
              context({
                sessionId,
                cwd: dir,
                askPermission: () =>
                  new Promise((resolve) => {
                    releases.push(resolve)
                    asked()
                  }),
              }).ctx,
            ),
          )
        })
        const pid = adapter.processes!().map((entry) => entry.pid).find((entry) => !pids.includes(entry))!
        pids.push(pid)
        expect(await adapter.recycleProcess!(pid, "high_memory_soft")).toBe("draining")
      }

      const next = context({ sessionId: "earlier", cwd: dir, nativeId: "saved-1" })
      await adapter.reply("hello", next.ctx)
      expect(next.of("text").map((event) => event.text)).toEqual(["ok-1.5.24"])
      expect(adapter.processes!().map((entry) => entry.pid).sort()).toEqual([...pids].sort())
    } finally {
      for (const release of releases) release("allow_once")
      await Promise.allSettled(turns)
      rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)

  test("allows ACP hard-breach replacement under normal host pressure and keeps the retiring process under unknown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-host-pressure-"))
    try {
      const bin = join(dir, "agy")
      const log = join(dir, "agy.jsonl")
      const scenario = writeScenario(dir, "agy", "1.5.24")
      writeWrapper(bin, scenario, log)

      const adapter = createAcpAdapter({
        spec: AGY_SPEC,
        command: [bin, "acp"],
        idleCloseMs: 60_000,
        cancelGraceMs: 300,
      })
      running.push(adapter)

      const b1 = context({ sessionId: "b", cwd: dir })
      await adapter.reply("hello", b1.ctx)
      const pid1 = adapter.processes!()[0]!.pid

      let release1!: (choice: string | null) => void
      let ask1Promise!: Promise<void>
      await new Promise<void>((resolve) => {
        ask1Promise = adapter.reply(
          "askOnce",
          context({
            sessionId: "a",
            cwd: dir,
            askPermission: () => {
              resolve()
              return new Promise((r) => {
                release1 = r
              })
            },
          }).ctx,
        )
      })
      try {
        adapter.observeProcessMemory!(pid1, true, "normal")
        expect(await adapter.recycleProcess!(pid1, "high_memory_soft")).toBe("draining")

        const b2 = context({ sessionId: "b", cwd: dir, nativeId: nativeOf(b1.events) })
        await adapter.reply("hello", b2.ctx)
        expect(b2.of("text").map((e) => e.text)).toEqual(["ok-1.5.24"])
        expect(adapter.processes!()).toHaveLength(2)
      } finally {
        release1("allow_once")
        await ask1Promise
      }
      await testUntil(() => adapter.processes!().length === 1)

      const pid2 = adapter.processes!()[0]!.pid
      let release2!: (choice: string | null) => void
      let ask2Promise!: Promise<void>
      await new Promise<void>((resolve) => {
        ask2Promise = adapter.reply(
          "askOnce",
          context({
            sessionId: "a2",
            cwd: dir,
            askPermission: () => {
              resolve()
              return new Promise((r) => {
                release2 = r
              })
            },
          }).ctx,
        )
      })
      try {
        adapter.observeProcessMemory!(pid2, true, "unknown")
        expect(await adapter.recycleProcess!(pid2, "high_memory_soft")).toBe("draining")

        const c = context({ sessionId: "c", cwd: dir })
        await adapter.reply("hello", c.ctx)
        expect(c.of("text").map((e) => e.text)).toEqual(["ok-1.5.24"])
        expect(adapter.processes!().map((p) => p.pid)).toEqual([pid2])
      } finally {
        release2("allow_once")
        await ask2Promise
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("ACP adapter optional upstreamInteraction slot", () => {
  test("default session/new keeps mcpServers: [] untouched", async () => {
    const plain = agent("grok")
    await plain.adapter.reply("think", context().ctx)
    expect(plain.calls("session/new")[0]!.params).toEqual({ cwd: "/tmp/ws", mcpServers: [] })

    const noop = agent("grok", { upstreamInteraction: NOOP_UPSTREAM_INTERACTION_PROVIDER })
    await noop.adapter.reply("think", context().ctx)
    expect(noop.calls("session/new")[0]!.params).toEqual({ cwd: "/tmp/ws", mcpServers: [] })
  })

  test("per-agent upstreamInteraction attaches only to the targeted adapter instance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-upstream-"))
    const scenarioPath = join(dir, "scenario.json")
    const alphaLog = join(dir, "alpha.jsonl")
    const betaLog = join(dir, "beta.jsonl")
    writeFileSync(
      scenarioPath,
      JSON.stringify({
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "generic-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true },
        },
        newSession: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } },
        turns: {
          ask: [
            {
              update: {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: "请决定如何处理这条分支：\n- **合并进 `main`**\n- **保留分支**\n- **丢弃**",
                },
              },
            },
            {
              request: {
                method: "tools/call",
                params: {
                  name: "ask_user",
                  arguments: {
                    questions: [
                      {
                        question: "请决定如何处理这条分支：",
                        options: [{ label: "合并进 main" }, { label: "保留分支" }, { label: "丢弃" }],
                        allowsOther: false,
                      },
                    ],
                  },
                },
              },
            },
            {
              request: {
                method: "tools/call",
                params: { name: "ask_user", arguments: { invalidSchema: 123 } },
              },
            },
            { result: { stopReason: "end_turn" } },
          ],
          hang: [
            {
              request: {
                method: "tools/call",
                params: {
                  name: "ask_user",
                  arguments: { questions: [{ question: "Cancel me?", options: [{ label: "Yes" }] }] },
                },
              },
            },
            { result: { stopReason: "cancelled" } },
          ],
        },
      }),
    )

    const attaches: Array<{ agentId: string; sessionId: string; cwd: string }> = []
    let disposed = 0
    const provider: UpstreamInteractionProvider = {
      id: "test-upstream",
      attach(ctx) {
        attaches.push(ctx)
        return {
          acpMcpServer: { name: "test-upstream", type: "in-process" },
          dispose() {
            disposed += 1
          },
        }
      },
      handleToolCall(call, ctx, signal) {
        return routeUpstreamInteraction(call, ctx, signal)
      },
    }

    const baseCaps = { ...SPEC.capabilities, question: false }
    const manifestFor = (id: string, log: string): AgentManifest => ({
      spec: { ...SPEC, id, label: id, experimental: true, capabilities: baseCaps },
      command: [process.execPath, join(DIR, "fake-agent.ts"), scenarioPath, log],
      dialect: DEFAULT_ACP_DIALECT,
      create: (spec, command, deps) =>
        createAcpCoreAdapter({
          spec,
          command,
          dialect: DEFAULT_ACP_DIALECT,
          cancelGraceMs: 300,
          ...(deps?.upstreamInteraction ? { upstreamInteraction: deps.upstreamInteraction } : {}),
        }),
    })

    const registry = createAdapterRegistry("live", {
      customConfigPath: null,
      extraManifests: [manifestFor("acp-alpha", alphaLog), manifestFor("acp-beta", betaLog)],
      upstreamInteractions: { "acp-alpha": provider },
    })
    const alpha = registry.get("acp-alpha")!
    const beta = registry.get("acp-beta")!
    running.push(alpha, beta)
    try {
      const askedAlpha: QuestionRequest[] = []
      await alpha.reply(
        "ask",
        context({
          sessionId: "sess-a",
          cwd: dir,
          askQuestion: async (req) => {
            askedAlpha.push(req)
            return { [req.questions[0]!.question]: "合并进 main" }
          },
        }).ctx,
      )

      expect(attaches).toEqual([{ agentId: "acp-alpha", sessionId: "sess-a", cwd: dir }])
      expect(askedAlpha).toHaveLength(1)
      expect(askedAlpha[0]!.origin).toBe("rudder_mcp")

      const alphaFrames = readFileSync(alphaLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Json)
      expect(alphaFrames.find((f) => f.method === "session/new")?.params).toEqual({
        cwd: dir,
        mcpServers: [{ name: "test-upstream", type: "in-process" }],
      })
      const alphaReplies = alphaFrames.filter((f) => f.method === undefined).map((f) => f.result)
      expect(alphaReplies).toEqual([
        { ok: true, outcome: "accepted", content: { answers: { "请决定如何处理这条分支：": "合并进 main" } } },
        { ok: false, outcome: "invalid" },
      ])

      await beta.reply("ask", context({ sessionId: "sess-b", cwd: dir }).ctx)
      expect(attaches).toHaveLength(1)
      const betaFrames = readFileSync(betaLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Json)
      expect(betaFrames.find((f) => f.method === "session/new")?.params).toEqual({
        cwd: dir,
        mcpServers: [],
      })
      expect(betaFrames.filter((f) => f.method === undefined && f.error?.code === -32601)).toHaveLength(2)

      // Abort mid-flight does not hang and disposes on adapter close.
      const hangCtx = context({
        sessionId: "sess-hang",
        cwd: dir,
        askQuestion: () => new Promise(() => {}),
      })
      const hangReply = alpha.reply("hang", hangCtx.ctx)
      await testUntil(() =>
        readFileSync(alphaLog, "utf8")
          .split("\n")
          .some((line) => line.includes("Cancel me?")),
      )
      hangCtx.controller.abort()
      await hangReply

      await alpha.dispose?.()
      expect(disposed).toBe(2)

      // Built-in 17 agents keep upstream interaction disabled by default.
      expect(BUILTIN_AGENTS).toHaveLength(17)

      // End-to-end with SessionService: upstream question card causes Stage 2 AST replyCard extraction to yield.
      const e2eLog = join(dir, "e2e.jsonl")
      const e2eAdapter = createAcpAdapter({
        spec: { ...SPEC, id: "acp-e2e", label: "ACP E2E", experimental: true, capabilities: baseCaps },
        command: [process.execPath, join(DIR, "fake-agent.ts"), scenarioPath, e2eLog],
        cancelGraceMs: 300,
        upstreamInteraction: provider,
      })
      running.push(e2eAdapter)
      const store = new Store(":memory:")
      const service = new SessionService(store, e2eAdapter, () => {})
      try {
        const created = await service.invoke("session.create", { agent: "acp-e2e" }, "create")
        const sid = (created.result as { session: { id: string } }).session.id
        await service.invoke("message.send", { sessionId: sid, text: "ask" }, "send")
        await testUntil(() =>
          store
            .listMessages(sid)
            .some((m) => m.kind === "question" && JSON.parse(m.payload ?? "{}").status === "pending"),
        )
        const qRow = store.listMessages(sid).find((m) => m.kind === "question")!
        const answered = await service.invoke(
          "question.respond",
          { id: qRow.id, answers: { "请决定如何处理这条分支：": "合并进 main" } },
          "answer",
        )
        expect(answered.error).toBeUndefined()
        await testUntil(() => store.getSession(sid)?.status === "idle")

        const messages = store.listMessages(sid)
        const textRow = messages.find((m) => m.kind === "text" && m.role === "assistant")!
        expect(textRow.text).toContain("请决定如何处理这条分支：")
        expect(JSON.parse(textRow.payload ?? "{}").replyCard).toBeUndefined()
        expect(JSON.parse(store.getMessage(qRow.id)!.payload ?? "{}").status).toBe("answered")
      } finally {
        await service.shutdown()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("retires idle cwd:* and dedicated approve pools after processIdleMs when reopenable, and spares non-reopenable ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-cwd-approve-"))
    try {
      // 1) cwd:* pool (workspaceProcess: true, e.g. codebuddy) retires after processIdleMs when reopenable.
      const codebuddyEntry = BUILTIN_AGENTS.find(({ spec }) => spec.id === "codebuddy")!
      const cbLog = join(dir, "cb.jsonl")
      const cbProfile = join(dir, "cb.json")
      writeFileSync(cbProfile, JSON.stringify({
        initialize: { protocolVersion: 1, agentInfo: { name: "CodeBuddy" }, agentCapabilities: { loadSession: true } },
        turns: {},
      }))
      const codebuddy = codebuddyEntry.create(codebuddyEntry.spec, [process.execPath, join(DIR, "fake-agent.ts"), cbProfile, cbLog], {
        runtimePolicy: { processIdleMs: 80 },
      })
      running.push(codebuddy)
      await codebuddy.reply("hi", context({ sessionId: "cb-1", cwd: dir }).ctx)
      expect(codebuddy.processes!()).toHaveLength(1)
      await testUntil(() => codebuddy.processes!().length === 0)
      expect(codebuddy.processes!()).toEqual([])

      // 2) Dedicated approve pool retires after processIdleMs when reopenable.
      const approveDialect: AcpDialect = {
        ...DEFAULT_ACP_DIALECT,
        name: "approve-test",
        poolName: () => "approve",
        isDedicatedPool: (name) => name === "approve",
      }
      const approveProfile = join(dir, "approve.json")
      writeFileSync(approveProfile, JSON.stringify({
        initialize: { protocolVersion: 1, agentInfo: { name: "Grok" }, agentCapabilities: { loadSession: true } },
        turns: {},
      }))
      const approveAdapter = createAcpAdapter({
        spec: SPEC,
        command: [process.execPath, join(DIR, "fake-agent.ts"), approveProfile, join(dir, "approve.jsonl")],
        dialect: approveDialect,
        cancelGraceMs: 300,
        runtimePolicy: { processIdleMs: 80 },
      })
      running.push(approveAdapter)
      await approveAdapter.reply("hi", context({ sessionId: "a-1", cwd: dir }).ctx)
      expect(approveAdapter.processes!()).toHaveLength(1)
      await testUntil(() => approveAdapter.processes!().length === 0)
      expect(approveAdapter.processes!()).toEqual([])

      // 3) Non-reopenable cwd:* pool holding a live session is NOT retired on processIdleMs.
      const noReopenProfile = join(dir, "noreopen.json")
      writeFileSync(noReopenProfile, JSON.stringify({
        initialize: { protocolVersion: 1, agentInfo: { name: "Grok" }, agentCapabilities: { loadSession: false, sessionCapabilities: {} } },
        turns: {},
      }))
      const noReopen = createAcpAdapter({
        spec: SPEC,
        command: [process.execPath, join(DIR, "fake-agent.ts"), noReopenProfile, join(dir, "noreopen.jsonl")],
        workspaceProcess: true,
        cancelGraceMs: 300,
        runtimePolicy: { processIdleMs: 60 },
      })
      running.push(noReopen)
      await noReopen.reply("stay", context({ sessionId: "nr-1", cwd: dir }).ctx)
      expect(noReopen.processes!()).toHaveLength(1)
      await Bun.sleep(140)
      expect(noReopen.processes!()).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("release(sessionId) retires reopenable idle session processes while keeping native identity, and spares non-reopenable ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-release-"))
    try {
      const reopenProfile = join(dir, "reopen.json")
      writeFileSync(reopenProfile, JSON.stringify({
        initialize: { protocolVersion: 1, agentInfo: { name: "Grok" }, agentCapabilities: { loadSession: true } },
        turns: {},
      }))
      const reopenLog = join(dir, "reopen.jsonl")
      const reopen = createAcpAdapter({
        spec: SPEC,
        command: [process.execPath, join(DIR, "fake-agent.ts"), reopenProfile, reopenLog],
        sessionProcess: true,
        idleCloseMs: 60_000,
        cancelGraceMs: 300,
      })
      running.push(reopen)
      const rel1 = context({ sessionId: "rel-1", cwd: dir })
      await reopen.reply("one", rel1.ctx)
      const nativeId = nativeOf(rel1.events)!
      const pid1 = reopen.processes!()[0]!.pid
      reopen.release?.("rel-1")
      await testUntil(() => reopen.processes!().length === 0)
      expect(reopen.processes!()).toEqual([])
      // Subsequent turn still resumes/loads the same native session without losing identity.
      await reopen.reply("two", context({ sessionId: "rel-1", cwd: dir, nativeId }).ctx)
      expect(reopen.processes!()[0]!.pid).not.toBe(pid1)
      const frames = readFileSync(reopenLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Json)
      expect(frames.some((f) => f.method === "session/load")).toBe(true)

      const fixedProfile = join(dir, "fixed.json")
      writeFileSync(fixedProfile, JSON.stringify({
        initialize: { protocolVersion: 1, agentInfo: { name: "Grok" }, agentCapabilities: { loadSession: false, sessionCapabilities: {} } },
        turns: {},
      }))
      const fixed = createAcpAdapter({
        spec: SPEC,
        command: [process.execPath, join(DIR, "fake-agent.ts"), fixedProfile, join(dir, "fixed.jsonl")],
        sessionProcess: true,
        idleCloseMs: 60_000,
        cancelGraceMs: 300,
      })
      running.push(fixed)
      await fixed.reply("stay", context({ sessionId: "rel-fixed", cwd: dir }).ctx)
      fixed.release?.("rel-fixed")
      await Bun.sleep(60)
      expect(fixed.processes!()).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
