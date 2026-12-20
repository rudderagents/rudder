import { describe, expect, test } from "bun:test"
import { DEFAULT_DOMAIN_HISTORY_LIMIT, DomainBus, type DomainEvent } from "./domain-bus"

describe("DomainBus", () => {
  test("assigns monotonic seq, default traceId, and caps circular history at limit", () => {
    let now = 1_000
    const bus = new DomainBus({ historyLimit: 4, now: () => now })
    const seen: DomainEvent[] = []
    const unsub = bus.subscribe("collector", (ev) => seen.push(ev))

    for (let i = 0; i < 7; i += 1) {
      now += 10
      const emitted = bus.publish({ type: "watch.frame", important: i % 2 === 0 })
      expect(emitted?.seq).toBe(i + 1)
      expect(Object.isFrozen(emitted)).toBe(true)
      expect(typeof emitted?.traceId).toBe("string")
    }

    expect(seen).toHaveLength(7)
    expect(bus.recent(10).map((e) => e.seq)).toEqual([4, 5, 6, 7])
    expect(bus.metrics()).toEqual({
      published: 7,
      delivered: 7,
      subscriberErrors: 0,
      subscribers: 1,
      historySize: 4,
      historyCapacity: 4,
      closed: false,
    })

    unsub()
    bus.publish({ type: "watch.frame", important: false })
    expect(seen).toHaveLength(7)
    expect(bus.metrics().subscribers).toBe(0)
    bus.close()
    expect(bus.publish({ type: "watch.frame", important: true })).toBeNull()
    expect(bus.metrics().closed).toBe(true)
    expect(bus.metrics().historySize).toBe(0)
  })

  test("clamps historyLimit <= 2048, handles NaN, and isolates throwing subscribers without stopping healthy siblings", () => {
    const errors: string[] = []
    const nanBus = new DomainBus({ historyLimit: Number.NaN })
    expect(nanBus.metrics().historyCapacity).toBe(DEFAULT_DOMAIN_HISTORY_LIMIT)
    nanBus.close()

    const bus = new DomainBus({
      historyLimit: 99_999,
      onError: (id, event) => errors.push(`${id}:${event.type}#${event.seq}`),
    })
    expect(bus.metrics().historyCapacity).toBe(DEFAULT_DOMAIN_HISTORY_LIMIT)

    const delivered: number[] = []
    bus.subscribe("broken", () => {
      throw new Error("boom")
    })
    bus.subscribe("healthy", (event) => delivered.push(event.seq))

    const ev = bus.publish({ type: "session.deleted", sessionId: "s1", traceId: "trace-custom" })
    expect(ev?.traceId).toBe("trace-custom")
    expect(delivered).toEqual([1])
    expect(errors).toEqual(["broken:session.deleted#1"])
    expect(bus.metrics().subscriberErrors).toBe(1)
    expect(bus.metrics().delivered).toBe(1)
    bus.close()
  })
})
