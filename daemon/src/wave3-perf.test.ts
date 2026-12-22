import { Database } from "bun:sqlite"
import { describe, expect, spyOn, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACCOUNT_FILE, ACCOUNT_KEY_FILE, loadComputerKey, readAccountIdAsync, readComputerKeyAsync, writeAccountFileAsync } from "./account/claim"
import { createAcpAdapter } from "./adapter/acp"
import { createClaudeAdapter } from "./adapter/claude"
import { BUILTIN_AGENTS } from "./adapter/index"
import { ProcessLifecycleLog, ProcessWatchdog } from "./adapter/process-supervisor"
import { binaryFingerprintCached, invalidateBinaryCache, resolvedBinary, resolvedBinaryCached } from "./adapter/version"
import { fitPushPayload, type PushPayload } from "./cards/projector"
import { DIRECT_REPLAY_CAP, EventHub, RELAY_SYNC_REPLAY_BURST_BYTES, type HubSocket } from "./event-hub"
import { readBackgroundAgentsIncremental } from "./handoff/claude-background"
import { Handoff } from "./handoff"
import { runAsyncDefault } from "./platform/win32-acl"
import { PreviewService } from "./preview"
import { eventFrame, type Frame } from "./protocol"
import { LANE_P1, SocketPriorityQueue } from "./relay/priority-queue"
import { SessionService } from "./session-service"
import { Store } from "./store"

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe("Wave 3 performance regressions", () => {
  test("PreviewService caches config meta, scans incrementally by messageId, shares one lsof scan, probes concurrently, and drops spooled owner", async () => {
    const store = new Store(":memory:")
    const getMetaSpy = spyOn(store, "getMeta")
    let discoverCalls = 0
    let activeFetches = 0
    let maxConcurrentFetches = 0
    const service = new PreviewService(store, () => {}, {
      selfPorts: new Set([49999]),
      discoverPorts: async () => {
        discoverCalls += 1
        return new Map([
          [5173, "node"],
          [5174, "node"],
        ])
      },
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.endsWith("/large")) {
          return new Response(new Uint8Array(1024 * 1024 + 512), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          })
        }
        activeFetches += 1
        maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches)
        await Bun.sleep(25)
        activeFetches -= 1
        return new Response("<!doctype html><html><head><title>App</title></head><body>ok</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })
      }) as typeof fetch,
    })

    try {
      // Cached meta: repeated reads hit memory instead of SQLite.
      expect(service.isEnabled()).toBe(true)
      expect(service.isPortShared(5173, true)).toBe(true)
      const callsAfterWarm = getMetaSpy.mock.calls.length
      expect(service.isEnabled()).toBe(true)
      expect(service.isPortShared(5173, true)).toBe(true)
      expect(getMetaSpy.mock.calls.length).toBe(callsAfterWarm)

      await service.setConfig({ enabled: false })
      expect(service.isEnabled()).toBe(false)
      await service.setConfig({ enabled: true })
      expect(service.isEnabled()).toBe(true)

      // External meta write invalidated explicitly.
      store.setMeta("local_preview_enabled", "0")
      expect(service.isEnabled()).toBe(true)
      service.invalidateConfigCache()
      expect(service.isEnabled()).toBe(false)
      store.setMeta("local_preview_enabled", "1")
      service.invalidateConfigCache()

      // Incremental suffix scan catches URL split across chunks with overlap and skips unchanged cumulative length.
      const chunk1 = `${"x".repeat(300)} http://localhost:`
      const chunk2 = `${chunk1}5173/app`
      service.noteSessionOutput("s1", chunk1, "m1")
      service.noteSessionOutput("s1", chunk2, "m1")
      service.noteSessionOutput("s1", "http://localhost:5174/second", "m2")

      discoverCalls = 0
      const targets = await service.listSessionTargets("s1", { refresh: true })
      expect(discoverCalls).toBe(1)
      expect(maxConcurrentFetches).toBe(2)
      expect(targets.targets.map((t) => t.port).sort()).toEqual([5173, 5174])

      // Chunk spool dropOwner removes spooled stream for disconnected device.
      const fetched = await service.fetch({ port: 5173, path: "/large", allowChunked: true, ownerKey: "dev-a" })
      expect(fetched.streamId).toBeString()
      expect(() => service.fetchChunk({ streamId: fetched.streamId!, offset: 1024 * 1024, ownerKey: "dev-a" })).not.toThrow()
      const fetched2 = await service.fetch({ port: 5173, path: "/large", allowChunked: true, ownerKey: "dev-a" })
      service.dropOwner("dev-a")
      expect(() => service.fetchChunk({ streamId: fetched2.streamId!, offset: 1024 * 1024, ownerKey: "dev-a" })).toThrow()

      service.clearSessionScanOffsets("s1")
    } finally {
      service.dispose()
      store.close()
    }
  })

  test("store.migrate() installs all 6 Wave 3 additive indexes and SQLite plans use them", () => {
    const store = new Store(":memory:")
    try {
      const db = store.db as Database
      const names = new Set(
        (db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name),
      )
      for (const expected of [
        "messages_sent_steer",
        "messages_session_rev_seq",
        "permission_rules_session",
        "live_activities_session",
        "push_outbox_device_status",
        "turn_background_links_session",
      ]) {
        expect(names.has(expected)).toBe(true)
      }

      const plan = (sql: string, ...params: string[]) =>
        (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail).join(" | ")

      expect(
        plan(
          `SELECT id FROM messages WHERE session_id = ? AND role = 'user' AND json_extract(payload, '$.steer') = 'sent' ORDER BY seq DESC LIMIT 1`,
          "s1",
        ),
      ).toContain("messages_sent_steer")
      expect(plan("SELECT id FROM messages WHERE session_id = ? AND rev > 0 ORDER BY seq", "s1")).toContain("messages_session_rev")
      expect(plan("SELECT id FROM permission_rules WHERE session_id = ?", "s1")).toContain("permission_rules_session")
      expect(plan("SELECT activity_id FROM live_activities WHERE session_id = ?", "s1")).toContain("live_activities")
      expect(plan("SELECT delivery_id FROM push_outbox WHERE device_id = ? AND status = 'pending'", "d1")).toContain(
        "push_outbox_device_status",
      )
      expect(
        plan("SELECT task_id FROM turn_background_links WHERE json_extract(identity, '$.sessionId') = ?", "s1"),
      ).toContain("turn_background_links_session")
    } finally {
      store.close()
    }
  })

  test("version.ts caches absolute path lookups via cachedWhich and invalidates cleanly", () => {
    const dir = makeTempDir("rudder-ver-cache-")
    const bin = join(dir, "tool")
    writeFileSync(bin, "#!/bin/sh\necho ok\n", { mode: 0o755 })
    invalidateBinaryCache()
    const whichSpy = spyOn(Bun, "which")
    try {
      const p1 = resolvedBinary(bin)
      const p2 = resolvedBinary(bin)
      expect(p1).toBe(p2)
      expect(whichSpy).toHaveBeenCalledTimes(1)

      const fp1 = binaryFingerprintCached(bin)
      const fp2 = binaryFingerprintCached(bin)
      expect(fp1).toBe(fp2)
      expect(resolvedBinaryCached(bin)).toBe(p1)

      invalidateBinaryCache(bin)
      resolvedBinary(bin)
      expect(whichSpy).toHaveBeenCalledTimes(2)
    } finally {
      whichSpy.mockRestore()
      invalidateBinaryCache()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("stream-writer throttles intermediate preview session.upsert broadcasts during streaming", () => {
    const store = new Store(":memory:")
    const frames: Frame[] = []
    const service = new SessionService(
      store,
      {
        spec: {
          id: "claude",
          label: "Claude",
          transport: "claude",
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
            permissionModes: ["ask"],
            modes: [],
          },
        },
        reply: async () => {},
      },
      (frame, delta) => {
        frames.push(frame)
        if (delta) frames.push(delta)
      },
    )
    try {
      const session = store.createSession({ id: "s-preview", title: "Test", agent: "claude", cwd: "/tmp" })
      const host = (service as unknown as { ctx: { streamText: (...args: unknown[]) => void; flushStream: (id: string, mode?: "tick" | "timer" | "settle") => boolean } }).ctx
      frames.length = 0

      // First non-empty chunk persists immediately and announces session.upsert.
      host.streamText(session.id, "m1", "Hello", false)
      host.flushStream(session.id, "tick")
      const firstUpserts = frames.filter((f) => f.type === "event" && f.name === "session.upsert").length
      expect(firstUpserts).toBe(1)

      // Immediate second chunk within 1500 ms emits message.delta without spamming session.upsert.
      frames.length = 0
      host.streamText(session.id, "m1", "Hello world again", false)
      host.flushStream(session.id, "tick")
      expect(frames.some((f) => f.type === "event" && f.name === "message.delta")).toBe(true)
      expect(frames.filter((f) => f.type === "event" && f.name === "session.upsert").length).toBe(0)

      // Settle always persists and emits the updated preview.
      frames.length = 0
      host.flushStream(session.id, "settle")
      expect(frames.filter((f) => f.type === "event" && f.name === "session.upsert").length).toBe(1)
    } finally {
      store.close()
    }
  })

  test("EventHub.replayScopeAsync paces bursts and enforces direct socket cap", async () => {
    let sleeps = 0
    const hub = new EventHub<HubSocket & { getBufferedAmount: () => number }>(null, {
      replaySleep: async () => {
        sleeps += 1
      },
      replayMaxWaitMs: 500,
    })
    try {
      const sent: Frame[] = []
      const socket: HubSocket & { getBufferedAmount: () => number } = {
        send: (raw: string) => void sent.push(JSON.parse(raw) as Frame),
        getBufferedAmount: () => 0,
      }
      hub.attach(socket)
      hub.helloStarted(socket)
      hub.resume(socket, { features: ["delta", "chain"], sessionId: "s" }).flush()
      const cursor = hub.lastEventId

      const chunk = "a".repeat(30_000)
      for (let i = 0; i < 8; i += 1) {
        hub.publish(eventFrame("message.append", { sessionId: "s", id: `m${i}`, text: chunk }))
      }
      sent.length = 0
      const res = await hub.replayScopeAsync(socket, "s", cursor)
      expect(res).toEqual({ replayed: true, count: 8 })
      expect(sent.length).toBe(8)
      expect(sleeps).toBeGreaterThanOrEqual(1)
      expect(8 * chunk.length).toBeGreaterThan(RELAY_SYNC_REPLAY_BURST_BYTES)

      // Direct cap refusal (> DIRECT_REPLAY_CAP.events).
      const bigHub = new EventHub(null, { capacity: DIRECT_REPLAY_CAP.events + 100 })
      const dSent: Frame[] = []
      const dSock: HubSocket = { send: (raw) => void dSent.push(JSON.parse(raw) as Frame) }
      bigHub.attach(dSock)
      bigHub.helloStarted(dSock)
      bigHub.resume(dSock, { features: ["chain"], sessionId: "s" }).flush()
      const start = bigHub.lastEventId
      for (let i = 0; i < DIRECT_REPLAY_CAP.events + 5; i += 1) {
        bigHub.publish(eventFrame("message.append", { sessionId: "s", id: `e${i}`, text: "x" }))
      }
      expect(await bigHub.replayScopeAsync(dSock, "s", start)).toEqual({ replayed: false, count: 0 })
      bigHub.close()
    } finally {
      hub.close()
    }
  })

  test("claude-background drops lines over 1 MiB and still parses \\u-escaped markers", async () => {
    const dir = makeTempDir("rudder-bg-")
    const file = join(dir, "transcript.jsonl")
    const parseSpy = spyOn(JSON, "parse")
    try {
      const escapedLaunched = '{"type":"user","entrypoint":"cli","timestamp":"2026-12-22T05:00:00Z","toolUseResult":{"status":"\\u0061sync_launched","agentId":"agent-esc"}}'
      const oversize = `${"z".repeat(1024 * 1024 + 1024)}\n`
      const launched = JSON.stringify({
        type: "user",
        entrypoint: "cli",
        timestamp: "2026-12-22T05:00:01Z",
        toolUseResult: { status: "async_launched", agentId: "agent-1" },
      })
      writeFileSync(file, `${escapedLaunched}\n${oversize}${launched}\n`)
      parseSpy.mockClear()
      const result = await readBackgroundAgentsIncremental(file, Date.parse("2026-12-22T04:00:00Z"))
      expect(result.agents.running).toBe(2)
      expect(parseSpy).toHaveBeenCalledTimes(2)
    } finally {
      parseSpy.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("Claude adapter exposes probePools in processes() and processStats()", async () => {
    const dir = makeTempDir("rudder-claude-probe-")
    const fakeBin = join(dir, "fake-claude")
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env bun
const rl = process.stdin
rl.resume()
let buf = ""
rl.on("data", (chunk) => {
  buf += chunk.toString("utf8")
  while (true) {
    const nl = buf.indexOf("\\n")
    if (nl < 0) break
    const line = buf.slice(0, nl)
    buf = buf.slice(nl + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.type === "control_request") {
      if (msg.request?.subtype === "initialize") {
        process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { commands: [{ name: "help", description: "Help" }] } } }) + "\\n")
      } else {
        process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { settings: {} } } }) + "\\n")
      }
    }
  }
})
`,
    )
    chmodSync(fakeBin, 0o755)
    const adapter = createClaudeAdapter({
      spec: {
        id: "claude",
        label: "Claude",
        transport: "claude",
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
          permissionModes: ["ask"],
          modes: [],
        },
      },
      command: fakeBin,
    })
    try {
      const cmds = (await adapter.listCommands!(dir)) ?? []
      expect(cmds.length).toBeGreaterThanOrEqual(1)
      // Trigger probe pool retention via effectiveSettings (which keeps probe alive for idle TTL).
      await adapter.effectiveSettings!({ cwd: dir }).catch(() => undefined)
      const procs = adapter.processes?.() ?? []
      const stats = adapter.processStats?.() ?? []
      expect(procs.length).toBeGreaterThanOrEqual(1)
      expect(stats.length).toBeGreaterThanOrEqual(1)
      expect(stats.some((s) => s.pid === procs[0]!.pid)).toBe(true)
    } finally {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("SocketPriorityQueue head cursor drains >128 items cleanly and drop() resolves pending waiters", async () => {
    const sent: Buffer[] = []
    const queue = new SocketPriorityQueue(
      {
        sendPlaintextChunk: (chunk) => {
          sent.push(chunk)
          return true
        },
        getBufferedAmount: () => 0,
      },
      { maxDepth: 256, maxBytes: 10 * 1024 * 1024 },
    )
    const results = await Promise.all(
      Array.from({ length: 140 }, (_, i) => queue.enqueue(Buffer.from(`msg-${i}`), 0, LANE_P1)),
    )
    expect(results.every(Boolean)).toBe(true)
    expect(sent.length).toBe(140)
    expect(queue.pendingDepth).toBe(0)
    expect(queue.pendingBytes).toBe(0)

    const blocked = new SocketPriorityQueue(
      { sendPlaintextChunk: () => true, getBufferedAmount: () => 2 * 1024 * 1024 },
      { yieldHighWater: () => 1024, maxBytes: 10 * 1024 * 1024 },
    )
    const p = blocked.enqueue(Buffer.from("pending"), 0, LANE_P1)
    blocked.drop()
    expect(await p).toBe(false)
    expect(blocked.pendingDepth).toBe(0)
  })

  test("fitPushPayload serializes only once on the happy path", () => {
    const stringifySpy = spyOn(JSON, "stringify")
    try {
      const payload: PushPayload = {
        v: 1,
        kind: "done",
        sessionId: "s1",
        title: "Build finished",
        body: "All tests passed.",
      }
      const buf = fitPushPayload(payload)
      expect(buf.byteLength).toBeGreaterThan(0)
      expect(stringifySpy).toHaveBeenCalledTimes(1)
    } finally {
      stringifySpy.mockRestore()
    }
  })

  test("Handoff deletes cached transcript read immediately after import succeeds", async () => {
    const dir = makeTempDir("rudder-handoff-reads-")
    const registryDir = join(dir, "sessions")
    const projectsDir = join(dir, "projects")
    const nativeId = "11111111-2222-4333-8444-555555555555"
    const transcriptFile = join(projectsDir, "proj", `${nativeId}.jsonl`)
    const store = new Store(":memory:")
    try {
      const { mkdirSync } = await import("node:fs")
      mkdirSync(registryDir, { recursive: true })
      mkdirSync(join(projectsDir, "proj"), { recursive: true })
      writeFileSync(
        transcriptFile,
        `${JSON.stringify({ type: "user", uuid: "u1", sessionId: nativeId, cwd: dir, timestamp: "2026-12-22T05:00:00Z", entrypoint: "cli", message: { role: "user", content: "hi" } })}\n`
        + `${JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", sessionId: nativeId, cwd: dir, timestamp: "2026-12-22T05:00:01Z", entrypoint: "cli", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } })}\n`,
      )
      const handoff = new Handoff(
        {
          store,
          broadcast: () => {},
          publicSession: (id) => store.getSession(id),
          isGenerating: () => false,
          isMutating: () => false,
          daemonPids: () => new Set(),
          activeSessions: () => [],
          hasAgentProcess: () => false,
          releaseAgent: () => {},
          stopTurn: async () => {},
          holderReleased: () => {},
          writable: async () => true,
          writableNow: () => true,
          workspaceRoot: dir,
          adapter: () => undefined,
          agents: () => ["claude"],
          permissionMode: (_agent, mode) => mode ?? "ask",
          replyImages: async () => ({ rows: new Map(), settle: () => {}, discard: async () => {} }),
        },
        { registryDir, projectsDir },
      )
      const listed = await handoff.list({})
      expect(listed.entries.length).toBe(1)
      const ref = listed.entries[0]!.ref
      await handoff.inspect({ ref })
      const reads = (handoff as unknown as { reads: Map<string, unknown> }).reads
      expect(reads.size).toBe(1)
      await handoff.import({ ref })
      expect(reads.size).toBe(0)
      await handoff.stop()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("ProcessWatchdog stays dormant with zero live processes and wakes lazily", async () => {
    let psCalls = 0
    let livePids: number[] = []
    const watchdog = new ProcessWatchdog({
      adapters: () => [
        {
          spec: {
            id: "test",
            label: "Test",
            transport: "fake",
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
              permissionModes: ["ask"],
              modes: [],
            },
          },
          reply: async () => {},
          processes: () => livePids.map((pid) => ({ agent: "test", pid, sessionIds: [], shared: false })),
        },
      ],
      log: new ProcessLifecycleLog({ quiet: true }),
      samplePs: async () => {
        psCalls += 1
        return []
      },
      sampleHostPressure: async () => "normal",
    })
    watchdog.start()
    expect((watchdog as unknown as { timer: unknown }).timer).toBeUndefined()
    await watchdog.tick()
    expect(psCalls).toBe(0)

    livePids = [99999]
    watchdog.wake()
    expect((watchdog as unknown as { timer: unknown }).timer).toBeDefined()
    watchdog.stop()
    expect((watchdog as unknown as { timer: unknown }).timer).toBeUndefined()
  })

  test("EventHub.replayScopeAsync buffers live same-session frames across yields without interleaving", async () => {
    let injected = false
    const hub = new EventHub<HubSocket & { getBufferedAmount: () => number }>(null, {
      replaySleep: async () => {
        if (!injected) {
          injected = true
          hub.publish(eventFrame("message.append", { sessionId: "s", id: "live-1", text: "live" }))
        }
      },
      replayMaxWaitMs: 500,
    })
    try {
      const sent: Frame[] = []
      const socket: HubSocket & { getBufferedAmount: () => number } = {
        send: (raw) => void sent.push(JSON.parse(raw) as Frame),
        getBufferedAmount: () => 0,
      }
      hub.attach(socket)
      hub.helloStarted(socket)
      hub.resume(socket, { features: ["chain"], sessionId: "s" }).flush()
      const after = hub.lastEventId
      const chunk = "a".repeat(Math.floor(RELAY_SYNC_REPLAY_BURST_BYTES / 3))
      hub.publish(eventFrame("message.append", { sessionId: "s", id: "r1", text: chunk }))
      hub.publish(eventFrame("message.append", { sessionId: "s", id: "r2", text: chunk }))
      hub.publish(eventFrame("message.append", { sessionId: "s", id: "r3", text: chunk }))
      sent.length = 0

      const res = await hub.replayScopeAsync(socket, "s", after)
      expect(injected).toBe(true)
      expect(res).toEqual({ replayed: true, count: 4 })
      expect(sent.map((frame) => (frame.payload as { id: string }).id)).toEqual(["r1", "r2", "r3", "live-1"])
    } finally {
      hub.close()
    }
  })

  test("claim async helpers write synced 0600 files and tighten key permissions via fd chmod", async () => {
    const dir = makeTempDir("rudder-claim-async-")
    try {
      await writeAccountFileAsync(dir, "acc-1", 123456)
      const accPath = join(dir, ACCOUNT_FILE)
      expect(statSync(accPath).mode & 0o777).toBe(0o600)
      expect(await readAccountIdAsync(dir)).toBe("acc-1")

      const created = await loadComputerKey(dir)
      const keyPath = join(dir, ACCOUNT_KEY_FILE)
      expect(statSync(keyPath).mode & 0o777).toBe(0o600)
      chmodSync(keyPath, 0o644)
      const loaded = await readComputerKeyAsync(keyPath, { platform: "darwin" })
      expect(loaded).toEqual(created)
      expect(statSync(keyPath).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("win32-acl runAsyncDefault kills hanging subprocess on timeout and caps stdout", async () => {
    const timed = await runAsyncDefault([process.execPath, "-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 80 })
    expect(timed.timedOut).toBe(true)
    expect(timed.exitCode).toBeNull()

    const noisy = await runAsyncDefault([process.execPath, "-e", "process.stdout.write('x'.repeat(1500000))"], { timeoutMs: 5000 })
    expect(noisy.timedOut).toBe(false)
    expect(noisy.stdout.length).toBeLessThanOrEqual(1024 * 1024)
  })

  test("Antigravity loadLogSnapshotAsync retries unreadable entries after 1500 ms even with unchanged mtimeKey", async () => {
    const home = makeTempDir("rudder-agy-unreadable-")
    const prevHome = process.env.HOME
    const sessionId = "33333333-3333-4333-8333-333333333333"
    const convDir = join(home, ".gemini/antigravity-cli/conversations")
    const dbPath = join(convDir, `${sessionId}.db`)
    mkdirSync(convDir, { recursive: true })
    const db = new Database(dbPath)
    db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB)")
    db.run("INSERT INTO steps (step_type, status) VALUES (15, 3)")
    db.close()
    const validBytes = readFileSync(dbPath)
    const fixedTime = Math.floor(Date.now() / 1000) - 10
    writeFileSync(dbPath, Buffer.alloc(validBytes.byteLength, 0x58))
    utimesSync(dbPath, fixedTime, fixedTime)

    process.env.HOME = home
    const realNow = Date.now
    let now = realNow()
    const spy = spyOn(Date, "now").mockImplementation(() => now)
    const adapter = createAcpAdapter({ spec: BUILTIN_AGENTS.find((a) => a.spec.id === "antigravity")!.spec, command: [process.execPath, "-e", ""] })
    const identity = { sessionId: "s-agy-unreadable", turnId: "t1", generation: 0, agentId: "antigravity", nativeSessionId: sessionId }
    try {
      // Corrupt DB is cached as unreadable.
      expect(await adapter.progressedAt!(identity)).toBeUndefined()
      // Replace with valid DB having the exact same size and mtimeMs.
      writeFileSync(dbPath, validBytes)
      utimesSync(dbPath, fixedTime, fixedTime)
      // Still cached as unreadable before 1500 ms retry TTL expires.
      now += 500
      expect(await adapter.progressedAt!(identity)).toBeUndefined()
      // After 1500 ms TTL expires, retry succeeds and seeds the mark.
      now += 1_200
      expect(await adapter.progressedAt!(identity)).toBeUndefined()
      // Subsequent step change now reports progress (proving the retry seeded the mark).
      const db2 = new Database(dbPath)
      db2.run("INSERT INTO steps (step_type, status) VALUES (15, 3)")
      db2.close()
      utimesSync(dbPath, fixedTime + 1, fixedTime + 1)
      expect(typeof (await adapter.progressedAt!(identity))).toBe("number")
    } finally {
      spy.mockRestore()
      await adapter.dispose?.()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      rmSync(home, { recursive: true, force: true })
    }
  })
})
