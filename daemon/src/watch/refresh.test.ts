import { describe, expect, test } from "bun:test"
import { openBytes } from "../push"
import { Store } from "../store"
import { WatchRefresher } from "./refresh"

type Sent = { deviceId: string; data: string | undefined; collapseId: string | undefined }

const put = (store: Store, id: string, kind: string, push_token: string | null) =>
  store.putDevice({ id, session_key: Buffer.from(id).toString("hex").padEnd(64, "a"), name: id, created_at: 1, push_token, kind } as never)

function setup(options: { minIntervalMs?: number; settleMs?: number; watches?: boolean } = {}) {
  const { watches = true, ...timing } = options
  const store = new Store(":memory:")
  if (watches) {
    put(store, "watch", "watch", "t-watch-ticket-0000")
    put(store, "watch-bare", "watch", null)
  }
  put(store, "phone", "phone", "t-phone-ticket-000")
  const sent: Sent[] = []
  const state = { needsYou: 0, version: 7, now: 1_000_000, delivered: true, needsYouCalls: 0 }
  const timers: { at: number; run: () => void }[] = []
  let pushed: Promise<void> = Promise.resolve()
  const refresher = new WatchRefresher({
    store,
    push: {
      background: async (device, data, collapseId) => {
        sent.push({ deviceId: device.id, data, collapseId })
        await pushed
        return state.delivered
      },
    },
    needsYou: () => {
      state.needsYouCalls += 1
      return state.needsYou
    },
    version: () => state.version,
    now: () => state.now,
    setTimer: (run, ms) => {
      const timer = { at: state.now + ms, run }
      timers.push(timer)
      return timer
    },
    clearTimer: (handle) => void timers.splice(timers.indexOf(handle as never), 1),
    ...timing,
  })
  const advance = async (ms: number) => {
    await Bun.sleep(0)
    state.now += ms
    for (const timer of timers.filter((t) => t.at <= state.now)) {
      timers.splice(timers.indexOf(timer), 1)
      timer.run()
    }
    await Bun.sleep(0)
  }
  const opened = (index: number) => JSON.parse(openBytes(store.listDevices().find((d) => d.id === "watch")!.session_key, sent[index]!.data!).toString("utf8"))
  /** Settles the first push a fresh refresher owes every watch (the count it last sent is unknown after a restart). */
  const settle = async () => {
    refresher.poke()
    await advance(60_000)
    sent.length = 0
  }
  return { store, refresher, sent, state, advance, opened, timers, settle, hold: (until: Promise<void>) => { pushed = until } }
}

describe("WatchRefresher", () => {
  test("a count change sends one background push after settleMs, to the watch with a ticket only", async () => {
    const { refresher, sent, state, advance, opened } = setup({ settleMs: 60_000, minIntervalMs: 900_000 })
    state.needsYou = 2
    refresher.poke()
    refresher.poke()
    await advance(59_999)
    expect(sent).toHaveLength(0)
    await advance(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ deviceId: "watch", collapseId: "watch-refresh" })
    expect(opened(0)).toEqual({ v: 1, needsYou: 2, version: 7 })
  })

  test("a second change inside minIntervalMs waits for last + minIntervalMs and carries the newest count", async () => {
    const { refresher, sent, state, advance, opened } = setup({ settleMs: 60_000, minIntervalMs: 900_000 })
    state.needsYou = 1
    refresher.poke()
    await advance(60_000)
    expect(sent).toHaveLength(1)
    const lastAt = state.now
    state.needsYou = 2
    refresher.poke()
    state.needsYou = 3
    refresher.poke()
    await advance(60_000)
    expect(sent).toHaveLength(1)
    await advance(lastAt + 900_000 - state.now)
    expect(sent).toHaveLength(2)
    expect(opened(1).needsYou).toBe(3)
  })

  test("after a restart the count last sent is unknown, so a zero count is still sent once", async () => {
    const { refresher, sent, advance, opened } = setup({ settleMs: 60_000 })
    refresher.poke()
    await advance(60_000)
    expect(sent).toHaveLength(1)
    expect(opened(0).needsYou).toBe(0)
    refresher.poke()
    await advance(30 * 60_000)
    expect(sent).toHaveLength(1)
  })

  test("a failed push does not count as sent: the same count is tried again after minIntervalMs", async () => {
    const { refresher, sent, state, advance, opened } = setup({ settleMs: 60_000, minIntervalMs: 900_000 })
    state.delivered = false
    state.needsYou = 2
    refresher.poke()
    await advance(60_000)
    expect(sent).toHaveLength(1)
    state.delivered = true
    await advance(900_000)
    expect(sent).toHaveLength(2)
    expect(opened(1).needsYou).toBe(2)
    await advance(30 * 60_000)
    expect(sent).toHaveLength(2)
  })

  test("no change sends nothing, and a change back to the sent count cancels the pending push", async () => {
    const { refresher, sent, state, advance, timers, settle } = setup()
    await settle()
    refresher.poke()
    await Bun.sleep(0)
    expect(timers).toHaveLength(0)
    state.needsYou = 1
    refresher.poke()
    await Bun.sleep(0)
    state.needsYou = 0
    refresher.poke()
    await advance(10 * 60_000)
    expect(sent).toHaveLength(0)
  })

  test("pokes in one tick are read once", async () => {
    const { refresher, state } = setup()
    for (let i = 0; i < 50; i++) refresher.poke()
    await Bun.sleep(0)
    expect(state.needsYouCalls).toBe(1)
  })

  test("without a watch holding a ticket, pokes read neither the count nor the device table again", async () => {
    const { store, refresher, state, timers } = setup({ watches: false })
    let deviceReads = 0
    const pushWatches = store.pushWatches.bind(store)
    store.pushWatches = () => {
      deviceReads += 1
      return pushWatches()
    }
    for (let i = 0; i < 100; i++) refresher.poke()
    await Bun.sleep(0)
    expect(state.needsYouCalls).toBe(0)
    expect(deviceReads).toBeLessThanOrEqual(1)
    expect(timers).toHaveLength(0)
    put(store, "watch", "watch", "t-watch-ticket-0000")
    refresher.poke()
    await Bun.sleep(0)
    expect(state.needsYouCalls).toBe(1)
    expect(timers).toHaveLength(1)
  })

  test("a ticket registered or dropped later is seen on the next poke", async () => {
    const { store, refresher, state, timers } = setup({ watches: false })
    put(store, "watch", "watch", null)
    refresher.poke()
    await Bun.sleep(0)
    expect(state.needsYouCalls).toBe(0)
    store.setDevicePushToken(store.deviceById("watch")!.session_key, "t-watch-ticket-0000")
    refresher.poke()
    await Bun.sleep(0)
    expect(timers).toHaveLength(1)
    store.clearDevicePushToken("watch", "t-watch-ticket-0000")
    refresher.poke()
    await Bun.sleep(0)
    expect(timers).toHaveLength(0)
  })

  test("stop cancels a pending push", async () => {
    const { refresher, sent, state, advance } = setup()
    state.needsYou = 1
    refresher.poke()
    await Bun.sleep(0)
    refresher.stop()
    await advance(20 * 60_000)
    expect(sent).toHaveLength(0)
  })
})

test("broadcasts during a slow refresh do not launch another push for the same watch", async () => {
  const { refresher, hold, advance, sent, state, timers, opened } = setup({ settleMs: 1, minIntervalMs: 10 })
  const gate = Promise.withResolvers<void>()
  hold(gate.promise)
  refresher.poke()
  await advance(1)
  state.needsYou++
  refresher.poke()
  await advance(20)
  expect(sent).toHaveLength(1)
  gate.resolve()
  await advance(1)
  expect(sent).toHaveLength(2)
  expect(opened(1).needsYou).toBe(1)
  expect(timers).toHaveLength(0)
})

test("unchanged stream payloads skip the pending count across ticks and still notice a new watch ticket", async () => {
  const { store, refresher, state, advance, sent, settle } = setup()
  await settle()
  const reads = state.needsYouCalls
  const watch = store.deviceById("watch")!
  const revision = store.devicesRevision
  store.setDevicePushToken(watch.session_key, watch.push_token!)
  expect(store.devicesRevision).toBe(revision)
  for (let i = 0; i < 32; i++) {
    refresher.poke(false)
    await Promise.resolve()
  }
  expect(state.needsYouCalls).toBe(reads)
  put(store, "watch-two", "watch", "second-ticket")
  refresher.poke(false)
  await advance(60_000)
  expect(sent.map(push => push.deviceId)).toEqual(["watch-two"])
})

test("a newly paired watch brings a throttled timer forward", async () => {
  const { store, refresher, sent, state, advance, settle } = setup()
  await settle()
  state.needsYou++
  refresher.poke()
  await advance(1)
  put(store, "watch-new", "watch", "t-watch-ticket-new")
  refresher.poke()
  await advance(60_000)
  expect(sent.map((entry) => entry.deviceId)).toEqual(["watch-new"])
})

test("stop() mid-batch breaks out of remaining watch pushes and skips store/needsYou reads in finally", async () => {
  const { store, refresher, hold, advance, sent, state } = setup({ settleMs: 10, minIntervalMs: 100 })
  put(store, "watch-2", "watch", "t-watch-ticket-2222")
  const gate = Promise.withResolvers<void>()
  hold(gate.promise)

  refresher.poke()
  await advance(10)
  expect(sent).toHaveLength(1)

  const callsBeforeStop = state.needsYouCalls
  refresher.stop()
  store.close()
  gate.resolve()
  await Bun.sleep(15)

  // Second watch must not be pushed after stop(), and finally must not call needsYou() or touch the closed store.
  expect(sent).toHaveLength(1)
  expect(state.needsYouCalls).toBe(callsBeforeStop)
})
