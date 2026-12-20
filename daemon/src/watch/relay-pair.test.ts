import { describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { currentPairingToken, mintIntroductionToken, redeemPairing, watchIntroductionTokens } from "../pair"
import { Store } from "../store"
import {
  handleWatchPair,
  openWatchPair,
  parseWatchPairFrame,
  sealWatchPair,
  WATCH_PAIR_IN_FLIGHT,
  type WatchPairFrame,
  type WatchPairResult,
} from "./relay-envelope"

const TOKEN = "ab".repeat(16)
const json = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8")

/** The relay routes text frames by this prefix, so `type` must be the first key of every result the daemon sends. */
function expectTypeFirst(result: WatchPairResult) {
  expect(JSON.stringify(result).startsWith('{"type":"watch.pair.result"')).toBe(true)
}

function redeemWith(store: Store) {
  return async (token: string, name: string) => {
    const { replaced: _replaced, via: _via, ...paired } = redeemPairing(store, token, name)
    return paired
  }
}

const frameFor = (token: string, body: unknown, tier = "pro"): WatchPairFrame => ({
  type: "watch.pair",
  reqId: crypto.randomUUID(),
  ct: sealWatchPair(token, "request", json(body)),
  tier,
})

describe("watch pair envelope", () => {
  test("pair boxes open only with their own token and direction", () => {
    const box = sealWatchPair(TOKEN, "request", Buffer.from('{"name":"表"}'))
    expect(Buffer.from(box, "base64").subarray(0, 12).toString("hex")).toBe(`00000001${"0".repeat(16)}`)
    expect(openWatchPair(TOKEN, "request", box).toString()).toBe('{"name":"表"}')
    expect(() => openWatchPair("cd".repeat(16), "request", box)).toThrow(expect.objectContaining({ code: "bad_envelope" }))
    expect(() => openWatchPair(TOKEN, "response", box)).toThrow(expect.objectContaining({ code: "bad_envelope" }))
    expect(() => openWatchPair(TOKEN, "request", "AAAA")).toThrow(expect.objectContaining({ code: "bad_envelope" }))
    const response = sealWatchPair(TOKEN, "response", Buffer.from("{}"))
    expect(Buffer.from(response, "base64").subarray(0, 12).toString("hex")).toBe(`00000002${"0".repeat(16)}`)
  })

  test("parses only well-formed watch.pair frames", () => {
    const frame = { type: "watch.pair", reqId: "r1", ct: "AAAA", tier: "pro" }
    expect(parseWatchPairFrame(JSON.stringify(frame))).toEqual(frame as WatchPairFrame)
    expect(parseWatchPairFrame(JSON.stringify({ type: "watch.pair", reqId: "r1", ct: "AAAA" }))).toEqual({ type: "watch.pair", reqId: "r1", ct: "AAAA" })
    expect(parseWatchPairFrame("rudder-window-checkpoint:x")).toBeNull()
    expect(parseWatchPairFrame("{")).toBeNull()
    expect(parseWatchPairFrame(JSON.stringify({ ...frame, type: "watch.http" }))).toBeNull()
    expect(parseWatchPairFrame(JSON.stringify({ ...frame, reqId: 5 }))).toBeNull()
    expect(parseWatchPairFrame(JSON.stringify({ ...frame, reqId: "x".repeat(129) }))).toBeNull()
    expect(parseWatchPairFrame(JSON.stringify({ ...frame, ct: 1 }))).toBeNull()
  })
})

/** Tokens are claimed for the life of the process, so each test seals with its own. */
const fresh = () => randomBytes(16).toString("hex")
const ok = async () => ({ deviceId: "d", sessionKey: "k" })
const opened = (token: string, result: WatchPairResult) => JSON.parse(openWatchPair(token, "response", result.ct!).toString())

describe("handleWatchPair", () => {
  test("a watch introduction token redeems once over the lane and pairs a watch row", async () => {
    const store = new Store(":memory:")
    const now = Date.now()
    const { token } = mintIntroductionToken(store, now + 60_000, now, "member-w", "watch")
    const frame = frameFor(token, { name: "Apple Watch" })
    const deps = { tokens: () => watchIntroductionTokens(store), redeem: redeemWith(store) }
    const result = await handleWatchPair(frame, deps)
    expectTypeFirst(result)
    expect(result.reqId).toBe(frame.reqId)
    expect(result.error).toBeUndefined()
    const reply = opened(token, result)
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ deviceId: expect.any(String), sessionKey: expect.any(String) })
    const row = store.deviceById(reply.body.deviceId)
    expect(row?.kind).toBe("watch")
    expect(row?.session_key).toBe(reply.body.sessionKey)
    expect(row?.account_member_id).toBe("member-w")
    const again = await handleWatchPair(frame, deps)
    expectTypeFirst(again)
    expect(again).toEqual({ type: "watch.pair.result", reqId: frame.reqId, error: "bad_envelope" })
  })

  test("a duplicated frame racing the original gets exactly one sealed reply", async () => {
    const store = new Store(":memory:")
    const now = Date.now()
    const { token } = mintIntroductionToken(store, now + 60_000, now, "member-w", "watch")
    const frame = frameFor(token, { name: "Apple Watch" })
    const deps = {
      tokens: () => watchIntroductionTokens(store),
      // As the server's: an account read before the redeem gives the duplicate time to open the same token.
      redeem: async (t: string, n: string) => {
        await Bun.sleep(5)
        return redeemWith(store)(t, n)
      },
    }
    const results = await Promise.all([handleWatchPair(frame, deps), handleWatchPair(frame, deps)])
    for (const result of results) expectTypeFirst(result)
    expect(results.filter((result) => result.ct !== undefined).length).toBe(1)
    expect(results.find((result) => result.ct === undefined)?.error).toBe("bad_envelope")
    expect(store.db.query("SELECT COUNT(*) AS n FROM devices WHERE kind = 'watch'").get()).toEqual({ n: 1 })
  })

  test("a QR token and a phone introduction token never open on this lane and stay redeemable", async () => {
    const store = new Store(":memory:")
    const now = Date.now()
    const qr = currentPairingToken(store, now).token
    const phone = mintIntroductionToken(store, now + 60_000, now, "member-p", "phone").token
    const watch = mintIntroductionToken(store, now + 60_000, now, "member-w", "watch").token
    expect(watchIntroductionTokens(store, now)).toEqual([watch])
    let redeemed = 0
    const deps = {
      tokens: () => watchIntroductionTokens(store),
      redeem: async (token: string, name: string) => {
        redeemed += 1
        return redeemWith(store)(token, name)
      },
    }
    for (const token of [qr, phone]) {
      const result = await handleWatchPair(frameFor(token, { name: "Apple Watch" }), deps)
      expectTypeFirst(result)
      expect(result.error).toBe("bad_envelope")
    }
    expect(redeemed).toBe(0)
    expect(store.deviceById(redeemPairing(store, phone, "iPhone").deviceId)?.kind).toBe("phone")
    expect(store.deviceById(redeemPairing(store, qr, "iPhone").deviceId)?.kind).toBe("phone")
  })

  test("tier free → relay_pro_only before any token is tried", async () => {
    let asked = 0
    const tokens = () => {
      asked += 1
      return [TOKEN]
    }
    const result = await handleWatchPair(frameFor(TOKEN, { name: "w" }, "free"), { tokens, redeem: ok })
    expectTypeFirst(result)
    expect(result.error).toBe("relay_pro_only")
    expect((await handleWatchPair({ type: "watch.pair", reqId: "r", ct: "AAAA" }, { tokens, redeem: ok })).error).toBe("relay_pro_only")
    expect(asked).toBe(0)
  })

  test("a ct over 2048 characters is bad_envelope before any token is tried", async () => {
    let asked = 0
    const result = await handleWatchPair({ type: "watch.pair", reqId: "r", ct: "A".repeat(2049), tier: "pro" }, {
      tokens: () => {
        asked += 1
        return [TOKEN]
      },
      redeem: ok,
    })
    expect(result).toEqual({ type: "watch.pair.result", reqId: "r", error: "bad_envelope" })
    expect(asked).toBe(0)
  })

  test("a plaintext without a string name is a plaintext bad_envelope, and the token still redeems once", async () => {
    const token = fresh()
    for (const body of [{}, { name: 5 }, [], "x"]) {
      const result = await handleWatchPair(frameFor(token, body), { tokens: () => [token], redeem: ok })
      expectTypeFirst(result)
      expect(result).toEqual({ type: "watch.pair.result", reqId: result.reqId, error: "bad_envelope" })
    }
    const good = await handleWatchPair(frameFor(token, { name: "w" }), { tokens: () => [token], redeem: ok })
    expect(opened(token, good)).toEqual({ status: 200, body: { deviceId: "d", sessionKey: "k" } })
    expect((await handleWatchPair(frameFor(token, { name: "w" }), { tokens: () => [token], redeem: ok })).error).toBe("bad_envelope")
  })

  test("the name is cleaned with the Apple Watch fallback; accountMemberId passes through", async () => {
    const token = fresh()
    const names: string[] = []
    const result = await handleWatchPair(frameFor(token, { name: "\u202e\u0000  " }), {
      tokens: () => [fresh(), token],
      redeem: async (used, name) => {
        expect(used).toBe(token)
        names.push(name)
        return { deviceId: "d", sessionKey: "k", accountMemberId: "m" }
      },
    })
    expect(names).toEqual(["Apple Watch"])
    expect(opened(token, result)).toEqual({ status: 200, body: { deviceId: "d", sessionKey: "k", accountMemberId: "m" } })
  })

  test("a token lost to a race is a plaintext bad_envelope and stays spent", async () => {
    const token = fresh()
    const lost = await handleWatchPair(frameFor(token, { name: "w" }), {
      tokens: () => [token],
      redeem: async () => {
        throw Object.assign(new Error("invalid pairing token"), { code: "pair_invalid" })
      },
    })
    expectTypeFirst(lost)
    expect(lost).toEqual({ type: "watch.pair.result", reqId: lost.reqId, error: "bad_envelope" })
    expect((await handleWatchPair(frameFor(token, { name: "w" }), { tokens: () => [token], redeem: ok })).error).toBe("bad_envelope")
  })

  test("a redeem that fails before it commits is a plaintext failed, and a later frame still succeeds once", async () => {
    const token = fresh()
    const broken = await handleWatchPair(frameFor(token, { name: "w" }), {
      tokens: () => [token],
      redeem: async () => {
        throw new Error("disk full")
      },
    })
    expectTypeFirst(broken)
    expect(broken).toEqual({ type: "watch.pair.result", reqId: broken.reqId, error: "failed" })
    const good = await handleWatchPair(frameFor(token, { name: "w" }), { tokens: () => [token], redeem: ok })
    expect(opened(token, good).status).toBe(200)
    expect((await handleWatchPair(frameFor(token, { name: "w" }), { tokens: () => [token], redeem: ok })).error).toBe("bad_envelope")
  })

  test("a throw before a token is found is a plaintext failed", async () => {
    const result = await handleWatchPair(frameFor(TOKEN, { name: "w" }), {
      tokens: () => {
        throw new Error("database is locked")
      },
      redeem: ok,
    })
    expectTypeFirst(result)
    expect(result).toEqual({ type: "watch.pair.result", reqId: result.reqId, error: "failed" })
  })

  test("more than the in-flight cap is busy, and the slots come back", async () => {
    const tokens = Array.from({ length: WATCH_PAIR_IN_FLIGHT + 2 }, fresh)
    const gates: (() => void)[] = []
    const deps = {
      tokens: () => tokens,
      redeem: () =>
        new Promise<{ deviceId: string; sessionKey: string }>((resolve) => {
          gates.push(() => resolve({ deviceId: "d", sessionKey: "k" }))
        }),
    }
    const running = tokens.slice(0, WATCH_PAIR_IN_FLIGHT).map((token) => handleWatchPair(frameFor(token, { name: "w" }), deps))
    await Bun.sleep(5)
    const refused = await handleWatchPair(frameFor(tokens[WATCH_PAIR_IN_FLIGHT]!, { name: "w" }), deps)
    expectTypeFirst(refused)
    expect(refused.error).toBe("busy")
    for (const open of gates) open()
    for (const result of await Promise.all(running)) expect(result.ct).toBeDefined()
    const after = handleWatchPair(frameFor(tokens[WATCH_PAIR_IN_FLIGHT + 1]!, { name: "w" }), deps)
    await Bun.sleep(5)
    gates.at(-1)!()
    expect((await after).ct).toBeDefined()
    // The refused token was never claimed.
    const late = handleWatchPair(frameFor(tokens[WATCH_PAIR_IN_FLIGHT]!, { name: "w" }), deps)
    await Bun.sleep(5)
    gates.at(-1)!()
    expect((await late).ct).toBeDefined()
  })
})
