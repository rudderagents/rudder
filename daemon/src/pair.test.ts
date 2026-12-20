import { describe, expect, test } from "bun:test"
import { cleanDeviceIdentity, currentPairingToken, introductionTokens, inviteWatch, kindForPlatform, mintIntroductionToken, mintPairingToken, pairDevice, PAIRING_TTL_MS, pairUrl, redeemPairing, selfPair } from "./pair"
import { deviceLines } from "./cli"
import { describeDevices } from "./local"
import { Store } from "./store"

describe("pairing token", () => {
  test("a token lives for the TTL, then a fresh one is minted on demand", () => {
    const store = new Store(":memory:")
    const first = mintPairingToken(store, 1000)
    expect(first.expiresAt).toBe(1000 + PAIRING_TTL_MS)
    expect(currentPairingToken(store, 2000)).toEqual(first)
    const later = currentPairingToken(store, first.expiresAt)
    expect(later.token).not.toBe(first.token)
    expect(later.expiresAt).toBe(first.expiresAt + PAIRING_TTL_MS)
  })

  test("a token from before TTLs existed counts as expired", () => {
    const store = new Store(":memory:")
    store.setMeta("pairing_token", "legacy")
    expect(currentPairingToken(store).token).not.toBe("legacy")
    expect(() => redeemPairing(store, "legacy", "phone")).toThrow()
  })

  test("redeeming is single use: the token rotates on success", () => {
    const store = new Store(":memory:")
    const { token } = mintPairingToken(store)
    const device = redeemPairing(store, token, "phone")
    expect(device.sessionKey.length).toBe(64)
    expect(store.deviceByKey(device.sessionKey)?.name).toBe("phone")
    expect(currentPairingToken(store).token).not.toBe(token)
    expect(() => redeemPairing(store, token, "again")).toThrow("invalid pairing token")
  })

  test("approved invitations each redeem once and survive QR rotation", () => {
    const store = new Store(":memory:")
    const now = 1000
    mintPairingToken(store, now)
    const first = mintIntroductionToken(store, now + 120_000, now)
    const second = mintIntroductionToken(store, now + 240_000, now)
    const qr = mintPairingToken(store, now + 10)
    expect(redeemPairing(store, second.token, "second", now + 25).deviceId).toBeTruthy()
    expect(redeemPairing(store, first.token, "first", now + 50).deviceId).toBeTruthy()
    expect(currentPairingToken(store, now + 60)).toEqual(qr)
    expect(() => redeemPairing(store, second.token, "duplicate", now + 100)).toThrow("invalid pairing token")
    const expired = mintIntroductionToken(store, now + 120_000, now)
    expect(() => redeemPairing(store, expired.token, "expired", expired.expiresAt)).toThrow("invalid pairing token")
  })

  test("wrong, short and expired tokens are refused with pair_invalid", () => {
    const store = new Store(":memory:")
    const { token, expiresAt } = mintPairingToken(store, 1000)
    for (const attempt of ["", "x", token.slice(0, -1), `${token}0`, token.toUpperCase() === token ? "0".repeat(32) : token.toUpperCase()]) {
      expect(() => redeemPairing(store, attempt, "phone", 2000)).toThrow(expect.objectContaining({ code: "pair_invalid" }))
    }
    expect(() => redeemPairing(store, token, "phone", expiresAt)).toThrow(expect.objectContaining({ code: "pair_invalid" }))
    expect(store.listDevices()).toHaveLength(0)
  })

  test("each host is its own host=, and a reader of the first host only still gets the primary", () => {
    const link = pairUrl(["10.0.0.5", "mac.tail1.ts.net"], 7749, "tok", "ab")
    expect(link).toBe("rudder://pair?host=10.0.0.5:7749&host=mac.tail1.ts.net:7749&fp=ab&token=tok")
    const query = new URL(link.replace("rudder://pair", "https://x/")).searchParams
    // What apps before multi-host links do: one value per name, the first one wins.
    expect(query.get("host")).toBe("10.0.0.5:7749")
    expect(query.getAll("host")).toEqual(["10.0.0.5:7749", "mac.tail1.ts.net:7749"])
    expect(query.get("fp")).toBe("ab")
    expect(query.get("token")).toBe("tok")
    expect(() => pairUrl([], 7749, "tok")).toThrow()
  })

  test("os names win32 or darwin before the token; other platforms leave it out", () => {
    expect(pairUrl("10.0.0.5", 7749, "tok", null, null, null, null, "win32")).toBe("rudder://pair?host=10.0.0.5:7749&os=win32&token=tok")
    expect(pairUrl("10.0.0.5", 7749, null, "ab", null, null, null, "darwin")).toBe("rudder://pair?host=10.0.0.5:7749&fp=ab&os=darwin")
    expect(pairUrl("10.0.0.5", 7749, "tok", null, null, null, null, "linux")).toBe("rudder://pair?host=10.0.0.5:7749&token=tok")
  })

  test("a link can be printed without its token", () => {
    expect(pairUrl("10.0.0.5", 7749, null, "ab")).toBe("rudder://pair?host=10.0.0.5:7749&fp=ab")
    expect(pairUrl("10.0.0.5", 7749, "tok")).toBe("rudder://pair?host=10.0.0.5:7749&token=tok")
  })

  test("exp is unix seconds, redacted keeps it, and a first-host reader still gets the primary", () => {
    const expiresAt = 1_700_000_123_456
    const link = pairUrl(["10.0.0.5", "mac.tail1.ts.net"], 7749, "tok", "ab", expiresAt)
    const redacted = pairUrl(["10.0.0.5", "mac.tail1.ts.net"], 7749, null, "ab", expiresAt)
    expect(link).toBe("rudder://pair?host=10.0.0.5:7749&host=mac.tail1.ts.net:7749&fp=ab&exp=1700000123&token=tok")
    expect(redacted).toBe("rudder://pair?host=10.0.0.5:7749&host=mac.tail1.ts.net:7749&fp=ab&exp=1700000123")
    const query = new URL(link.replace("rudder://pair", "https://x/")).searchParams
    expect(query.get("host")).toBe("10.0.0.5:7749")
    expect(query.getAll("host")).toEqual(["10.0.0.5:7749", "mac.tail1.ts.net:7749"])
    expect(query.get("exp")).toBe("1700000123")
    expect(query.get("token")).toBe("tok")
  })
})

const MEMBER = "member-AAAAAAAAAAAAAAAAAA"

describe("account member on devices", () => {
  test("introductionRedeemStampsTheAccountMember", () => {
    const store = new Store(":memory:")
    const { token } = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), MEMBER)
    const { deviceId } = redeemPairing(store, token, "iPad")
    expect(store.deviceById(deviceId)?.account_member_id).toBe(MEMBER)
    expect(store.devicesWithAccountMember().map((row) => row.id)).toEqual([deviceId])
  })

  test("qrRedeemLeavesTheMemberEmpty", () => {
    const store = new Store(":memory:")
    const { deviceId } = redeemPairing(store, currentPairingToken(store).token, "phone")
    expect(store.deviceById(deviceId)?.account_member_id ?? null).toBeNull()
    expect(store.devicesWithAccountMember()).toEqual([])
  })

  test("reconnectReplacesTheEarlierRowOfThatMember", () => {
    const store = new Store(":memory:")
    const now = Date.now()
    const a = mintIntroductionToken(store, now + 60_000, now, MEMBER)
    const first = redeemPairing(store, a.token, "iPad")
    expect(first.replaced).toEqual([])
    const b = mintIntroductionToken(store, now + 60_000, now, MEMBER)
    const second = redeemPairing(store, b.token, "iPad again")
    expect(store.listDevices().map((row) => row.id)).toEqual([second.deviceId])
    expect(second.replaced.map((row) => row.id)).toEqual([first.deviceId])
    expect(second.replaced[0]?.session_key).toBe(first.sessionKey)
  })

  test("repeated connect taps from one device reuse its live link and never fill the cap", () => {
    const store = new Store(":memory:")
    const now = 1_000_000
    const first = mintIntroductionToken(store, now + 600_000, now, MEMBER)
    for (let tap = 0; tap < 12; tap++) expect(mintIntroductionToken(store, now + 600_000, now + tap, MEMBER)).toEqual(first)
    const other = mintIntroductionToken(store, now + 600_000, now, "member-BBBBBBBBBBBBBBBBBB")
    expect(other.token).not.toBe(first.token)
    // Less than a minute left: the old link is replaced, not kept beside the new one.
    const late = first.expiresAt - 30_000
    const renewed = mintIntroductionToken(store, late + 600_000, late, MEMBER)
    expect(renewed.token).not.toBe(first.token)
    expect(() => redeemPairing(store, first.token, "stale", late)).toThrow("invalid pairing token")
  })

  test("a different member or a QR device is left alone", () => {
    const store = new Store(":memory:")
    const now = Date.now()
    const qr = redeemPairing(store, currentPairingToken(store).token, "phone")
    const other = redeemPairing(store, mintIntroductionToken(store, now + 60_000, now, "member-BBBBBBBBBBBBBBBBBB").token, "other")
    const mine = redeemPairing(store, mintIntroductionToken(store, now + 60_000, now, MEMBER).token, "mine")
    expect(mine.replaced).toEqual([])
    expect(store.listDevices().map((row) => row.id).sort()).toEqual([qr.deviceId, other.deviceId, mine.deviceId].sort())
  })
})

describe("device names", () => {
  const CONTROLS = /[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]/u
  const nameOf = (store: Store, id: string) => store.listDevices().find((d) => d.id === id)!.name

  test("redeemPairingCleansAndCapsTheName", () => {
    const store = new Store(":memory:")
    const zeroWidth = String.fromCharCode(0x200b, 0x200e, 0x2060, 0xfeff, 0x202e)
    const { deviceId } = redeemPairing(store, mintPairingToken(store).token, "\u001b[2Jevil\nname" + zeroWidth + "x".repeat(200))
    const name = nameOf(store, deviceId)
    expect(name).not.toMatch(CONTROLS)
    expect([...name].length).toBe(80)
  })

  test("aNameOfOnlyControlCharactersFallsBack", () => {
    const store = new Store(":memory:")
    const { deviceId } = redeemPairing(store, mintPairingToken(store).token, "\u0007\u0085")
    expect(nameOf(store, deviceId)).toBe("iPhone")
  })

  test("renameDeviceStoresTheCleanedName", () => {
    const store = new Store(":memory:")
    const { deviceId } = redeemPairing(store, mintPairingToken(store).token, "phone")
    store.renameDevice(deviceId, "a\u0000b\n")
    expect(nameOf(store, deviceId)).toBe("ab")
  })
})

describe("legacy names on display", () => {
  test("deviceLinesCleansAStoredNameWithEscapeAndBidiControls", () => {
    const legacy = "a\u001b[2J" + String.fromCharCode(0x202e) + "b"
    const [line] = deviceLines([{ id: "12345678-aaaa", name: legacy, createdAt: 1, lastSeenAt: null, connected: true } as never])
    expect(line).toContain("  a[2Jb  ")
    expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u)
  })
})

describe("watch pairing", () => {
  test("a phone invites a watch; a Mac or a watch cannot", () => {
    const store = new Store(":memory:")
    const phone = pairDevice(store, "iPhone")
    const phoneRow = store.deviceById(phone.deviceId)!
    const watch = inviteWatch(store, phoneRow, "Ann's Watch")
    const row = store.deviceById(watch.deviceId)!
    expect(row).toMatchObject({ kind: "watch", invited_by: phone.deviceId, name: "Ann's Watch", account_member_id: null })
    expect(watch.sessionKey).toMatch(/^[0-9a-f]{64}$/)
    const mac = selfPair(store, "Mac")
    expect(() => inviteWatch(store, store.deviceById(mac.deviceId)!, "x")).toThrow(expect.objectContaining({ code: "forbidden" }))
    expect(() => inviteWatch(store, row, "x")).toThrow(expect.objectContaining({ code: "forbidden" }))
  })

  test("a fifth watch for the same phone is refused", () => {
    const store = new Store(":memory:")
    const phone = store.deviceById(pairDevice(store, "iPhone").deviceId)!
    const other = store.deviceById(pairDevice(store, "iPhone 2").deviceId)!
    for (let i = 0; i < 4; i++) inviteWatch(store, phone, `w${i}`)
    expect(() => inviteWatch(store, phone, "w4")).toThrow(expect.objectContaining({ code: "busy" }))
    expect(() => inviteWatch(store, other, "ok")).not.toThrow()
  })

  test("an introduction token minted for a watch pairs a watch row", () => {
    const store = new Store(":memory:")
    const { token } = mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "member-w", "watch")
    const paired = redeemPairing(store, token, "")
    expect(store.deviceById(paired.deviceId)).toMatchObject({ kind: "watch", account_member_id: "member-w", name: "Apple Watch" })
  })

  test("kindForPlatform", () => {
    expect(kindForPlatform("watchos")).toBe("watch")
    expect(kindForPlatform("ios")).toBe("phone")
    expect(kindForPlatform(null)).toBe("phone")
  })
})

describe("redeemPairing account guard and origin", () => {
  test("returns via qr or introduction and rejects member introduction tokens when account is inactive", () => {
    const store = new Store(":memory:")
    const now = 10_000
    const qr = mintPairingToken(store, now)
    expect(redeemPairing(store, qr.token, "QR Phone", now + 1, { accountActive: () => false }).via).toBe("qr")

    const unlinkedIntro = mintIntroductionToken(store, now + 60_000, now, null)
    expect(redeemPairing(store, unlinkedIntro.token, "Unlinked", now + 2, { accountActive: () => false }).via).toBe("introduction")

    const memberIntro = mintIntroductionToken(store, now + 60_000, now, MEMBER)
    expect(() => redeemPairing(store, memberIntro.token, "Device D", now + 3, { accountActive: () => false })).toThrow(
      expect.objectContaining({ code: "pair_invalid" }),
    )
    expect(store.devicesWithAccountMember()).toEqual([])
    expect(introductionTokens(store, now + 3)).toEqual([])
    expect(store.db.query("SELECT COUNT(*) AS n FROM introduction_tokens").get()).toEqual({ n: 0 })
    // Token stays purged even if the account later becomes active again.
    expect(() => redeemPairing(store, memberIntro.token, "Device D", now + 4, { accountActive: () => true })).toThrow(
      expect.objectContaining({ code: "pair_invalid" }),
    )

    const activeIntro = mintIntroductionToken(store, now + 60_000, now, MEMBER)
    const redeemed = redeemPairing(store, activeIntro.token, "Device D", now + 4, { accountActive: () => true })
    expect(redeemed.via).toBe("introduction")
    expect(store.deviceById(redeemed.deviceId)?.account_member_id).toBe(MEMBER)
  })
})

describe("watch invite re-parenting on account reconnect", () => {
  test("re-connecting an account-paired phone re-parents invited watches instead of cascade-deleting them", () => {
    const store = new Store(":memory:")
    const now = 1_000_000
    const first = pairDevice(store, "iPhone", now, MEMBER, "phone")
    const firstRow = store.deviceById(first.deviceId)!
    const watch = inviteWatch(store, firstRow, "My Watch", now + 10)
    expect(store.acceptWatchCounter(watch.deviceId, 9)).toBe(true)

    const second = pairDevice(store, "iPhone Reconnected", now + 100, MEMBER, "phone")
    expect(second.replaced.map((row) => row.id)).toEqual([first.deviceId])
    expect(store.deviceById(first.deviceId)).toBeNull()

    const survivingWatch = store.deviceById(watch.deviceId)
    expect(survivingWatch).not.toBeNull()
    expect(survivingWatch?.session_key).toBe(watch.sessionKey)
    expect(survivingWatch?.watch_relay_n).toBe(9)
    expect(survivingWatch?.invited_by).toBe(second.deviceId)
    expect(store.watchesInvitedBy(second.deviceId).map((row) => row.id)).toEqual([watch.deviceId])
    expect(store.watchesInvitedBy(first.deviceId)).toEqual([])

    const secondRow = store.deviceById(second.deviceId)!
    for (let i = 0; i < 3; i++) inviteWatch(store, secondRow, `Watch ${i + 2}`, now + 200 + i)
    expect(() => inviteWatch(store, secondRow, "Watch 5", now + 250)).toThrow(expect.objectContaining({ code: "busy" }))
  })
})

describe("introduction token prune cache", () => {
  test("replacing an existing member introduction preserves earlier unexpired tokens in prune tracking", () => {
    const store = new Store(":memory:")
    const t0 = 1_000_000
    // Fill 7 short-lived slots plus m8 expiring at t0 + 65_000.
    for (let i = 1; i <= 7; i += 1) {
      mintIntroductionToken(store, t0 + 65_000, t0, `m${i}`)
    }
    mintIntroductionToken(store, t0 + 65_000, t0, "m8")

    // Advance past reuse window (< 60s left on m8, not yet expired) and replace m8 with a longer-lived token.
    const t1 = t0 + 6_000
    mintIntroductionToken(store, t1 + 600_000, t1, "m8")

    // Advance past m1..m7 expiry (t0 + 65_000) while m8 remains alive; m9 must prune m1..m7 and succeed instead of throwing busy.
    const t2 = t0 + 70_000
    const m9 = mintIntroductionToken(store, t2 + 60_000, t2, "m9")
    expect(m9.expiresAt).toBe(t2 + 60_000)
    expect(introductionTokens(store, t2)).toHaveLength(2)
  })
})

describe("device identity", () => {
  const PHONE = "3F2504E0-4F89-11D3-9A0C-0305E82C3301"

  test("a phone pairing again with the same identity replaces its earlier row", () => {
    const store = new Store(":memory:")
    const first = redeemPairing(store, currentPairingToken(store).token, "iPhone", undefined, { deviceIdentity: PHONE })
    expect(store.deviceById(first.deviceId)?.device_identity).toBe(PHONE)
    const second = redeemPairing(store, currentPairingToken(store).token, "iPhone", undefined, { deviceIdentity: PHONE })
    expect(store.listDevices().map((row) => row.id)).toEqual([second.deviceId])
    expect(second.replaced.map((row) => row.session_key)).toEqual([first.sessionKey])
  })

  test("without an identity every pairing adds a row, and a row without one is never matched", () => {
    const store = new Store(":memory:")
    const a = redeemPairing(store, currentPairingToken(store).token, "iPhone")
    const b = redeemPairing(store, currentPairingToken(store).token, "iPhone")
    const c = redeemPairing(store, currentPairingToken(store).token, "iPhone", undefined, { deviceIdentity: PHONE })
    expect(b.replaced).toEqual([])
    expect(c.replaced).toEqual([])
    expect(store.listDevices().map((row) => row.id).sort()).toEqual([a.deviceId, b.deviceId, c.deviceId].sort())
    expect(store.deviceById(a.deviceId)?.device_identity ?? null).toBeNull()
  })

  test("a different identity is left alone", () => {
    const store = new Store(":memory:")
    const mine = pairDevice(store, "iPhone", 1, null, "phone", PHONE)
    const other = pairDevice(store, "iPhone", 2, null, "phone", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
    expect(other.replaced).toEqual([])
    expect(store.listDevices()).toHaveLength(2)
    expect(store.deviceById(mine.deviceId)).not.toBeNull()
  })

  test("identity and account member together replace both earlier rows once each", () => {
    const store = new Store(":memory:")
    const byIdentity = pairDevice(store, "iPhone (QR)", 1, null, "phone", PHONE)
    const byMember = pairDevice(store, "iPhone (account)", 2, MEMBER, "phone")
    const both = pairDevice(store, "iPhone", 3, MEMBER, "phone", PHONE)
    const removed = both.replaced.map((row) => row.id).sort()
    expect(removed).toEqual([byIdentity.deviceId, byMember.deviceId].sort())
    expect(store.listDevices().map((row) => row.id)).toEqual([both.deviceId])
    expect(store.deviceById(both.deviceId)).toMatchObject({ account_member_id: MEMBER, device_identity: PHONE })
    // One row matched by both keys is removed once.
    const again = pairDevice(store, "iPhone", 4, MEMBER, "phone", PHONE)
    expect(again.replaced.map((row) => row.id)).toEqual([both.deviceId])
  })

  test("the watches a replaced phone invited move to the new row", () => {
    const store = new Store(":memory:")
    const first = pairDevice(store, "iPhone", 1, null, "phone", PHONE)
    const watch = inviteWatch(store, store.deviceById(first.deviceId)!, "Watch", 2)
    const second = pairDevice(store, "iPhone", 3, null, "phone", PHONE)
    expect(second.replaced.map((row) => row.id)).toEqual([first.deviceId])
    expect(store.deviceById(watch.deviceId)?.invited_by).toBe(second.deviceId)
    expect(store.watchesInvitedBy(second.deviceId).map((row) => row.id)).toEqual([watch.deviceId])
  })

  test("an identity never replaces a row of another kind", () => {
    const store = new Store(":memory:")
    const watch = pairDevice(store, "Watch", 1, null, "watch", PHONE)
    const mac = pairDevice(store, "Mac", 2, null, "mac", PHONE)
    const phone = pairDevice(store, "iPhone", 3, null, "phone", PHONE)
    expect(phone.replaced).toEqual([])
    expect(store.listDevices().map((row) => row.id).sort()).toEqual([watch.deviceId, mac.deviceId, phone.deviceId].sort())
  })

  test("only 16 to 64 base64url characters count as an identity", () => {
    expect(cleanDeviceIdentity(PHONE)).toBe(PHONE)
    // What phones send: base64url HMAC-SHA256, 43 characters, may hold `_` and `-`.
    expect(cleanDeviceIdentity("L7TYzFiE-HuNpb4sBLQl4xF-c2bbv7l7gNTL0hOYIg8")).toBe("L7TYzFiE-HuNpb4sBLQl4xF-c2bbv7l7gNTL0hOYIg8")
    expect(cleanDeviceIdentity("abc_def_ghi_jkl_mno")).toBe("abc_def_ghi_jkl_mno")
    expect(cleanDeviceIdentity("a".repeat(16))).toBe("a".repeat(16))
    expect(cleanDeviceIdentity("a".repeat(64))).toBe("a".repeat(64))
    for (const bad of [undefined, null, 42, {}, "", "short", "a".repeat(65), `${PHONE}\n`, "has space in it 123", "ünïcödé-ünïcödé-ü", "padded+base64/value=="]) {
      expect(cleanDeviceIdentity(bad)).toBeNull()
    }
  })

  // `device.list` pins its exact keys in server.test.ts; the local device list must not carry it either.
  test("the local device list never carries the identity", () => {
    const store = new Store(":memory:")
    pairDevice(store, "iPhone", 1, null, "phone", PHONE)
    expect(JSON.stringify(describeDevices(store))).not.toContain(PHONE)
  })
})
