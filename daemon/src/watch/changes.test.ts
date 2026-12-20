import { expect, test } from "bun:test"
import { ChangeFeed } from "./changes"

test("wakes when the version moves, times out with the same version, and forgets an aborted waiter", async () => {
  let version = 3
  const feed = new ChangeFeed(() => version, { recheckMs: 10_000 })
  const woke = feed.wait(3, 5_000)
  version = 4
  feed.poke()
  expect(await woke).toBe(4)
  expect(await feed.wait(4, 30)).toBe(4)
  const controller = new AbortController()
  const aborted = feed.wait(4, 5_000, controller.signal)
  expect(feed.waiting).toBe(1)
  controller.abort()
  expect(await aborted).toBe(4)
  expect(feed.waiting).toBe(0)
  expect(feed.rechecking).toBe(false)
})

test("cancelDevice wakes only that key's polls", async () => {
  const feed = new ChangeFeed(() => 1, { recheckMs: 10_000 })
  const mine = feed.wait(1, 5_000, undefined, "k1")
  const other = feed.wait(1, 60, undefined, "k2")
  feed.cancelDevice("k1")
  expect(await mine).toBe(1)
  expect(feed.waiting).toBe(1)
  await other
  expect(feed.waiting).toBe(0)
})

test("a version already past `since` answers at once", async () => {
  const feed = new ChangeFeed(() => 9)
  const started = Date.now()
  expect(await feed.wait(2, 5_000)).toBe(9)
  expect(Date.now() - started).toBeLessThan(50)
})

test("the recheck timer catches a change nobody poked", async () => {
  let version = 1
  const feed = new ChangeFeed(() => version, { recheckMs: 20 })
  const woke = feed.wait(1, 5_000)
  version = 2
  expect(await woke).toBe(2)
  expect(feed.waiting).toBe(0)
})

test("one version read wakes a burst of parked watches", async () => {
  let reads = 0
  let version = 1
  const feed = new ChangeFeed(() => { reads++; return version })
  const parked = Array.from({ length: 32 }, () => feed.wait(1, 5_000))
  reads = 0
  version = 2
  feed.poke()
  expect(await Promise.all(parked)).toEqual(Array(32).fill(2))
  expect(reads).toBe(1)
})

test("close() clears recheck interval, resolves parked waiters without calling version(), and blocks subsequent reads", async () => {
  let closedDb = false
  let versionCalls = 0
  const feed = new ChangeFeed(
    () => {
      if (closedDb) throw new Error("SQLite database is closed")
      versionCalls += 1
      return 7
    },
    { recheckMs: 15 },
  )

  const p1 = feed.wait(7, 5_000)
  const p2 = feed.wait(7, 5_000, undefined, "k-watch")
  expect(feed.waiting).toBe(2)
  expect(feed.rechecking).toBe(true)

  closedDb = true
  const callsBeforeClose = versionCalls
  feed.close()

  expect(await Promise.all([p1, p2])).toEqual([7, 7])
  expect(feed.waiting).toBe(0)
  expect(feed.rechecking).toBe(false)
  expect(versionCalls).toBe(callsBeforeClose)

  // Subsequent operations and elapsed recheck interval must not touch version().
  feed.poke()
  feed.cancelDevice("k-watch")
  expect(await feed.wait(7, 5_000)).toBe(7)
  await Bun.sleep(35)
  expect(versionCalls).toBe(callsBeforeClose)
})
