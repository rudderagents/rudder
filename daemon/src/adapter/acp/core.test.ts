import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAcpCoreAdapter } from "./core"
import { DEFAULT_ACP_DIALECT } from "./dialect"
import { builtinAcpDialect } from "./dialects"
import { antigravityDialect, matchAntigravityExecutorError, matchAntigravityInBandError } from "./dialects/antigravity"
import { acpReplayEntries } from "./replay"
import { ACP_ASK, ACP_PLAN, capabilityModes } from "../modes"
import { BackgroundListSkipped, type AdapterContext, type AgentAdapter, type AgentEvent, type AgentSpec } from "../types"
import type { Frame } from "../../protocol"
import { SessionService } from "../../session-service"
import { Store } from "../../store"

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
})

describe("acp/core purity and generic ACP execution", () => {
  test("core.ts contains zero spec.id checks and zero vendor dialect imports", () => {
    const source = readFileSync(join(import.meta.dir, "core.ts"), "utf8")
    expect(source).not.toMatch(/spec\.id\s*[!=]==/)
    expect(source).not.toMatch(/from\s+["']\.\/dialects/)
    expect(source).not.toMatch(/session-store/)
  })

  test("builtinAcpDialect retires production pi-acp and falls back to DEFAULT_ACP_DIALECT", () => {
    expect(builtinAcpDialect("pi")).toBe(DEFAULT_ACP_DIALECT)
    expect(builtinAcpDialect("custom-acp")).toBe(DEFAULT_ACP_DIALECT)
    expect(builtinAcpDialect("grok").name).toBe("grok")
    expect(builtinAcpDialect("copilot").name).toBe("copilot")
  })

  test("createAcpCoreAdapter executes a full turn for an unknown custom ACP agent without dialects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-core-"))
    const log = join(dir, "rpc.jsonl")
    const scenario = join(dir, "scenario.json")
    writeFileSync(
      scenario,
      JSON.stringify({
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "custom-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true, promptCapabilities: { image: false } },
        },
        newSession: {
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        },
        turns: {
          hello: [
            { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from generic ACP" } } },
            { result: { stopReason: "end_turn" } },
          ],
        },
      }),
    )
    const spec: AgentSpec = {
      id: "custom-acp",
      label: "Custom ACP",
      transport: "acp",
      experimental: true,
      capabilities: {
        reasoning: false,
        steer: false,
        interrupt: true,
        plan: false,
        question: false,
        usage: "none",
        models: "static",
        efforts: false,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    }
    const fakeAgent = join(import.meta.dir, "..", "fixtures", "acp", "fake-agent.ts")
    const adapter: AgentAdapter = createAcpCoreAdapter({
      spec,
      command: [process.execPath, fakeAgent, scenario, log],
      cancelGraceMs: 300,
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    const events: AgentEvent[] = []
    const controller = new AbortController()
    const ctx: AdapterContext = {
      sessionId: "custom-1",
      cwd: dir,
      permissionMode: "ask",
      signal: controller.signal,
      emit: (event) => {
        events.push(event)
      },
      askPermission: async () => null,
      askQuestion: async () => null,
    }
    await adapter.reply("hello", ctx)

    const text = events.filter((event): event is Extract<AgentEvent, { type: "text" }> => event.type === "text" && !event.notice).at(-1)?.text
    expect(text).toBe("Hello from generic ACP")
    expect(existsSync(log)).toBe(true)
    const frames = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: { clientCapabilities?: { elicitation?: unknown } } })
    const init = frames.find((frame) => frame.method === "initialize")
    expect(init?.params?.clientCapabilities?.elicitation).toEqual({ form: {} })
  })

  test("replyTurn cleans up session.turn and abort listener when setup before prompt throws", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-cleanup-"))
    const log = join(dir, "rpc.jsonl")
    const scenario = join(dir, "scenario.json")
    writeFileSync(
      scenario,
      JSON.stringify({
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "custom-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true, promptCapabilities: { image: false } },
        },
        newSession: {
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        },
        turns: {
          hello: [
            { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered after error" } } },
            { result: { stopReason: "end_turn" } },
          ],
        },
      }),
    )
    const spec: AgentSpec = {
      id: "custom-acp",
      label: "Custom ACP",
      transport: "acp",
      experimental: true,
      capabilities: {
        reasoning: false,
        steer: false,
        interrupt: true,
        plan: false,
        question: false,
        usage: "none",
        models: "static",
        efforts: false,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    }
    let failFirst = true
    const fakeAgent = join(import.meta.dir, "..", "fixtures", "acp", "fake-agent.ts")
    const adapter = createAcpCoreAdapter({
      spec,
      command: [process.execPath, fakeAgent, scenario, log],
      cancelGraceMs: 300,
      dialect: {
        name: "test-pre-prompt-error",
        modelAcceptsImages: () => {
          if (failFirst) {
            failFirst = false
            throw new Error("pre-prompt check exploded")
          }
          return false
        },
      },
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    const controller1 = new AbortController()
    const events1: AgentEvent[] = []
    await expect(
      adapter.reply("hello", {
        sessionId: "custom-cleanup",
        cwd: dir,
        permissionMode: "ask",
        signal: controller1.signal,
        emit: (event) => { events1.push(event) },
        askPermission: async () => null,
        askQuestion: async () => null,
      }),
    ).rejects.toThrow("pre-prompt check exploded")

    // If the abort listener leaked, aborting controller1 would emit session/cancel to the agent.
    controller1.abort()
    await Bun.sleep(20)
    const framesBeforeSecond = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string })
    expect(framesBeforeSecond.some((frame) => frame.method === "session/cancel")).toBe(false)

    // Subsequent turn on the same session must not fail with "already has a turn running".
    const events2: AgentEvent[] = []
    await adapter.reply("hello", {
      sessionId: "custom-cleanup",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: (event) => { events2.push(event) },
      askPermission: async () => null,
      askQuestion: async () => null,
    })
    const text = events2.filter((event): event is Extract<AgentEvent, { type: "text" }> => event.type === "text" && !event.notice).at(-1)?.text
    expect(text).toBe("Recovered after error")
  })

  test("abort during dialect.beforeTurn resolves immediately without waiting for beforeTurn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-abort-before-"))
    const log = join(dir, "rpc.jsonl")
    const scenario = join(dir, "scenario.json")
    writeFileSync(
      scenario,
      JSON.stringify({
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "custom-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true, promptCapabilities: { image: false } },
        },
        newSession: {
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        },
        turns: {},
      }),
    )
    const spec: AgentSpec = {
      id: "custom-acp",
      label: "Custom ACP",
      transport: "acp",
      experimental: true,
      capabilities: {
        reasoning: false,
        steer: false,
        interrupt: true,
        plan: false,
        question: false,
        usage: "none",
        models: "static",
        efforts: false,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    }
    let startedBeforeTurn = false
    const fakeAgent = join(import.meta.dir, "..", "fixtures", "acp", "fake-agent.ts")
    const adapter = createAcpCoreAdapter({
      spec,
      command: [process.execPath, fakeAgent, scenario, log],
      cancelGraceMs: 200,
      dialect: {
        name: "test-slow-before-turn",
        createInstance: () => ({
          async beforeTurn() {
            startedBeforeTurn = true
            await Bun.sleep(2_500)
          },
        }),
      },
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    const controller = new AbortController()
    const events: AgentEvent[] = []
    const reply = adapter.reply("hello", {
      sessionId: "custom-abort-before",
      cwd: dir,
      permissionMode: "ask",
      signal: controller.signal,
      emit: (event) => { events.push(event) },
      askPermission: async () => null,
      askQuestion: async () => null,
    })
    for (let i = 0; !startedBeforeTurn && i < 1000; i++) await Bun.sleep(10)
    expect(startedBeforeTurn).toBe(true)
    const abortAt = Date.now()
    controller.abort()
    await reply
    expect(Date.now() - abortAt).toBeLessThan(800)
    expect(events.some((event) => event.type === "text" && event.text === "Cancelled.")).toBe(true)
    expect(events.at(-1)).toEqual({ type: "status", status: "idle" })
  })

  test("processIdleMs retires shared control ACP process after detect and listModels", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-control-idle-"))
    const log = join(dir, "rpc.jsonl")
    const scenario = join(dir, "scenario.json")
    writeFileSync(
      scenario,
      JSON.stringify({
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "custom-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true },
        },
        newSession: {
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          models: {
            availableModels: [{ modelId: "m1", name: "Model 1" }],
            currentModelId: "m1",
          },
        },
        turns: {},
      }),
    )
    const spec: AgentSpec = {
      id: "custom-acp",
      label: "Custom ACP",
      transport: "acp",
      experimental: true,
      capabilities: {
        reasoning: false,
        steer: false,
        interrupt: true,
        plan: false,
        question: false,
        usage: "none",
        models: "dynamic",
        efforts: false,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    }
    const fakeAgent = join(import.meta.dir, "..", "fixtures", "acp", "fake-agent.ts")
    const adapter = createAcpCoreAdapter({
      spec,
      command: [process.execPath, fakeAgent, scenario, log],
      runtimePolicy: { processIdleMs: 60 },
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    expect((await adapter.detect!()).available).toBe(true)
    expect(await adapter.listModels!()).toEqual([])
    expect(adapter.processes!()).toHaveLength(1)
    for (let i = 0; adapter.processes!().length > 0 && i < 200; i += 1) await Bun.sleep(10)
    expect(adapter.processes!()).toEqual([])

    const catalogAdapter = createAcpCoreAdapter({
      spec,
      command: [process.execPath, fakeAgent, scenario, join(dir, "catalog-rpc.jsonl")],
      sessionModelCatalog: true,
      runtimePolicy: { processIdleMs: 60 },
    })
    cleanups.push(() => catalogAdapter.dispose?.())
    const prepared = await catalogAdapter.prepareModels!({
      sessionId: "prep-idle",
      cwd: dir,
      permissionMode: "ask",
    })
    expect(prepared.models).toHaveLength(1)
    expect(catalogAdapter.processes!()).toHaveLength(1)
    for (let i = 0; catalogAdapter.processes!().length > 0 && i < 200; i += 1) await Bun.sleep(10)
    expect(catalogAdapter.processes!()).toEqual([])
  })

  test("grok limits({ noSpawn: true }) skips cold spawn and failed sessionProcess start cleans pools cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-nospawn-"))
    const log = join(dir, "never-created.jsonl")
    const grokSpec: AgentSpec = {
      id: "grok",
      label: "Grok",
      transport: "acp",
      experimental: false,
      capabilities: {
        reasoning: false,
        steer: false,
        interrupt: true,
        plan: false,
        question: false,
        usage: "none",
        models: "static",
        efforts: false,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    }
    const grokAdapter = createAcpCoreAdapter({
      spec: grokSpec,
      command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(log)}, "spawned"); process.exit(1)`],
      dialect: builtinAcpDialect("grok"),
    })
    const failingAdapter = createAcpCoreAdapter({
      spec: { ...grokSpec, id: "failing-session" },
      command: [process.execPath, "-e", "process.exit(1)"],
      sessionProcess: true,
    })
    cleanups.push(async () => {
      await grokAdapter.dispose?.()
      await failingAdapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    await expect(grokAdapter.limits!({ noSpawn: true })).rejects.toBeInstanceOf(BackgroundListSkipped)
    expect(existsSync(log)).toBe(false)

    await expect(
      failingAdapter.reply("hi", {
        sessionId: "s-fail",
        cwd: dir,
        permissionMode: "ask",
        signal: new AbortController().signal,
        emit: () => {},
        askPermission: async () => null,
        askQuestion: async () => null,
      }),
    ).rejects.toThrow()
    expect(failingAdapter.processes!()).toEqual([])
    expect(failingAdapter.processStats!()).toEqual([])
  })

  test("collectWake caps buffered wake frames and bytes when stream exceeds limits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-wake-cap-"))
    const script = join(dir, "wake-flood.ts")
    writeFileSync(
      script,
      `const dec = new TextDecoder();
let buf = "";
let sid = "s-wake";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "wake-flood", version: "1.0.0" }, agentCapabilities: { loadSession: true } } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } } });
    } else if (msg.method === "session/prompt") {
      const promptText = msg.params?.prompt?.[0]?.text || "";
      if (promptText === "first") {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        setTimeout(() => {
          for (let i = 0; i < 600; i += 1) {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "w-" + i + "|" } } } });
          }
        }, 20);
      } else {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    }
  }
}`,
    )
    const spec: AgentSpec = {
      id: "custom-acp",
      label: "Custom ACP",
      transport: "acp",
      experimental: true,
      capabilities: {
        reasoning: false,
        steer: false,
        interrupt: true,
        plan: false,
        question: false,
        usage: "none",
        models: "static",
        efforts: false,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    }
    const adapter = createAcpCoreAdapter({ spec, command: [process.execPath, script] })
    const offers: Array<{ key: string }> = []
    adapter.setContinuationSink!((offer) => {
      offers.push(offer)
      return true
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    const owner = { sessionId: "s-wake", turnId: "t1", generation: 0, agentId: "custom-acp" }
    await adapter.reply("first", {
      sessionId: "s-wake",
      cwd: dir,
      permissionMode: "ask",
      executionIdentity: owner,
      signal: new AbortController().signal,
      emit: () => {},
      askPermission: async () => null,
      askQuestion: async () => null,
    })
    for (let i = 0; offers.length === 0 && i < 200; i += 1) await Bun.sleep(10)
    await Bun.sleep(80)

    const replayed: string[] = []
    await adapter.reply("wake", {
      sessionId: "s-wake",
      nativeId: "s-wake",
      cwd: dir,
      permissionMode: "ask",
      executionIdentity: { ...owner, turnId: "t2" },
      continuation: { key: offers[0]!.key, delivery: "buffered" },
      signal: new AbortController().signal,
      emit: (e) => { if (e.type === "text") replayed.push(e.text) },
      askPermission: async () => null,
      askQuestion: async () => null,
    })
    const joined = replayed.join("")
    expect(joined).toContain("w-599|")
    // Bounded to MAX_WAKE_FRAMES (512), so the earliest dropped chunks are gone while latest chunks stay.
    expect(joined).not.toContain("w-0|")
  })

  test("copilot and antigravity dialects honor noSpawn when quota cache is cold", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-quota-nospawn-"))
    const log = join(dir, "never-spawned.txt")
    const makeSpec = (id: string): AgentSpec => ({
      id,
      label: id,
      transport: "acp",
      experimental: false,
      capabilities: {
        reasoning: false,
        steer: false,
        interrupt: true,
        plan: false,
        question: false,
        usage: "none",
        models: "static",
        efforts: false,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    })
    const copilotAdapter = createAcpCoreAdapter({
      spec: makeSpec("copilot"),
      command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(log)}, "spawned"); process.exit(1)`],
      dialect: builtinAcpDialect("copilot"),
    })
    const agyAdapter = createAcpCoreAdapter({
      spec: makeSpec("antigravity"),
      command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(log)}, "spawned"); process.exit(1)`],
      dialect: builtinAcpDialect("antigravity"),
    })
    cleanups.push(async () => {
      await copilotAdapter.dispose?.()
      await agyAdapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    await expect(copilotAdapter.limits!({ noSpawn: true })).rejects.toBeInstanceOf(BackgroundListSkipped)
    await expect(agyAdapter.limits!({ noSpawn: true })).rejects.toBeInstanceOf(BackgroundListSkipped)
    expect(existsSync(log)).toBe(false)
  })

  test("antigravity preserves base configOptions across degraded sessions, blocks currentModelId leaks, and sanitizes saved catalogs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-agy-resilience-"))
    const script = join(dir, "fake-agy.ts")
    const counterFile = join(dir, "count.txt")
    writeFileSync(
      script,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const counterPath = ${JSON.stringify(counterFile)};
const send = (m: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(m as object) }) + "\\n");
let buf = "";
const nextCount = () => {
  const n = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) : 0;
  writeFileSync(counterPath, String(n + 1));
  return n + 1;
};
const healthyModels = {
  currentModelId: "gemini-4-neon-high",
  availableModels: [
    { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
    { modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
    { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
    { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
    { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  ],
};
const healthyConfig = [
  { id: "model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [
    { value: "gemini-4-neon", name: "Gemini Neon" },
    { value: "gemini-helium", name: "Gemini Helium" },
    { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  ] },
  { id: "thought_level", category: "thought_level", type: "select", currentValue: "high", options: [
    { value: "low", name: "Low" }, { value: "high", name: "High" },
  ] },
  { id: "mode", category: "mode", type: "select", currentValue: "default", options: [
    { value: "default", name: "Default" },
  ] },
];
const degradedConfig = [
  { id: "mode", category: "mode", type: "select", currentValue: "default", options: [
    { value: "default", name: "Default" },
  ] },
];
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, load: {} } } } });
    } else if (msg.method === "session/new") {
      const n = nextCount();
      send({ id: msg.id, result: n === 1
        ? { sessionId: "agy-s1", models: healthyModels, configOptions: healthyConfig }
        : { sessionId: "agy-s" + n, models: healthyModels, configOptions: degradedConfig } });
    } else if (msg.method === "session/resume" || msg.method === "session/load") {
      send({ id: msg.id, result: { sessionId: msg.params.sessionId, models: healthyModels, configOptions: degradedConfig } });
    } else if (msg.method === "session/prompt") {
      send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const spec: AgentSpec = {
      id: "antigravity",
      label: "Antigravity",
      transport: "acp",
      experimental: false,
      capabilities: {
        reasoning: true,
        steer: false,
        interrupt: true,
        plan: true,
        question: true,
        usage: "context",
        models: "dynamic",
        efforts: true,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    }
    const dialect = builtinAcpDialect("antigravity")
    const adapter = createAcpCoreAdapter({
      spec,
      command: [process.execPath, script],
      dialect,
      sessionModelCatalog: true,
      sessionProcess: true,
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    // Healthy session populates base ids + per-model efforts.
    const s1 = await adapter.prepareModels!({ sessionId: "r1", cwd: dir, permissionMode: "ask" })
    expect(s1.models.map((m) => [m.id, m.efforts, m.isDefault ?? false])).toEqual([
      ["gemini-4-neon", ["low", "high"], true],
      ["gemini-helium", ["low", "high"], false],
      ["gemini-pro-orchestrator-neon", [], false],
    ])

    // Degraded second session omits model/thought_level; neither prepareModels nor listModels may dump availableModels.
    const s2 = await adapter.prepareModels!({ sessionId: "r2", cwd: dir, permissionMode: "ask" })
    expect(s2.models.map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-helium", "gemini-pro-orchestrator-neon"])
    expect((await adapter.listModels!()).map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-helium", "gemini-pro-orchestrator-neon"])

    // A turn on a persistently degraded session reconnects once, fails fast without emitting effective or sending session/prompt.
    const events: AgentEvent[] = []
    const ctx: AdapterContext = {
      sessionId: "r2",
      cwd: dir,
      permissionMode: "ask",
      nativeId: s2.nativeId,
      signal: new AbortController().signal,
      emit: (event) => { events.push(event) },
      askPermission: async () => "allow_once",
      askQuestion: async () => null,
    }
    await expect(adapter.reply("hi", ctx)).rejects.toThrow(/could not load its model list/i)
    expect(events.filter((e) => e.type === "effective")).toEqual([])

    // readExternal on a degraded session must not leak models.currentModelId into imported session settings.
    const imported = await adapter.readExternal!("agy-ext", dir)
    expect(imported.settings?.model).toBeUndefined()

    // sanitizeSavedCatalog rejects flattened multi-effort / base-collision snapshots, preserves standalone fixed-effort models.
    expect(adapter.sanitizeSavedCatalog!([
      { id: "gemini-helium-high", label: "Gemini Helium (High)", efforts: [] },
      { id: "gemini-helium-low", label: "Gemini Helium (Low)", efforts: [] },
    ])).toEqual([])
    expect(adapter.sanitizeSavedCatalog!([
      { id: "gemini-4-neon", label: "Gemini Neon", efforts: ["low", "high"] },
      { id: "gemini-4-neon-high", label: "Gemini Neon (High)", efforts: [] },
    ])).toEqual([])
    const agy1514Clean = [
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", isDefault: true, efforts: ["low", "medium", "high", "xhigh"] },
      { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)", efforts: [] },
    ]
    expect(adapter.sanitizeSavedCatalog!(agy1514Clean)).toEqual(agy1514Clean)
    expect(adapter.sanitizeSavedCatalog!([
      { id: "gemini-helium-high", label: "Gemini Helium (High)", efforts: [] },
      { id: "gemini-helium-max", label: "Gemini Helium (Max)", efforts: [] },
    ])).toEqual([])
    expect(adapter.sanitizeSavedCatalog!([
      { id: "broken", label: "Broken" } as unknown as { id: string; label: string; efforts: string[] },
    ])).toEqual([{ id: "broken", label: "Broken" } as unknown as { id: string; label: string; efforts: string[] }])
  })

  test("antigravity reconnects once on degraded resume, intercepts executor errors, and normalizes flattened ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-agy-recovery-"))
    const script = join(dir, "fake-agy-recovery.ts")
    const stateFile = join(dir, "state.json")
    const callsLog = join(dir, "calls.jsonl")
    writeFileSync(stateFile, JSON.stringify({ phase: "recover", resumes: 0, spawns: 0 }))
    writeFileSync(
      script,
      `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const statePath = ${JSON.stringify(stateFile)};
const callsPath = ${JSON.stringify(callsLog)};
const readState = () => JSON.parse(readFileSync(statePath, "utf8"));
const writeState = (next: unknown) => writeFileSync(statePath, JSON.stringify(next));
const send = (m: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(m as object) }) + "\\n");
const healthyModels = {
  currentModelId: "gemini-4-neon-high",
  availableModels: [
    { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
    { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
    { modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
  ],
};
const healthyConfig = [
  { id: "model", category: "model", type: "select", currentValue: "claude-opus-5-5", options: [
    { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
  ] },
  { id: "thought_level", category: "thought_level", type: "select", currentValue: "high", options: [
    { value: "medium", name: "Medium" }, { value: "high", name: "High" },
  ] },
];
const degradedConfig = [{ id: "mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }];
let buf = "";
const st0 = readState();
writeState({ ...st0, spawns: st0.spawns + 1 });
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method) appendFileSync(callsPath, JSON.stringify({ pid: process.pid, method: msg.method, params: msg.params }) + "\\n");
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, load: {} } } } });
    } else if (msg.method === "session/new") {
      send({ id: msg.id, result: { sessionId: "agy-rec", models: healthyModels, configOptions: healthyConfig } });
    } else if (msg.method === "session/resume") {
      const st = readState();
      const resumes = st.resumes + 1;
      writeState({ ...st, resumes });
      const configOptions = st.phase === "recover" && resumes === 1 ? degradedConfig : healthyConfig;
      send({ id: msg.id, result: { sessionId: msg.params.sessionId, models: healthyModels, configOptions } });
    } else if (msg.method === "session/set_config_option") {
      const current = msg.params.configId === "model" ? msg.params.value : "claude-opus-5-5";
      const level = msg.params.configId === "thought_level" ? msg.params.value : "high";
      send({ id: msg.id, result: { configOptions: [
        { ...healthyConfig[0], currentValue: current },
        { ...healthyConfig[1], currentValue: level },
      ] } });
    } else if (msg.method === "session/prompt") {
      const st = readState();
      if (st.phase === "executor_error") {
        send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found\\n" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else {
        send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      }
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const spec: AgentSpec = {
      id: "antigravity",
      label: "Antigravity",
      transport: "acp",
      experimental: false,
      capabilities: {
        reasoning: true,
        steer: false,
        interrupt: true,
        plan: true,
        question: true,
        usage: "context",
        models: "dynamic",
        efforts: true,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    }
    const adapter = createAcpCoreAdapter({
      spec,
      command: [process.execPath, script],
      dialect: builtinAcpDialect("antigravity"),
      sessionModelCatalog: true,
      sessionProcess: true,
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    const makeCtx = (overrides: Partial<AdapterContext> = {}): AdapterContext => ({
      sessionId: "r-agy",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: () => {},
      askPermission: async () => "allow_once",
      askQuestion: async () => null,
      ...overrides,
    })

    // 1. Degraded first resume reconnects once onto a fresh process and succeeds transparently.
    const events1: AgentEvent[] = []
    await adapter.reply("hi", makeCtx({
      nativeId: "agy-rec",
      model: "claude-opus-5-5-medium",
      emit: (e) => { events1.push(e) },
    }))
    expect(JSON.parse(readFileSync(stateFile, "utf8")).spawns).toBe(2)
    expect(events1.some((e) => e.type === "selectionNormalized" && e.model === "claude-opus-5-5" && e.effort === "medium")).toBe(true)
    expect(events1.some((e) => e.type === "text" && e.text === "ok")).toBe(true)

    // 2. Fixed-effort standalone model is untouched; unknown models still throw.
    const catalog = await adapter.listModels!()
    expect(adapter.normalizeModelSelection!("gpt-oss-120b-medium", undefined, catalog)).toBeUndefined()
    await expect(adapter.reply("bad", makeCtx({ nativeId: "agy-rec", model: "missing-model" }))).rejects.toThrow(/does not offer model "missing-model"/)

    // 3. In-band executor error chunk is suppressed (no text bubble), fails the turn, and poisons/retires the process.
    const pidsBefore = adapter.processes!().map((p) => p.pid)
    writeFileSync(stateFile, JSON.stringify({ phase: "executor_error", resumes: 2, spawns: 2 }))
    const eventsErr: AgentEvent[] = []
    await expect(adapter.reply("boom", makeCtx({
      nativeId: "agy-rec",
      emit: (e) => { eventsErr.push(e) },
    }))).rejects.toThrow(/failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532/i)
    expect(eventsErr.filter((e) => e.type === "text")).toEqual([])
    const deadDeadline = Date.now() + 3000
    while (Date.now() < deadDeadline && adapter.processes!().some((p) => pidsBefore.includes(p.pid))) {
      await Bun.sleep(20)
    }
    expect(adapter.processes!().filter((p) => pidsBefore.includes(p.pid)).length).toBe(0)
  })

  test("matchAntigravityInBandError matches real terminal templates and rejects ordinary warnings", () => {
    const cases: Array<[string, { detail: string; poison: boolean }]> = [
      [
        "\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found\n",
        { detail: "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found", poison: true },
      ],
      [
        "\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n",
        { detail: "failed to construct executor: plan model not specified; you must specify a valid model", poison: true },
      ],
      [
        "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
        { detail: "NOT_FOUND (code 404): Requested entity was not found.", poison: false },
      ],
      [
        "\n⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error\nOutput retries exhausted after 4 attempts\n",
        {
          detail: "agent executor error: generating and executing: A response attempt was discarded due to a generation error\nOutput retries exhausted after 4 attempts",
          poison: false,
        },
      ],
      [
        "\n⚠ agent executor error: generating and executing: request failed: stream idle timeout (5m0s): context deadline exceeded\n",
        {
          detail: "agent executor error: generating and executing: request failed: stream idle timeout (5m0s): context deadline exceeded",
          poison: false,
        },
      ],
      [
        "\n⚠ Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-flash-worker-agy on the server)\n",
        {
          detail: "Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-flash-worker-agy on the server)",
          poison: false,
        },
      ],
      [
        "\n⚠ There was a network issue connecting to the server, please try again.\n",
        { detail: "There was a network issue connecting to the server, please try again.", poison: false },
      ],
      [
        "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h43m20s.\n",
        { detail: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h43m20s.", poison: false },
      ],
      [
        "\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 20h31m42s.\n",
        { detail: "Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 20h31m42s.", poison: false },
      ],
      [
        "\n⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h36m51s.\n",
        { detail: "5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h36m51s.", poison: false },
      ],
      [
        "\n⚠ Authentication required. Please sign in again.\n",
        { detail: "Authentication required. Please sign in again.", poison: false },
      ],
    ]
    for (const [input, expected] of cases) {
      expect(matchAntigravityInBandError(input)).toEqual(expected)
      expect(matchAntigravityExecutorError(input)).toBe(expected.poison ? expected.detail : undefined)
    }

    // Negative cases: ordinary assistant text, missing wire envelope, and overly long messages.
    expect(matchAntigravityInBandError("⚠️ `claude-mem` 已暂停保存记忆：当前 Codex 配额已用尽。\n\n正文开始")).toBeUndefined()
    expect(matchAntigravityInBandError("\n⚠ 注意：不要删除 main 分支\n")).toBeUndefined()
    expect(matchAntigravityInBandError("⚠ NOT_FOUND (code 404): Requested entity was not found.")).toBeUndefined()
    const tooManyLines = `\n⚠ NOT_FOUND (code 404): line1\n${Array.from({ length: 8 }, (_, i) => `line${i + 2}`).join("\n")}\n`
    expect(matchAntigravityInBandError(tooManyLines)).toBeUndefined()
    const prefix = "NOT_FOUND (code 404): "
    expect(matchAntigravityInBandError(`\n⚠ ${prefix}${"a".repeat(2000 - prefix.length)}\n`)?.poison).toBe(false)
    expect(matchAntigravityInBandError(`\n⚠ ${prefix}${"a".repeat(2001 - prefix.length)}\n`)).toBeUndefined()
    const execPrefix = "failed to construct executor: "
    expect(matchAntigravityInBandError(`\n⚠ ${execPrefix}${"a".repeat(2000 - execPrefix.length)}\n`)?.poison).toBe(true)
    expect(matchAntigravityInBandError(`\n⚠ ${execPrefix}${"a".repeat(2001 - execPrefix.length)}\n`)).toBeUndefined()
    expect(matchAntigravityInBandError("\n⚠ Your quota has been reached. Resets in 2h.\n")?.poison).toBe(false)
    expect(matchAntigravityInBandError("\n⚠ Weekly third-party usage limit exceeded.\n")?.poison).toBe(false)
    expect(matchAntigravityInBandError("\n⚠ Model quota reached.\n")?.poison).toBe(false)
    expect(matchAntigravityInBandError("\n⚠ ALREADY_EXISTS (code 409): conflict\n")?.poison).toBe(false)

    // History replay (no ctx.turn) preserves historical text.
    const replayed = acpReplayEntries(
      "antigravity",
      "agy-hist",
      [{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n" } }, meta: {} }],
      antigravityDialect,
    )
    expect(replayed).toMatchObject([{ type: "text", text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n" }])
  })

  test("Antigravity handles mid-turn NOT_FOUND, quota limits with limitRecovery, plan-model executor errors, and held-chunk flush", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-agy-inband-"))
    const script = join(dir, "fake-agy-inband.ts")
    const scenarioFile = join(dir, "scenario.txt")
    writeFileSync(scenarioFile, "not_found")
    writeFileSync(
      script,
      `import { readFileSync } from "node:fs";
const scenarioPath = ${JSON.stringify(scenarioFile)};
const send = (m: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(m as object) }) + "\\n");
const configOptions = [
  { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini Neon" }] },
  { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "high", name: "High" }] },
];
const models = { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" }] };
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, load: {} } } } });
    } else if (msg.method === "session/new") {
      send({ id: msg.id, result: { sessionId: "agy-inband-" + crypto.randomUUID(), models, configOptions } });
    } else if (msg.method === "session/resume") {
      send({ id: msg.id, result: { sessionId: msg.params.sessionId, models, configOptions } });
    } else if (msg.method === "session/prompt") {
      const mode = readFileSync(scenarioPath, "utf8").trim();
      const sid = msg.params.sessionId;
      if (mode === "not_found") {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking files..." } } } });
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t-1", title: "Read file", kind: "read", status: "completed" } } });
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ NOT_FOUND (code 404): Requested entity was not found.\\n" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else if (mode === "quota") {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 20h31m42s.\\n" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else if (mode === "plan_model") {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\\n" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else if (mode === "false_positive") {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ NOT_FOUND (code 404): Requested entity was not found.\\n" } } } });
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Actually recovered." } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else if (mode === "error_then_failed_tool_and_usage") {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t-err", title: "Run cmd", kind: "execute", status: "in_progress" } } });
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ NOT_FOUND (code 404): Requested entity was not found.\\n" } } } });
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "t-err", status: "failed" } } });
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 100, size: 1000 } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else if (mode === "poison_then_non_poison") {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found\\n" } } } });
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ NOT_FOUND (code 404): Requested entity was not found.\\n" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else if (mode === "auth_error") {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ Authentication required. Please sign in again.\\n" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      }
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const spec: AgentSpec = {
      id: "antigravity",
      label: "Antigravity",
      transport: "acp",
      experimental: false,
      capabilities: {
        reasoning: true,
        steer: false,
        interrupt: true,
        plan: true,
        question: true,
        usage: "context",
        models: "dynamic",
        efforts: true,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    }
    const adapter = createAcpCoreAdapter({
      spec,
      command: [process.execPath, script],
      dialect: builtinAcpDialect("antigravity"),
      sessionModelCatalog: true,
      sessionProcess: true,
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    const makeCtx = (overrides: Partial<AdapterContext> = {}): AdapterContext => ({
      sessionId: "r-agy-inband",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: () => {},
      askPermission: async () => "allow_once",
      askQuestion: async () => null,
      ...overrides,
    })

    // 1. Mid-turn NOT_FOUND after text and tool call: keeps prior text/tool, suppresses raw error, throws, keeps healthy process.
    const events404: AgentEvent[] = []
    let nativeId = ""
    await expect(
      adapter.reply("go", makeCtx({ emit: (e) => { events404.push(e); if (e.type === "native") nativeId = e.nativeId } })),
    ).rejects.toThrow(/Antigravity: NOT_FOUND \(code 404\): Requested entity was not found\./)
    expect(nativeId).toMatch(/^agy-inband-/)
    expect(events404.filter((e) => e.type === "text").map((e) => e.text)).toEqual(["Checking files..."])
    expect(events404.some((e) => e.type === "tool" && e.title === "Read file")).toBe(true)
    const pidAfter404 = adapter.processes!()[0]!.pid
    expect(pidAfter404).toBeGreaterThan(0)

    // 2. Recovery / false-positive safety: subsequent normal text flushes the held chunk in order and turn succeeds.
    writeFileSync(scenarioFile, "false_positive")
    const eventsFlush: AgentEvent[] = []
    await adapter.reply("retry", makeCtx({ nativeId, emit: (e) => { eventsFlush.push(e) } }))
    const flushedTexts = eventsFlush.filter((e) => e.type === "text")
    expect(flushedTexts.at(-1)?.text).toBe("\n⚠ NOT_FOUND (code 404): Requested entity was not found.\nActually recovered.")
    expect(adapter.processes!()[0]!.pid).toBe(pidAfter404)

    // 2b. Failed tool_call_update and usage_update after an in-band error must not flush/clear it.
    writeFileSync(scenarioFile, "error_then_failed_tool_and_usage")
    const eventsAfterFail: AgentEvent[] = []
    await expect(adapter.reply("err-tool", makeCtx({ nativeId, emit: (e) => { eventsAfterFail.push(e) } }))).rejects.toThrow(
      /Antigravity: NOT_FOUND \(code 404\): Requested entity was not found\./,
    )
    expect(eventsAfterFail.filter((e) => e.type === "text")).toEqual([])
    expect(adapter.processes!()[0]!.pid).toBe(pidAfter404)

    // 2c. A poison:true error followed by a non-poison error preserves poison:true and retires the process.
    writeFileSync(scenarioFile, "poison_then_non_poison")
    const eventsPoison: AgentEvent[] = []
    await expect(adapter.reply("double-err", makeCtx({ nativeId, emit: (e) => { eventsPoison.push(e) } }))).rejects.toThrow(
      /failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532/i,
    )
    expect(eventsPoison.filter((e) => e.type === "text")).toEqual([])
    const poisonDeadline = Date.now() + 3000
    while (Date.now() < poisonDeadline && adapter.processes!().some((p) => p.pid === pidAfter404)) {
      await Bun.sleep(20)
    }
    expect(adapter.processes!().some((p) => p.pid === pidAfter404)).toBe(false)

    // 3. Mid-turn plan-model executor error suppresses text, throws, and poisons/retires the process.
    writeFileSync(scenarioFile, "ok")
    await adapter.reply("rewarm", makeCtx({ nativeId }))
    const pidBeforePlan = adapter.processes!()[0]!.pid
    writeFileSync(scenarioFile, "plan_model")
    const eventsPlanErr: AgentEvent[] = []
    await expect(adapter.reply("plan", makeCtx({ nativeId, emit: (e) => { eventsPlanErr.push(e) } }))).rejects.toThrow(
      /Antigravity failed to construct executor: plan model not specified/i,
    )
    expect(eventsPlanErr.filter((e) => e.type === "text")).toEqual([])
    const deadDeadline = Date.now() + 3000
    while (Date.now() < deadDeadline && adapter.processes!().some((p) => p.pid === pidBeforePlan)) {
      await Bun.sleep(20)
    }
    expect(adapter.processes!().some((p) => p.pid === pidBeforePlan)).toBe(false)

    // 4. Quota limit via noteLimit replaces the idle process on the next turn.
    writeFileSync(scenarioFile, "ok")
    await adapter.reply("warm", makeCtx({ nativeId }))
    const pidBeforeQuota = adapter.processes!()[0]!.pid
    writeFileSync(scenarioFile, "quota")
    const eventsQuota: AgentEvent[] = []
    await expect(adapter.reply("spend", makeCtx({ nativeId, emit: (e) => { eventsQuota.push(e) } }))).rejects.toThrow(
      /Antigravity: Third-party quota reached\..*Resets in 20h31m42s\./,
    )
    expect(eventsQuota.filter((e) => e.type === "text")).toEqual([])
    writeFileSync(scenarioFile, "ok")
    await adapter.reply("after-quota", makeCtx({ nativeId }))
    const replacedDeadline = Date.now() + 3000
    while (Date.now() < replacedDeadline && adapter.processes!().some((p) => p.pid === pidBeforeQuota)) {
      await Bun.sleep(20)
    }
    expect(adapter.processes!().some((p) => p.pid === pidBeforeQuota)).toBe(false)

    // 5. End-to-end SessionService: quota error writes structured error card, resetsAt, limitRecovery, and failed turn.
    const store = new Store(":memory:")
    const frames: Frame[] = []
    const service = new SessionService(store, adapter, (frame) => frames.push(frame), { workspaceRoot: dir })
    try {
      writeFileSync(scenarioFile, "quota")
      const sessionId = store.createSession({ title: "agy quota", agent: "antigravity", cwd: dir }).id
      const sentBefore = Date.now()
      await service.invoke("message.send", { sessionId, text: "hit quota" }, "s")
      const waitDeadline = Date.now() + 5000
      while (
        Date.now() < waitDeadline &&
        !frames.some((f) => f.name === "message.append" && (f.payload as { kind?: string } | undefined)?.kind === "error")
      ) {
        await Bun.sleep(20)
      }
      const errPayload = frames.find(
        (f) => f.name === "message.append" && (f.payload as { kind?: string } | undefined)?.kind === "error",
      )?.payload as {
        kind?: string
        text?: string
        error?: { code?: string; resetsAt?: number }
        limitRecovery?: { resetsAt?: number; action?: string }
      } | undefined
      const expectedOffsetMs = (20 * 3600 + 31 * 60 + 42) * 1000
      expect(errPayload?.kind).toBe("error")
      expect(errPayload?.error?.code).toBe("usage_limit")
      expect(typeof errPayload?.error?.resetsAt).toBe("number")
      expect(errPayload!.error!.resetsAt!).toBeGreaterThanOrEqual(sentBefore + expectedOffsetMs)
      expect(errPayload!.error!.resetsAt!).toBeLessThanOrEqual(Date.now() + expectedOffsetMs + 5000)
      expect(errPayload?.limitRecovery?.resetsAt).toBe(errPayload?.error?.resetsAt)
      const turnDeadline = Date.now() + 3000
      while (Date.now() < turnDeadline && store.latestVisibleTurn(sessionId)?.phase !== "failed") {
        await Bun.sleep(20)
      }
      expect(store.latestVisibleTurn(sessionId)?.phase).toBe("failed")
      const rawTextBubbles = frames.filter(
        (f) =>
          f.name === "message.append" &&
          (f.payload as { kind?: string; role?: string } | undefined)?.kind === "text" &&
          (f.payload as { role?: string } | undefined)?.role === "assistant",
      )
      expect(rawTextBubbles).toEqual([])

      // 6. End-to-end SessionService: in-band auth error surfaces auth_required error card.
      const authFramesStart = frames.length
      writeFileSync(scenarioFile, "auth_error")
      const authSessionId = store.createSession({ title: "agy auth", agent: "antigravity", cwd: dir }).id
      await service.invoke("message.send", { sessionId: authSessionId, text: "hi" }, "s-auth")
      const authDeadline = Date.now() + 5000
      while (
        Date.now() < authDeadline &&
        !frames.slice(authFramesStart).some((f) => f.name === "message.append" && (f.payload as { kind?: string } | undefined)?.kind === "error")
      ) {
        await Bun.sleep(20)
      }
      const authPayload = frames.slice(authFramesStart).find(
        (f) => f.name === "message.append" && (f.payload as { kind?: string } | undefined)?.kind === "error",
      )?.payload as { error?: { code?: string; command?: string } } | undefined
      expect(authPayload?.error).toEqual({ code: "auth_required", command: "agy acp --login" })
    } finally {
      await service.shutdown()
      store.close()
    }
  })

  test("availableModels-only ACP routes model switches via session/set_model and supports revert", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-set-model-"))
    const script = join(dir, "fake-set-model.ts")
    const callsLog = join(dir, "calls.jsonl")
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
const callsPath = ${JSON.stringify(callsLog)};
const send = (m: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(m as object) }) + "\\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method) appendFileSync(callsPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "ModelsOnly", version: "1.0.0" }, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    } else if (msg.method === "session/new") {
      send({ id: msg.id, result: { sessionId: "m-1", models: { currentModelId: "alpha", availableModels: [
        { modelId: "alpha", name: "Alpha" },
        { modelId: "beta", name: "Beta" },
      ] } } });
    } else if (msg.method === "session/set_model") {
      send({ id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const spec: AgentSpec = {
      id: "models-only",
      label: "ModelsOnly",
      transport: "acp",
      experimental: false,
      capabilities: {
        reasoning: true,
        steer: false,
        interrupt: true,
        plan: false,
        question: false,
        usage: "none",
        models: "dynamic",
        efforts: false,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK]),
      },
    }
    const adapter = createAcpCoreAdapter({ spec, command: [process.execPath, script] })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    const makeCtx = (overrides: Partial<AdapterContext> = {}): AdapterContext => ({
      sessionId: "s-only",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: () => {},
      askPermission: async () => "allow_once",
      askQuestion: async () => null,
      ...overrides,
    })

    await adapter.reply("switch", makeCtx({ model: "beta" }))
    await expect(adapter.reply("bad", makeCtx({ nativeId: "m-1", model: "nope" }))).rejects.toThrow(/does not offer model "nope"/)
    await adapter.reply("revert", makeCtx({ nativeId: "m-1" }))
    const sent = readFileSync(callsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: { modelId?: string } })
      .filter((m) => m.method === "session/set_model")
    expect(sent.map((m) => m.params?.modelId)).toEqual(["beta", "alpha"])
  })

  test("degraded generic ACP lazily captures openValues, heals thought_level, poisons failed recovery, and normalizes cross-model effort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-generic-degraded-"))
    const script = join(dir, "fake-gen-deg.ts")
    const modeFile = join(dir, "mode.txt")
    const callsLog = join(dir, "calls.jsonl")
    writeFileSync(modeFile, "ok")
    writeFileSync(
      script,
      `import { appendFileSync, readFileSync } from "node:fs";
const mode = () => readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const callsPath = ${JSON.stringify(callsLog)};
const send = (m: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(m as object) }) + "\\n");
const full = (model = "alpha", level = "high") => [
  { id: "model", category: "model", type: "select", currentValue: model, options: [{ value: "alpha", name: "Alpha" }, { value: "beta", name: "Beta" }] },
  { id: "thought_level", category: "thought_level", type: "select", currentValue: level, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
];
const restricted = [
  { id: "model", category: "model", type: "select", currentValue: "beta", options: [{ value: "alpha", name: "Alpha" }, { value: "beta", name: "Beta" }] },
  { id: "thought_level", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }] },
];
const degraded = [{ id: "mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }];
let n = 0;
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method) appendFileSync(callsPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "GenDeg", version: "1.0.0" }, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    } else if (msg.method === "session/new") {
      n += 1;
      if (n === 1) send({ id: msg.id, result: { sessionId: "gd-1", configOptions: full("alpha", "high") } });
      else if (mode() === "cross") send({ id: msg.id, result: { sessionId: "gd-" + n, configOptions: restricted } });
      else send({ id: msg.id, result: { sessionId: "gd-" + n, configOptions: degraded } });
    } else if (msg.method === "session/set_config_option") {
      if (mode() === "fail_recover") send({ id: msg.id, error: { code: -32001, message: "upstream unavailable" } });
      else send({ id: msg.id, result: { configOptions: full(msg.params.configId === "model" ? msg.params.value : "alpha", msg.params.configId === "thought_level" ? msg.params.value : "high") } });
    } else if (msg.method === "session/prompt") {
      send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const spec: AgentSpec = {
      id: "gen-deg",
      label: "GenDeg",
      transport: "acp",
      experimental: false,
      capabilities: {
        reasoning: true,
        steer: false,
        interrupt: true,
        plan: false,
        question: false,
        usage: "none",
        models: "dynamic",
        efforts: true,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK]),
      },
    }
    const adapter = createAcpCoreAdapter({ spec, command: [process.execPath, script] })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    const makeCtx = (overrides: Partial<AdapterContext> = {}): AdapterContext => ({
      sessionId: "gd-r",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: () => {},
      askPermission: async () => "allow_once",
      askQuestion: async () => null,
      ...overrides,
    })

    // Seed lastConfig with alpha/beta + low/high.
    await adapter.reply("seed", makeCtx({ sessionId: "gd-r1" }))

    // Degraded session heals both model and thought_level.
    await adapter.reply("heal", makeCtx({ sessionId: "gd-r2", model: "beta", effort: "low" }))
    const sent = readFileSync(callsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string; params?: { configId?: string; value?: string } }).filter((m) => m.method === "session/set_config_option")
    expect(sent.map((m) => [m.params?.configId, m.params?.value])).toEqual([["model", "beta"], ["thought_level", "low"]])

    // Cross-model known effort ("high") falls back to default and emits selectionNormalized; unknown ("imaginary") still rejects.
    writeFileSync(modeFile, "cross")
    const crossEvents: AgentEvent[] = []
    await adapter.reply("cross", makeCtx({ sessionId: "gd-r3", model: "beta", effort: "high", emit: (e) => { crossEvents.push(e) } }))
    expect(crossEvents.some((e) => e.type === "selectionNormalized" && e.effort === "")).toBe(true)
    await expect(adapter.reply("bogus", makeCtx({ sessionId: "gd-r4", model: "beta", effort: "imaginary" }))).rejects.toThrow(/does not offer thought_level/)

    // Failed degraded recovery RPC poisons and closes the connection.
    writeFileSync(modeFile, "fail_recover")
    const beforePids = adapter.processes!().map((p) => p.pid)
    await expect(adapter.reply("fail", makeCtx({ sessionId: "gd-r5", model: "beta" }))).rejects.toThrow(/upstream unavailable/)
    const deadDeadline = Date.now() + 3000
    while (Date.now() < deadDeadline && adapter.processes!().some((p) => beforePids.includes(p.pid))) {
      await Bun.sleep(20)
    }
    expect(adapter.processes!().filter((p) => beforePids.includes(p.pid)).length).toBe(0)
  })

  test("generic ACP preserves model options across partial updates, replaces modelMeta, heals degraded sessions, and resets on forgetDetect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-generic-resilience-"))
    const script = join(dir, "fake-generic.ts")
    const callsLog = join(dir, "calls.jsonl")
    const modeFile = join(dir, "phase.txt")
    writeFileSync(modeFile, "1")
    writeFileSync(
      script,
      `import { appendFileSync, readFileSync } from "node:fs";
const send = (m: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(m as object) }) + "\\n");
let buf = "";
const phase = () => readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const healthyConfig = (withEffort: boolean, current = "alpha") => [
  { id: "model", category: "model", type: "select", currentValue: current, options: [
    { value: "alpha", name: "Alpha" }, { value: "beta", name: "Beta" },
  ] },
  ...(withEffort ? [{ id: "thought_level", category: "thought_level", type: "select", currentValue: "high", options: [
    { value: "low", name: "Low" }, { value: "high", name: "High" },
  ] }] : []),
  { id: "mode", category: "mode", type: "select", currentValue: "default", options: [
    { value: "default", name: "Default" },
  ] },
];
const degradedConfig = [
  { id: "mode", category: "mode", type: "select", currentValue: "default", options: [
    { value: "default", name: "Default" },
  ] },
];
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(msg) + "\\n");
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "generic", version: "1.0.0" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
    } else if (msg.method === "session/new") {
      const p = phase();
      if (p === "1") {
        send({ id: msg.id, result: {
          sessionId: "g-1",
          models: { currentModelId: "alpha", availableModels: [
            { modelId: "alpha", name: "Alpha", _meta: { reasoningEfforts: [{ value: "low" }, { value: "high", default: true }] } },
            { modelId: "old-model", name: "Old Model" },
          ] },
          configOptions: healthyConfig(true, "alpha"),
        } });
      } else if (p === "2") {
        send({ id: msg.id, result: {
          sessionId: "g-2",
          models: { currentModelId: "beta", availableModels: [
            { modelId: "alpha", name: "Alpha", _meta: { reasoningEfforts: [{ value: "low" }] } },
          ] },
          configOptions: [
            ...healthyConfig(false, "beta"),
            { id: "thought_level", category: "thought_level", type: "select", currentValue: "", options: [] },
          ],
        } });
      } else if (p === "4") {
        send({ id: msg.id, result: {
          sessionId: "g-4",
          configOptions: [
            { id: "model", category: "model", type: "select", options: [
              { value: "alpha", name: "Alpha" }, { value: "beta", name: "Beta" },
            ] },
          ],
        } });
      } else {
        send({ id: msg.id, result: {
          sessionId: "g-3",
          configOptions: degradedConfig,
        } });
      }
    } else if (msg.method === "session/set_config_option") {
      send({ id: msg.id, result: { configOptions: healthyConfig(true, msg.params.value) } });
    } else if (msg.method === "session/prompt") {
      if (phase() === "1") {
        send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "config_option_update", configOptions: degradedConfig } } });
      }
      send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const spec: AgentSpec = {
      id: "generic",
      label: "Generic",
      transport: "acp",
      experimental: false,
      capabilities: {
        reasoning: true,
        steer: false,
        interrupt: true,
        plan: false,
        question: false,
        usage: "none",
        models: "dynamic",
        efforts: true,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK]),
      },
    }
    let credStamp = 0
    const adapter = createAcpCoreAdapter({
      spec,
      command: [process.execPath, script],
      sessionModelCatalog: true,
      credentialStamp: () => credStamp,
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    const makeCtx = (overrides: Partial<AdapterContext> = {}): AdapterContext => ({
      sessionId: "s",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: () => {},
      askPermission: async () => "allow_once",
      askQuestion: async () => null,
      ...overrides,
    })

    // Phase 1: healthy session + degraded config_option_update must not clobber lastConfig.
    const p1 = await adapter.prepareModels!({ sessionId: "s1", cwd: dir, permissionMode: "ask" })
    await adapter.reply("first", makeCtx({ sessionId: "s1", nativeId: p1.nativeId }))
    expect((await adapter.listModels!()).map((m) => m.id)).toEqual(["alpha", "beta"])

    // Async credential stamp settling (0 -> mtime) must not spuriously wipe cached catalog state.
    credStamp = Date.now()
    expect((await adapter.listModels!()).map((m) => m.id)).toEqual(["alpha", "beta"])

    // Phase 2: no-effort session replaces modelMeta (old-model dropped, alpha loses high) and keeps shared efforts without defaultEffort on beta.
    writeFileSync(modeFile, "2")
    const p2 = await adapter.prepareModels!({ sessionId: "s2", cwd: dir, permissionMode: "ask" })
    const afterP2 = await adapter.listModels!()
    const beta = afterP2.find((m) => m.id === "beta")!
    expect(beta.efforts).toEqual(["low", "high"])
    expect(beta.defaultEffort).toBeUndefined()
    expect(afterP2.find((m) => m.id === "alpha")?.efforts).toEqual(["low"])
    expect(p2.models.map((m) => m.id)).toEqual(["beta", "alpha"])

    // Phase 3: degraded live session validates invalid model and heals via set_config_option for a valid model.
    writeFileSync(modeFile, "3")
    await expect(adapter.reply("bad", makeCtx({ sessionId: "s3", model: "nope" }))).rejects.toThrow(/does not offer model "nope"/)
    await adapter.reply("heal", makeCtx({ sessionId: "s4", model: "beta" }))
    const sent = readFileSync(callsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: { configId?: string; value?: string } })
      .filter((msg) => msg.method === "session/set_config_option")
    expect(sent.map((msg) => [msg.params?.configId, msg.params?.value])).toEqual([["model", "beta"]])

    // Phase 4: selectable model option omitting currentValue clears stale defaultModelId instead of synthesizing BYOK.
    writeFileSync(modeFile, "4")
    const p4 = await adapter.prepareModels!({ sessionId: "s5", cwd: dir, permissionMode: "ask" })
    expect(p4.models.some((m) => m.isDefault)).toBe(false)

    // forgetDetect clears cached catalog state completely.
    adapter.forgetDetect!()
    expect(await adapter.listModels!()).toEqual([])
  })

  test("closes unfinished auto compaction when turn aborts before auto_compact_completed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-compact-abort-"))
    const script = join(dir, "agent.ts")
    writeFileSync(
      script,
      `
const send = (m: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(m as object) }) + "\\n");
let buf = "";
let pendingPromptId: number | undefined;
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "generic", version: "1.0.0" }, agentCapabilities: { loadSession: true } } });
    } else if (msg.method === "session/new") {
      send({ id: msg.id, result: { sessionId: "c-1" } });
    } else if (msg.method === "session/prompt") {
      pendingPromptId = msg.id;
      send({ method: "session/update", params: { sessionId: "c-1", update: { sessionUpdate: "auto_compact_started", tokens_used: 120000, context_window: 200000 } } });
    } else if (msg.method === "session/cancel") {
      if (pendingPromptId !== undefined) {
        send({ id: pendingPromptId, result: { stopReason: "cancelled" } });
        pendingPromptId = undefined;
      }
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const adapter = createAcpCoreAdapter({
      spec: {
        id: "generic",
        label: "Generic",
        transport: "acp",
        experimental: false,
        capabilities: {
          reasoning: true,
          steer: false,
          interrupt: true,
          plan: false,
          question: false,
          usage: "none",
          models: "dynamic",
          efforts: false,
          modesNamedByAgent: true,
          historyPaging: "whole",
          ...capabilityModes([ACP_ASK]),
        },
      },
      command: [process.execPath, script],
      cancelGraceMs: 500,
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    const events: AgentEvent[] = []
    const ac = new AbortController()
    const run = adapter.reply("go", {
      sessionId: "s-c1",
      cwd: dir,
      permissionMode: "ask",
      signal: ac.signal,
      emit: (e) => {
        events.push(e)
        if (e.type === "compaction" && e.state === "running") ac.abort()
      },
      askPermission: async () => "allow_once",
      askQuestion: async () => null,
    })
    await run
    const compactions = events.filter((e): e is Extract<AgentEvent, { type: "compaction" }> => e.type === "compaction")
    expect(compactions).toHaveLength(2)
    expect(compactions[0]).toMatchObject({ state: "running", trigger: "auto", tokensBefore: 120000, contextSize: 200000 })
    expect(compactions[1]).toMatchObject({ id: compactions[0]!.id, state: "done", trigger: "auto" })
  })

  test("ignores duplicate auto_compact_started while a compaction is already open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-acp-compact-dup-"))
    const script = join(dir, "agent.ts")
    writeFileSync(
      script,
      `
const send = (m: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(m as object) }) + "\\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "generic", version: "1.0.0" }, agentCapabilities: { loadSession: true } } });
    } else if (msg.method === "session/new") {
      send({ id: msg.id, result: { sessionId: "c-2" } });
    } else if (msg.method === "session/prompt") {
      send({ method: "session/update", params: { sessionId: "c-2", update: { sessionUpdate: "auto_compact_started", tokens_used: 90000, context_window: 200000 } } });
      send({ method: "session/update", params: { sessionId: "c-2", update: { sessionUpdate: "auto_compact_started", tokens_used: 91000, context_window: 200000 } } });
      send({ method: "session/update", params: { sessionId: "c-2", update: { sessionUpdate: "auto_compact_completed", tokens_before: 90000, tokens_after: 12000 } } });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const adapter = createAcpCoreAdapter({
      spec: {
        id: "generic",
        label: "Generic",
        transport: "acp",
        experimental: false,
        capabilities: {
          reasoning: true,
          steer: false,
          interrupt: true,
          plan: false,
          question: false,
          usage: "none",
          models: "dynamic",
          efforts: false,
          modesNamedByAgent: true,
          historyPaging: "whole",
          ...capabilityModes([ACP_ASK]),
        },
      },
      command: [process.execPath, script],
    })
    cleanups.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })
    const events: AgentEvent[] = []
    await adapter.reply("go", {
      sessionId: "s-c2",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: (e) => {
        events.push(e)
      },
      askPermission: async () => "allow_once",
      askQuestion: async () => null,
    })
    const compactions = events.filter((e): e is Extract<AgentEvent, { type: "compaction" }> => e.type === "compaction")
    expect(compactions).toHaveLength(2)
    expect(compactions[0]).toMatchObject({ state: "running", trigger: "auto", tokensBefore: 90000 })
    expect(compactions[1]).toMatchObject({ id: compactions[0]!.id, state: "done", trigger: "auto", tokensBefore: 90000, tokensAfter: 12000 })
  })
})
