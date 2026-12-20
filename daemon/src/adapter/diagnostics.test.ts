import { expect, test } from "bun:test"
import { collectAgentDiagnostics, collectProcessHealth, readClaudeDiagnostics, readCodexDiagnostics } from "./diagnostics"
import { RpcError } from "./jsonrpc"
import { ProcessLifecycleLog } from "./process-supervisor"

test("diagnostics separates configured, connected, failed and disabled MCP servers", async () => {
  const snapshot = await readCodexDiagnostics(async method => {
    if (method === "config/read") return { config: { mcp_servers: { configured: {}, ready: {}, failed: {}, disabled: { enabled: false } } } }
    if (method === "hooks/list") return { data: [{ cwd: "/fixture", hooks: [{ eventName: "sessionStart", enabled: true, command: "TOKEN=fixture-secret-value" }], errors: [] }] }
    return { data: [
      { name: "configured", runtimeStatus: null }, { name: "ready", runtimeStatus: "connected" },
      { name: "failed", runtimeStatus: "failed", toolsError: "fixture-secret-value" },
      { name: "disabled", runtimeStatus: "disabled" },
    ], nextCursor: null }
  }, "/fixture", "/fixture/codex", "fixture-native-id")
  expect(snapshot.nativeId).toBe("fixture-native-id")
  expect(snapshot.mcp.servers.map(server => server.state)).toEqual(["configured", "ready", "failed", "configured"])
  expect(snapshot.hooks.events).toEqual(["sessionStart"])
  expect(snapshot.mcp.state).toBe("failed")
  expect(JSON.stringify(snapshot)).not.toContain("fixture-secret-value")
})

test("missing native inventory APIs are explicitly unsupported", async () => {
  const snapshot = await readCodexDiagnostics(async () => { throw new RpcError("fixture", -32601, "method not found") }, "/fixture", "/fixture/codex")
  expect(snapshot.hooks.state).toBe("unsupported")
  expect(snapshot.mcp.state).toBe("unsupported")
  expect(snapshot.permissionSource).toBe("unknown")
})

test("hook parse errors are reported without exposing command contents", async () => {
  const snapshot = await readCodexDiagnostics(async method => {
    if (method === "config/read") return { config: {} }
    if (method === "hooks/list") return { data: [{ hooks: [], errors: [{ message: "fixture-secret-value" }] }] }
    return { data: [], nextCursor: null }
  }, "/fixture", "/fixture/codex")
  expect(snapshot.hooks.state).toBe("failed")
  expect(JSON.stringify(snapshot)).not.toContain("fixture-secret-value")
})

test("disabled Claude MCP servers are not reported as ready", async () => {
  const snapshot = await readClaudeDiagnostics(async () => ({ mcpServers: [{ name: "disabled", status: "disabled" }] }), "/fixture", "/fixture/claude")
  expect(snapshot.mcp.state).toBe("configured")
  expect(snapshot.hooks.state).toBe("unsupported")
})

test("configured hooks disclose untrusted definitions without claiming execution", async () => {
  const snapshot = await readCodexDiagnostics(async method => method === "hooks/list" ? { data: [{ hooks: [{ eventName: "sessionStart", enabled: true, trustStatus: "untrusted" }], errors: [] }] } : method === "config/read" ? { config: {} } : { data: [] }, "/fixture", "/fixture/codex")
  expect(snapshot.hooks.pendingTrust).toBe(1)
  expect(snapshot.hooks.state).toBe("configured")
})

test("one missing or credential-bearing diagnostic failure does not suppress a healthy peer", async () => {
  const report = await collectAgentDiagnostics([
    {spec:{id:"missing"}, diagnostics: async () => {throw Object.assign(new Error("fixture-secret"),{code:"ENOENT"})}},
    {spec:{id:"broken"}, diagnostics: async () => {throw new Error("TOKEN=fixture-secret")}},
    {spec:{id:"healthy"}, diagnostics: async () => ({agent:"healthy",cwd:"/fixture",configRoot:"/fixture/home",permissionSource:"native",mcp:{state:"configured",servers:[]},hooks:{state:"unsupported",events:[],enabled:0,errors:0}})},
  ], "/fixture")
  expect(report.map(r => r.agent)).toEqual(["missing","broken","healthy"])
  expect(report[0]).toMatchObject({state:"unsupported"})
  expect(report[1]).toMatchObject({state:"failed"})
  expect(JSON.stringify(report)).not.toContain("fixture-secret")
})

test("collectProcessHealth summarizes live stats and redacted lifecycle events per agent", () => {
  const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
  lifecycleLog.record({
    at: 1000,
    agent: "antigravity",
    pid: 4242,
    reason: "control_timeout",
    action: "poisoned",
    runningVersion: "1.5.20",
    diskVersion: "1.5.22",
    activeSessions: 1,
    detail: "Bearer sk-1234567890abcdef123456 timed out",
  })
  lifecycleLog.record({
    at: 2000,
    agent: "codex",
    pid: 5252,
    reason: "idle_retired",
    action: "closed",
    activeSessions: 0,
  })
  const health = collectProcessHealth(
    [
      {
        processStats: () => [
          {
            agent: "antigravity",
            pid: 4243,
            startedAt: 1500,
            lastActivityAt: 1600,
            runningVersion: "1.5.22",
            busy: false,
            draining: false,
            poisoned: false,
            controlTimeouts: 0,
            activeSessions: 0,
          },
        ],
      },
    ],
    lifecycleLog,
    "antigravity",
  )
  expect(health.live).toHaveLength(1)
  expect(health.live[0]?.pid).toBe(4243)
  expect(health.recentRecycles).toHaveLength(1)
  expect(health.recentRecycles[0]?.pid).toBe(4242)
  expect(JSON.stringify(health)).not.toContain("sk-1234567890abcdef123456")

  const allHealth = collectProcessHealth([], lifecycleLog)
  expect(allHealth.recentRecycles).toHaveLength(2)
})

test("process diagnostics correlate ownership and submission without exposing raw session IDs", () => {
  const log = new ProcessLifecycleLog({ quiet: true })
  log.recordHandoff("codex", "fixture-raw-session-id", "waiting", 421)
  log.recordHandoff("codex", "fixture-raw-session-id", "released", 422)
  log.recordHandoff("codex", "fixture-raw-session-id", "submission_claimed")
  log.recordHandoff("antigravity", "another-session", "waiting", 423)
  const health = collectProcessHealth([], log, "codex")
  expect(health.recentHandoffs.map(({ state }) => state)).toEqual(["waiting", "released", "submission_claimed"])
  expect(new Set(health.recentHandoffs.map(({ session }) => session)).size).toBe(1)
  expect(JSON.stringify(health)).not.toContain("fixture-raw-session-id")
})
