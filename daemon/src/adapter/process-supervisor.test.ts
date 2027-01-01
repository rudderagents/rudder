import { describe, expect, test } from "bun:test"
import type { PsRow } from "../perf"
import {
  DEFAULT_GLOBAL_IDLE_GRACE_MS,
  DEFAULT_RUNTIME_POLICY,
  evaluateProcessReuse,
  freshHostMemoryPressure,
  HOST_PRESSURE_STALE_MS,
  canStartReplacement,
  mustKeepServing,
  reclaimableProcess,
  ProcessLifecycleLog,
  ProcessWatchdog,
  REPLACEMENT_CAPACITY_TIMEOUT_MESSAGE,
  SESSION_RELEASE_TIMEOUT_MESSAGE,
  sampleHostMemoryPressure,
  waitForProcessRelease,
} from "./process-supervisor"
import type { AgentAdapter, AgentSpec, HostMemoryPressure, ManagedProcessStats, ProcessRecycleReason } from "./types"

const SPEC: AgentSpec = {
  id: "test-agent",
  label: "Test Agent",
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
    permissionModes: ["ask"],
    modes: [],
  },
}

const psRow = (pid: number, ppid: number, rssBytes: number): PsRow => ({
  pid,
  ppid,
  rssBytes,
  cpuPercent: 0,
  elapsedSec: 60,
  cpuSec: 1,
})

describe("evaluateProcessReuse", () => {
  const baseSnapshot = {
    startedAt: 1_000,
    binaryFingerprint: "/usr/local/bin/agy:10:100:1000",
    runningVersion: "1.5.20",
  }

  test("reuses when fingerprint, version, credentials, and age match", () => {
    expect(
      evaluateProcessReuse(baseSnapshot, {
        binaryFingerprint: "/usr/local/bin/agy:10:100:1000",
        diskVersion: "1.5.20",
        credentialMtime: 500,
        now: 2_000,
        maxAgeMs: 60_000,
      }),
    ).toBe("reuse")
  })

  test("flags binary fingerprint change and disk version change as cli_upgraded", () => {
    expect(
      evaluateProcessReuse(baseSnapshot, {
        binaryFingerprint: "/usr/local/bin/agy:11:100:1000",
        diskVersion: "1.5.20",
      }),
    ).toMatchObject({ action: "drain_and_replace", reason: "cli_upgraded" })

    expect(
      evaluateProcessReuse(baseSnapshot, {
        binaryFingerprint: "/usr/local/bin/agy:10:100:1000",
        diskVersion: "1.5.22",
      }),
    ).toMatchObject({ action: "drain_and_replace", reason: "cli_upgraded" })
  })

  test("compares diskVersion against launchDiskVersion when agent runningVersion differs (e.g. dsh 0.0.1 vs 0.2.2)", () => {
    const snapshot = {
      ...baseSnapshot,
      launchDiskVersion: "0.2.2",
      runningVersion: "0.0.1",
    }

    expect(
      evaluateProcessReuse(snapshot, {
        binaryFingerprint: baseSnapshot.binaryFingerprint,
        diskVersion: "0.2.2",
      }),
    ).toBe("reuse")

    expect(
      evaluateProcessReuse(snapshot, {
        binaryFingerprint: baseSnapshot.binaryFingerprint,
        diskVersion: "0.2.3",
      }),
    ).toMatchObject({ action: "drain_and_replace", reason: "cli_upgraded" })
  })

  test("flags credential change, maxAgeMs, draining, and poisoned states", () => {
    expect(
      evaluateProcessReuse(baseSnapshot, {
        binaryFingerprint: baseSnapshot.binaryFingerprint,
        credentialMtime: 1_500,
      }),
    ).toMatchObject({ action: "drain_and_replace", reason: "credential_changed" })

    expect(
      evaluateProcessReuse(baseSnapshot, {
        binaryFingerprint: baseSnapshot.binaryFingerprint,
        now: 1_000 + 60_000,
        maxAgeMs: 60_000,
      }),
    ).toMatchObject({ action: "drain_and_replace", reason: "max_age" })

    expect(
      evaluateProcessReuse({ ...baseSnapshot, draining: "high_memory_soft" }, {
        binaryFingerprint: baseSnapshot.binaryFingerprint,
      }),
    ).toMatchObject({ action: "drain_and_replace", reason: "high_memory_soft" })

    expect(
      evaluateProcessReuse({ ...baseSnapshot, poisoned: true }, {
        binaryFingerprint: baseSnapshot.binaryFingerprint,
      }),
    ).toMatchObject({ action: "drain_and_replace", reason: "control_timeout" })
  })
})

describe("ProcessLifecycleLog", () => {
  test("caps history at maxEntries, redacts secrets, and filters by agent", () => {
    const log = new ProcessLifecycleLog({ maxEntries: 3, quiet: true })
    log.record({ at: 1, agent: "antigravity", pid: 101, reason: "cli_upgraded", action: "closed", activeSessions: 0, detail: "sk-secret-1234567890abcdef" })
    log.record({ at: 2, agent: "codex", pid: 102, reason: "idle_retired", action: "closed", activeSessions: 0 })
    log.record({ at: 3, agent: "antigravity", pid: 103, reason: "control_timeout", action: "poisoned", activeSessions: 1 })
    log.record({ at: 4, agent: "claude", pid: 104, reason: "max_age", action: "closed", activeSessions: 0 })

    const all = log.recent()
    expect(all).toHaveLength(3)
    expect(all.map((e) => e.pid)).toEqual([102, 103, 104])
    expect(log.recent(10, "antigravity").map((e) => e.pid)).toEqual([103])
  })
})

describe("ProcessWatchdog", () => {
  function fakeAdapter(
    stats: () => ManagedProcessStats[],
    recycles: Array<{ pid: number; reason: ProcessRecycleReason; rssBytes?: number; force?: boolean }>,
    policy?: AgentAdapter["runtimePolicy"],
    observe?: (pid: number, aboveHard: boolean, hostPressure?: HostMemoryPressure) => void,
  ): AgentAdapter {
    return {
      spec: SPEC,
      runtimePolicy: policy,
      async reply() {},
      processStats: stats,
      observeProcessMemory: observe,
      async recycleProcess(pid, reason, info) {
        recycles.push({ pid, reason, rssBytes: info?.rssBytes, force: info?.force })
        return info?.force ? "closed" : "draining"
      },
    }
  }

  test("skips ps completely when no managed processes exist", async () => {
    let sampled = 0
    let sampledPressure = 0
    const watchdog = new ProcessWatchdog({
      adapters: () => [fakeAdapter(() => [], [])],
      log: new ProcessLifecycleLog({ quiet: true }),
      samplePs: async () => {
        sampled += 1
        return []
      },
      sampleHostPressure: async () => {
        sampledPressure += 1
        return "normal"
      },
    })
    await watchdog.tick()
    expect(sampled).toBe(0)
    expect(sampledPressure).toBe(0)
    watchdog.stop()
  })

  test("passes sampled host memory pressure to observeProcessMemory", async () => {
    const observed: Array<{ pid: number; aboveHard: boolean; hostPressure?: HostMemoryPressure }> = []
    const stat: ManagedProcessStats = {
      agent: "codex",
      pid: 201,
      startedAt: 5_000,
      lastActivityAt: 9_900,
      busy: false,
      draining: false,
      poisoned: false,
      controlTimeouts: 0,
      activeSessions: 0,
    }
    const watchdog = new ProcessWatchdog({
      adapters: () => [
        fakeAdapter(() => [stat], [], undefined, (pid, aboveHard, hostPressure) => {
          observed.push({ pid, aboveHard, hostPressure })
        }),
      ],
      log: new ProcessLifecycleLog({ quiet: true }),
      now: () => 10_000,
      samplePs: async () => [psRow(201, 1, 500)],
      sampleHostPressure: async () => "normal",
    })
    await watchdog.tick()
    expect(observed).toEqual([{ pid: 201, aboveHard: false, hostPressure: "normal" }])
    watchdog.stop()
  })

  test("drains busy processes only when root process exceeds soft limit, without killing active turns", async () => {
    const recycles: Array<{ pid: number; reason: ProcessRecycleReason; rssBytes?: number; force?: boolean }> = []
    const now = 10_000
    const stat: ManagedProcessStats = {
      agent: "antigravity",
      pid: 200,
      startedAt: 5_000,
      lastActivityAt: 9_900,
      busy: true,
      draining: false,
      poisoned: false,
      controlTimeouts: 0,
      activeSessions: 1,
    }
    const watchdog = new ProcessWatchdog({
      adapters: () => [
        fakeAdapter(() => [stat], recycles, {
          memorySoftBytes: 1_000,
          memoryHardBytes: 5_000,
        }),
      ],
      log: new ProcessLifecycleLog({ quiet: true }),
      now: () => now,
      samplePs: async () => [psRow(200, 1, 1_100), psRow(201, 200, 400)],
      sampleHostPressure: async () => "normal",
    })

    await watchdog.tick()
    expect(recycles).toEqual([{ pid: 200, reason: "high_memory_soft", rssBytes: 1_500, force: false }])
    watchdog.stop()
  })

  test("ignores busy child build tree RSS under normal host pressure, and recycles once idle", async () => {
    const recycles: Array<{ pid: number; reason: ProcessRecycleReason; rssBytes?: number; force?: boolean }> = []
    const observed: Array<{ pid: number; aboveHard: boolean; hostPressure?: HostMemoryPressure }> = []
    let stat: ManagedProcessStats = {
      agent: "codex",
      pid: 210,
      startedAt: 5_000,
      lastActivityAt: 9_900,
      busy: true,
      draining: false,
      poisoned: false,
      controlTimeouts: 0,
      activeSessions: 1,
    }
    let sample: PsRow[] = [psRow(210, 1, 800), psRow(211, 210, 5_000)]
    const watchdog = new ProcessWatchdog({
      adapters: () => [
        fakeAdapter(
          () => [stat],
          recycles,
          {
            memorySoftBytes: 1_000,
            memoryHardBytes: 5_000,
            hardBreachSamples: 2,
          },
          (pid, aboveHard, hostPressure) => observed.push({ pid, aboveHard, hostPressure }),
        ),
      ],
      log: new ProcessLifecycleLog({ quiet: true }),
      now: () => 10_000,
      samplePs: async () => sample,
      sampleHostPressure: async () => "normal",
    })

    await watchdog.tick()
    await watchdog.tick()
    await watchdog.tick()
    expect(recycles).toEqual([])
    expect(observed.at(-1)).toEqual({ pid: 210, aboveHard: true, hostPressure: "normal" })

    stat = { ...stat, busy: false }
    sample = [psRow(210, 1, 800), psRow(211, 210, 700)]
    await watchdog.tick()
    expect(recycles).toEqual([{ pid: 210, reason: "high_memory_soft", rssBytes: 1_500, force: false }])
    watchdog.stop()
  })

  test("drains busy child tree after sustained hard breaches when host pressure is not normal", async () => {
    const recycles: Array<{ pid: number; reason: ProcessRecycleReason; rssBytes?: number; force?: boolean }> = []
    const stat: ManagedProcessStats = {
      agent: "codex",
      pid: 220,
      startedAt: 5_000,
      lastActivityAt: 9_900,
      busy: true,
      draining: false,
      poisoned: false,
      controlTimeouts: 0,
      activeSessions: 1,
    }
    const watchdog = new ProcessWatchdog({
      adapters: () => [
        fakeAdapter(() => [stat], recycles, {
          memorySoftBytes: 1_000,
          memoryHardBytes: 5_000,
          hardBreachSamples: 2,
        }),
      ],
      log: new ProcessLifecycleLog({ quiet: true }),
      now: () => 10_000,
      samplePs: async () => [psRow(220, 1, 800), psRow(221, 220, 5_000)],
      sampleHostPressure: async () => "unknown",
    })

    await watchdog.tick()
    expect(recycles).toEqual([])
    await watchdog.tick()
    expect(recycles).toEqual([{ pid: 220, reason: "high_memory_soft", rssBytes: 5_800, force: false }])
    watchdog.stop()
  })

  test("reaps idle process after consecutive hard breaches and protects quiet or timed-out active turns", async () => {
    const recycles: Array<{ pid: number; reason: ProcessRecycleReason; rssBytes?: number; force?: boolean }> = []
    let now = 10_000
    let stat: ManagedProcessStats = {
      agent: "codex",
      pid: 300,
      startedAt: 1_000,
      lastActivityAt: 9_900,
      busy: true,
      draining: false,
      poisoned: false,
      controlTimeouts: 0,
      activeSessions: 1,
    }
    const watchdog = new ProcessWatchdog({
      adapters: () => [
        fakeAdapter(() => [stat], recycles, {
          memorySoftBytes: 1_000,
          memoryHardBytes: 5_000,
          hardBreachSamples: 2,
          silentStallMs: 30_000,
        }),
      ],
      log: new ProcessLifecycleLog({ quiet: true }),
      now: () => now,
      samplePs: async () => [psRow(300, 1, 6_000)],
    })

    // First sample above hard limit: still only soft drain while busy & active.
    await watchdog.tick()
    expect(recycles).toEqual([{ pid: 300, reason: "high_memory_soft", rssBytes: 6_000, force: false }])

    // Second sample while busy & still actively producing output -> do NOT blind kill!
    stat = { ...stat, draining: true, lastActivityAt: now }
    await watchdog.tick()
    expect(recycles).toHaveLength(1)

    // Quiet output and a past control timeout are compatible with live tools or approvals.
    now += 40_000
    stat = { ...stat, controlTimeouts: 1 }
    await watchdog.tick()
    expect(recycles).toHaveLength(1)

    // Idle processes may be reaped. The adapter must recheck work before it closes.
    recycles.length = 0
    stat = { ...stat, pid: 301, busy: false, draining: false, lastActivityAt: now }
    const watchdog2 = new ProcessWatchdog({
      adapters: () => [
        fakeAdapter(() => [stat], recycles, {
          memorySoftBytes: 1_000,
          memoryHardBytes: 5_000,
          hardBreachSamples: 2,
        }),
      ],
      log: new ProcessLifecycleLog({ quiet: true }),
      now: () => now,
      samplePs: async () => [psRow(301, 1, 6_000)],
    })
    await watchdog2.tick()
    expect(recycles[0]).toEqual({ pid: 301, reason: "high_memory_soft", rssBytes: 6_000, force: false })
    await watchdog2.tick()
    expect(recycles[1]).toEqual({ pid: 301, reason: "high_memory_hard", rssBytes: 6_000, force: false })

    watchdog.stop()
    watchdog2.stop()
    expect(DEFAULT_RUNTIME_POLICY.watchdogIntervalMs).toBe(60_000)
  })

  test("retires idle process exceeding maxAgeMs and stops ticks cleanly after stop()", async () => {
    const recycles: Array<{ pid: number; reason: ProcessRecycleReason; rssBytes?: number; force?: boolean }> = []
    let sampled = 0
    const stat: ManagedProcessStats = {
      agent: "codex",
      pid: 400,
      startedAt: 1_000,
      lastActivityAt: 1_000,
      busy: false,
      draining: false,
      poisoned: false,
      controlTimeouts: 0,
      activeSessions: 0,
    }
    const watchdog = new ProcessWatchdog({
      adapters: () => [fakeAdapter(() => [stat], recycles, { maxAgeMs: 10_000 })],
      log: new ProcessLifecycleLog({ quiet: true }),
      now: () => 20_000,
      samplePs: async () => {
        sampled += 1
        return [psRow(400, 1, 500)]
      },
      intervalMs: 10,
    })

    await watchdog.tick()
    expect(recycles).toEqual([{ pid: 400, reason: "max_age", rssBytes: 500, force: undefined }])
    watchdog.start()
    watchdog.stop()
    const beforeStop = sampled
    await Bun.sleep(40)
    await watchdog.tick()
    expect(sampled).toBe(beforeStop)
  })
})


test("admits one replacement and waits on a hard breach with unknown pressure", () => {
  expect(canStartReplacement([], "unknown")).toBe(true)
  expect(canStartReplacement([{ aboveHard: false }], "unknown")).toBe(true)
  expect(canStartReplacement([{ aboveHard: true }], "unknown")).toBe(false)
  expect(canStartReplacement([{ aboveHard: true }], "normal")).toBe(true)
  expect(canStartReplacement([{ aboveHard: false }, { aboveHard: false }], "normal")).toBe(false)
  expect(canStartReplacement([], "emergency")).toBe(true)
  expect(canStartReplacement([{ aboveHard: false }], "emergency")).toBe(false)
})

describe("sampleHostMemoryPressure & freshHostMemoryPressure", () => {
  test("maps darwin sysctl levels and failures to host memory pressure", async () => {
    await expect(
      sampleHostMemoryPressure("darwin", async () => ({
        stdout: "kern.memorystatus_vm_pressure_level: 1\n",
        pid: 1,
        cpuMicros: 0,
      })),
    ).resolves.toBe("normal")
    await expect(
      sampleHostMemoryPressure("darwin", async () => ({
        stdout: "kern.memorystatus_vm_pressure_level: 2\n",
        pid: 1,
        cpuMicros: 0,
      })),
    ).resolves.toBe("warn")
    await expect(
      sampleHostMemoryPressure("darwin", async () => ({
        stdout: "kern.memorystatus_vm_pressure_level: 4\n",
        pid: 1,
        cpuMicros: 0,
      })),
    ).resolves.toBe("emergency")
    await expect(
      sampleHostMemoryPressure("darwin", async () => {
        throw new Error("sysctl failed")
      }),
    ).resolves.toBe("unknown")
  })

  test("maps linux /proc/meminfo availability ratios and falls back on unknown platforms", async () => {
    const meminfo = (availKb: number) =>
      `MemTotal:        1000000 kB\nMemAvailable:    ${String(availKb).padStart(7, " ")} kB\nSwapTotal:             0 kB\nSwapFree:              0 kB\n`
    await expect(sampleHostMemoryPressure("linux", undefined, async () => meminfo(200_000))).resolves.toBe("normal")
    await expect(sampleHostMemoryPressure("linux", undefined, async () => meminfo(100_000))).resolves.toBe("warn")
    await expect(sampleHostMemoryPressure("linux", undefined, async () => meminfo(40_000))).resolves.toBe("emergency")
    await expect(
      sampleHostMemoryPressure("linux", undefined, async () => {
        throw new Error("enoent")
      }),
    ).resolves.toBe("unknown")
    await expect(sampleHostMemoryPressure("win32")).resolves.toBe("unknown")
  })

  test("expires stale host memory pressure readings to unknown", () => {
    expect(freshHostMemoryPressure(undefined, 10_000)).toBe("unknown")
    expect(freshHostMemoryPressure({ value: "normal", at: 1_000 }, 1_000 + HOST_PRESSURE_STALE_MS)).toBe("normal")
    expect(freshHostMemoryPressure({ value: "normal", at: 1_000 }, 1_000 + HOST_PRESSURE_STALE_MS + 1)).toBe("unknown")
  })
})

describe("waitForProcessRelease", () => {
  test("throws session or capacity timeout messages on deadline and stops immediately on abort", async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(waitForProcessRelease(() => false, controller.signal)).rejects.toThrow(/aborted/i)

    const originalNow = performance.now.bind(performance)
    let calls = 0
    performance.now = () => {
      calls += 1
      return calls === 1 ? 1_000 : 62_000
    }
    try {
      await expect(waitForProcessRelease(() => false)).rejects.toThrow(SESSION_RELEASE_TIMEOUT_MESSAGE)
      calls = 0
      await expect(waitForProcessRelease(() => false, undefined, REPLACEMENT_CAPACITY_TIMEOUT_MESSAGE)).rejects.toThrow(
        REPLACEMENT_CAPACITY_TIMEOUT_MESSAGE,
      )
    } finally {
      performance.now = originalNow
    }
  })
})

test("reclaimableProcess prefers the lighter, newer process and skips poisoned, re-login and closing ones", () => {
  const old = { startedAt: 1, draining: "high_memory_soft" as const }
  const recent = { startedAt: 2, draining: "cli_upgraded" as const }
  const heavy = { startedAt: 3, draining: "high_memory_soft" as const, aboveHard: true }
  expect(reclaimableProcess([old, recent, heavy])).toBe(recent)
  expect(reclaimableProcess([heavy])).toBe(heavy)
  expect(reclaimableProcess([{ ...old, poisoned: true }, { startedAt: 4, draining: "credential_changed" as const }])).toBeUndefined()
  expect(reclaimableProcess([old, { ...recent, closing: Promise.resolve() }])).toBeUndefined()
  // Signed in again after both started, whatever made them retire first.
  expect(reclaimableProcess([old, recent], 3)).toBeUndefined()
})

test("mustKeepServing spares an outdated process only while no replacement could follow it", () => {
  const current = { startedAt: 2 }
  expect(mustKeepServing(current, "cli_upgraded", [], "normal")).toBe(false)
  expect(mustKeepServing(current, "cli_upgraded", [{}], "normal")).toBe(true)
  expect(mustKeepServing(current, "cli_upgraded", [{}], "normal", 3)).toBe(false)
  // A newer sign-in: the busy process serves on rather than failing the message, and is replaced once idle.
  expect(mustKeepServing(current, "credential_changed", [{}], "normal")).toBe(true)
  expect(mustKeepServing(current, "credential_changed", [], "normal")).toBe(false)
  expect(mustKeepServing({ ...current, poisoned: true }, "max_age", [{}], "normal")).toBe(false)
})

test("ProcessWatchdog enforces cross-adapter global idle RSS cap while sparing non-reopenable processes outside emergency", async () => {
  const GIB = 1024 ** 3
  const MIB = 1024 ** 2
  let nowMs = 10_000_000
  let hostPressure: HostMemoryPressure = "normal"
  const recycled: Array<{ agent: string; pid: number; reason: ProcessRecycleReason }> = []
  let statsA: Array<ManagedProcessStats & { rssBytes: number }> = [
    { agent: "claude", pid: 101, startedAt: nowMs - DEFAULT_GLOBAL_IDLE_GRACE_MS - 10_000, lastActivityAt: nowMs - DEFAULT_GLOBAL_IDLE_GRACE_MS - 9_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: Math.round(1.4 * GIB) },
    { agent: "claude", pid: 102, startedAt: nowMs - DEFAULT_GLOBAL_IDLE_GRACE_MS - 8_000, lastActivityAt: nowMs - DEFAULT_GLOBAL_IDLE_GRACE_MS - 2_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: Math.round(1.3 * GIB) },
  ]
  let statsB: Array<ManagedProcessStats & { rssBytes: number }> = []
  const makeAdapter = (id: string, getStats: () => Array<ManagedProcessStats & { rssBytes: number }>, setStats: (next: Array<ManagedProcessStats & { rssBytes: number }>) => void): AgentAdapter => ({
    spec: { id, label: id, transport: "fake", experimental: false, capabilities: { reasoning: false, steer: false, interrupt: false, plan: false, question: false, usage: "none", models: "static", efforts: false, permissionModes: [], modes: [] } },
    reply: async () => {},
    processStats: () => getStats(),
    recycleProcess: async (pid, reason) => {
      recycled.push({ agent: id, pid, reason })
      setStats(getStats().filter((s) => s.pid !== pid))
      return "closed"
    },
  })
  const watchdog = new ProcessWatchdog({
    adapters: () => [
      makeAdapter("claude", () => statsA, (next) => { statsA = next }),
      makeAdapter("grok", () => statsB, (next) => { statsB = next }),
    ],
    log: new ProcessLifecycleLog({ quiet: true }),
    now: () => nowMs,
    totalMemoryBytes: () => 8 * GIB, // normal idle budget = 2 GiB
    sampleHostPressure: async () => hostPressure,
    samplePs: async () => [...statsA, ...statsB].map((s) => ({ pid: s.pid, ppid: 1, rssBytes: s.rssBytes, cpuPercent: 0, elapsedSec: 10, cpuSec: 1 })),
  })

  // Normal pressure (2 GiB cap): oldest idle pid 101 (1.4 GiB) evicted, leaving pid 102 (1.3 GiB <= 2 GiB).
  await watchdog.tick()
  expect(recycled).toEqual([{ agent: "claude", pid: 101, reason: "idle_retired" }])
  expect(statsA.map((s) => s.pid)).toEqual([102])

  // Warn pressure (1 GiB cap): non-reopenable oldest pid 201 is spared; reopenable pid 202 is evicted instead.
  recycled.length = 0
  hostPressure = "warn"
  statsA = [
    { agent: "claude", pid: 202, startedAt: nowMs - 5_000, lastActivityAt: nowMs - 1_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: 600 * MIB },
  ]
  statsB = [
    { agent: "grok", pid: 201, startedAt: nowMs - 9_000, lastActivityAt: nowMs - 8_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: false, rssBytes: 600 * MIB },
  ]
  await watchdog.tick()
  expect(recycled).toEqual([{ agent: "claude", pid: 202, reason: "idle_retired" }])
  expect(statsB.map((s) => s.pid)).toEqual([201])

  // Emergency pressure (0 B cap): even non-reopenable idle pid 201 is reclaimed.
  recycled.length = 0
  hostPressure = "emergency"
  await watchdog.tick()
  expect(recycled).toEqual([{ agent: "grok", pid: 201, reason: "high_memory_hard" }])
  expect(statsB).toEqual([])
})

test("ProcessWatchdog leaves a process whose background work runs on without a turn, except in an emergency", async () => {
  const MIB = 1024 * 1024
  const GIB = 1024 * MIB
  let hostPressure: "normal" | "emergency" = "normal"
  const recycled: ProcessRecycleReason[] = []
  const stat: ManagedProcessStats = {
    agent: "antigravity", pid: 301, startedAt: 0, lastActivityAt: 0, busy: false, draining: false, poisoned: false,
    controlTimeouts: 0, activeSessions: 1, reopenable: true, openWork: true,
  }
  const watchdog = new ProcessWatchdog({
    adapters: () => [{
      spec: { id: "antigravity", label: "agy", transport: "fake", experimental: false, capabilities: { reasoning: false, steer: false, interrupt: false, plan: false, question: false, usage: "none", models: "static", efforts: false, permissionModes: [], modes: [] } },
      reply: async () => {},
      processStats: () => [stat],
      recycleProcess: async (_pid, reason) => {
        recycled.push(reason)
        return "closed"
      },
    }],
    log: new ProcessLifecycleLog({ quiet: true }),
    // Over every limit: age, soft and hard RSS, the idle budget.
    now: () => 365 * 24 * 60 * 60_000,
    totalMemoryBytes: () => 8 * GIB,
    sampleHostPressure: async () => hostPressure,
    samplePs: async () => [{ pid: 301, ppid: 1, rssBytes: 64 * GIB, cpuPercent: 0, elapsedSec: 10, cpuSec: 1 }],
  })
  for (let tick = 0; tick < 4; tick += 1) await watchdog.tick()
  expect(recycled).toEqual([])
  hostPressure = "emergency"
  await watchdog.tick()
  expect(recycled.length).toBeGreaterThan(0)
})

describe("ProcessWatchdog global idle grace window", () => {
  const MIB = 1024 * 1024
  const GIB = 1024 * MIB

  function makeAdapter(
    id: string,
    getStats: () => Array<ManagedProcessStats & { rssBytes: number }>,
    setStats: (next: Array<ManagedProcessStats & { rssBytes: number }>) => void,
    recycled: Array<{ agent: string; pid: number; reason: ProcessRecycleReason }>,
    policy?: AgentAdapter["runtimePolicy"],
  ): AgentAdapter {
    return {
      spec: {
        id,
        label: id,
        transport: "fake",
        experimental: false,
        capabilities: {
          reasoning: false,
          steer: false,
          interrupt: false,
          plan: false,
          question: false,
          usage: "none",
          models: "static",
          efforts: false,
          permissionModes: [],
          modes: [],
        },
      },
      runtimePolicy: policy,
      reply: async () => {},
      processStats: () => getStats(),
      recycleProcess: async (pid, reason) => {
        recycled.push({ agent: id, pid, reason })
        setStats(getStats().filter((s) => s.pid !== pid))
        return "closed"
      },
    }
  }

  test("spares recently active idle sessions under normal pressure while evicting 0-session probes and older sessions first", async () => {
    let nowMs = 10_000_000
    const recycled: Array<{ agent: string; pid: number; reason: ProcessRecycleReason }> = []
    let stats: Array<ManagedProcessStats & { rssBytes: number }> = [
      // Recently active session (43s idle) -> spared under normal pressure.
      { agent: "antigravity", pid: 101, startedAt: nowMs - 120_000, lastActivityAt: nowMs - 43_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: 900 * MIB },
      // 0-session probe (5s idle) -> NOT spared, evicted first (oldest non-protected candidate).
      { agent: "claude", pid: 102, startedAt: nowMs - 10_000, lastActivityAt: nowMs - 5_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 0, reopenable: true, rssBytes: 600 * MIB },
      // Older session (6 min idle) -> NOT spared, evicted first (oldest overall).
      { agent: "codex", pid: 103, startedAt: nowMs - 400_000, lastActivityAt: nowMs - 6 * 60_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: 900 * MIB },
    ]
    const watchdog = new ProcessWatchdog({
      adapters: () => [makeAdapter("pool", () => stats, (next) => { stats = next }, recycled)],
      log: new ProcessLifecycleLog({ quiet: true }),
      now: () => nowMs,
      totalMemoryBytes: () => 8 * GIB, // normal budget = 2 GiB (2048 MiB)
      sampleHostPressure: async () => "normal",
      samplePs: async () => stats.map((s) => ({ pid: s.pid, ppid: 1, rssBytes: s.rssBytes, cpuPercent: 0, elapsedSec: 10, cpuSec: 1 })),
    })

    // Total RSS = 2400 MiB > 2048 MiB; pid 103 (oldest eligible, 900 MiB) brings total to 1500 MiB <= 2048 MiB.
    await watchdog.tick()
    expect(recycled).toEqual([{ agent: "pool", pid: 103, reason: "idle_retired" }])
    expect(stats.map((s) => s.pid)).toEqual([101, 102])

    // Add another 800 MiB recently-active session so total = 2300 MiB > 2048 MiB; 0-session probe pid 102 is evicted while 101 and 104 are spared.
    stats.push({ agent: "antigravity", pid: 104, startedAt: nowMs - 60_000, lastActivityAt: nowMs - 20_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: 800 * MIB })
    recycled.length = 0
    await watchdog.tick()
    expect(recycled).toEqual([{ agent: "pool", pid: 102, reason: "idle_retired" }])
    expect(stats.map((s) => s.pid)).toEqual([101, 104])

    // Even when ONLY recently-active idle sessions exceed budget under normal pressure, they are spared until past grace.
    stats.push({ agent: "antigravity", pid: 105, startedAt: nowMs - 60_000, lastActivityAt: nowMs - 10_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: 800 * MIB })
    recycled.length = 0
    await watchdog.tick()
    expect(recycled).toEqual([])
    expect(stats.map((s) => s.pid)).toEqual([101, 104, 105])

    // Advance past grace window for pid 101 only (idle = 5 min exactly).
    nowMs = 10_000_000 - 43_000 + DEFAULT_GLOBAL_IDLE_GRACE_MS
    await watchdog.tick()
    expect(recycled).toEqual([{ agent: "pool", pid: 101, reason: "idle_retired" }])
    expect(stats.map((s) => s.pid)).toEqual([104, 105])
    watchdog.stop()
  })

  test("does not spare recently active idle sessions under warn, unknown, or emergency pressure", async () => {
    for (const pressure of ["warn", "unknown", "emergency"] as const) {
      const nowMs = 10_000_000
      const recycled: Array<{ agent: string; pid: number; reason: ProcessRecycleReason }> = []
      let stats: Array<ManagedProcessStats & { rssBytes: number }> = [
        // Busy peer keeps total RSS (2.4 GiB) above the 2 GiB unknown/1 GiB warn/0 emergency budget without hitting 2 GiB per-process soft limit.
        { agent: "antigravity", pid: 200, startedAt: nowMs - 30_000, lastActivityAt: nowMs - 1_000, busy: true, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: 1200 * MIB },
        { agent: "antigravity", pid: 201, startedAt: nowMs - 20_000, lastActivityAt: nowMs - 10_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: 1200 * MIB },
      ]
      const watchdog = new ProcessWatchdog({
        adapters: () => [makeAdapter("antigravity", () => stats, (next) => { stats = next }, recycled)],
        log: new ProcessLifecycleLog({ quiet: true }),
        now: () => nowMs,
        totalMemoryBytes: () => 8 * GIB,
        sampleHostPressure: async () => pressure,
        samplePs: async () => stats.map((s) => ({ pid: s.pid, ppid: 1, rssBytes: s.rssBytes, cpuPercent: 0, elapsedSec: 10, cpuSec: 1 })),
      })
      await watchdog.tick()
      expect(recycled).toEqual([{
        agent: "antigravity",
        pid: 201,
        reason: pressure === "emergency" ? "high_memory_hard" : "idle_retired",
      }])
      expect(stats.map((s) => s.pid)).toEqual([200])
      watchdog.stop()
    }
  })

  test("does not exempt a process on backwards clock skew", async () => {
    const nowMs = 10_000_000
    const recycled: Array<{ agent: string; pid: number; reason: ProcessRecycleReason }> = []
    let stats: Array<ManagedProcessStats & { rssBytes: number }> = [
      // Busy peer keeps total RSS (2.4 GiB) above the 2 GiB normal idle budget without hitting 2 GiB per-process soft limit.
      { agent: "antigravity", pid: 300, startedAt: nowMs - 30_000, lastActivityAt: nowMs - 1_000, busy: true, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: 1200 * MIB },
      { agent: "antigravity", pid: 301, startedAt: nowMs - 10_000, lastActivityAt: nowMs + 30_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: 1200 * MIB },
    ]
    const watchdog = new ProcessWatchdog({
      adapters: () => [makeAdapter("antigravity", () => stats, (next) => { stats = next }, recycled)],
      log: new ProcessLifecycleLog({ quiet: true }),
      now: () => nowMs,
      totalMemoryBytes: () => 8 * GIB,
      sampleHostPressure: async () => "normal",
      samplePs: async () => stats.map((s) => ({ pid: s.pid, ppid: 1, rssBytes: s.rssBytes, cpuPercent: 0, elapsedSec: 10, cpuSec: 1 })),
    })
    await watchdog.tick()
    expect(recycled).toEqual([{ agent: "antigravity", pid: 301, reason: "idle_retired" }])
    expect(stats.map((s) => s.pid)).toEqual([300])
    watchdog.stop()
  })

  test("still enforces per-process soft and hard memory limits on recently active idle sessions", async () => {
    const nowMs = 10_000_000
    const recycled: Array<{ agent: string; pid: number; reason: ProcessRecycleReason }> = []
    let stats: Array<ManagedProcessStats & { rssBytes: number }> = [
      { agent: "antigravity", pid: 401, startedAt: nowMs - 20_000, lastActivityAt: nowMs - 5_000, busy: false, draining: false, poisoned: false, controlTimeouts: 0, activeSessions: 1, reopenable: true, rssBytes: 2500 * MIB },
    ]
    const watchdog = new ProcessWatchdog({
      adapters: () => [
        makeAdapter("antigravity", () => stats, (next) => { stats = next }, recycled, {
          memorySoftBytes: 2 * GIB,
          memoryHardBytes: 6 * GIB,
        }),
      ],
      log: new ProcessLifecycleLog({ quiet: true }),
      now: () => nowMs,
      totalMemoryBytes: () => 16 * GIB,
      sampleHostPressure: async () => "normal",
      samplePs: async () => stats.map((s) => ({ pid: s.pid, ppid: 1, rssBytes: s.rssBytes, cpuPercent: 0, elapsedSec: 10, cpuSec: 1 })),
    })
    await watchdog.tick()
    expect(recycled).toEqual([{ agent: "antigravity", pid: 401, reason: "high_memory_soft" }])
    watchdog.stop()
  })
})
