import { expect, test } from "bun:test"
import { DrainGate, type DrainLeaseFn } from "./drain-gate"
import type { IdleSnapshot } from "./idle"

const snap = (over: Partial<IdleSnapshot> = {}): IdleSnapshot => ({ runningTurns: 0, pendingApprovals: 0, backgroundTasks: 0, scheduledWithin10Min: 0, lastInterestAt: null, ...over })

function rig(opts: { held?: boolean; turns?: () => number; bg?: () => number } = {}) {
  let clock = 0
  const timers: { at: number; fn: () => void }[] = []
  const calls: string[] = []
  const lease: DrainLeaseFn = (action) => {
    calls.push(action)
    if (opts.held && action === "prepare") return null
    return { runningTurns: opts.turns?.() ?? 0, pendingApprovals: 0 }
  }
  const setTimer = ((fn: () => void, ms: number) => {
    const t = { at: clock + ms, fn }
    timers.push(t)
    return { unref() {} }
  }) as unknown as typeof setTimeout
  const gate = new DrainGate(lease, () => snap({ backgroundTasks: opts.bg?.() ?? 0 }), { now: () => clock, setTimer })
  const advance = async (ms: number) => {
    clock += ms
    const due = timers.splice(0).filter((t) => (t.at <= clock ? (t.fn(), false) : true))
    timers.push(...due)
    await Promise.resolve()
    await Promise.resolve()
  }
  return { gate, calls, advance }
}

test("drain returns leaseHeld when prepare answers null (Mac app holds it)", async () => {
  const { gate, calls } = rig({ held: true })
  expect(await gate.drain(new AbortController().signal)).toBe("leaseHeld")
  expect(calls).toEqual(["prepare"])
  gate.release()
  expect(calls).toEqual(["prepare"]) // never release a lease we do not hold
})

test("drain renews every 20 s and resolves drained once idle", async () => {
  let turns = 2
  const { gate, calls, advance } = rig({ turns: () => turns })
  const p = gate.drain(new AbortController().signal)
  await advance(20_000)
  await advance(20_000)
  expect(calls).toEqual(["prepare", "status", "status"])
  turns = 0
  await advance(20_000)
  expect(await p).toBe("drained")
  expect(calls.at(-1)).toBe("status")
  gate.release()
  expect(calls.at(-1)).toBe("release")
})

test("a running background task keeps the drain open", async () => {
  let bg = 1
  const { gate, advance } = rig({ bg: () => bg })
  let result = null as string | null
  void gate.drain(new AbortController().signal).then((r) => (result = r))
  await advance(20_000)
  expect(result).toBeNull()
  bg = 0
  await advance(20_000)
  expect(result as string | null).toBe("drained")
})

test("drain gives up after 3 minutes, releases the lease, and never aborts turns", async () => {
  const { gate, calls, advance } = rig({ turns: () => 1 })
  const p = gate.drain(new AbortController().signal)
  for (let i = 0; i < 9; i++) await advance(20_000)
  expect(await p).toBe("gaveUp")
  expect(calls.at(-1)).toBe("release")
  expect(calls.filter((c) => c === "release")).toHaveLength(1)
})

test("abort signal releases the lease", async () => {
  const { gate, calls } = rig({ turns: () => 1 })
  const ac = new AbortController()
  const p = gate.drain(ac.signal)
  ac.abort()
  expect(await p).toBe("gaveUp")
  expect(calls).toEqual(["prepare", "release"])
})

test("a lease function that throws leaves no held id", async () => {
  let n = 0
  const gate = new DrainGate((a) => {
    n++
    if (a === "status") throw new Error("boom")
    return { runningTurns: 1, pendingApprovals: 0 }
  }, () => snap(), { renewMs: 1 })
  await expect(gate.drain(new AbortController().signal)).rejects.toThrow("boom")
  expect(n).toBeGreaterThanOrEqual(3) // prepare, status, release
})

test("after drained the lease keeps being renewed every 20 s until release()", async () => {
  const { gate, calls, advance } = rig()
  expect(await gate.drain(new AbortController().signal)).toBe("drained")
  expect(gate.held()).toBe(true)
  const before = calls.length
  await advance(20_000)
  await advance(20_000)
  expect(calls.slice(before)).toEqual(["status", "status"])
  gate.release()
  expect(calls.at(-1)).toBe("release")
  expect(gate.held()).toBe(false)
  const after = calls.length
  await advance(60_000)
  expect(calls.length).toBe(after)
})

test("keep-alive stops when the server no longer knows the lease", async () => {
  let lost = false
  const timers: (() => void)[] = []
  const calls: string[] = []
  const gate = new DrainGate(
    (a) => {
      calls.push(a)
      if (a === "status" && lost) return null
      return { runningTurns: 0, pendingApprovals: 0 }
    },
    () => snap(),
    {
      setTimer: ((fn: () => void) => {
        timers.push(fn)
        return { unref() {} }
      }) as unknown as typeof setTimeout,
    },
  )
  await gate.drain(new AbortController().signal)
  lost = true
  timers.shift()?.()
  expect(gate.held()).toBe(false)
  expect(timers).toHaveLength(0)
})

test("abandon() forgets the lease and stops renewing without telling the service (process exit)", async () => {
  const { gate, calls, advance } = rig()
  expect(await gate.drain(new AbortController().signal)).toBe("drained")
  const before = calls.length
  gate.abandon()
  expect(gate.held()).toBe(false)
  gate.release()
  await advance(60_000)
  expect(calls.length).toBe(before)
  expect(calls).not.toContain("release")
})
