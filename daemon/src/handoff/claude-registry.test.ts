import { describe, expect, test } from "bun:test"
import { parsePsStarts, systemProbe } from "./claude-registry"

describe("system probe prefetch", () => {
  test("parsePsStarts reads pid and start time per line", () => {
    expect(parsePsStarts("  123 Wed Nov 19 09:01:34 2026\n 4567 Thu  Nov  6 10:00:00 2026\n")).toEqual(
      new Map([
        [123, "Wed Nov 19 09:01:34 2026"],
        [4567, "Thu Nov 6 10:00:00 2026"],
      ]),
    )
  })

  test("a prefetched pid answers from memory", async () => {
    let batches = 0
    const probe = systemProbe({
      batch: async () => {
        batches += 1
        return `${process.pid} Wed Nov 19 09:01:34 2026\n`
      },
    })
    await probe.prefetch!([process.pid])
    expect(probe.startTime(process.pid)).toBe("Wed Nov 19 09:01:34 2026")
    expect(batches).toBe(1)
  })

  test("aStartTimeNotPrefetchedAnswersNullWithoutSyncPs", async () => {
    const probe = systemProbe({ batch: async (pids) => `${pids[0]} Mon Jan 1 00:00:00 2026\n` })
    expect(probe.startTime(4242)).toBeNull()
    await new Promise((done) => setTimeout(done, 5))
    expect(probe.startTime(4242)).toBe("Mon Jan 1 00:00:00 2026")
  })

  test("a dead pid is not handed to ps", async () => {
    const asked: number[][] = []
    const probe = systemProbe({
      batch: async (pids) => {
        asked.push([...pids])
        return ""
      },
    })
    await probe.prefetch!([2_147_483_646])
    expect(asked).toEqual([])
    await probe.prefetch!([2_147_483_646, process.pid])
    expect(asked).toEqual([[process.pid]])
  })

  test("freshStartTime bypasses the start-time cache when a pid is recycled", async () => {
    let currentStart = "Wed Nov 19 09:01:34 2026"
    let batches = 0
    const probe = systemProbe({
      batch: async (pids) => {
        batches += 1
        return `${pids[0]} ${currentStart}\n`
      },
    })
    await probe.prefetch!([process.pid])
    expect(probe.startTime(process.pid)).toBe("Wed Nov 19 09:01:34 2026")
    currentStart = "Wed Nov 19 09:05:00 2026"
    expect(probe.startTime(process.pid)).toBe("Wed Nov 19 09:01:34 2026")
    expect(await probe.freshStartTime!(process.pid)).toBe("Wed Nov 19 09:05:00 2026")
    expect(probe.startTime(process.pid)).toBe("Wed Nov 19 09:05:00 2026")
    expect(batches).toBe(2)
    expect(await probe.freshStartTime!(2_147_483_646)).toBeNull()
  })

  test("systemProbe prefetch evicts dead pids from cached starts", async () => {
    const fakeDeadPid = 2_147_483_645
    const probe = systemProbe({
      batch: async (pids) => pids.map((pid) => `${pid} Thu Nov 6 10:00:00 2026`).join("\n"),
    })
    await probe.prefetch!([process.pid])
    expect(probe.startTime(process.pid)).toBe("Thu Nov 6 10:00:00 2026")
    // Subsequent prefetch without fakeDeadPid keeps live pids and rejects dead pids cleanly.
    await probe.prefetch!([process.pid, fakeDeadPid])
    expect(probe.startTime(process.pid)).toBe("Thu Nov 6 10:00:00 2026")
    expect(probe.startTime(fakeDeadPid)).toBeNull()
  })
})
