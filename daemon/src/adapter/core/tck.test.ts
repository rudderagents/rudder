import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createAcpCoreAdapter } from "../acp/core"
import { DEFAULT_ACP_DIALECT } from "../acp/dialect"
import { createClaudeAdapter } from "../claude"
import { createCodexAdapter } from "../codex"
import { BUILTIN_AGENTS, BUILTIN_AGENT_META, createAdapterRegistry } from "../index"
import { ACP_ASK, ACP_PLAN, capabilityModes } from "../modes"
import type { AgentSpec } from "../types"
import { createZCodeAdapter } from "../zcode"
import {
  assertFollowupTurnClean,
  assertTurnSettled,
  assertUsageMatchesCapability,
  defineProcessSupervisionTck,
  runAdapterTurn,
  validateManifest,
} from "./tck"

const FIXTURES = join(import.meta.dir, "..", "fixtures")
const FAKE_ACP = join(FIXTURES, "acp", "fake-agent.ts")

describe("AgentManifest & Registry Integrity", () => {
  test("every built-in manifest passes structural validation and has 1:1 BUILTIN_AGENT_META coverage", () => {
    const ids = BUILTIN_AGENTS.map((m) => m.spec.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(Object.keys(BUILTIN_AGENT_META).sort()).toEqual([...ids].sort())
    for (const manifest of BUILTIN_AGENTS) {
      expect(validateManifest(manifest)).toEqual([])
      expect(manifest.source).toBe("builtin")
    }
  })

  test("registry exposes manifest behavior flags and consolidated upgrade hints in both live and fake modes", () => {
    for (const mode of ["live", "fake"] as const) {
      const registry = createAdapterRegistry(mode)
      expect(registry.get("claude")?.manifest).toEqual({ rewindTracksResumeAt: true, usesLegacyDefaultModel: true })
      expect(registry.get("qwen")?.manifest).toEqual({ externalListNeedsWorkspaceScan: true })
      expect(registry.get("pi")?.manifest).toEqual({ compactionTokensAfterIsEstimate: true })
      expect(registry.get("grok")?.manifest).toBeUndefined()
    }
  })

  test("registry sets Antigravity process tree RSS soft/hard limits to 4 GiB / 8 GiB", () => {
    const GiB = 1024 ** 3
    expect(createAdapterRegistry("live").get("antigravity")?.runtimePolicy).toEqual({
      memorySoftBytes: 4 * GiB,
      memoryHardBytes: 8 * GiB,
    })
  })

  test("registry sets Codex process tree RSS soft/hard limits to 4 GiB / 10 GiB", () => {
    const GiB = 1024 ** 3
    expect(createAdapterRegistry("live").get("codex")?.runtimePolicy).toEqual({
      memorySoftBytes: 4 * GiB,
      memoryHardBytes: 10 * GiB,
    })
  })

  test("agents declaring recorded fixtures match core capability expectations", () => {
    for (const manifest of BUILTIN_AGENTS) {
      const recordedDir = join(FIXTURES, manifest.spec.id, "recorded")
      if (!existsSync(recordedDir)) continue
      const recordings = new Set(readdirSync(recordedDir).map((f) => f.replace(/\.jsonl$/, "")))
      expect(recordings.size).toBeGreaterThan(0)
      if (!["gemini", "antigravity", "zcode"].includes(manifest.spec.id)) {
        expect(recordings.has("turn-ok")).toBe(true)
      }
    }
  })
})

describe("Capability & Protocol TCK · Pure ACP Core", () => {
  test("executes generic turn, followup, abort, and capability usage invariants without dialects", async () => {
    const customSpec: AgentSpec = {
      id: "tck-generic-acp",
      label: "TCK Generic ACP",
      transport: "acp",
      experimental: true,
      monogram: "T",
      brandColorHint: "slate",
      capabilities: {
        reasoning: true,
        steer: false,
        interrupt: true,
        plan: true,
        question: false,
        usage: "context",
        models: "dynamic",
        efforts: false,
        modesNamedByAgent: true,
        historyPaging: "whole",
        ...capabilityModes([ACP_ASK, ACP_PLAN]),
      },
    }
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const scratch = mkdtempSync(join(tmpdir(), "rudder-tck-proto-"))
    const scenario = join(scratch, "scenario.json")
    writeFileSync(
      scenario,
      JSON.stringify({
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "TCK Generic", version: "1.0.0" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        },
        newSession: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } },
        turns: {
          hello: [
            { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Generic ACP reply" } } },
            { update: { sessionUpdate: "usage_update", used: 120, size: 1000 } },
            { result: { stopReason: "end_turn" } },
          ],
          "follow-up": [
            { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Generic ACP followup" } } },
            { update: { sessionUpdate: "usage_update", used: 240, size: 1000 } },
            { result: { stopReason: "end_turn" } },
          ],
        },
      }),
    )
    const adapter = createAcpCoreAdapter({
      spec: customSpec,
      dialect: DEFAULT_ACP_DIALECT,
      command: [process.execPath, FAKE_ACP, scenario, join(scratch, "rpc.jsonl")],
      cancelGraceMs: 250,
    })
    try {
      const first = await runAdapterTurn(adapter, "hello")
      expect(first.error).toBeUndefined()
      expect(first.texts.length).toBeGreaterThan(0)
      assertTurnSettled(first.events)
      assertUsageMatchesCapability("context", first.events)
      await assertFollowupTurnClean(adapter, first, "hello")
    } finally {
      await adapter.dispose?.()
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

defineProcessSupervisionTck("ACP Core", (dir) => {
  const bin = join(dir, "custom-acp-cli")
  const log = join(dir, "rpc.jsonl")
  const spawnsFile = join(dir, "spawns.txt")

  const writeScenario = (version: string) => {
    const file = join(dir, `scenario-${version}.json`)
    writeFileSync(
      file,
      JSON.stringify({
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "TCK ACP Agent", version },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } },
        },
        newSession: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } },
        listPages: [[{ sessionId: "ext-1", cwd: dir, title: `from-${version}`, updatedAt: new Date().toISOString() }]],
        turns: {
          askOnce: [
            {
              request: {
                method: "session/request_permission",
                params: {
                  toolCall: { toolCallId: "t-1", kind: "execute", title: "Run" },
                  options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
                },
              },
            },
            { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok-${version}` } } },
            { result: { stopReason: "end_turn" } },
          ],
          hello: [
            { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok-${version}` } } },
            { result: { stopReason: "end_turn" } },
          ],
        },
      }),
    )
    return file
  }

  const writeWrapper = (scenarioPath: string) => {
    writeFileSync(
      bin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_ACP)} ${JSON.stringify(scenarioPath)} ${JSON.stringify(log)} "$@"\n`,
      { mode: 0o755 },
    )
    chmodSync(bin, 0o755)
    utimesSync(bin, 1_000, 1_000)
  }

  const hangScript = join(dir, "hang-acp.ts")
  writeFileSync(
    hangScript,
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnsFile)}, process.pid + "\\n");
const spawnNo = readFileSync(${JSON.stringify(spawnsFile)}, "utf8").trim().split("\\n").length;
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
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "TCK ACP", version: "1.0.0" }, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } } } });
    } else if (msg.method === "session/list") {
      listCalls += 1;
      if (spawnNo === 1 && listCalls === 2) continue;
      send({ id: msg.id, result: { sessions: [{ sessionId: "ext-" + spawnNo, cwd: ${JSON.stringify(dir)}, title: "ok", updatedAt: new Date().toISOString() }], nextCursor: null } });
    } else if (msg.method === "session/resume") {
      send({ id: msg.id, result: {} });
    }
  }
}`,
  )

  const v1 = writeScenario("1.0.0")
  writeWrapper(v1)

  const spec: AgentSpec = {
    id: "tck-acp",
    label: "TCK ACP",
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
      ...capabilityModes([ACP_ASK]),
    },
  }

  return {
    busyTurnPrompt: "askOnce",
    approveChoice: "allow_once",
    controlTimeoutRetriesAutomatically: true,
    createAdapter({ variant, lifecycleLog, diskVersion, runtimePolicy, requestTimeoutMs }) {
      const command = variant === "hang_control" ? [process.execPath, hangScript] : [bin]
      return createAcpCoreAdapter({
        spec,
        dialect: DEFAULT_ACP_DIALECT,
        command,
        idleCloseMs: 25,
        cancelGraceMs: 250,
        diskVersion,
        lifecycleLog,
        runtimePolicy,
        requestTimeoutMs,
        listTimeoutMs: runtimePolicy?.listTimeoutMs ?? requestTimeoutMs,
      })
    },
    upgradeBinary(nextVersion) {
      writeWrapper(writeScenario(nextVersion))
    },
    async triggerUpgradeCheck(adapter) {
      await adapter.listExternal!({ since: 0, limit: 10 })
    },
    async warmupControl(adapter) {
      await adapter.listExternal!({ since: 0, limit: 10 })
    },
    async triggerControlTimeout(adapter) {
      await adapter.listExternal!({ since: 0, limit: 10 })
    },
  }
})

defineProcessSupervisionTck("Codex", (dir) => {
  const bin = join(dir, "codex-cli")
  const spawnsFile = join(dir, "spawns.txt")

  const writeCodex = (version: string) => {
    const file = join(dir, `codex-${version}.ts`)
    writeFileSync(
      file,
      `const dec = new TextDecoder();
let buf = "";
let turns = 0;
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
      send({ id: msg.id, result: { userAgent: "codex/" + ${JSON.stringify(version)}, version: ${JSON.stringify(version)}, codexHome: ${JSON.stringify(dir)} } });
    } else if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: "thr-1", cwd: ${JSON.stringify(dir)}, status: { type: "idle" }, turns: [] } } });
      send({ method: "thread/started", params: { thread: { id: "thr-1" } } });
    } else if (msg.method === "thread/resume") {
      send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
    } else if (msg.method === "turn/start") {
      turns += 1;
      const turnId = "turn-" + turns;
      send({ id: msg.id, result: { turn: { id: turnId, items: [], status: "inProgress", error: null } } });
      send({ method: "turn/started", params: { threadId: msg.params.threadId, turn: { id: turnId, items: [], status: "inProgress", error: null } } });
      if (msg.params.input?.[0]?.text === "askOnce") {
        send({ id: 900 + turns, method: "item/commandExecution/requestApproval", params: { threadId: msg.params.threadId, turnId, itemId: "cmd-1", command: "echo ok" } });
      } else {
        send({ method: "item/completed", params: { threadId: msg.params.threadId, turnId, item: { type: "agentMessage", id: "m-" + turns, text: "ok-" + ${JSON.stringify(version)} } } });
        send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "completed", error: null } } });
      }
    } else if (msg.id >= 900 && msg.result) {
      send({ method: "item/completed", params: { threadId: "thr-1", turnId: "turn-1", item: { type: "agentMessage", id: "m-1", text: "approved" } } });
      send({ method: "turn/completed", params: { threadId: "thr-1", turn: { id: "turn-1", status: "completed", error: null } } });
    } else if (msg.method === "thread/list") {
      send({ id: msg.id, result: { data: [{ id: "ext-1", cwd: ${JSON.stringify(dir)}, name: "from-" + ${JSON.stringify(version)}, updatedAt: Math.floor(Date.now() / 1000) }], nextCursor: null } });
    }
  }
}`,
    )
    return file
  }

  const writeWrapper = (script: string) => {
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 })
    chmodSync(bin, 0o755)
    utimesSync(bin, 1_000, 1_000)
  }

  const hangScript = join(dir, "hang-codex.ts")
  writeFileSync(
    hangScript,
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnsFile)}, process.pid + "\\n");
const spawnNo = readFileSync(${JSON.stringify(spawnsFile)}, "utf8").trim().split("\\n").length;
let listCount = 0;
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
      send({ id: msg.id, result: { userAgent: "codex/1.0.0", version: "1.0.0", codexHome: ${JSON.stringify(dir)} } });
    } else if (msg.method === "thread/list") {
      listCount += 1;
      if (spawnNo === 1 && listCount === 2) continue;
      send({ id: msg.id, result: { data: [{ id: "ext-" + spawnNo, cwd: ${JSON.stringify(dir)}, name: "ok", updatedAt: Math.floor(Date.now() / 1000) }], nextCursor: null } });
    }
  }
}`,
  )

  writeWrapper(writeCodex("1.0.0"))
  const spec = BUILTIN_AGENTS.find((m) => m.spec.id === "codex")!.spec

  return {
    busyTurnPrompt: "askOnce",
    approveChoice: "accept",
    controlTimeoutRetriesAutomatically: true,
    createAdapter({ variant, lifecycleLog, diskVersion, runtimePolicy, requestTimeoutMs }) {
      const command = variant === "hang_control" ? [process.execPath, hangScript] : [bin]
      return createCodexAdapter({
        spec,
        command,
        diskVersion,
        lifecycleLog,
        runtimePolicy,
        requestTimeoutMs,
        listTimeoutMs: runtimePolicy?.listTimeoutMs ?? requestTimeoutMs,
        lockHolders: async () => new Map(),
      })
    },
    upgradeBinary(nextVersion) {
      writeWrapper(writeCodex(nextVersion))
    },
    async triggerUpgradeCheck(adapter) {
      await adapter.listExternal!({ since: 0, limit: 10 })
    },
    async warmupControl(adapter) {
      await adapter.listExternal!({ since: 0, limit: 10 })
    },
    async triggerControlTimeout(adapter) {
      await adapter.listExternal!({ since: 0, limit: 10 })
    },
  }
})

defineProcessSupervisionTck("Claude", (dir) => {
  const watched = join(dir, "claude-bin")
  writeFileSync(watched, "v1")
  utimesSync(watched, 1_000, 1_000)
  const spawnsFile = join(dir, "claude-spawns.txt")
  let ver = "1.0.0"

  const mockScript = join(dir, "mock-claude.ts")
  writeFileSync(
    mockScript,
    `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const spawnsFile = ${JSON.stringify(spawnsFile)};
appendFileSync(spawnsFile, process.pid + "\\n");
const spawnNo = readFileSync(spawnsFile, "utf8").trim().split("\\n").length;
const hangModel = args.includes("--tck-hang");
const resumeIdx = args.indexOf("--resume");
const sidIdx = args.indexOf("--session-id");
const sid = (resumeIdx >= 0 ? args[resumeIdx + 1] : args[sidIdx + 1]) || "sid-1";
const ver = process.env.TCK_CLAUDE_VER || "1.0.0";
const dec = new TextDecoder();
let buf = "";
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
write({ type: "system", subtype: "init", session_id: sid, claude_code_version: ver, permissionMode: "default", capabilities: [] });
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "control_request") {
      if (hangModel && spawnNo === 1 && msg.request?.subtype === "set_model") continue;
      const resp = msg.request?.subtype === "initialize" ? { commands: [], session_state: "idle" } : {};
      write({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: resp } });
    } else if (msg.type === "user") {
      const text = msg.message?.content?.[0]?.text || msg.message?.content || "";
      if (text === "hold") {
        write({ type: "system", subtype: "session_state_changed", state: "running" });
        write({ type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo ok" }, tool_use_id: "tu-1" } });
      } else {
        write({ type: "system", subtype: "session_state_changed", state: "running" });
        write({ type: "assistant", message: { role: "assistant", id: "m-" + spawnNo, content: [{ type: "text", text: "ok-" + ver }] } });
        write({ type: "result", subtype: "success", is_error: false, result: "ok-" + ver, total_cost_usd: 0.01 });
        write({ type: "system", subtype: "session_state_changed", state: "idle" });
      }
    } else if (msg.type === "control_response" && msg.response?.request_id === "perm-1") {
      write({ type: "assistant", message: { role: "assistant", id: "m-perm", content: [{ type: "text", text: "done" }] } });
      write({ type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.01 });
      write({ type: "system", subtype: "session_state_changed", state: "idle" });
    }
  }
}`,
  )

  process.env.TCK_CLAUDE_VER = ver
  const spec = BUILTIN_AGENTS.find((m) => m.spec.id === "claude")!.spec
  let warmedNativeId: string | undefined

  return {
    busyTurnPrompt: "hold",
    approveChoice: "allow",
    controlTimeoutRetriesAutomatically: true,
    createAdapter({ variant, lifecycleLog, diskVersion, runtimePolicy, requestTimeoutMs }) {
      return createClaudeAdapter({
        spec,
        command: process.execPath,
        args: (base) => [mockScript, ...(variant === "hang_control" ? ["--tck-hang"] : []), ...base],
        watchedBinaryFiles: () => [watched],
        diskVersion,
        lifecycleLog,
        runtimePolicy,
        requestTimeoutMs,
      })
    },
    upgradeBinary(nextVersion) {
      ver = nextVersion
      process.env.TCK_CLAUDE_VER = nextVersion
      writeFileSync(watched, `bin-${nextVersion}`)
    },
    async warmupControl(adapter) {
      const r1 = await runAdapterTurn(adapter, "hello", { cwd: dir, model: "model-a" })
      expect(r1.error).toBeUndefined()
      warmedNativeId = r1.nativeId
    },
    async triggerControlTimeout(adapter) {
      const r2 = await runAdapterTurn(adapter, "switch-model", { cwd: dir, nativeId: warmedNativeId, model: "model-b" })
      expect(r2.error).toBeUndefined()
    },
    dispose() {
      delete process.env.TCK_CLAUDE_VER
    },
  }
})

defineProcessSupervisionTck("ZCode", (dir) => {
  const watched = join(dir, "zcode-bin")
  writeFileSync(watched, "v1")
  utimesSync(watched, 1_000, 1_000)

  const script = join(dir, "mock-zcode.ts")
  writeFileSync(
    script,
    `const hang = process.argv.includes("--tck-hang");
let sessionId = "";
let promptId = "";
let turnCount = 0;
const dec = new TextDecoder();
let buf = "";
const send = (m) => console.log(JSON.stringify(m));
const topic = () => "conversation/" + sessionId;
const frame = (payload) => send({ method: "v4/conversation/frame", params: { wireVersion: 3, kind: "complete", subscriptionId: "sub-1", topic: topic(), frame: { subscriptionId: "sub-1", topic: topic(), payload } } });
const finish = () => frame({ kind: "deltas", deltas: [
  { op: "row.upserted", row: { rowId: 1, kind: "turnHeader", turnId: promptId, sourceCommandId: promptId, state: "completedSuccess" } },
  { op: "state.updated", patch: { control: { phase: "completedSuccess", activeWorks: [] } } },
] });
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "runtime/capabilities") {
      send({ id: msg.id, result: { sessionWorkspaceRouting: true, historyFirst: true } });
    } else if (msg.method === "session/list") {
      if (hang) continue;
      send({ id: msg.id, result: { sessions: [] } });
    } else if (msg.method === "session/create") {
      send({ id: msg.id, result: { protocol: { name: "ZCode Protocol", version: 1 }, settings: { model: { available: [{ label: "Fixture", ref: { providerId: "local", modelId: "fixture" } }] } } } });
    } else if (msg.method === "v4/conversation/subscribe") {
      sessionId = msg.params.topic.split("/")[1];
      send({ id: msg.id, result: { ack: { subscriptionId: "sub-1", mode: "snapshot" } } });
      frame({ kind: "snapshot", snapshot: { protocolVersion: 1, sessionId, control: { phase: "draft" }, rows: { window: [] } } });
    } else if (msg.method === "v4/command") {
      const { commandId, type, payload } = msg.params;
      if (type === "createSession") {
        sessionId = payload.sessionId;
        send({ id: msg.id, result: { commandId, status: "accepted", result: { type, sessionId } } });
      } else if (type === "sendText") {
        turnCount += 1;
        promptId = commandId;
        send({ id: msg.id, result: { commandId, status: "accepted", result: { type: "inputAccepted", delivery: "startNow" } } });
        frame({ kind: "deltas", deltas: [
          { op: "row.appended", row: { rowId: 1, kind: "turnHeader", turnId: promptId, sourceCommandId: promptId, state: "running" } },
          { op: "state.updated", patch: { control: { phase: "running", activeWorks: [{ foregroundExecutionId: "run", sourceCommandId: promptId }] } } },
        ] });
        if (payload.text === "hold") {
          send({ id: "perm-" + turnCount, method: "interaction/requestPermission", params: {
            sessionId, requestId: "perm", toolCallId: "t1", toolName: "Write",
            input: { file_path: "f.txt", content: "x" },
            options: [{ optionId: "allowOnce", name: "Allow once", kind: "allowOnce" }],
          } });
          frame({ kind: "deltas", deltas: [
            { op: "row.upserted", row: { rowId: 3, kind: "toolCall", turnId: promptId, entityId: "t1", toolCallId: "t1", toolName: "Write", status: "pendingApproval" } },
            { op: "state.updated", patch: { pendingInteractions: [{
              kind: "permission", interactionId: "perm", anchorRowId: 3, payload: { kind: "permission", toolCallId: "t1", toolName: "Write", detail: { file_path: "f.txt" }, options: [
                { optionId: "allowOnce", label: "Allow once", kind: "allowOnce" },
              ] },
            }] } },
          ] });
        } else {
          frame({ kind: "deltas", deltas: [
            { op: "row.upserted", row: { rowId: 2, kind: "assistantText", turnId: promptId, entityId: promptId + "-t", state: "complete", text: "ok" } },
          ] });
          finish();
        }
      } else if (type === "resolveInteraction") {
        send({ id: msg.id, result: { commandId, status: "accepted" } });
        finish();
      }
    } else if (typeof msg.id === "string" && msg.id.startsWith("perm-")) {
      finish();
    }
  }
}`,
  )

  const spec = BUILTIN_AGENTS.find((m) => m.spec.id === "zcode")!.spec

  return {
    busyTurnPrompt: "hold",
    approveChoice: "allowOnce",
    controlTimeoutRetriesAutomatically: false,
    createAdapter({ variant, lifecycleLog, diskVersion, runtimePolicy, requestTimeoutMs }) {
      return createZCodeAdapter({
        spec,
        command: [process.execPath, script, ...(variant === "hang_control" ? ["--tck-hang"] : [])],
        watchedBinaryFiles: () => [watched],
        diskVersion,
        lifecycleLog,
        runtimePolicy,
        requestTimeoutMs,
        listTimeoutMs: runtimePolicy?.listTimeoutMs ?? requestTimeoutMs,
      })
    },
    upgradeBinary(nextVersion) {
      writeFileSync(watched, `v-${nextVersion}`)
    },
    async triggerControlTimeout(adapter) {
      await adapter.listExternal!({ since: 0, limit: 10 })
    },
  }
})
