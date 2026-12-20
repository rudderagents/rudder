import { describe, expect, test } from "bun:test"
import { createFakeAdapter, FAKE_SPEC } from "./adapter/fake"
import { ProcessLifecycleLog } from "./adapter/process-supervisor"
import type { AgentAdapter } from "./adapter/types"
import { APP_VERSION } from "./config"
import {
  DaemonDiagnosticLog,
  type DaemonDiagnosticsSnapshot,
  sanitizeDiagnosticText,
  summarizeSessionAgentDiagnostics,
} from "./diagnostics-log"
import { SessionService } from "./session-service"
import { Store } from "./store"

describe("sanitizeDiagnosticText", () => {
  test("strips secrets, paths, container UUIDs, emails and hosts without breaking timestamps", () => {
    const raw = [
      "Authorization: Bearer tok_super_secret_12345",
      "api_key=sk-ant-1234567890abcdef123456",
      "https://user:s3cr3tpass@example.com/path?token=abc123",
      "jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signature1234",
      "/Users/alice/Projects/rudder /home/bob/work C:\\Users\\carol\\repo",
      "/var/mobile/Containers/Shared/AppGroup/0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0/data /Devices/11111111-2222-3333-4444-555555555555/tmp",
      "contact alice@example.com from 192.168.1.42 fd7a:115c:a1e0::1 mac-studio.tail1234.ts.net nas.local at 14:26:41",
    ].join("\n")

    const clean = sanitizeDiagnosticText(raw, 2000)
    expect(clean).not.toContain("tok_super_secret_12345")
    expect(clean).not.toContain("sk-ant-1234567890abcdef123456")
    expect(clean).not.toContain("s3cr3tpass")
    expect(clean).not.toContain("abc123")
    expect(clean).not.toContain("eyJhbGciOi")
    expect(clean).not.toContain("alice")
    expect(clean).not.toContain("bob")
    expect(clean).not.toContain("carol")
    expect(clean).not.toContain("0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0")
    expect(clean).not.toContain("11111111-2222-3333-4444-555555555555")
    expect(clean).not.toContain("192.168.1.42")
    expect(clean).not.toContain("fd7a:115c:a1e0::1")
    expect(clean).not.toContain("mac-studio.tail1234.ts.net")
    expect(clean).not.toContain("nas.local")

    expect(clean).toContain("/Users/~/Projects/rudder")
    expect(clean).toContain("/home/~/work")
    expect(clean).toContain("C:\\Users\\~\\repo")
    expect(clean).toContain("<container>")
    expect(clean).toContain("<device>")
    expect(clean).toContain("[email]")
    expect(clean).toContain("[host]")
    expect(clean).toContain("14:26:41")
    expect(clean).not.toContain("\n")
  })

  test("clips lines over maxChars with ellipsis", () => {
    const clipped = sanitizeDiagnosticText("x".repeat(300), 40)
    expect(clipped.length).toBe(40)
    expect(clipped.endsWith("…")).toBe(true)
  })
})

describe("DaemonDiagnosticLog", () => {
  test("evicts oldest entries when exceeding maxEntries and respects byte cap in recent()", () => {
    let tick = 1_795_000_000_000
    const log = new DaemonDiagnosticLog({
      maxEntries: 5,
      now: () => {
        tick += 1000
        return tick
      },
    })
    for (let index = 0; index < 8; index += 1) {
      log.record("rpc", "warn", `event-${index} ${"a".repeat(60)}`)
    }
    expect(log.size).toBe(5)
    const all = log.recent(10)
    expect(all.map((entry) => entry.msg.slice(0, 7))).toEqual([
      "event-3",
      "event-4",
      "event-5",
      "event-6",
      "event-7",
    ])

    // Byte cap picks newest entries first and returns them oldest-first.
    const capped = log.recent(10, 260)
    expect(capped.length).toBeGreaterThan(0)
    expect(capped.length).toBeLessThan(5)
    expect(capped.at(-1)?.msg.startsWith("event-7")).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(capped), "utf8")).toBeLessThanOrEqual(260)
  })
})

describe("diagnostics.snapshot RPC", () => {
  test("returns snapshot schema, captured RPC failures, and non-secret agentSession summary", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
    const adapter: AgentAdapter = {
      ...createFakeAdapter({ ...FAKE_SPEC, id: "claude" }),
      async diagnostics() {
        return {
          agent: "claude",
          cwd: "/Users/secretuser/private-project",
          configRoot: "/Users/secretuser/.claude",
          nativeId: "secret-native-thread-id",
          permissionSource: "native",
          mcp: {
            state: "failed",
            servers: [
              { name: "secret-internal-mcp", state: "ready", enabled: true },
              { name: "broken-mcp", state: "failed", enabled: true },
              { name: "off-mcp", state: "configured", enabled: false },
            ],
            error: "Connection failed for /Users/secretuser/mcp-auth",
          },
          hooks: { state: "ready", events: ["PreToolUse"], enabled: 2, errors: 1, pendingTrust: 1 },
        }
      },
    }
    lifecycleLog.record({
      at: Date.now(),
      agent: "claude",
      pid: 4242,
      reason: "high_memory_soft",
      action: "draining",
      activeSessions: 1,
      detail: "rss limit hit in /Users/secretuser/project",
    })
    const registry = {
      get: (id: string) => (id === adapter.spec.id ? adapter : undefined),
      list: () => [adapter],
      lifecycleLog,
    }
    const diagnosticLog = new DaemonDiagnosticLog()
    const service = new SessionService(store, registry, () => {}, {
      diagnostics: { log: diagnosticLog, connectedClients: () => 2, startedAt: Date.now() - 5000 },
    })

    const session = store.listSessions()[0]!
    store.patchSession(session.id, { nativeId: "secret-native-thread-id", permissionMode: "ask" })

    // Trigger an RPC failure so SessionService records it in diagnosticLog.
    await service.invoke("session.get", { id: "missing-session-id" }, "err-req")

    const frame = await service.invoke("diagnostics.snapshot", { sessionId: session.id }, "diag-req")
    expect(frame.type).toBe("result")
    const snapshot = (frame.result as { snapshot: DaemonDiagnosticsSnapshot }).snapshot
    expect(snapshot.schemaVersion).toBe(1)
    expect(snapshot.rudderdVersion).toBe(APP_VERSION)
    expect(snapshot.connectedClients).toBe(2)
    expect(snapshot.uptimeSec).toBeGreaterThanOrEqual(4)
    expect(snapshot.agents.length).toBe(1)
    expect(snapshot.processHealth.recentRecycles[0]?.detail).not.toContain("secretuser")
    expect(snapshot.processHealth.recentRecycles[0]?.detail).toContain("/Users/~/project")

    expect(snapshot.agentSession).toEqual({
      agent: "claude",
      state: "ready",
      permissionSource: "override",
      mcp: {
        state: "failed",
        total: 3,
        enabled: 2,
        failed: 1,
        error: "Connection failed for /Users/~/mcp-auth",
      },
      hooks: { state: "ready", enabled: 2, errors: 1, pendingTrust: 1 },
    })

    const raw = JSON.stringify(snapshot)
    expect(raw).not.toContain("secretuser")
    expect(raw).not.toContain("private-project")
    expect(raw).not.toContain("secret-native-thread-id")
    expect(raw).not.toContain("secret-internal-mcp")
    expect(raw).not.toContain("broken-mcp")
    expect(snapshot.events.some((event) => event.cat === "rpc" && event.msg.includes("session.get failed (not_found)"))).toBe(true)

    await service.shutdown(10)
    store.db.close()
  })

  test("handles unsupported and slow timing-out diagnostics probes cleanly", async () => {
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const unsupportedAdapter = createFakeAdapter({ ...FAKE_SPEC, id: "fake-unsupported" })
    const slowAdapter: AgentAdapter = {
      ...createFakeAdapter({ ...FAKE_SPEC, id: "fake-slow" }),
      diagnostics: () => new Promise(() => {}),
    }
    const registry = {
      get: (id: string) => (id === "fake-unsupported" ? unsupportedAdapter : id === "fake-slow" ? slowAdapter : undefined),
      list: () => [unsupportedAdapter, slowAdapter],
    }
    const service = new SessionService(store, registry, () => {}, {
      diagnostics: { probeTimeoutMs: 30 },
    })
    const baseSession = store.listSessions()[0]!
    const slowSession = store.createSession({ title: "Slow", cwd: "/tmp", agent: "fake-slow" })
    store.patchSession(baseSession.id, { agent: "fake-unsupported" })

    const unsupportedRes = await summarizeSessionAgentDiagnostics(unsupportedAdapter, "fake-unsupported", "/tmp", "ask", undefined, 30)
    expect(unsupportedRes).toEqual({ agent: "fake-unsupported", state: "unsupported" })

    const frame = await service.invoke("diagnostics.snapshot", { sessionId: slowSession.id }, "diag-slow")
    expect(frame.type).toBe("result")
    const snapshot = (frame.result as { snapshot: DaemonDiagnosticsSnapshot }).snapshot
    expect(snapshot.agentSession).toEqual({ agent: "fake-slow", state: "timeout" })

    await service.shutdown(10)
    store.db.close()
  })
})
