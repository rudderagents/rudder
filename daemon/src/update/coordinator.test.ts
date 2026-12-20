import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ApplyResult, Channel } from "./channels"
import { UpdateCoordinator } from "./coordinator"
import type { DrainGate, DrainResult } from "./drain-gate"
import type { IdleSnapshot } from "./idle"
import { Journal } from "./journal"
import type { RudderdRelease } from "./manifest"
import type { CheckResult, ReleaseSource } from "./release-source"
import { UpdateStateStore } from "./state"
import type { UpdateLevel, UpdateStatus } from "./types"

const MIN = 60_000
const HOUR = 60 * MIN
let dir: string
let state: UpdateStateStore
let journal: Journal
let pendingStoreOps = 0

function track<A extends unknown[], R>(fn: (...a: A) => Promise<R>): (...a: A) => Promise<R> {
  return async (...a) => {
    pendingStoreOps++
    try {
      return await fn(...a)
    } finally {
      pendingStoreOps--
    }
  }
}

const quietSnap = (): IdleSnapshot => ({ runningTurns: 0, pendingApprovals: 0, backgroundTasks: 0, scheduledWithin10Min: 0, lastInterestAt: null })

function release(level: UpdateLevel = "normal", version = "1.2.0"): RudderdRelease {
  return { version, protocol: 1, protocolMin: 1, artifacts: {}, schemaEpoch: 0, level, summary: { en: "x" }, notes: {}, rollout: { percent: 100, halted: false } }
}

type Rig = ReturnType<typeof rig>
function rig(opts: { level?: UpdateLevel; checkEnabled?: boolean; envAutoOff?: boolean; random?: number; restartThrows?: boolean; platform?: NodeJS.Platform; windowsEnabled?: boolean } = {}) {
  let clock = 1_000_000_000
  let rel: RudderdRelease | null = release(opts.level)
  const timers: { id: number; at: number; fn: () => void }[] = []
  let sets = 0
  let clears = 0
  let ids = 0
  const setTimer = ((fn: () => void, ms: number) => {
    sets++
    const t = { id: ++ids, at: clock + ms, fn, unref() {} }
    timers.push(t)
    return t
  }) as unknown as typeof setTimeout
  const clearTimer = ((t: { id: number }) => {
    clears++
    const i = timers.findIndex((x) => x.id === t.id)
    if (i >= 0) timers.splice(i, 1)
  }) as unknown as typeof clearTimeout

  const idle = { snap: quietSnap() }
  const log = { checks: 0, checkTimes: [] as number[], applies: [] as string[], restarts: [] as string[], reminds: [] as string[], statuses: [] as UpdateStatus[], lines: [] as string[], drains: 0, releases: 0, abandons: 0 }
  const checkResults: CheckResult[] = []
  let cachedFresh = false
  let releaseOnCheck: RudderdRelease | null = null
  const source = {
    current: () => (rel ? { serial: 1, issuedAt: null, rudderd: rel, windowsEnabled: opts.windowsEnabled ?? false, control: null } : null),
    cachedWithin: () => (cachedFresh ? source.current() : null),
    check: async () => {
      log.checks++
      log.checkTimes.push(clock)
      if (releaseOnCheck) {
        rel = releaseOnCheck
        releaseOnCheck = null
      }
      return checkResults.shift() ?? ({ kind: "unchanged" } as CheckResult)
    },
  } as unknown as ReleaseSource

  const canApplyOpts: ({ manual?: boolean } | undefined)[] = []
  const applyResults: (ApplyResult | (() => Promise<ApplyResult>))[] = []
  const channel: Channel = {
    kind: "homebrew",
    detect: () => true,
    canApply: async (_target, o) => {
      canApplyOpts.push(o)
      return { ok: true }
    },
    apply: async (target) => {
      log.applies.push(target)
      const next = applyResults.shift() ?? { kind: "applied" as const }
      return typeof next === "function" ? next() : next
    },
    manualCommand: () => "brew upgrade rudderagents/tap/rudder",
  }

  const drainResults: (DrainResult | (() => Promise<DrainResult>))[] = []
  let held = false
  const drain = {
    drain: async (signal: AbortSignal) => {
      log.drains++
      const next = drainResults.shift() ?? "drained"
      if (typeof next === "function") {
        held = true
        const r = await next()
        if (signal.aborted) {
          held = false
          return "gaveUp" as DrainResult
        }
        held = r === "drained"
        return r
      }
      held = next === "drained"
      return next
    },
    release: () => {
      if (held) log.releases++
      held = false
    },
    abandon: () => {
      log.abandons++
      held = false
    },
    held: () => held,
  } as unknown as DrainGate

  const co = new UpdateCoordinator({
    current: "1.0.0",
    state,
    journal,
    source,
    channel,
    drain,
    idle: () => idle.snap,
    localSchemaEpoch: () => 0,
    platform: opts.platform,
    envAutoOff: opts.envAutoOff ?? false,
    checkEnabled: opts.checkEnabled ?? true,
    onStatus: (s) => log.statuses.push(s),
    onRestarting: async (t) => {
      log.restarts.push(t)
      if (opts.restartThrows) throw new Error("exit blocked")
    },
    log: (l) => log.lines.push(l),
    onRemind: (r) => log.reminds.push(r.target),
    now: () => clock,
    random: () => opts.random ?? 0.5,
    setTimer,
    clearTimer,
  })

  // Deterministic: every collaborator but the two file stores is a pure promise, so once no store write is in flight
  // and a macrotask has passed (draining all microtasks), nothing further can start.
  const flush = async () => {
    do await new Promise<void>((r) => setImmediate(r))
    while (pendingStoreOps > 0)
  }
  const advance = async (ms: number) => {
    const end = clock + ms
    for (;;) {
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      timers.splice(timers.indexOf(next), 1)
      clock = Math.max(clock, next.at)
      next.fn()
      await flush()
    }
    clock = end
  }
  return {
    co, idle, log, canApplyOpts, checkResults, applyResults, drainResults, advance, flush, timers,
    setRelease: (r: RudderdRelease | null) => (rel = r),
    setReleaseOnCheck: (r: RudderdRelease) => (releaseOnCheck = r),
    setCached: (v: boolean) => (cachedFresh = v),
    clock: () => clock,
    counts: () => ({ sets, clears, live: timers.length }),
    isHeld: () => held,
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rudder-coordinator-"))
  state = await UpdateStateStore.open(dir)
  journal = new Journal(dir)
  pendingStoreOps = 0
  state.update = track(state.update.bind(state))
  journal.write = track(journal.write.bind(journal))
  journal.clear = track(journal.clear.bind(journal))
  journal.read = track(journal.read.bind(journal))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function primed(r: Rig) {
  r.co.start()
  await r.advance(3 * HOUR + 1)
}

test("first check is scheduled within 0–6 h of start", async () => {
  const r = rig()
  r.co.start()
  await r.advance(3 * HOUR - 1000)
  expect(r.log.checks).toBe(0)
  await r.advance(2000)
  expect(r.log.checks).toBe(1)
  r.co.stop()
})

test("checks again 24 h after a successful check", async () => {
  const r = rig({ random: 0 })
  r.setRelease(null)
  r.co.start()
  await r.advance(1)
  expect(r.log.checks).toBe(1)
  await r.advance(24 * HOUR - 10)
  expect(r.log.checks).toBe(1)
  await r.advance(20)
  expect(r.log.checks).toBe(2)
  r.co.stop()
})

test("backs off 1 h, 4 h, 24 h, 24 h after failures", async () => {
  const r = rig({ random: 0 })
  r.setRelease(null)
  for (let i = 0; i < 5; i++) r.checkResults.push({ kind: "failed", reason: "network" })
  r.co.start()
  await r.advance(1)
  expect(r.log.checks).toBe(1)
  for (const [n, wait] of [[2, HOUR], [3, 4 * HOUR], [4, 24 * HOUR], [5, 24 * HOUR]] as const) {
    const last = r.log.checkTimes.at(-1) ?? 0
    await r.advance(last + wait - 1000 - r.clock())
    expect(r.log.checks).toBe(n - 1)
    await r.advance(2000)
    expect(r.log.checks).toBe(n)
  }
  r.co.stop()
})

test("does not start applying while a turn runs, then applies when idle", async () => {
  const r = rig({ level: "critical" })
  r.idle.snap = { ...quietSnap(), runningTurns: 1 }
  await primed(r)
  expect(r.co.status().phase).toBe("waitingIdle")
  expect(r.log.drains).toBe(0)
  await r.advance(5 * MIN)
  expect(r.log.drains).toBe(0)
  r.idle.snap = quietSnap()
  await r.advance(31_000)
  expect(r.log.applies).toEqual(["1.2.0"])
  expect(r.log.restarts).toEqual(["1.2.0"])
  r.co.stop()
})

test("non-critical waits for quiet (no interest.set for 15 min); critical only waits for idle", async () => {
  const r = rig({ level: "normal" })
  const t0 = 1_000_000_000
  r.idle.snap = { ...quietSnap(), lastInterestAt: t0 + 3 * HOUR - MIN }
  await primed(r)
  expect(r.co.status().waitingFor).toBe("quiet")
  await r.advance(10 * MIN)
  expect(r.log.drains).toBe(0)
  await r.advance(6 * MIN)
  expect(r.log.applies).toEqual(["1.2.0"])
  r.co.stop()

  const c = rig({ level: "critical" })
  c.idle.snap = { ...quietSnap(), lastInterestAt: 1_000_000_000 + 3 * HOUR }
  await primed(c)
  expect(c.log.applies).toEqual(["1.2.0"])
  c.co.stop()
})

test("gives up after 3 minutes of draining, releases, and returns to waitingIdle", async () => {
  const r = rig({ level: "critical" })
  r.drainResults.push("gaveUp")
  await primed(r)
  expect(r.log.drains).toBe(1)
  expect(r.co.status().phase).toBe("waitingIdle")
  expect(r.log.applies).toEqual([])
  expect(state.get().failures).toEqual([])
  await r.advance(31_000)
  expect(r.log.drains).toBe(2)
  expect(r.log.applies).toEqual(["1.2.0"])
  r.co.stop()
})

test("leaseHeld (Mac app draining) returns to waitingIdle without counting a failure", async () => {
  const r = rig({ level: "critical" })
  r.drainResults.push("leaseHeld")
  await primed(r)
  expect(r.co.status().phase).toBe("waitingIdle")
  expect(r.co.status().lastFailure).toBeNull()
  r.co.stop()
})

test("two failures of the same version stop auto attempts; applyNow still works", async () => {
  const r = rig({ level: "critical" })
  r.applyResults.push({ kind: "failed", reason: "boom" }, { kind: "failed", reason: "boom" })
  await primed(r)
  expect(r.co.status().phase).toBe("failed")
  expect(state.get().failures[0]?.attempts).toBe(1)
  await r.advance(HOUR + 1000)
  expect(r.log.applies).toHaveLength(2)
  expect(state.get().failures[0]?.attempts).toBe(2)
  await r.advance(5 * HOUR)
  expect(r.log.applies).toHaveLength(2)
  expect(r.co.status().blockedBy).toBe("failedTwice")
  expect(r.log.reminds).toEqual([])
  expect(await r.co.applyNow()).toEqual({ accepted: true })
  await r.advance(1000)
  expect(r.log.applies).toHaveLength(3)
  expect(r.log.restarts).toEqual(["1.2.0"])
  r.co.stop()
})

test("brew lock retries after 30 minutes without a failure count", async () => {
  const r = rig({ level: "critical" })
  r.applyResults.push({ kind: "retryLater", afterMs: 30 * MIN, reason: "brewLocked" })
  await primed(r)
  expect(r.log.applies).toHaveLength(1)
  expect(r.co.status().phase).toBe("available")
  expect(state.get().failures).toEqual([])
  expect(r.isHeld()).toBe(false)
  await r.advance(29 * MIN)
  expect(r.log.applies).toHaveLength(1)
  await r.advance(2 * MIN)
  expect(r.log.applies).toHaveLength(2)
  expect(r.log.restarts).toEqual(["1.2.0"])
  r.co.stop()
})

test("auto off + critical → onRemind each pass incl. one 24 h re-check, never apply", async () => {
  const r = rig({ level: "critical" })
  await state.update((s) => {
    s.auto = false
  })
  await primed(r)
  expect(r.log.reminds).toEqual(["1.2.0"])
  expect(r.co.status().blockedBy).toBe("autoOff")
  await r.advance(25 * HOUR)
  expect(new Set(r.log.reminds)).toEqual(new Set(["1.2.0"]))
  expect(r.log.reminds.length).toBeGreaterThanOrEqual(2)
  expect(r.log.drains).toBe(0)
  r.co.stop()
})

test("applyNow does not flip state.auto", async () => {
  const r = rig({ level: "normal" })
  await state.update((s) => {
    s.auto = false
  })
  await primed(r)
  expect(await r.co.applyNow()).toEqual({ accepted: true })
  expect(r.co.status().manualPending).toBe(true)
  expect(r.co.status().waitingFor).toBe("idle")
  await r.advance(1000)
  expect(r.log.restarts).toEqual(["1.2.0"])
  expect(state.get().auto).toBe(false)
  r.co.stop()
})

test("setAuto(true) starts waitingIdle at once and persists", async () => {
  const r = rig({ level: "critical" })
  await state.update((s) => {
    s.auto = false
  })
  await primed(r)
  expect(r.co.status().phase).toBe("available")
  const s = await r.co.setAuto(true)
  expect(s.phase).toBe("waitingIdle")
  expect(state.get().auto).toBe(true)
  await r.advance(1)
  expect(r.log.restarts).toEqual(["1.2.0"])
  r.co.stop()
})

test("cancelManual during draining releases the lease and returns to available; during applying it is a no-op", async () => {
  const r = rig({ level: "normal" })
  await state.update((s) => {
    s.auto = false
  })
  await primed(r)
  let finish!: (v: DrainResult) => void
  r.drainResults.push(() => new Promise<DrainResult>((res) => (finish = res)))
  await r.co.applyNow()
  await r.advance(1)
  expect(r.co.status().phase).toBe("draining")
  expect(r.isHeld()).toBe(true)
  const s = await r.co.cancelManual()
  expect(s.phase).toBe("available")
  expect(s.manualPending).toBe(false)
  expect(r.isHeld()).toBe(false)
  finish("drained")
  await r.flush()
  expect(r.log.applies).toEqual([])
  expect(r.isHeld()).toBe(false)

  let done!: (v: ApplyResult) => void
  r.applyResults.push(() => new Promise<ApplyResult>((res) => (done = res)))
  await r.co.applyNow()
  await r.advance(1)
  expect(r.co.status().phase).toBe("applying")
  expect((await r.co.cancelManual()).phase).toBe("applying")
  expect(r.isHeld()).toBe(true)
  done({ kind: "failed", reason: "x" })
  await r.flush()
  expect(r.isHeld()).toBe(false)
  r.co.stop()
})

test("cancelManual does not stop an auto update that was already waiting (auto on)", async () => {
  const r = rig({ level: "normal" })
  r.idle.snap = { ...quietSnap(), lastInterestAt: 1_000_000_000 + 3 * HOUR }
  await primed(r)
  expect(r.co.status().waitingFor).toBe("quiet")
  await r.co.applyNow()
  expect(r.co.status().waitingFor).toBe("idle")
  const s = await r.co.cancelManual()
  expect(s.phase).toBe("waitingIdle")
  expect(s.waitingFor).toBe("quiet")
  expect(s.manualPending).toBe(false)
  r.co.stop()
})

test("writes journal applying before channel.apply and restarting before onRestarting", async () => {
  const r = rig({ level: "critical" })
  const seen: (string | undefined)[] = []
  r.applyResults.push(async () => {
    seen.push((await journal.read())?.stage)
    return { kind: "applied" }
  })
  await primed(r)
  seen.push((await journal.read())?.stage)
  expect(seen).toEqual(["applying", "restarting"])
  expect(r.co.status().phase).toBe("restarting")
  expect(r.isHeld()).toBe(true) // lease stays held into the restart
  r.co.stop()
  // Process exit: the lease is abandoned locally, never released (release would flush queued work the exit then aborts).
  expect(r.isHeld()).toBe(false)
  expect(r.log.abandons).toBe(1)
  expect(r.log.releases).toBe(0)
})

test("cancel landing during the journal write leaves no stale applying entry", async () => {
  const r = rig({ level: "normal" })
  await state.update((s) => {
    s.auto = false
  })
  await primed(r)
  const realWrite = journal.write.bind(journal)
  let release!: () => void
  const gate = new Promise<void>((res) => (release = res))
  journal.write = async (e) => {
    await realWrite(e)
    await gate
  }
  await r.co.applyNow()
  await r.advance(1)
  expect(r.co.status().phase).toBe("draining")
  await r.co.cancelManual()
  release()
  await r.flush()
  expect(await journal.read()).toBeNull()
  expect(r.log.applies).toEqual([])
  expect(r.isHeld()).toBe(false)
  r.co.stop()
})

test("onRestarting rejection counts no failure and keeps the restarting journal", async () => {
  const r = rig({ level: "critical", restartThrows: true })
  await primed(r)
  expect(state.get().failures).toEqual([])
  expect((await journal.read())?.stage).toBe("restarting")
  expect(r.log.lines.some((l) => l.includes("exit blocked"))).toBe(true)
  expect(r.isHeld()).toBe(false)
  r.co.stop()
})

test("a failed apply clears the journal and releases the lease", async () => {
  const r = rig({ level: "critical" })
  r.applyResults.push({ kind: "failed", reason: "boom" })
  await primed(r)
  expect(await journal.read()).toBeNull()
  expect(r.isHeld()).toBe(false)
  expect(r.co.status().lastFailure?.reason).toBe("boom")
  r.co.stop()
})

test("re-checks idle after drained and before apply", async () => {
  const r = rig({ level: "critical" })
  r.drainResults.push(async () => {
    r.idle.snap = { ...quietSnap(), runningTurns: 1 }
    return "drained"
  })
  await primed(r)
  expect(r.log.applies).toEqual([])
  expect(r.isHeld()).toBe(false)
  expect(r.co.status().phase).toBe("waitingIdle")
  r.co.stop()
})

test("stop() during drain releases the lease and arms nothing", async () => {
  const r = rig({ level: "critical" })
  let finish!: (v: DrainResult) => void
  r.drainResults.push(() => new Promise<DrainResult>((res) => (finish = res)))
  await primed(r)
  expect(r.isHeld()).toBe(true)
  r.co.stop()
  expect(r.isHeld()).toBe(false)
  expect(r.log.releases).toBe(0)
  expect(r.timers).toHaveLength(0)
  finish("drained")
  await r.flush()
  expect(r.log.applies).toEqual([])
  expect(r.timers).toHaveLength(0)
})

test("checkNow within 10 min uses the cache without fetching", async () => {
  const r = rig({ level: "critical" })
  r.setCached(true)
  await r.co.checkNow()
  expect(r.log.checks).toBe(0)
  expect(r.co.status().target).toBe("1.2.0")
  r.setCached(false)
  await r.co.checkNow()
  expect(r.log.checks).toBe(1)
  r.co.stop()
})

test("RUDDER_UPDATE_CHECK=off schedules nothing", async () => {
  const r = rig({ checkEnabled: false })
  r.co.start()
  expect(r.counts().sets).toBe(0)
  const s = await r.co.checkNow()
  expect(r.log.checks).toBe(0)
  expect(s.phase).toBe("idle")
})

test("only one timer is ever armed", async () => {
  const r = rig({ level: "normal" })
  r.idle.snap = { ...quietSnap(), runningTurns: 1 }
  r.co.start()
  let maxLive = r.timers.length
  for (let i = 0; i < 12; i++) {
    await r.advance(15 * MIN)
    maxLive = Math.max(maxLive, r.timers.length)
    const c = r.counts()
    expect(c.sets - c.clears).toBeLessThanOrEqual(1)
  }
  await r.co.applyNow()
  await r.co.setAuto(false)
  await r.co.checkNow()
  maxLive = Math.max(maxLive, r.timers.length)
  expect(maxLive).toBeLessThanOrEqual(1)
  r.co.stop()
  expect(r.timers).toHaveLength(0)
})

test("resumeApply re-runs waitingIdle -> drain -> apply after an interrupted apply", async () => {
  const r = rig()
  await journal.write({ target: "1.2.0", from: "1.0.0", stage: "applying", startedAt: 1, attempt: 1, crashes: [] })
  r.co.start()
  r.idle.snap = { ...quietSnap(), runningTurns: 1 }
  await r.co.resumeApply("1.2.0")
  expect(r.co.status().phase).toBe("waitingIdle")
  expect(r.co.status().target).toBe("1.2.0")
  await r.advance(60_000)
  expect(r.log.applies).toEqual([])
  r.idle.snap = quietSnap()
  await r.advance(60_000)
  expect(r.log.applies).toEqual(["1.2.0"])
  expect(r.log.restarts).toEqual(["1.2.0"])
  expect((await journal.read())?.stage).toBe("restarting")
  r.co.stop()
})

test("resumeApply drops the journal when auto is off", async () => {
  const r = rig({ checkEnabled: false })
  await state.update((s) => {
    s.auto = false
  })
  await journal.write({ target: "1.2.0", from: "1.0.0", stage: "applying", startedAt: 1, attempt: 1, crashes: [] })
  r.co.start()
  await r.co.resumeApply("1.2.0")
  await r.advance(60_000)
  expect(r.log.applies).toEqual([])
  expect(await journal.read()).toBeNull()
  r.co.stop()
})

test("seed shows the remembered version before the first check and ignores one already installed", () => {
  const r = rig()
  r.co.seed({ version: "1.0.0", level: "normal" })
  expect(r.co.status().target).toBeNull()
  r.co.seed({ version: "1.2.0", level: "important" })
  expect(r.co.status()).toMatchObject({ target: "1.2.0", level: "important", phase: "available" })
  expect(r.log.statuses).toEqual([])
})

test("a remembered halt survives a restart without a manifest: nothing is offered, nothing applies", async () => {
  await state.update((st) => {
    st.halted["1.2.0"] = true
  })
  const r = rig()
  r.setRelease(null)
  r.checkResults.push({ kind: "failed", reason: "network" })
  r.co.seed({ version: "1.2.0", level: "normal" })
  expect(r.co.status()).toMatchObject({ target: null, level: null, summary: null, phase: "idle", canApply: false })
  r.co.start()
  const checked = await r.co.checkNow()
  expect(checked).toMatchObject({ target: null, phase: "idle", canApply: false })
  expect(await r.co.applyNow()).toEqual({ accepted: false, reason: "upToDate" })
  expect(r.log.applies).toEqual([])
  r.co.stop()
})

// --- final review fixes ---

test("C1: app-managed handoff keeps rudderd running, journal at restarting, lease released, no second apply", async () => {
  const r = rig({ level: "critical" })
  r.applyResults.push({ kind: "handedOff" }, { kind: "handedOff" })
  await primed(r)
  expect(r.log.applies).toEqual(["1.2.0"])
  expect(r.log.restarts).toEqual([])
  expect((await journal.read())?.stage).toBe("restarting")
  expect(r.isHeld()).toBe(false)
  expect(r.co.status()).toMatchObject({ phase: "verifying", target: "1.2.0", manualPending: false })
  // Daily checks and idle wake-ups must not ask the app again while the handoff is fresh.
  await r.advance(23 * HOUR)
  expect(r.log.applies).toHaveLength(1)
  await r.advance(2 * HOUR)
  expect(r.log.applies).toHaveLength(2)
  r.co.stop()
  expect(r.log.restarts).toEqual([])
})

test("C1: a stale handoff expires after 24 h and may be asked again; applyNow re-asks at once", async () => {
  const r = rig({ level: "critical" })
  r.applyResults.push({ kind: "handedOff" })
  await primed(r)
  expect(r.log.applies).toHaveLength(1)
  expect(await r.co.applyNow()).toEqual({ accepted: true })
  await r.advance(1000)
  expect(r.log.applies).toHaveLength(2)
  r.co.stop()
})

test("I1: halted and schemaEpoch offers are neither pushed nor exposed", async () => {
  for (const mode of ["halted", "schemaEpoch"] as const) {
    const r = rig({ level: "critical" })
    const base = release("critical")
    r.setRelease(mode === "halted" ? { ...base, rollout: { percent: 100, halted: true } } : { ...base, schemaEpoch: -1 })
    await primed(r)
    expect(r.log.reminds).toEqual([])
    expect(r.co.status()).toMatchObject({ phase: "idle", target: null, level: null, summary: null, canApply: false })
    r.co.stop()
  }
})

test("I1: failedTwice and notInRollout do not push; autoOff, control and unmanaged do", async () => {
  const f = rig({ level: "critical" })
  await state.update((s) => {
    s.failures = [{ version: "1.2.0", attempts: 2, reason: "x", at: 1 }]
  })
  await primed(f)
  expect(f.co.status().blockedBy).toBe("failedTwice")
  expect(f.log.reminds).toEqual([])
  f.co.stop()
  await state.update((s) => {
    s.failures = []
  })

  const n = rig({ level: "normal" })
  n.setRelease({ ...release("normal"), rollout: { percent: 0, halted: false } })
  await primed(n)
  expect(n.co.status().blockedBy).toBe("notInRollout")
  expect(n.log.reminds).toEqual([])
  n.co.stop()

  const a = rig({ level: "normal", envAutoOff: true })
  await primed(a)
  expect(a.log.reminds).toEqual(["1.2.0"])
  a.co.stop()

  await state.update((s) => {
    s.control = { autoUpdateEnabled: false }
  })
  const c = rig({ level: "normal" })
  await primed(c)
  expect(c.co.status().blockedBy).toBe("control")
  expect(c.log.reminds).toEqual(["1.2.0"])
  c.co.stop()
})

test("I2: after a restart the remembered target becomes applicable once a check lands (early first check)", async () => {
  const r = rig({ level: "critical", random: 0.99 })
  r.setRelease(null)
  r.co.seed({ version: "1.2.0", level: "critical" })
  expect(r.co.status()).toMatchObject({ target: "1.2.0", canApply: false })
  r.co.start()
  r.checkResults.push({ kind: "unchanged" } as CheckResult)
  r.setReleaseOnCheck(release("critical"))
  await r.advance(61_000)
  expect(r.log.checks).toBe(1)
  expect(r.co.status().target).toBe("1.2.0")
  r.co.stop()
})

test("I2: applyNow on a remembered target checks the network first; a failed check is a clear refusal", async () => {
  const r = rig({ level: "critical" })
  r.setRelease(null)
  r.co.seed({ version: "1.2.0", level: "critical" })
  r.checkResults.push({ kind: "failed", reason: "network" })
  expect(await r.co.applyNow()).toEqual({ accepted: false, reason: "checkFailed" })
  expect(r.log.checks).toBe(1)

  const ok = rig({ level: "critical" })
  ok.setRelease(null)
  ok.co.seed({ version: "1.2.0", level: "critical" })
  ok.checkResults.push({ kind: "unchanged" } as CheckResult)
  ok.setReleaseOnCheck(release("critical"))
  expect(await ok.co.applyNow()).toEqual({ accepted: true })
  ok.co.stop()
  r.co.stop()
})

test("I2: setAuto(true) on a remembered target checks first so it can wait for idle", async () => {
  const r = rig({ level: "critical" })
  await state.update((s) => {
    s.auto = false
  })
  r.setRelease(null)
  r.co.seed({ version: "1.2.0", level: "critical" })
  r.checkResults.push({ kind: "unchanged" } as CheckResult)
  r.setReleaseOnCheck(release("critical"))
  const s = await r.co.setAuto(true)
  expect(r.log.checks).toBe(1)
  expect(s.phase).toBe("waitingIdle")
  r.co.stop()
})

test("a: resumeApply is gated like an auto apply (halted, check off, failedTwice, schema)", async () => {
  const cases: { name: string; setup: (r: Rig) => Promise<void> | void; opts?: Parameters<typeof rig>[0] }[] = [
    { name: "sticky halted", setup: () => state.update((s) => {
        s.halted["1.2.0"] = true
      }) },
    { name: "manifest halted", setup: (r) => void r.setRelease({ ...release(), rollout: { percent: 100, halted: true } }) },
    { name: "schema epoch", setup: (r) => void r.setRelease({ ...release(), schemaEpoch: -1 }) },
    { name: "failedTwice", setup: () => state.update((s) => {
        s.failures = [{ version: "1.2.0", attempts: 2, reason: "x", at: 1 }]
      }) },
    { name: "check off", setup: () => {}, opts: { checkEnabled: false } },
  ]
  for (const c of cases) {
    const r = rig(c.opts)
    await c.setup(r)
    await journal.write({ target: "1.2.0", from: "1.0.0", stage: "applying", startedAt: 1, attempt: 1, crashes: [] })
    r.co.start()
    await r.co.resumeApply("1.2.0")
    await r.advance(60_000)
    expect([c.name, r.log.applies]).toEqual([c.name, []])
    expect([c.name, await journal.read()]).toEqual([c.name, null])
    r.co.stop()
    await state.update((s) => {
      s.halted = {}
      s.failures = []
    })
  }
})

test("coordinator: failedTwice shows phase failed and lastFailure rolledBack; status carries rolledBackFrom", async () => {
  const r = rig({ level: "critical" })
  await state.update((s) => {
    s.failures = [{ version: "1.2.0", attempts: 2, reason: "rolledBack", at: 1 }]
    s.rolledBack = { from: "1.2.0", at: 1 }
  })
  await primed(r)
  const status = r.co.status()
  expect(status.blockedBy).toBe("failedTwice")
  expect(status.phase).toBe("failed")
  expect(status.lastFailure?.reason).toBe("rolledBack")
  expect(status.rolledBackFrom).toBe("1.2.0")
  expect(r.log.applies).toEqual([])
  // The phase stays failed on later passes instead of flipping back to available.
  await r.advance(2 * HOUR)
  expect(r.co.status().phase).toBe("failed")
  r.co.stop()
})

test("coordinator: applyNow asks canApply with manual:true", async () => {
  const r = rig({ level: "critical" })
  await primed(r)
  r.canApplyOpts.length = 0
  expect(await r.co.applyNow()).toEqual({ accepted: true })
  expect(r.canApplyOpts).toContainEqual({ manual: true })
  r.co.stop()
})

test("coordinator: windows without windows.enabled reminds windowsOff; manual apply works; enabled lets auto run", async () => {
  const off = rig({ level: "critical", platform: "win32", windowsEnabled: false })
  await primed(off)
  expect(off.co.status().blockedBy).toBe("windowsOff")
  expect(off.log.applies).toEqual([])
  expect(await off.co.applyNow()).toEqual({ accepted: true })
  off.co.stop()
  const on = rig({ level: "critical", platform: "win32", windowsEnabled: true })
  await primed(on)
  expect(on.co.status().blockedBy).toBeNull()
  expect(on.log.applies).toEqual(["1.2.0"])
  on.co.stop()
})

test("coordinator: a seeded target that failed twice shows failed immediately, before any pass", async () => {
  const r = rig({ level: "critical" })
  await state.update((s) => {
    s.failures = [{ version: "1.2.0", attempts: 2, reason: "rolledBack", at: 1 }]
    s.rolledBack = { from: "1.2.0", at: 1 }
  })
  r.co.seed({ version: "1.2.0", level: "critical" })
  const status = r.co.status()
  expect(status.phase).toBe("failed")
  expect(status.blockedBy).toBe("failedTwice")
  expect(status.rolledBackFrom).toBe("1.2.0")
  r.co.stop()
})
