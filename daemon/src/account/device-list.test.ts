import { describe, expect, jest, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type DeviceRow, Store } from "../store"
import { ACCOUNT_FILE, loadComputerKey } from "./claim"
import { ACCOUNT_DEVICES_POLL_MS, type AccountDevice, AccountDevices } from "./device-list"
import { introductionTokens, mintIntroductionToken, pairDevice, redeemPairing } from "../pair"
import { keyIdFor, newLetterKey, sealLetter } from "./letter"

// The computer follows the account's device list (contract C4) against a fake account service.

async function member(name: string): Promise<AccountDevice> {
  const key = await newLetterKey()
  return { memberId: await keyIdFor(key.publicKey), publicKey: key.publicKey, name, platform: "ios", addedAt: 1 }
}

type Answer = Response | "network-error" | (() => Response | "network-error")

async function setup(joined = true) {
  const dataDir = mkdtempSync(join(tmpdir(), "rudder-devlist-"))
  if (joined) writeFileSync(join(dataDir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1", joinedAt: 1 }))
  const computer = await loadComputerKey(dataDir)
  const store = new Store(":memory:")
  const mA = await member("A")
  const mB = await member("B")
  const put = (id: string, memberId: string | null) =>
    store.putDevice({ id, session_key: `key-${id}`, name: id, created_at: 1, push_token: null, kind: "phone", account_member_id: memberId } as DeviceRow)
  put("A", mA.memberId)
  put("B", mB.memberId)
  put("C", null)
  const state = { answer: undefined as Answer | undefined, listCalls: 0, time: 1_000_000 }
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname
    if (path === "/v1/computers/self/challenge") {
      return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: 1 })) })
    }
    if (path === "/v1/computers/self/devices") {
      state.listCalls++
      expect(JSON.parse(String(init?.body))).toEqual({ publicKey: computer.publicKey, nonce: "n-1" })
      const answer = typeof state.answer === "function" ? (state.answer as () => Response | "network-error")() : state.answer
      if (answer === "network-error" || !answer) throw new Error("network down")
      return answer.clone()
    }
    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch
  const revoked: Array<[string, string]> = []
  const added: AccountDevice[][] = []
  const devices = new AccountDevices({
    api: "https://api.example",
    dataDir,
    store,
    fetch,
    now: () => state.time,
    revoke: (device, why) => {
      store.deleteDevice(device.id)
      revoked.push([device.id, why])
    },
    onAdded: (list) => added.push(list),
    log: () => {},
  })
  const list = (accountId: string, ...entries: AccountDevice[]) => Response.json({ accountId, revision: 1, devices: entries })
  return { dataDir, store, state, devices, revoked, added, list, mA, mB }
}

describe("account device list", () => {
  test("pollIsOneMinute", () => {
    expect(ACCOUNT_DEVICES_POLL_MS).toBe(60_000)
  })

  test("aDeviceRemovedFromTheAccountIsRevokedWithinOnePoll", async () => {
    const t = await setup()
    t.state.answer = t.list("acct-1", t.mA)
    const result = await t.devices.sync()
    expect(result.kind).toBe("list")
    expect(t.revoked).toEqual([["B", "removed"]])
    expect(t.store.deviceById("A")).not.toBeNull()
    expect(t.store.deviceById("C")).not.toBeNull()
    expect(t.devices.cached().map((d) => d.memberId)).toEqual([t.mA.memberId])
  })

  test("deviceListFailureRevokesNothing", async () => {
    const t = await setup()
    t.state.answer = t.list("acct-1", t.mA, t.mB)
    await t.devices.sync()
    const before = t.store.getMeta("account_devices")
    for (const answer of [new Response("x", { status: 500 }), new Response("", { status: 401 }), "network-error" as const]) {
      t.state.answer = answer
      expect((await t.devices.sync()).kind).toBe("failed")
    }
    expect(t.revoked).toEqual([])
    expect(existsSync(join(t.dataDir, ACCOUNT_FILE))).toBe(true)
    expect(t.store.getMeta("account_devices")).toBe(before)
  })

  test("unknownRoute404RevokesNothing", async () => {
    const t = await setup()
    t.state.answer = Response.json({ error: "not_found" }, { status: 404 })
    expect((await t.devices.sync()).kind).toBe("failed")
    expect(t.revoked).toEqual([])
    expect(existsSync(join(t.dataDir, ACCOUNT_FILE))).toBe(true)
  })

  test("notMember404ClearsAccountDevicesAndLeaves", async () => {
    const t = await setup()
    t.state.answer = t.list("acct-1", t.mA, t.mB)
    await t.devices.sync()
    t.state.answer = Response.json({ error: "not_member" }, { status: 404 })
    expect((await t.devices.sync()).kind).toBe("notMember")
    expect(t.revoked.map(([id, why]) => `${id}:${why}`).sort()).toEqual(["A:left", "B:left"])
    expect(t.store.deviceById("C")).not.toBeNull()
    expect(existsSync(join(t.dataDir, ACCOUNT_FILE))).toBe(false)
    expect(t.devices.cached()).toEqual([])
  })

  test("aMalformedEntryIsSkippedAndTheRestOfTheListStands", async () => {
    const t = await setup()
    const mN = await member("N")
    t.state.answer = t.list("acct-1", t.mA, { ...t.mB, publicKey: mN.publicKey }, mN)
    expect((await t.devices.sync()).kind).toBe("list")
    // B's row does not check out: B is neither listed nor revoked; A and N stand.
    expect(t.revoked).toEqual([])
    expect(t.devices.cached().map((device) => device.memberId)).toEqual([t.mA.memberId, mN.memberId])
    t.state.answer = t.list("acct-1", t.mA)
    t.state.time += 120_000
    await t.devices.sync()
    expect(t.revoked).toEqual([["B", "removed"]])
  })

  test("newMembersAreReportedOnlyAfterTheFirstList", async () => {
    const t = await setup()
    const mN = await member("N")
    t.state.answer = t.list("acct-1", t.mA)
    await t.devices.sync()
    expect(t.added).toEqual([])
    t.state.answer = t.list("acct-1", t.mA, mN)
    await t.devices.sync()
    expect(t.added).toEqual([[mN]])
    const mO = await member("O")
    t.state.answer = t.list("acct-2", t.mA, mN, mO)
    await t.devices.sync()
    expect(t.added).toHaveLength(1)
  })

  test("aDevicePairedWhileTheRequestIsInFlightStaysUnlessTheComputerLeftTheAccount", async () => {
    for (const notMember of [false, true]) {
      const t = await setup()
      const mNew = await member("New")
      t.state.answer = () => {
        pairDevice(t.store, "New", t.state.time + 1, mNew.memberId)
        return notMember ? Response.json({ error: "not_member" }, { status: 404 }) : t.list("acct-1", t.mA, t.mB)
      }
      await t.devices.sync()
      // Still in the account: the new pairing stays. Out of it: it goes with the rest, nothing is left behind.
      expect(t.store.devicesWithAccountMember().some((d) => d.account_member_id === mNew.memberId)).toBe(!notMember)
      expect(t.revoked.filter(([, why]) => why === "left")).toHaveLength(notMember ? 3 : 0)
    }
  })

  test("notJoinedMeansNoRequest", async () => {
    const t = await setup(false)
    expect((await t.devices.sync()).kind).toBe("failed")
    expect(t.state.listCalls).toBe(0)
  })

  test("concurrentSyncsShareOneRequest", async () => {
    const t = await setup()
    t.state.answer = t.list("acct-1", t.mA, t.mB)
    await Promise.all([t.devices.sync(), t.devices.sync()])
    expect(t.state.listCalls).toBe(1)
  })

  test("aDeviceRegisteredAfterTheLastListIsIntroduced", async () => {
    const t = await setup()
    const mNew = await member("New")
    t.state.answer = t.list("acct-1", t.mA)
    await t.devices.sync()
    // The new device signs in and registers; its connect letter is read 20 s after the last (still fresh) list.
    t.state.answer = t.list("acct-1", t.mA, mNew)
    t.state.time += 20_000
    expect(await t.devices.lookup(mNew.publicKey, 60_000, t.state.time)).toMatchObject({ memberId: mNew.memberId })
    expect(t.state.listCalls).toBe(2)
  })

  test("aMissWithinTheRefreshFloorWaitsUnlessTheListPostdatesTheLetter", async () => {
    const t = await setup()
    const mNew = await member("New")
    t.state.answer = t.list("acct-1", t.mA)
    const readBefore = t.state.time - 1
    await t.devices.sync()
    t.state.time += 1000
    // A letter read before the last list was asked for: the list may predate the device, so the letter waits.
    expect(await t.devices.lookup(mNew.publicKey, 60_000, t.state.time)).toBe("unavailable")
    // A letter read before that list started: the list already speaks for the device, which is not in it.
    expect(await t.devices.lookup(mNew.publicKey, 60_000, readBefore)).toBeNull()
    expect(t.state.listCalls).toBe(1)
    t.state.time += 5000
    expect(await t.devices.lookup(mNew.publicKey, 60_000, t.state.time)).toBeNull()
    expect(t.state.listCalls).toBe(2)
  })

  test("lookupRefreshesAStaleCache", async () => {
    const t = await setup()
    t.state.answer = t.list("acct-1", t.mA, t.mB)
    await t.devices.sync()
    expect(await t.devices.lookup(t.mA.publicKey, 60_000)).toMatchObject({ memberId: t.mA.memberId })
    expect(t.state.listCalls).toBe(1)
    t.state.time += 120_000
    expect(await t.devices.lookup(t.mA.publicKey, 60_000)).toMatchObject({ memberId: t.mA.memberId })
    expect(t.state.listCalls).toBe(2)
    t.state.time += 120_000
    t.state.answer = "network-error"
    expect(await t.devices.lookup(t.mA.publicKey, 60_000)).toBe("unavailable")
    t.state.time += 1000
    expect(await t.devices.lookup(t.mA.publicKey, 0)).toBe("unavailable")
    expect(t.state.listCalls).toBe(3)
  })

  test("forgetAccountPurgesIntroductionTokensAndFiresOnCleared", async () => {
    const t = await setup()
    const cleared: number[] = []
    const devices = new AccountDevices({
      api: "https://api.example",
      dataDir: t.dataDir,
      store: t.store,
      now: () => t.state.time,
      revoke: (device) => t.store.deleteDevice(device.id),
      onCleared: () => cleared.push(1),
      log: () => {},
    })
    const tokA = mintIntroductionToken(t.store, t.state.time + 60_000, t.state.time, t.mA.memberId)
    const tokOther = mintIntroductionToken(t.store, t.state.time + 60_000, t.state.time, "member-D")
    expect(introductionTokens(t.store, t.state.time)).toHaveLength(2)

    devices.forgetAccount()
    expect(cleared).toHaveLength(1)
    expect(existsSync(join(t.dataDir, ACCOUNT_FILE))).toBe(false)
    expect(introductionTokens(t.store, t.state.time)).toEqual([])
    expect(() => redeemPairing(t.store, tokA.token, "A", t.state.time + 1)).toThrow(expect.objectContaining({ code: "pair_invalid" }))
    expect(() => redeemPairing(t.store, tokOther.token, "D", t.state.time + 1)).toThrow(expect.objectContaining({ code: "pair_invalid" }))
  })

  test("revokingSingleMemberDeletesOnlyItsIntroductionTokensAndNotifiesCallback", async () => {
    const t = await setup()
    const mC = await member("UnpairedPending")
    const memberRevoked: string[] = []
    const devices = new AccountDevices({
      api: "https://api.example",
      dataDir: t.dataDir,
      store: t.store,
      fetch: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname
        const computer = await loadComputerKey(t.dataDir)
        if (path === "/v1/computers/self/challenge") {
          return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: 1 })) })
        }
        return t.state.answer instanceof Response ? t.state.answer.clone() : new Response(null, { status: 500 })
      }) as typeof globalThis.fetch,
      now: () => t.state.time,
      revoke: (device, why) => {
        t.store.deleteDevice(device.id)
        t.revoked.push([device.id, why])
      },
      onMemberRevoked: (memberId) => memberRevoked.push(memberId),
      log: () => {},
    })
    t.state.answer = t.list("acct-1", t.mA, t.mB, mC)
    await devices.sync()

    const keepToken = mintIntroductionToken(t.store, t.state.time + 60_000, t.state.time, t.mA.memberId)
    const dropPairedToken = mintIntroductionToken(t.store, t.state.time + 60_000, t.state.time, t.mB.memberId)
    const dropPendingToken = mintIntroductionToken(t.store, t.state.time + 60_000, t.state.time, mC.memberId)

    t.state.answer = t.list("acct-1", t.mA)
    await devices.sync()

    expect(t.revoked).toEqual([["B", "removed"]])
    expect(memberRevoked.sort()).toEqual([t.mB.memberId, mC.memberId].sort())
    expect(introductionTokens(t.store, t.state.time)).toEqual([keepToken.token])
    expect(() => redeemPairing(t.store, dropPairedToken.token, "B", t.state.time + 1)).toThrow(expect.objectContaining({ code: "pair_invalid" }))
    expect(() => redeemPairing(t.store, dropPendingToken.token, "C", t.state.time + 1)).toThrow(expect.objectContaining({ code: "pair_invalid" }))
    expect(redeemPairing(t.store, keepToken.token, "A", t.state.time + 1).deviceId).toBeTruthy()
  })

  test("staleNotMemberFromAccountADoesNotWipeAccountBAfterEpochSwitch", async () => {
    const t = await setup()
    const mNew = await member("B-phone")
    const fetchStarted = Promise.withResolvers<void>()
    const finishOldFetch = Promise.withResolvers<Response>()
    let callIndex = 0
    const cleared: number[] = []
    const devices = new AccountDevices({
      api: "https://api.example",
      dataDir: t.dataDir,
      store: t.store,
      fetch: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname
        const computer = await loadComputerKey(t.dataDir)
        if (path === "/v1/computers/self/challenge") {
          return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: 1 })) })
        }
        if (path === "/v1/computers/self/devices") {
          callIndex++
          if (callIndex === 1) {
            fetchStarted.resolve()
            return finishOldFetch.promise
          }
          return t.list("acct-2", mNew)
        }
        return new Response(null, { status: 404 })
      }) as typeof globalThis.fetch,
      now: () => t.state.time,
      revoke: (device, why) => {
        t.store.deleteDevice(device.id)
        t.revoked.push([device.id, why])
      },
      onCleared: () => cleared.push(1),
      log: () => {},
    })
    mintIntroductionToken(t.store, t.state.time + 60_000, t.state.time, t.mA.memberId)
    t.store.setMeta("account_devices", JSON.stringify({ accountId: "acct-1", revision: 1, fetchedAt: t.state.time, devices: [t.mA] }))

    const staleSync = devices.sync()
    await fetchStarted.promise

    // Simulate watchClaim writing account.json for Account B and notifying AccountDevices.
    writeFileSync(join(t.dataDir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-2", joinedAt: t.state.time + 10 }))
    devices.onAccountJoined("acct-1", "acct-2")
    expect(cleared).toHaveLength(1)
    expect(t.revoked.map(([id, why]) => `${id}:${why}`).sort()).toEqual(["A:left", "B:left"])
    expect(t.store.deviceById("C")).not.toBeNull()
    expect(introductionTokens(t.store, t.state.time)).toEqual([])
    expect(t.store.getMeta("account_devices")).toBeNull()

    // Pair a device in Account B while Account A's stale sync is still waiting to resolve.
    const bDevice = pairDevice(t.store, "B-phone", t.state.time + 20, mNew.memberId)
    finishOldFetch.resolve(Response.json({ error: "not_member" }, { status: 404 }))
    await staleSync

    // Account B's account.json, cache, and devices stay untouched by Account A's stale notMember.
    expect(existsSync(join(t.dataDir, ACCOUNT_FILE))).toBe(true)
    expect(JSON.parse(readFileSync(join(t.dataDir, ACCOUNT_FILE), "utf8")).accountId).toBe("acct-2")
    expect(t.store.deviceById(bDevice.deviceId)).not.toBeNull()
    expect(await devices.lookup(mNew.publicKey, 60_000)).toMatchObject({ memberId: mNew.memberId })
    expect(await devices.lookup(t.mA.publicKey, 60_000)).toBeNull()
  })

  test("lookupIgnoresCacheEntriesWhoseAccountIdDiffersFromCurrentAccountJson", async () => {
    const t = await setup()
    // Seed cache for acct-1 while account.json points to acct-2.
    t.store.setMeta("account_devices", JSON.stringify({ accountId: "acct-1", revision: 1, fetchedAt: t.state.time, startedAt: t.state.time, devices: [t.mA] }))
    writeFileSync(join(t.dataDir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-2", joinedAt: t.state.time }))
    t.state.answer = "network-error"
    expect(await t.devices.lookup(t.mA.publicKey, 60_000)).toBe("unavailable")
    expect(t.devices.cached()).toEqual([])

    t.state.answer = t.list("acct-2", t.mB)
    t.state.time += 10_000
    expect(await t.devices.lookup(t.mA.publicKey, 60_000)).toBeNull()
    expect(await t.devices.lookup(t.mB.publicKey, 60_000)).toMatchObject({ memberId: t.mB.memberId })
  })

  test("bumpEpochDiscardsInFlightSyncFromPreviousEpoch", async () => {
    const t = await setup()
    const fetchStarted = Promise.withResolvers<void>()
    const finishFetch = Promise.withResolvers<Response>()
    const devices = new AccountDevices({
      api: "https://api.example",
      dataDir: t.dataDir,
      store: t.store,
      fetch: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname
        const computer = await loadComputerKey(t.dataDir)
        if (path === "/v1/computers/self/challenge") {
          return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: 1 })) })
        }
        fetchStarted.resolve()
        return finishFetch.promise
      }) as typeof globalThis.fetch,
      now: () => t.state.time,
      revoke: (device, why) => {
        t.store.deleteDevice(device.id)
        t.revoked.push([device.id, why])
      },
      log: () => {},
    })
    const sync = devices.sync()
    await fetchStarted.promise
    expect(devices.bumpEpoch()).toBe(1)
    finishFetch.resolve(Response.json({ error: "not_member" }, { status: 404 }))
    expect((await sync).kind).toBe("failed")
    expect(existsSync(join(t.dataDir, ACCOUNT_FILE))).toBe(true)
    expect(t.revoked).toEqual([])
  })

  test("empty accountId in device list is rejected as malformed", async () => {
    const t = await setup()
    t.state.answer = t.list("", t.mA)
    expect(await t.devices.sync()).toEqual({ kind: "failed", reason: "the device list is malformed" })
  })

  test("onAccountJoinedClearsLeftoverTokensAndDevicesEvenWhenPriorIsNull", async () => {
    const t = await setup(false)
    mintIntroductionToken(t.store, t.state.time + 60_000, t.state.time, t.mA.memberId)
    t.state.answer = t.list("acct-2", t.mB)
    writeFileSync(join(t.dataDir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-2", joinedAt: t.state.time }))
    t.devices.onAccountJoined(null, "acct-2")
    expect(t.revoked.map(([id, why]) => `${id}:${why}`).sort()).toEqual(["A:left", "B:left"])
    expect(t.store.deviceById("C")).not.toBeNull()
    expect(introductionTokens(t.store, t.state.time)).toEqual([])
    await t.devices.lookup(t.mB.publicKey, 60_000)
  })

  test("pendingRecovery triggers once per milestone and resets when cleared", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rudder-recalert-"))
    writeFileSync(join(dataDir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1", joinedAt: 1 }))
    const computer = await loadComputerKey(dataDir)
    const store = new Store(":memory:")
    const mA = await member("A")
    let time = 10_000
    const DAY = 86_400_000
    let pendingRecovery: { id: string; initiatorProvider: string; createdAt: number; unlockAt: number; expiresAt: number } | undefined
    const fetch = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: 1 })) })
      }
      return Response.json({ accountId: "acct-1", revision: 1, devices: [mA], ...(pendingRecovery ? { pendingRecovery } : {}) })
    }) as typeof globalThis.fetch
    const alerts: Array<[string, string]> = []
    const makeDevices = () =>
      new AccountDevices({
        api: "https://api.example",
        dataDir,
        store,
        fetch,
        now: () => time,
        revoke: () => {},
        onRecoveryAlert: (rec, milestone) => alerts.push([rec.id, milestone]),
        log: () => {},
      })

    let devices = makeDevices()
    pendingRecovery = { id: "rec-1", initiatorProvider: "google", createdAt: 10_000, unlockAt: 10_000 + 7 * DAY, expiresAt: 10_000 + 14 * DAY }
    const first = await devices.sync()
    expect(first.kind).toBe("list")
    if (first.kind === "list") expect(first.pendingRecovery).toEqual(pendingRecovery)
    expect(alerts).toEqual([["rec-1", "started"]])

    // Re-sync and simulated restart: no duplicate started push.
    await devices.sync()
    devices = makeDevices()
    await devices.sync()
    expect(alerts).toEqual([["rec-1", "started"]])

    // Advance past Day 3 and Day 6.
    time = 10_000 + 3 * DAY
    await devices.sync()
    time = 10_000 + 6 * DAY
    await devices.sync()
    expect(alerts).toEqual([
      ["rec-1", "started"],
      ["rec-1", "day3"],
      ["rec-1", "day6"],
    ])

    // Once vetoed / cleared, a future recovery starting while offline for 4 days alerts only the latest unseen milestone.
    pendingRecovery = undefined
    await devices.sync()
    expect(store.getMeta("account_recovery_alerted")).toBeNull()

    pendingRecovery = { id: "rec-2", initiatorProvider: "apple", createdAt: time, unlockAt: time + 7 * DAY, expiresAt: time + 14 * DAY }
    time += 4 * DAY
    await devices.sync()
    expect(alerts).toEqual([
      ["rec-1", "started"],
      ["rec-1", "day3"],
      ["rec-1", "day6"],
      ["rec-2", "day3"],
    ])
  })

  test("malformed pendingRecovery is ignored without breaking device list", async () => {
    const t = await setup()
    t.state.answer = Response.json({
      accountId: "acct-1",
      revision: 1,
      devices: [t.mA],
      pendingRecovery: { id: "broken", initiatorProvider: 123 },
    })
    const res = await t.devices.sync()
    expect(res.kind).toBe("list")
    if (res.kind === "list") expect(res.pendingRecovery).toBeUndefined()
  })

  test("AccountDevices skips redundant meta writes when devices are unchanged and no recovery alert was stored", async () => {
    const t = await setup()
    const setMetaSpy = jest.spyOn(t.store, "setMeta")
    const deleteMetaSpy = jest.spyOn(t.store, "deleteMeta")
    try {
      t.state.answer = () => Response.json({
        accountId: "acct-1",
        revision: 7,
        devices: [t.mA, t.mB],
      })
      const first = await t.devices.sync()
      expect(first.kind).toBe("list")
      expect(setMetaSpy).toHaveBeenCalledTimes(1)
      expect(deleteMetaSpy).not.toHaveBeenCalled()

      setMetaSpy.mockClear()
      deleteMetaSpy.mockClear()
      const second = await t.devices.sync()
      expect(second.kind).toBe("list")
      expect(setMetaSpy).not.toHaveBeenCalled()
      expect(deleteMetaSpy).not.toHaveBeenCalled()
    } finally {
      setMetaSpy.mockRestore()
      deleteMetaSpy.mockRestore()
    }
  })
})
