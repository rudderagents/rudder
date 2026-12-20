import { expect, test } from "bun:test"
import { PairEvents, printableName } from "./pair-events"

test("scannedIsEmittedOncePerToken", () => {
  const events = new PairEvents()
  expect(events.markScanned("t1")).toBe(true)
  expect(events.markScanned("t1")).toBe(false)
  expect(events.markScanned("t2")).toBe(true)
})

test("longPollReturnsEventsAfterSeq", async () => {
  const events = new PairEvents()
  const start = events.latest
  const waiting = events.wait(start, 5_000)
  events.emit({ kind: "scanned" })
  const got = await waiting
  expect(got.map((event) => event.kind)).toEqual(["scanned"])
  events.emit({ kind: "paired", device: "zy 的 iPhone" })
  expect(events.after(got[0]!.seq)).toEqual([{ seq: 2, kind: "paired", device: "zy 的 iPhone" }])
  expect(await events.wait(events.latest, 10)).toEqual([])
})

test("rotationEmitsTheNewUrl", () => {
  const events = new PairEvents()
  events.emit({ kind: "rotated", url: "rudder://pair?token=new" })
  expect(events.after(0)).toEqual([{ seq: 1, kind: "rotated", url: "rudder://pair?token=new" }])
})

test("printableNameStripsTerminalControls", () => {
  expect(printableName("zy\u001b[2J的\niPhone\u200e", "iPhone")).toBe("zy[2J的iPhone")
  expect(printableName("   ", "iPhone")).toBe("iPhone")
  expect(printableName("a".repeat(80), "x")).toHaveLength(64)
})

test("listenersHearEveryEventUntilTheyStop", () => {
  const events = new PairEvents()
  const heard: string[] = []
  const stop = events.listen((event) => heard.push(event.kind))
  events.emit({ kind: "scanned" })
  stop()
  events.emit({ kind: "paired" })
  expect(heard).toEqual(["scanned"])
})

test("aThrowingListenerDoesNotStopTheEmitOrTheOthers", () => {
  const events = new PairEvents()
  const heard: string[] = []
  events.listen(() => {
    throw new Error("terminal closed")
  })
  events.listen((event) => heard.push(event.kind))
  const full = events.emit({ kind: "paired" })
  expect(full.seq).toBe(1)
  expect(heard).toEqual(["paired"])
  expect(events.after(0).map((event) => event.kind)).toEqual(["paired"])
})

test("timedOutWaitDeletesWaiterAndUnrefsTimer", async () => {
  const events = new PairEvents()
  const origSetTimeout = globalThis.setTimeout
  let unrefCalled = 0
  let waiting: Promise<unknown>
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    const handle = origSetTimeout(fn, ms, ...rest)
    const origUnref = handle.unref?.bind(handle)
    handle.unref = () => {
      unrefCalled += 1
      return origUnref ? origUnref() : handle
    }
    return handle
  }) as typeof setTimeout
  try {
    // Capture only PairEvents.wait()'s synchronous timer arming before yielding to parallel tests.
    waiting = events.wait(0, 15)
  } finally {
    globalThis.setTimeout = origSetTimeout
  }
  expect(await waiting).toEqual([])
  expect(unrefCalled).toBe(1)
  const internal = events as unknown as { waiters: Set<() => void> }
  expect(internal.waiters.size).toBe(0)
})
