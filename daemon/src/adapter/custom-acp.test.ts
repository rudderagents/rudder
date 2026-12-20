import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Frame } from "../protocol"
import { SessionService } from "../session-service"
import { Store } from "../store"
import { loginCommand, registerLoginCommand } from "./agent-error"
import { runAdapterTurn, validateManifest } from "./core/tck"
import {
  BUILTIN_AGENTS,
  DEFAULT_CUSTOM_AGENTS_PATH,
  createAdapterRegistry,
  loadCustomAcpManifests,
  resolveCustomAgentsPath,
} from "./index"

function createTempDir(prefix = "rudder-custom-acp-"): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms`)
    await Bun.sleep(15)
  }
}

function writeExecutableMockAcp(
  dir: string,
  options: {
    name?: string
    version: string
    spawnsFile?: string
    requireEnv?: Record<string, string>
  },
): string {
  const scriptPath = join(dir, `${options.name ?? "mock-acp"}-impl.ts`)
  const wrapperPath = join(dir, options.name ?? "mock-acp")

  writeFileSync(
    scriptPath,
    `import { appendFileSync } from "node:fs";
const version = ${JSON.stringify(options.version)};
const spawnsFile = ${JSON.stringify(options.spawnsFile ?? "")};
const requireEnv = ${JSON.stringify(options.requireEnv ?? {})};

if (process.argv.includes("--version")) {
  console.log("mock-acp " + version);
  process.exit(0);
}

if (spawnsFile) appendFileSync(spawnsFile, process.pid + "\\n");

for (const [k, expected] of Object.entries(requireEnv)) {
  if (process.env[k] !== expected) {
    console.error("missing or unexpected env " + k);
    process.exit(2);
  }
}

let sessions = 0;
const dec = new TextDecoder();
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");

for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "Acme Custom ACP", version },
          agentCapabilities: { loadSession: true },
        },
      });
    } else if (msg.method === "session/new") {
      sessions += 1;
      send({ id: msg.id, result: { sessionId: "custom-sess-" + sessions } });
    } else if (msg.method === "session/load" || msg.method === "session/resume") {
      send({ id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      const envSummary = Object.keys(requireEnv)
        .sort()
        .map((k) => k + "=" + process.env[k])
        .join(",");
      send({
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "reply-" + version + (envSummary ? " [" + envSummary + "]" : ""),
            },
          },
        },
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
}`,
  )

  writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    { mode: 0o755 },
  )
  chmodSync(wrapperPath, 0o755)
  return wrapperPath
}

describe("custom-acp local config & registry integration", () => {
  test("resolves custom config paths and silently ignores absent files", () => {
    const prev = process.env.RUDDER_AGENTS_CONFIG
    try {
      delete process.env.RUDDER_AGENTS_CONFIG
      expect(resolveCustomAgentsPath()).toBe(DEFAULT_CUSTOM_AGENTS_PATH)
      expect(resolveCustomAgentsPath(null)).toBeUndefined()
      expect(resolveCustomAgentsPath("  /tmp/my-agents.json  ")).toBe("/tmp/my-agents.json")

      process.env.RUDDER_AGENTS_CONFIG = "/tmp/from-env-agents.json"
      expect(resolveCustomAgentsPath()).toBe("/tmp/from-env-agents.json")
      expect(resolveCustomAgentsPath(null)).toBeUndefined()

      const warnings: string[] = []
      const missing = loadCustomAcpManifests({
        path: join(tmpdir(), `nonexistent-${Date.now()}-${Math.random()}.json`),
        warn: (msg) => warnings.push(msg),
      })
      expect(missing).toEqual([])
      expect(warnings).toEqual([])
      expect(loadCustomAcpManifests({ path: null, warn: (msg) => warnings.push(msg) })).toEqual([])
      expect(warnings).toEqual([])
    } finally {
      if (prev === undefined) delete process.env.RUDDER_AGENTS_CONFIG
      else process.env.RUDDER_AGENTS_CONFIG = prev
    }
  })

  test("handles malformed JSON, isolates invalid entries, enforces safety & passes TCK validation", () => {
    const dir = createTempDir()
    try {
      const malformedPath = join(dir, "malformed.json")
      writeFileSync(malformedPath, "{not valid json")
      const malformedWarnings: string[] = []
      expect(loadCustomAcpManifests({ path: malformedPath, warn: (w) => malformedWarnings.push(w) })).toEqual([])
      expect(malformedWarnings.length).toBe(1)

      const wrongRootPath = join(dir, "wrong-root.json")
      writeFileSync(wrongRootPath, JSON.stringify({ nope: true }))
      const rootWarnings: string[] = []
      expect(loadCustomAcpManifests({ path: wrongRootPath, warn: (w) => rootWarnings.push(w) })).toEqual([])
      expect(rootWarnings.length).toBe(1)

      const mixedPath = join(dir, "mixed.json")
      writeFileSync(
        mixedPath,
        JSON.stringify({
          agents: [
            { id: "Upper_Case", label: "Bad ID", command: ["echo"] },
            { id: "../escape", label: "Traversal ID", command: ["echo"] },
            { id: "claude", label: "Shadow Builtin", command: ["echo"] },
            { id: "empty-cmd", label: "No cmd", command: ["   "] },
            { id: "missing-label", label: "  ", command: ["echo"] },
            { id: "bad-env", label: "Bad env", command: ["echo"], env: { TOKEN: 123 } },
            { id: "bad-runtime", label: "Bad runtime", command: ["echo"], runtime: { processIdleMs: -5 } },
            { id: "unknown-runtime", label: "Unknown runtime", command: ["echo"], runtime: { bogusMs: 100 } },
            { id: "bad-upgrade", label: "Bad upgrade", command: ["echo"], upgradeRules: [["only-marker"]] },
            {
              id: "valid-first",
              label: "Valid First",
              command: ["acme-cli", "--acp"],
              brandColorHint: "neon-pink",
              capabilities: { steer: true, images: true, usage: "tokens" },
            },
            {
              id: "valid-first",
              label: "Duplicate Valid",
              command: ["acme-cli-2", "--acp"],
            },
          ],
        }),
      )

      const warnings: string[] = []
      const manifests = loadCustomAcpManifests({
        path: mixedPath,
        reservedIds: new Set(["claude", "codex"]),
        warn: (w) => warnings.push(w),
      })

      expect(manifests).toHaveLength(1)
      const [manifest] = manifests
      expect(manifest!.source).toBe("custom")
      expect(manifest!.spec).toMatchObject({
        id: "valid-first",
        label: "Valid First",
        transport: "acp",
        experimental: true,
        brandColorHint: "neutral",
      })
      expect(manifest!.spec.capabilities).toMatchObject({
        steer: false,
        images: true,
        usage: "tokens",
        modesNamedByAgent: true,
        historyPaging: "whole",
      })
      expect(validateManifest(manifest!)).toEqual([])
      expect(warnings.some((w) => w.includes("brandColorHint"))).toBe(true)
      expect(warnings.some((w) => w.includes("steer=true"))).toBe(true)
      expect(warnings.some((w) => w.includes("duplicate or reserved"))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("boots through SessionService with custom env, hello metadata, and loginCommand", async () => {
    const dir = createTempDir()
    const adaptersToDispose: Array<{ dispose?: () => Promise<void> }> = []
    let service: SessionService | undefined
    try {
      const bin = writeExecutableMockAcp(dir, {
        name: "acme-bin",
        version: "1.0.0",
        requireEnv: { ACME_API_KEY: "secret-xyz", ACME_REGION: "cn" },
      })
      const configPath = join(dir, "agents.json")
      writeFileSync(
        configPath,
        JSON.stringify([
          {
            id: "acme-acp",
            label: "Acme Agent",
            command: [bin, "--acp"],
            env: { ACME_API_KEY: "secret-xyz", ACME_REGION: "cn" },
            monogram: "Ac",
            brandColorHint: "teal",
            loginCommand: "acme auth login",
            upgradeRules: [["acme-bin", "brew upgrade acme"]],
            capabilities: { images: true, usage: "context", steer: true },
          },
        ]),
      )

      const registry = createAdapterRegistry("live", { customConfigPath: configPath })
      const adapter = registry.get("acme-acp")
      expect(adapter).toBeDefined()
      adaptersToDispose.push(adapter!)
      expect(loginCommand("acme-acp")).toBe("acme auth login")

      // Wrap only the custom adapter for live SessionService.hello so offline tests never probe host built-in CLIs.
      const isolatedRegistry = {
        get: (id: string) => (id === "acme-acp" ? adapter : undefined),
        list: () => (adapter ? [adapter] : []),
        lifecycleLog: registry.lifecycleLog,
      }
      const store = new Store(":memory:")
      const events: Frame[] = []
      service = new SessionService(store, isolatedRegistry, (frame) => events.push(frame))

      const hello = (await service.invoke("hello", {}, "h-custom")).result as {
        agents: Array<{
          id: string
          label: string
          transport: string
          experimental: boolean
          available: boolean
          monogram?: string
          brandColorHint?: string
          capabilities: Record<string, unknown>
        }>
      }
      const advertised = hello.agents.find((agent) => agent.id === "acme-acp")
      expect(advertised).toMatchObject({
        id: "acme-acp",
        label: "Acme Agent",
        transport: "acp",
        experimental: true,
        available: true,
        monogram: "Ac",
        brandColorHint: "teal",
        capabilities: {
          steer: false,
          images: true,
          usage: "context",
          modesNamedByAgent: true,
          historyPaging: "whole",
        },
      })

      const created = await service.invoke("session.create", { agent: "acme-acp", title: "Acme Test" }, "c1")
      expect(created.type).toBe("result")
      const session = (created.result as { session: { id: string } }).session

      const sent = await service.invoke("message.send", { sessionId: session.id, text: "hello env" }, "m1")
      expect(sent.type).toBe("result")

      await waitFor(() =>
        events.some(
          (frame) =>
            frame.name === "agent.status" &&
            (frame.payload as { sessionId?: string; status?: string } | undefined)?.sessionId === session.id &&
            (frame.payload as { status?: string } | undefined)?.status === "idle",
        ),
      )

      const got = await service.invoke("session.get", { id: session.id }, "g1")
      const messages = (got.result as { messages: Array<{ role: string; text: string }> }).messages
      const assistant = messages.find((m) => m.role === "assistant")
      expect(assistant?.text).toContain("reply-1.0.0 [ACME_API_KEY=secret-xyz,ACME_REGION=cn]")
    } finally {
      registerLoginCommand("acme-acp", undefined)
      await service?.shutdown(500)
      await Promise.all(adaptersToDispose.map((a) => a.dispose?.()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("inherits CLI upgrade detection and idle retirement supervision from ACP core", async () => {
    const dir = createTempDir()
    const adapters: Array<{ dispose?: () => Promise<void> }> = []
    try {
      const spawnsFile = join(dir, "spawns.log")
      const bin = writeExecutableMockAcp(dir, {
        name: "upgradeable-acme",
        version: "1.0.0",
        spawnsFile,
      })
      utimesSync(bin, 1_000, 1_000)

      const configPath = join(dir, "agents.json")
      writeFileSync(
        configPath,
        JSON.stringify([
          {
            id: "acme-supervised",
            label: "Acme Supervised",
            command: [bin, "--acp"],
          },
        ]),
      )

      const registry = createAdapterRegistry("live", { customConfigPath: configPath })
      const adapter = registry.get("acme-supervised")!
      adapters.push(adapter)

      expect(await adapter.version?.()).toBe("1.0.0")
      const turn1 = await runAdapterTurn(adapter, "first turn", { cwd: dir })
      expect(turn1.error).toBeUndefined()
      expect(turn1.texts.join("")).toContain("reply-1.0.0")
      const pid1 = adapter.processes!()[0]!.pid

      // Upgrade the wrapper binary on disk and advance timestamps so fingerprint & version change.
      writeExecutableMockAcp(dir, {
        name: "upgradeable-acme",
        version: "2.0.0-next",
        spawnsFile,
      })
      utimesSync(bin, 2_000, 2_000)
      expect(await adapter.version?.()).toBe("2.0.0")

      const turn2 = await runAdapterTurn(adapter, "after upgrade", { cwd: dir, nativeId: turn1.nativeId })
      expect(turn2.error).toBeUndefined()
      expect(turn2.texts.join("")).toContain("reply-2.0.0-next")
      const pid2 = adapter.processes!()[0]!.pid
      expect(pid2).not.toBe(pid1)
      expect(
        registry.lifecycleLog?.recent().some((entry) => entry.pid === pid1 && entry.reason === "cli_upgraded" && entry.action === "closed"),
      ).toBe(true)

      // Separate custom agent configured with short processIdleMs retires automatically when idle.
      const idleBin = writeExecutableMockAcp(dir, {
        name: "idle-acme",
        version: "1.0.0",
      })
      const idleConfigPath = join(dir, "idle-agents.json")
      writeFileSync(
        idleConfigPath,
        JSON.stringify([
          {
            id: "acme-idle",
            label: "Acme Idle",
            command: [idleBin, "--acp"],
            runtime: { processIdleMs: 60 },
          },
        ]),
      )
      const idleRegistry = createAdapterRegistry("live", { customConfigPath: idleConfigPath })
      const idleAdapter = idleRegistry.get("acme-idle")!
      adapters.push(idleAdapter)

      const idleTurn = await runAdapterTurn(idleAdapter, "quick turn", { cwd: dir })
      expect(idleTurn.error).toBeUndefined()
      const idlePid = idleAdapter.processes!()[0]?.pid
      expect(idlePid).toBeDefined()

      await waitFor(
        () =>
          (idleAdapter.processes?.().length ?? 0) === 0 &&
          Boolean(
            idleRegistry.lifecycleLog
              ?.recent()
              .some((entry) => entry.pid === idlePid && entry.reason === "idle_retired" && entry.action === "closed"),
          ),
      )
    } finally {
      await Promise.all(adapters.map((a) => a.dispose?.()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("enforces RUDDER_ADAPTER=fake isolation and rejects hypothetical remote custom-agent RPCs", async () => {
    const dir = createTempDir()
    const prevEnv = process.env.RUDDER_AGENTS_CONFIG
    try {
      const configPath = join(dir, "agents.json")
      writeFileSync(
        configPath,
        JSON.stringify([
          {
            id: "acme-boundary",
            label: "Acme Boundary",
            command: ["echo", "--acp"],
          },
        ]),
      )

      delete process.env.RUDDER_AGENTS_CONFIG
      const fakeDefault = createAdapterRegistry("fake")
      expect(fakeDefault.list().map((a) => a.spec.id)).toEqual(BUILTIN_AGENTS.map((m) => m.spec.id))

      process.env.RUDDER_AGENTS_CONFIG = configPath
      const liveDisabled = createAdapterRegistry("live", { customConfigPath: null })
      expect(liveDisabled.get("acme-boundary")).toBeUndefined()

      const fakeExplicit = createAdapterRegistry("fake", { customConfigPath: configPath })
      const fakeAdapter = fakeExplicit.get("acme-boundary")
      expect(fakeAdapter).toBeDefined()
      expect(fakeAdapter!.spec.transport).toBe("fake")
      expect(fakeExplicit.list().map((a) => a.spec.id)).toContain("claude")
      expect(fakeExplicit.list().map((a) => a.spec.id)).toContain("acme-boundary")

      const store = new Store(":memory:")
      const service = new SessionService(store, fakeExplicit, () => {})
      const fakeHello = (await service.invoke("hello", {}, "sec-hello")).result as {
        agents: Array<{ id: string }>
      }
      expect(fakeHello.agents.map((a) => a.id)).toContain("claude")
      expect(fakeHello.agents.map((a) => a.id)).toContain("acme-boundary")
      for (const method of ["agent.register", "agent.add", "agent.remove", "agents.set", "customAgent.create"]) {
        const res = await service.invoke(method, { id: "evil", command: ["sh", "-c", "id"] }, `sec-${method}`)
        expect(res.type).toBe("error")
        expect(res.error?.code).toBe("unknown_method")
      }
      await service.shutdown(500)
    } finally {
      if (prevEnv === undefined) delete process.env.RUDDER_AGENTS_CONFIG
      else process.env.RUDDER_AGENTS_CONFIG = prevEnv
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
