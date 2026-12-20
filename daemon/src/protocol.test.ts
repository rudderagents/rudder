import { describe, expect, test } from "bun:test"
import { eventFrame, invokeFrame, parseFrame, PROTOCOL_MIN, PROTOCOL_VERSION, resultFrame } from "./protocol"

describe("protocol", () => {
  test("round-trips invoke", () => {
    const frame = invokeFrame("1", "session.list", {})
    expect(parseFrame(JSON.stringify(frame))).toEqual(frame)
  })

  test("rejects other versions", () => {
    expect(() => parseFrame(JSON.stringify({ v: 2, id: "1", type: "invoke" }))).toThrow(/unsupported/)
  })

  test("accepts every v in [PROTOCOL_MIN, PROTOCOL_VERSION] and rejects outside", () => {
    expect(() => parseFrame(JSON.stringify({ v: PROTOCOL_MIN - 1, id: "a", type: "invoke" }))).toThrow(/unsupported/)
    expect(() => parseFrame(JSON.stringify({ v: PROTOCOL_VERSION + 1, id: "a", type: "invoke" }))).toThrow(/unsupported/)
    expect(() => parseFrame(JSON.stringify({ v: 1.5, id: "a", type: "invoke" }))).toThrow(/unsupported/)
    for (let v = PROTOCOL_MIN; v <= PROTOCOL_VERSION; v++) {
      expect(parseFrame(JSON.stringify({ v, id: "a", type: "invoke" })).v).toBe(v)
    }
  })

  test("tripwire: raising PROTOCOL_VERSION above PROTOCOL_MIN needs per-connection reply versions (spec §5.7, plan D12)", () => {
    expect(PROTOCOL_MIN).toBe(PROTOCOL_VERSION)
  })

  test("outgoing frames keep PROTOCOL_VERSION", () => {
    expect(invokeFrame("1", "hello", {}).v).toBe(PROTOCOL_VERSION)
    expect(resultFrame("1", {}).v).toBe(PROTOCOL_VERSION)
  })

  test("result and event shapes", () => {
    expect(resultFrame("1", { ok: true }).type).toBe("result")
    expect(eventFrame("session.upsert", { id: "s" }).name).toBe("session.upsert")
  })
})

test("recovery augments the complete pre-recovery v1 frame by exactly one optional field", async () => {
  const { messagePublic } = await import("./store")
  const vectors = (await import("./fixtures/vectors/turn-limit-recovery.json")).default
  for (const { row, legacy, limitRecovery } of vectors) {
    expect(JSON.stringify(parseFrame(JSON.stringify(legacy)))).toBe(JSON.stringify(legacy))
    const oldRow = JSON.parse(JSON.stringify(messagePublic(row)))
    expect(oldRow).toEqual(legacy.payload)
    const payload = JSON.stringify({ ...JSON.parse(row.payload), limitRecovery })
    const next = JSON.parse(JSON.stringify(messagePublic({ ...row, payload })))
    expect(next).toEqual({ ...legacy.payload, limitRecovery })
  }
})
