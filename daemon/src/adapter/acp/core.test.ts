import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAcpCoreAdapter } from "./core"
import { DEFAULT_ACP_DIALECT } from "./dialect"
import { builtinAcpDialect } from "./dialects"
import { ACP_ASK, ACP_PLAN, capabilityModes } from "../modes"
import { BackgroundListSkipped, type AdapterContext, type AgentAdapter, type AgentEvent, type AgentSpec } from "../types"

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
})
