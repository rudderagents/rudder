import { generateKeyPairSync } from "node:crypto"
import * as fs from "node:fs"
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, jest, test } from "bun:test"
import { ACCOUNT_FILE, ACCOUNT_KEY_FILE, loadComputerKey, readComputerKey } from "../account/claim"
import { createFakeAdapter, FAKE_SPEC } from "../adapter/fake"
import type { AgentAdapter } from "../adapter/types"
import { DEFAULT_RELAY, RELAY_ON_BY_DEFAULT, relayBases, relayPlan, relaySetting } from "../config"
import { EventHub } from "../event-hub"
import { inviteWatch, mintIntroductionToken, pairUrl, redeemPairing } from "../pair"
import { eventFrame } from "../protocol"
import { startServer } from "../server"
import { replyQuestionPayload, Store } from "../store"
import { type FakeRelay, type RelayPhone, relayPhone, startFakeRelay } from "./fake-relay"
import { base32, identityFrom, type RelayIdentity, slotIdFor } from "./identity"
import { CONFIRM_MS, RelayConn } from "./conn"
import { RelayLink } from "./link"
import { applyRelayRuntimeMode } from "./mode"
import { startNetWatch } from "./net-watch"
import { decodeMux, encodeMux, MuxType, parseClose, RelayClose } from "./mux"
import { CHUNK_BYTES, MAX_FRAME_BYTES, Reassembler, SecureChannel } from "./frame"
import { NoiseHandshake, pairingPsk, relayPrologue, relayPsk } from "./noise"

// Local copy of server/relay/src/pass.ts (see fixtures/README.md), loaded at run time so typings stay out of this package's lib.
const { verifyPass } = (await import(join(import.meta.dir, "fixtures/verify-pass.ts"))) as { verifyPass: (pass: string, slot: string, device: string, nowSec: number) => Promise<boolean> }

type Started = ReturnType<typeof startServer>

let relay: FakeRelay | null = null
let started: Started | null = null
const phones: RelayPhone[] = []

afterEach(() => {
  for (const phone of phones.splice(0)) phone.close()
  started?.stopRelay()
  started?.server.stop(true)
  relay?.stop()
  started = null
  relay = null
})

async function until(check: () => boolean, label: string, ms = 3000) {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(5)
  }
}

function identity(): RelayIdentity {
  return identityFrom(generateKeyPairSync("ed25519").privateKey)
}

async function boot(options: { onPairingRotated?: () => void; adapter?: AgentAdapter; account?: { api: string; dataDir: string } } = {}) {
  relay = startFakeRelay()
  const store = new Store(":memory:")
  store.seedIfEmpty()
  const id = identity()
  started = startServer({
    store,
    host: "127.0.0.1",
    port: 0,
    relay: { bases: [relay.url], identity: id, minBackoffMs: 10, maxBackoffMs: 50 },
    onPairingRotated: options.onPairingRotated,
    account: options.account,
    // The real registry probes every installed CLI before the first hello answers (copilot alone ~3 s), which
    // put these transport tests at the mercy of this computer's load.
    adapter: options.adapter ?? createFakeAdapter(),
  })
  await until(() => started!.relayLinks()[0]!.state === "connected", "the relay link")
  return { store, id, started, relay }
}

function phone(options: Parameters<typeof relayPhone>[0]) {
  const made = relayPhone(options)
  phones.push(made)
  return made
}

/** Pairs a device through the relay and returns its credentials. */
async function pairOverRelay(id: RelayIdentity, name = "iPhone") {
  const token = started!.pairLink().token
  const pairing = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: "", pairingToken: token })
  await pairing.ready
  const result = await pairing.call("pair.redeem", { token, name })
  expect(result.type).toBe("result")
  const paired = result.result as { deviceId: string; sessionKey: string }
  expect((await pairing.closed).code).toBe(1000)
  return paired
}

describe("relay identity and config", () => {
  test("slot id is the first 26 base32 characters of SHA-256(public key)", () => {
    expect(base32(Buffer.from("foobar"))).toBe("mzxw6ytboi")
    const id = identity()
    expect(id.slotId).toMatch(/^[a-z2-7]{26}$/)
    expect(slotIdFor(id.publicKey)).toBe(id.slotId)
  })

  test("RUDDER_RELAY: unset follows the on-by-default switch, on is the default base, a list is kept in order", () => {
    const saved = process.env.RUDDER_RELAY
    delete process.env.RUDDER_RELAY
    try {
    expect(RELAY_ON_BY_DEFAULT).toBe(true)
    expect(relayBases(undefined)).toEqual([DEFAULT_RELAY])
    expect(relayBases("")).toEqual([DEFAULT_RELAY])
    expect(relayBases(undefined, false)).toEqual([])
    expect(relayBases("", false)).toEqual([])
    expect(relayBases("off")).toEqual([])
    expect(relayBases(" OFF ")).toEqual([])
    expect(relayBases("on")).toEqual([DEFAULT_RELAY])
    // The one-line switch: on by default means unset dials DEFAULT_RELAY.
    expect(relayBases(undefined, true)).toEqual([DEFAULT_RELAY])
    expect(relayBases("off", true)).toEqual([])
    expect(relayBases("wss://a.example/, wss://b.example")).toEqual(["wss://a.example", "wss://b.example"])
    expect(() => relayBases("https://a.example")).toThrow("RUDDER_RELAY")
    expect(() => relayBases("wss://a.example/path")).toThrow("RUDDER_RELAY")
    } finally {
      if (saved === undefined) delete process.env.RUDDER_RELAY
      else process.env.RUDDER_RELAY = saved
    }
  })

  test("a saved relay mode applies only when RUDDER_RELAY is unset; the default is now on", () => {
    expect(RELAY_ON_BY_DEFAULT).toBe(true)
    expect(relaySetting(undefined, null)).toBeUndefined()
    expect(relayPlan(relaySetting(undefined, "on"))).toEqual({ bases: [DEFAULT_RELAY], discover: true })
    expect(relayPlan(relaySetting(undefined, "off"), true)).toEqual({ bases: [], discover: false })
    expect(relayPlan(relaySetting("off", "on"))).toEqual({ bases: [], discover: false })
    expect(relayPlan(relaySetting("wss://mine.example", "on"))).toEqual({ bases: ["wss://mine.example"], discover: false })
  })

  test("only on / unset-with-default lets the relay list pick the bases; an explicit list always wins", () => {
    const saved = process.env.RUDDER_RELAY
    delete process.env.RUDDER_RELAY
    try {
    expect(relayPlan(undefined)).toEqual({ bases: [DEFAULT_RELAY], discover: true })
    expect(relayPlan(undefined, false)).toEqual({ bases: [], discover: false })
    expect(relayPlan("off", true)).toEqual({ bases: [], discover: false })
    expect(relayPlan("on")).toEqual({ bases: [DEFAULT_RELAY], discover: true })
    expect(relayPlan(" ON ")).toEqual({ bases: [DEFAULT_RELAY], discover: true })
    expect(relayPlan("", true)).toEqual({ bases: [DEFAULT_RELAY], discover: true })
    expect(relayPlan(DEFAULT_RELAY)).toEqual({ bases: [DEFAULT_RELAY], discover: false })
    expect(relayPlan("wss://relay.mine.example", true)).toEqual({ bases: ["wss://relay.mine.example"], discover: false })
    } finally {
      if (saved === undefined) delete process.env.RUDDER_RELAY
      else process.env.RUDDER_RELAY = saved
    }
  })

  test("the pair link carries relay= only when the relay is on", () => {
    expect(pairUrl(["10.0.0.2"], 7749, "t", "f".repeat(64), 1_000_000, "slot")).toBe(
      `rudder://pair?host=10.0.0.2:7749&fp=${"f".repeat(64)}&relay=slot&exp=1000&token=t`,
    )
    expect(pairUrl(["10.0.0.2"], 7749, "t")).toBe("rudder://pair?host=10.0.0.2:7749&token=t")
    expect(pairUrl(["10.0.0.2"], 7749, "t", null, null, "slot", "wss://relay.mine.example")).toBe(
      "rudder://pair?host=10.0.0.2:7749&relay=slot&relayUrl=wss%3A%2F%2Frelay.mine.example&token=t",
    )
    // No slot, no relayUrl.
    expect(pairUrl(["10.0.0.2"], 7749, "t", null, null, null, "wss://relay.mine.example")).not.toContain("relayUrl")
  })

  test("without relay options the server opens no outbound connection", () => {
    const store = new Store(":memory:")
    started = startServer({ store, host: "127.0.0.1", port: 0 })
    expect(started.relayLinks()).toEqual([])
    expect(started.pairLink().url).not.toContain("relay=")
  })
})

describe("rudderd over the relay", () => {
  test("introductionLinkCarriesTheRelayPass: an introduction link names the relay and redeems with its member", async () => {
    const { id, store } = await boot()
    const link = started!.pairLink(mintIntroductionToken(store, Date.now() + 60_000, Date.now(), "m-1"))
    const params = new URL(link.url).searchParams
    expect(params.get("relay")).toBe(id.slotId)
    const now = Math.floor(Date.now() / 1000)
    expect(await verifyPass(params.get("pass")!, id.slotId, "", now)).toBe(true)
    const redeemed = redeemPairing(store, params.get("token")!, "iPhone")
    expect(store.deviceById(redeemed.deviceId)?.account_member_id).toBe("m-1")
  })

  test("pairs, says hello, lists sessions and gets chunked events end to end", async () => {
    const rotated: number[] = []
    const { id } = await boot({ onPairingRotated: () => rotated.push(Date.now()) })
    expect(started!.pairLink().url).toContain(`&relay=${id.slotId}`)
    // A non-default relay (here the test one) rides in the link for the phone to dial.
    expect(started!.pairLink().url).toContain(`&relayUrl=${encodeURIComponent(relay!.url)}`)
    const paired = await pairOverRelay(id)
    expect(rotated.length).toBe(1)

    const device = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await device.ready
    const hello = await device.call("hello", { features: ["delta"] })
    expect(hello.type).toBe("result")
    const listed = await device.call("session.list")
    expect(listed.type).toBe("result")
    const sessions = (listed.result as { sessions: { title: string }[] }).sessions
    expect(sessions.map((s) => s.title)).toContain("示例会话")

    // 200 KB is four Noise messages each way of the relay.
    const big = "流".repeat(70_000)
    started!.broadcast(eventFrame("test.big", { text: big, marker: "plaintext-marker-7f3a" }))
    const event = await device.nextEvent((frame) => frame.name === "test.big")
    expect((event.payload as { text: string }).text).toBe(big)

    // The relay forwarded everything above and never held any of it in the clear.
    const seen = Buffer.concat(relay!.seen)
    for (const plain of ["示例会话", "session.list", "plaintext-marker-7f3a", "pair.redeem", paired.sessionKey, "hello"]) {
      expect(seen.includes(Buffer.from(plain, "utf8"))).toBe(false)
    }
  })

  test("relayed hello from the same device evicts the older confirmed relay connection", async () => {
    const { id } = await boot()
    const paired = await pairOverRelay(id)
    const first = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await first.ready
    expect((await first.call("hello", { features: ["delta"] })).type).toBe("result")

    const second = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await second.ready
    expect((await second.call("hello", { features: ["delta"] })).type).toBe("result")
    expect((await first.closed).code).toBe(1000)
    expect((await second.call("session.list")).type).toBe("result")
  })

  test("an older hello completing first keeps the newer relay route available", async () => {
    const { id, started, relay } = await boot()
    const paired = await pairOverRelay(id)
    const connection = { relayUrl: relay.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey }
    const enteredOld = Promise.withResolvers<void>()
    const enteredNew = Promise.withResolvers<void>()
    const finishOld = Promise.withResolvers<void>()
    const finishNew = Promise.withResolvers<void>()
    const invoke = started.service.invoke.bind(started.service)
    started.service.invoke = async (...args) => {
      if (args[0] === "hello" && args[1]?.route === "old") {
        enteredOld.resolve()
        await finishOld.promise
      } else if (args[0] === "hello" && args[1]?.route === "new") {
        enteredNew.resolve()
        await finishNew.promise
      }
      return invoke(...args)
    }
    try {
      const older = phone(connection)
      await older.ready
      const oldHello = older.call("hello", { route: "old" })
      await enteredOld.promise
      const newer = phone(connection)
      await newer.ready
      const newHello = newer.call("hello", { route: "new" })
      await enteredNew.promise
      finishOld.resolve()
      expect((await oldHello).type).toBe("result")
      finishNew.resolve()
      expect((await newHello).type).toBe("result")
      expect(await older.closed).toMatchObject({ code: 1000, reason: "replaced" })
      expect((await newer.call("session.list")).type).toBe("result")
    } finally {
      finishOld.resolve()
      finishNew.resolve()
    }
  })

  test("denseSearchReturnsBelowNoiseFrameLimit", async () => {
    const { id, store } = await boot()
    const session = store.createSession({ agent: "fake" })
    for (let index = 0; index < 50; index += 1) {
      store.insertMessage({ id: crypto.randomUUID(), session_id: session.id, kind: "text", role: "assistant",
        text: "a".repeat(65536), created_at: index })
    }
    const paired = await pairOverRelay(id)
    const live = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await live.ready
    await live.call("hello", { deviceId: paired.deviceId, protocol: 1 })
    const response = await live.call("message.search", { sessionId: session.id, query: "a" })
    expect(response.type).toBe("result")
    const result = response.result as { hits: Array<{ count: number; ranges: number[][] }>; truncated: boolean }
    expect(result.hits.reduce((sum, hit) => sum + hit.count, 0)).toBe(3276800)
    expect(result.hits.reduce((sum, hit) => sum + hit.ranges.length, 0)).toBeLessThanOrEqual(16384)
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1048576)
    expect((await live.call("session.list")).type).toBe("result")
  })

  test("a reconnect after the relay drops resumes from lastEventId", async () => {
    const { id } = await boot()
    const paired = await pairOverRelay(id)
    const first = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await first.ready
    await first.call("hello", {})
    started!.broadcast(eventFrame("test.tick", { n: 1 }))
    const one = await first.nextEvent((frame) => frame.name === "test.tick")
    const lastEventId = one.eventId as number

    const connects = relay!.daemonConnects
    relay!.dropDaemon(id.slotId)
    expect((await first.closed).code).toBe(RelayClose.daemonGone)
    // Missed while nobody was connected.
    started!.broadcast(eventFrame("test.tick", { n: 2 }))
    await until(() => relay!.daemonConnects > connects && started!.relayLinks()[0]!.state === "connected", "the relay reconnect")

    const second = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await second.ready
    const hello = await second.call("hello", { lastEventId })
    expect((hello.result as { resync: boolean }).resync).toBe(false)
    const two = await second.nextEvent((frame) => frame.name === "test.tick")
    expect(two.payload).toEqual({ n: 2 })
  })

  test("a free-tier connection is closed at once: relay is Pro only", async () => {
    const { id } = await boot()
    const paired = await pairOverRelay(id)
    const free = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey, tier: "free" })
    const closed = await free.closed
    expect(closed.code).toBe(RelayClose.protocol)
    expect(closed.reason).toBe("relay_pro_only")
  })

  test("hello tells an already paired phone where the computer waits on the relay", async () => {
    const { id } = await boot()
    const paired = await pairOverRelay(id)
    const device = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await device.ready
    const hello = await device.call("hello", {})
    const info = (hello.result as { relay: { pass: string } }).relay
    expect(info as unknown).toEqual({
      slot: id.slotId,
      deviceId: paired.deviceId,
      base: relay!.url,
      bases: [relay!.url],
      pass: expect.any(String),
      linkHealth: expect.objectContaining({ base: relay!.url, tunnelActive: expect.any(Boolean) }),
    })
    // A device pass for this phone, good for about 7 days.
    const now = Math.floor(Date.now() / 1000)
    expect(await verifyPass(info.pass, id.slotId, paired.deviceId, now)).toBe(true)
    expect(await verifyPass(info.pass, id.slotId, "", now)).toBe(false)
    const claims = JSON.parse(Buffer.from(info.pass.split(".")[2]!, "base64url").toString()) as { exp: number }
    expect(Math.abs(claims.exp - now - 7 * 86_400)).toBeLessThan(5)
    // The pairing link holds a pairing pass (device "") that expires with its token.
    const link = started!.pairLink()
    const pairingPass = new URL(link.url).searchParams.get("pass")!
    expect(await verifyPass(pairingPass, id.slotId, "", now)).toBe(true)
    expect(link.redacted).not.toContain("pass=")
  })

  test("a changed relay list adds and removes links without touching the unchanged one or its phones", async () => {
    const { id } = await boot()
    const second = startFakeRelay()
    try {
      const paired = await pairOverRelay(id)
      const device = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
      await device.ready
      const firstLink = started!.relayLinks()[0]!
      expect(started!.setRelayBases([relay!.url, second.url])).toEqual({ added: [second.url], removed: [] })
      await until(() => started!.relayLinks()[1]?.state === "connected", "the second link")
      expect(started!.relayLinks()[0]).toBe(firstLink)
      expect(relay!.daemonConnects).toBe(1)
      const hello = await device.call("hello", {})
      expect((hello.result as { relay: { bases: string[] } }).relay.bases).toEqual([relay!.url, second.url])
      // The same slot answers on the new relay.
      const other = phone({ relayUrl: second.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
      await other.ready
      expect((await other.call("session.list", {})).type).toBe("result")
      // Dropping the first relay closes only its link; the second keeps its phone.
      expect(started!.setRelayBases([second.url])).toEqual({ added: [], removed: [relay!.url] })
      expect(firstLink.state).toBe("stopped")
      await device.closed
      expect((await other.call("session.list", {})).type).toBe("result")
      expect(started!.relayLinks().map((link) => link.base)).toEqual([second.url])
    } finally {
      second.stop()
    }
  })

  test("discovered bases never ride in the pair link or hello as a self-hosted relay", async () => {
    relay = startFakeRelay()
    const store = new Store(":memory:")
    store.seedIfEmpty()
    const id = identity()
    started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      relay: { bases: [relay.url], discovered: true, identity: id, minBackoffMs: 10, maxBackoffMs: 50 },
      adapter: createFakeAdapter(),
    })
    await until(() => started!.relayLinks()[0]!.state === "connected", "the relay link")
    expect(started.pairLink().url).toContain(`relay=${id.slotId}`)
    expect(started.pairLink().url).not.toContain("relayUrl")
    const paired = await pairOverRelay(id)
    const device = phone({ relayUrl: relay.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await device.ready
    const hello = await device.call("hello", {})
    expect((hello.result as { relay: unknown }).relay).toEqual({
      slot: id.slotId,
      deviceId: paired.deviceId,
      bases: [relay.url],
      pass: expect.any(String),
      linkHealth: expect.objectContaining({ base: relay.url, tunnelActive: expect.any(Boolean) }),
    })
  })
})

describe("relay security", () => {
  test("a pairing connection can only redeem: no sessions, no pair-info, no token echo", async () => {
    const { id } = await boot()
    const token = started!.pairLink().token
    const pairing = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: "", pairingToken: token })
    await pairing.ready
    for (const method of ["hello", "session.list", "pair-info", "pair.info", "device.list"]) {
      const answer = await pairing.call(method)
      expect(answer.type).toBe("error")
      expect((answer.error as { code: string }).code).toBe("pair_only")
      expect(JSON.stringify(answer)).not.toContain(token)
    }
    const wrong = await pairing.call("pair.redeem", { token: "0".repeat(32), name: "x" })
    expect((wrong.error as { code: string }).code).toBe("pair_invalid")
  })

  test("pair.redeem still pairs without accountMemberId when the account key cannot be read", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rudder-connect-rudderd-member-"))
    try {
      writeFileSync(join(dataDir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct", joinedAt: 1 }))
      writeFileSync(join(dataDir, ACCOUNT_KEY_FILE), "not json")
      const { id, store } = await boot({ account: { api: "https://api.example", dataDir } })
      const token = started!.pairLink().token
      const pairing = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: "", pairingToken: token })
      await pairing.ready
      const answer = await pairing.call("pair.redeem", { token, name: "x" })
      expect(answer.type).toBe("result")
      expect((answer.result as Record<string, unknown>).accountMemberId).toBeUndefined()
      expect(store.listDevices().length).toBe(1)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // Audit 2026-11-10 #17: a pairing connection joined the event hub like a paired phone and outlived its token.
  test("a pairing connection hears no events and is cut once its token is replaced", async () => {
    const { id } = await boot()
    const token = started!.pairLink().token
    const pairing = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: "", pairingToken: token })
    await pairing.ready
    started!.broadcast(eventFrame("session.upsert", { id: "s1", title: "private title" }))
    started!.broadcast(eventFrame("permission.asked", { sessionId: "s1", id: "p1" }))
    // A round trip after the broadcasts: anything they sent has arrived by now.
    await pairing.call("hello")
    expect(pairing.events).toEqual([])
    started!.rotatePairing()
    expect((await pairing.closed).code).toBe(4001)
  })

  test("two introduction links pair over the existing relay handshake independently of the QR", async () => {
    const { store, id } = await boot()
    const first = mintIntroductionToken(store, Date.now() + 60_000)
    const second = mintIntroductionToken(store, Date.now() + 60_000)
    const pairWith = (pairingToken: string) => phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: "", pairingToken })
    const a = pairWith(first.token)
    const b = pairWith(second.token)
    await Promise.all([a.ready, b.ready])
    const qr = started!.rotatePairing()
    expect((await b.call("pair.redeem", { token: second.token, name: "second" })).type).toBe("result")
    expect((await a.call("pair.redeem", { token: first.token, name: "first" })).type).toBe("result")
    expect(store.listDevices().map((device) => device.name).sort()).toEqual(["first", "second"])
    expect(started!.pairLink().token).toBe(qr.token)
  })

  test("redeeming the token cuts other relay connections keyed with it", async () => {
    const { id } = await boot()
    const token = started!.pairLink().token
    const waiting = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: "", pairingToken: token })
    await waiting.ready
    await pairOverRelay(id)
    expect((await waiting.closed).code).toBe(4001)
  })

  test("a watch's relay handshake fails while the phone's connects", async () => {
    const { store, id } = await boot()
    const paired = await pairOverRelay(id)
    const watch = inviteWatch(store, store.deviceById(paired.deviceId)!, "Watch")
    const refused = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: watch.deviceId, sessionKey: watch.sessionKey })
    expect((await refused.closed).code).toBe(RelayClose.handshake)
    const device = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await device.ready
  })

  test("a paired device's relay connection cannot fetch pair-info or redeem", async () => {
    const { id } = await boot()
    const paired = await pairOverRelay(id)
    const token = started!.pairLink().token
    const device = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await device.ready
    for (const method of ["pair-info", "/v1/pair-info", "pair.redeem"]) {
      const answer = await device.call(method, { token, name: "evil" })
      expect(answer.type).toBe("error")
      expect(JSON.stringify(answer)).not.toContain(token)
    }
    // The token still works for the next real phone: the relay connection did not consume it.
    expect(started!.pairLink().token).toBe(token)
  })

  test("a stale pairing token fails the handshake with 4003", async () => {
    const { id } = await boot()
    const stale = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: "", pairingToken: "ab".repeat(16) })
    expect((await stale.closed).code).toBe(RelayClose.handshake)
  })

  test("an unknown device fails the handshake with 4003, the same as a wrong key", async () => {
    const { id } = await boot()
    const stranger = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: crypto.randomUUID(), sessionKey: "cd".repeat(32) })
    expect((await stranger.closed).code).toBe(RelayClose.handshake)
  })

  test("the right device id with the wrong session key fails the handshake", async () => {
    const { id } = await boot()
    const paired = await pairOverRelay(id)
    const forged = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: "ef".repeat(32) })
    expect((await forged.closed).code).toBe(RelayClose.handshake)
  })

  test("revoking a device closes its relay connection with 4001 at once", async () => {
    const { id, store } = await boot()
    const a = await pairOverRelay(id, "A")
    const b = await pairOverRelay(id, "B")
    store.db.query("UPDATE devices SET created_at = ? WHERE id = ?").run(Date.now() - 25 * 3_600_000, b.deviceId)
    const phoneA = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: a.deviceId, sessionKey: a.sessionKey })
    const phoneB = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: b.deviceId, sessionKey: b.sessionKey })
    await Promise.all([phoneA.ready, phoneB.ready])
    await phoneA.call("hello", {})
    expect((await phoneB.call("device.revoke", { id: a.deviceId })).type).toBe("result")
    expect((await phoneA.closed).code).toBe(RelayClose.revoked)
    // And it cannot come back; a new connection cannot tell revoked from a wrong key.
    const again = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: a.deviceId, sessionKey: a.sessionKey })
    expect((await again.closed).code).toBe(RelayClose.handshake)
  })

  // Review 2026-11-11 (P3): a device revoked between the handshake and its first message was logged as an unknown
  // device disconnecting.
  test("a device revoked during the handshake is logged as revoked, not as a disconnect", async () => {
    const { id, store } = await boot()
    const paired = await pairOverRelay(id)
    const device = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await device.ready
    store.deleteDevice(paired.deviceId)
    const logged: string[] = []
    const log = jest.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logged.push(parts.join(" "))
    })
    try {
      void device.call("hello", {}).catch(() => {})
      expect((await device.closed).code).toBe(RelayClose.revoked)
    } finally {
      log.mockRestore()
    }
    expect(logged.some((line) => line.includes("revoked device"))).toBe(true)
    expect(logged.filter((line) => line.includes("disconnected"))).toEqual([])
  })

  test("a tampered transport message drops the connection", async () => {
    const { id } = await boot()
    const paired = await pairOverRelay(id)
    const device = phone({ relayUrl: relay!.url, slotId: id.slotId, deviceId: paired.deviceId, sessionKey: paired.sessionKey })
    await device.ready
    device.sendRaw(Buffer.alloc(40, 7))
    expect((await device.closed).code).toBe(RelayClose.protocol)
  })

  test("a relay that cannot verify the signature never gets a daemon link", async () => {
    const { id } = await boot()
    // Same slot, another key: the fake relay checks the slot against the key like the Worker does.
    const impostor = identity()
    const headers = impostor.sign(new URL(relay!.url).host)
    const response = await fetch(`${relay!.url.replace("ws:", "http:")}/v1/daemon?slot=${id.slotId}`, {
      headers: { ...headers, upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" },
    })
    expect(response.status).toBe(401)
  })
})

describe("relay link diagnostics", () => {
  test("a link reports its last close and pong round trip", async () => {
    relay = startFakeRelay()
    const id = identity()
    const link = new RelayLink({
      base: relay.url,
      identity: id,
      host: { deviceKey: () => null, pairingToken: () => null, ready() {}, text() {}, closed() {} },
      pingIntervalMs: 20,
      minBackoffMs: 10,
      maxBackoffMs: 50,
    })
    try {
      link.start()
      await until(() => link.report().state === "connected", "the link")
      expect(link.report().lastClose).toBeNull()
      await until(() => link.report().rttMs !== null, "a pong")
      expect(link.report().rttMs).toBeGreaterThanOrEqual(0)
      relay.dropDaemon(id.slotId, 4013, "send buffer full")
      await until(() => link.report().lastClose !== null, "the close")
      expect(link.report().lastClose).toEqual({ code: 4013, reason: "send buffer full", at: expect.any(Number) })
      expect(link.report().rttMs).toBeNull()
    } finally {
      link.stop()
    }
  })
})

describe("relay backpressure", () => {
  test("a data frame the link refuses closes that phone with 4013 instead of skipping a Noise message", () => {
    const TOKEN = "00112233445566778899aabbccddeeff"
    const frames: Buffer[] = []
    let accept = true
    let closed = 0
    const conn = new RelayConn(
      7,
      { deviceId: "", tier: "pro", limits: { bytes: null, seconds: null } },
      "slot",
      (frame) => {
        if (!accept && frame[0] === MuxType.data) return false
        frames.push(frame)
        return true
      },
      { deviceKey: () => null, pairingToken: () => TOKEN, ready() {}, text() {}, closed: () => closed++ },
    )
    const phone = new NoiseHandshake("initiator", { psk: pairingPsk(TOKEN), prologue: relayPrologue("slot", "") })
    conn.receive(phone.writeMessage())
    phone.readMessage(decodeMux(frames.at(-1)!).payload)
    const keys = phone.split()
    for (const message of new SecureChannel(keys.send, keys.receive).seal("{}")) conn.receive(message)
    expect(conn.isReady).toBe(true)
    expect(conn.send("hello")).toBeGreaterThan(0)
    accept = false
    expect(conn.send("next")).toBe(0)
    expect(conn.isClosed).toBe(true)
    expect(closed).toBe(1)
    const last = decodeMux(frames.at(-1)!)
    expect(last.type).toBe("close")
    expect(parseClose(last.payload).code).toBe(RelayClose.backpressure)
  })

  test("a remote close records its code and reason for the disconnect log, including the node", () => {
    const TOKEN = "00112233445566778899aabbccddeeff"
    const frames: Buffer[] = []
    const closed: Array<{ code?: number; reason?: string; base?: string }> = []
    const conn = new RelayConn(
      7,
      { deviceId: "", tier: "pro", limits: { bytes: null, seconds: null } },
      "slot",
      (frame) => {
        frames.push(frame)
        return true
      },
      {
        deviceKey: () => null,
        pairingToken: () => TOKEN,
        ready() {},
        text() {},
        closed: (c) => closed.push({ code: c.closeCode, reason: c.closeReason, base: c.data.relayBase }),
      },
    )
    conn.data.relayBase = "wss://relay-hk.rudderagents.com"
    const phone = new NoiseHandshake("initiator", { psk: pairingPsk(TOKEN), prologue: relayPrologue("slot", "") })
    conn.receive(phone.writeMessage())
    phone.readMessage(decodeMux(frames.at(-1)!).payload)
    const keys = phone.split()
    for (const message of new SecureChannel(keys.send, keys.receive).seal("{}")) conn.receive(message)
    expect(conn.isReady).toBe(true)
    conn.remoteClosed(4402, "free limit")
    expect(conn.isClosed).toBe(true)
    expect(closed).toEqual([{ code: 4402, reason: "free limit", base: "wss://relay-hk.rudderagents.com" }])
  })

  test("backpressure on one heavy phone closes only that phone and preserves other phones and window receipts", async () => {
    const SESSION_KEY_A = "aa".repeat(32)
    const SESSION_KEY_B = "bb".repeat(32)
    const SESSION_KEY_C = "cc".repeat(32)
    const keysByDevice = new Map<string, string>([
      ["dev-a", SESSION_KEY_A],
      ["dev-b", SESSION_KEY_B],
      ["dev-c", SESSION_KEY_C],
    ])

    class BackpressureSocket extends EventTarget {
      readyState: number = WebSocket.CONNECTING
      binaryType = "arraybuffer"
      bufferedAmount = 0
      accumulateBytes = false
      sent: Array<Buffer | string> = []
      ping() {}
      send(frame: unknown) {
        if (typeof frame === "string") {
          this.sent.push(frame)
          return
        }
        const buf = Buffer.from(frame as Uint8Array)
        this.sent.push(buf)
        if (this.accumulateBytes) this.bufferedAmount += buf.byteLength
      }
      close() {
        this.readyState = WebSocket.CLOSED
      }
      terminate() {
        this.readyState = WebSocket.CLOSED
      }
    }

    const sockets: BackpressureSocket[] = []
    const readyConns = new Map<number, RelayConn>()
    const inboundTexts = new Map<number, string[]>()
    const closedCodes = new Map<number, number | undefined>()
    const id = identity()
    const link = new RelayLink({
      base: "wss://relay.test",
      identity: id,
      host: {
        deviceKey: (deviceId) => keysByDevice.get(deviceId) ?? null,
        pairingToken: () => null,
        ready: (conn) => readyConns.set(conn.connId, conn),
        text: (conn, raw) => {
          const list = inboundTexts.get(conn.connId) ?? []
          list.push(raw)
          inboundTexts.set(conn.connId, list)
        },
        closed: (conn) => closedCodes.set(conn.connId, conn.closeCode),
        watchHttp: async (frame) => ({ type: "watch.http.result", reqId: frame.reqId, ct: "OK" }),
        watchPair: async (frame) => ({ type: "watch.pair.result", reqId: frame.reqId, ct: "PAIR_OK" }),
      },
      openSocket: () => {
        const socket = new BackpressureSocket()
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })

    const toArrayBuffer = (buf: Buffer) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
    const deliverMux = (socket: BackpressureSocket, frame: Buffer) => {
      socket.dispatchEvent(new MessageEvent("message", { data: toArrayBuffer(frame) }))
    }
    const openAndConfirmPhone = (socket: BackpressureSocket, connId: number, deviceId: string, key: string) => {
      deliverMux(socket, encodeMux("open", connId, Buffer.from(JSON.stringify({ deviceId, tier: "pro" }))))
      const hs = new NoiseHandshake("initiator", { psk: relayPsk(key), prologue: relayPrologue(id.slotId, deviceId) })
      deliverMux(socket, encodeMux("data", connId, hs.writeMessage()))
      const reply = socket.sent.findLast((item) => Buffer.isBuffer(item) && decodeMux(item).type === "data" && decodeMux(item).connId === connId) as Buffer
      hs.readMessage(decodeMux(reply).payload)
      const split = hs.split()
      const channel = new SecureChannel(split.send, split.receive)
      for (const chunk of channel.seal('{"type":"hello"}')) deliverMux(socket, encodeMux("data", connId, chunk))
      return { conn: readyConns.get(connId)!, channel }
    }

    try {
      link.start()
      const socket = sockets[0]!
      socket.readyState = WebSocket.OPEN
      socket.dispatchEvent(new Event("open"))

      const phoneA = openAndConfirmPhone(socket, 1, "dev-a", SESSION_KEY_A)
      const phoneB = openAndConfirmPhone(socket, 2, "dev-b", SESSION_KEY_B)
      expect(phoneA.conn.isReady).toBe(true)
      expect(phoneB.conn.isReady).toBe(true)

      // Phone A bursts > 2 MiB on a stalled socket so bufferedAmount climbs past the cap.
      socket.accumulateBytes = true
      const heavyChunk = "A".repeat(60_000)
      for (let i = 0; i < 40 && !phoneA.conn.isClosed; i += 1) {
        phoneA.conn.send(heavyChunk)
      }
      expect(phoneA.conn.isClosed).toBe(true)
      expect(closedCodes.get(1)).toBe(RelayClose.backpressure)
      const closeFramesA = socket.sent
        .filter((item): item is Buffer => Buffer.isBuffer(item))
        .map((buf) => decodeMux(buf))
        .filter((frame) => frame.type === "close" && frame.connId === 1)
      expect(closeFramesA.length).toBeGreaterThanOrEqual(1)
      expect(parseClose(closeFramesA[0]!.payload).code).toBe(RelayClose.backpressure)

      // Even while bufferedAmount remains > 2 MiB from Phone A's backlog, Phone B sends & receives 1 KB normally.
      socket.bufferedAmount = 2_200_000
      const sentBeforeB = socket.sent.length
      const lightPayload = "B".repeat(1024)
      expect(phoneB.conn.send(lightPayload)).toBeGreaterThan(0)
      expect(phoneB.conn.isClosed).toBe(false)
      expect(closedCodes.has(2)).toBe(false)
      const phoneBFrames = socket.sent
        .slice(sentBeforeB)
        .filter((item): item is Buffer => Buffer.isBuffer(item))
        .map((buf) => decodeMux(buf))
        .filter((frame) => frame.type === "data" && frame.connId === 2)
      expect(phoneBFrames.length).toBe(1)
      expect(phoneB.channel.open(phoneBFrames[0]!.payload)?.toString("utf8")).toBe(lightPayload)

      // Inbound traffic on Phone B still works.
      for (const chunk of phoneB.channel.seal('{"type":"ping"}')) deliverMux(socket, encodeMux("data", 2, chunk))
      expect(inboundTexts.get(2)).toContain('{"type":"ping"}')

      // Window receipt and watch.http.result bypass data-frame backpressure via sendControl.
      const nonce = "0123abcd-0123-4567-89ab-0123456789ab"
      socket.dispatchEvent(new MessageEvent("message", { data: `rudder-window-checkpoint:${nonce}` }))
      expect(socket.sent).toContain(`rudder-window-received:${nonce}`)

      socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "watch.http", reqId: "req-bp", device: "w1", n: 1, ct: "AAAA", tier: "pro" }) }))
      socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "watch.pair", reqId: "pair-bp", ct: "AAAA", tier: "pro" }) }))
      await Bun.sleep(10)
      expect(socket.sent).toContain(JSON.stringify({ type: "watch.http.result", reqId: "req-bp", ct: "OK" }))
      expect(socket.sent).toContain(JSON.stringify({ type: "watch.pair.result", reqId: "pair-bp", ct: "PAIR_OK" }))

      // Scenario 2: Phone C sends 1.2 MiB while draining, then buffer stalls > 2 MiB and innocent Phone B sends 1 KB.
      // RelayLink must shed hog Phone C (4013) instead of killing innocent Phone B.
      socket.accumulateBytes = false
      socket.bufferedAmount = 0
      const phoneC = openAndConfirmPhone(socket, 3, "dev-c", SESSION_KEY_C)
      for (let i = 0; i < 22; i += 1) {
        expect(phoneC.conn.send(heavyChunk)).toBeGreaterThan(0)
      }
      expect(phoneC.conn.isClosed).toBe(false)
      socket.bufferedAmount = 2_100_000
      expect(phoneB.conn.send(lightPayload)).toBeGreaterThan(0)
      expect(phoneB.conn.isClosed).toBe(false)
      expect(phoneC.conn.isClosed).toBe(true)
      expect(closedCodes.get(3)).toBe(RelayClose.backpressure)

      // Closed connections must be purged from per-conn burst tracking (no map leak).
      const connBursts = (link as unknown as { connBursts: Map<number, unknown> }).connBursts
      expect(connBursts.has(1)).toBe(false)
      expect(connBursts.has(3)).toBe(false)
      expect(connBursts.has(2)).toBe(true)
    } finally {
      link.stop()
      expect((link as unknown as { connBursts: Map<number, unknown> }).connBursts.size).toBe(0)
    }
  })

  test("sendRaw catches synchronous socket.send throws without crashing EventHub fanout", () => {
    const SESSION_KEY = "dd".repeat(32)
    class ThrowingSocket extends EventTarget {
      readyState: number = WebSocket.CONNECTING
      binaryType = "arraybuffer"
      bufferedAmount = 0
      shouldThrow = false
      sent: Array<Buffer | string> = []
      terminated = 0
      ping() {}
      send(frame: unknown) {
        if (this.shouldThrow) throw new Error("EPIPE")
        this.sent.push(typeof frame === "string" ? frame : Buffer.from(frame as Uint8Array))
      }
      close() {
        this.readyState = WebSocket.CLOSED
      }
      terminate() {
        this.terminated += 1
        this.readyState = WebSocket.CLOSED
      }
    }

    const sockets: ThrowingSocket[] = []
    let closedCallbacks = 0
    const id = identity()
    const hub = new EventHub<RelayConn | { data: { key: string }; send(raw: string): number; close(code?: number, reason?: string): void }>(null)
    const link = new RelayLink({
      base: "wss://relay.test",
      identity: id,
      minBackoffMs: 5_000,
      maxBackoffMs: 10_000,
      host: {
        deviceKey: (deviceId) => (deviceId === "dev-throw" ? SESSION_KEY : null),
        pairingToken: () => null,
        ready: (conn) => {
          hub.attach(conn)
          hub.resume(conn, {}).flush()
        },
        text() {},
        closed: (conn) => {
          closedCallbacks += 1
          hub.detach(conn)
        },
      },
      openSocket: () => {
        const socket = new ThrowingSocket()
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })

    const healthySent: string[] = []
    const healthySocket = {
      data: { key: "direct" },
      send: (raw: string) => {
        healthySent.push(raw)
        return raw.length
      },
      close() {},
    }

    try {
      link.start()
      const socket = sockets[0]!
      socket.readyState = WebSocket.OPEN
      socket.dispatchEvent(new Event("open"))

      // Handshake a real RelayConn so it is live in EventHub.
      const toArrayBuffer = (buf: Buffer) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
      socket.dispatchEvent(new MessageEvent("message", { data: toArrayBuffer(encodeMux("open", 1, Buffer.from(JSON.stringify({ deviceId: "dev-throw", tier: "pro" })))) }))
      const hs = new NoiseHandshake("initiator", { psk: relayPsk(SESSION_KEY), prologue: relayPrologue(id.slotId, "dev-throw") })
      socket.dispatchEvent(new MessageEvent("message", { data: toArrayBuffer(encodeMux("data", 1, hs.writeMessage())) }))
      const reply = socket.sent.findLast((item) => Buffer.isBuffer(item) && decodeMux(item).type === "data") as Buffer
      hs.readMessage(decodeMux(reply).payload)
      const split = hs.split()
      const channel = new SecureChannel(split.send, split.receive)
      for (const chunk of channel.seal('{"type":"hello"}')) {
        socket.dispatchEvent(new MessageEvent("message", { data: toArrayBuffer(encodeMux("data", 1, chunk)) }))
      }

      hub.attach(healthySocket)
      hub.resume(healthySocket, {}).flush()

      // Synchronous socket.send throw during EventHub fanout must not throw, must deliver to healthySocket, and must recover link.
      socket.shouldThrow = true
      expect(() => hub.publish(eventFrame("test.fanout", { ok: true }))).not.toThrow()
      expect(healthySent.some((raw) => raw.includes("test.fanout"))).toBe(true)
      expect(socket.terminated).toBe(1)
      expect(link.state).toBe("waiting")
      expect(link.connections).toHaveLength(0)
      expect(closedCallbacks).toBe(1)

      // Direct sendRaw on a throwing socket must also return false without throwing.
      const sockets2: ThrowingSocket[] = []
      const link2 = new RelayLink({
        base: "wss://relay2.test",
        identity: id,
        minBackoffMs: 5_000,
        maxBackoffMs: 10_000,
        host: { deviceKey: () => null, pairingToken: () => null, ready() {}, text() {}, closed() {} },
        openSocket: () => {
          const s = new ThrowingSocket()
          sockets2.push(s)
          return s as unknown as WebSocket
        },
      })
      try {
        link2.start()
        sockets2[0]!.readyState = WebSocket.OPEN
        sockets2[0]!.dispatchEvent(new Event("open"))
        sockets2[0]!.shouldThrow = true
        const sendRaw = (link2 as unknown as { sendRaw(frame: Buffer): boolean }).sendRaw.bind(link2)
        let ok = true
        expect(() => {
          ok = sendRaw(encodeMux("data", 9, Buffer.from("x")))
        }).not.toThrow()
        expect(ok).toBe(false)
        expect(link2.state).toBe("waiting")
      } finally {
        link2.stop()
      }
    } finally {
      hub.close()
      link.stop()
    }
  })

  test("maxBufferedBytes stays at or below 2 MiB to beat Cloudflare 12s window timeout", () => {
    const link = new RelayLink({
      base: "wss://relay.test",
      identity: identity(),
      host: { deviceKey: () => null, pairingToken: () => null, ready() {}, text() {}, closed() {} },
    }) as unknown as { maxBufferedBytes: number; perConnBufferedShare: number }
    expect(link.maxBufferedBytes).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(link.maxBufferedBytes).toBe(2 * 1024 * 1024)
    expect(link.perConnBufferedShare).toBeLessThanOrEqual(1 * 1024 * 1024)
    expect(link.perConnBufferedShare).toBe(1 * 1024 * 1024)
  })

  test("repeated heavy phone reconnects stay strictly bounded under maxBufferedBytes + 256 KiB while light phone still sends", () => {
    const SESSION_KEY_HOG = "ee".repeat(32)
    const SESSION_KEY_LIGHT = "ff".repeat(32)
    const keysByDevice = new Map<string, string>([
      ["dev-hog", SESSION_KEY_HOG],
      ["dev-light", SESSION_KEY_LIGHT],
    ])

    class StalledSocket extends EventTarget {
      readyState: number = WebSocket.CONNECTING
      binaryType = "arraybuffer"
      bufferedAmount = 0
      accumulateBytes = false
      sent: Array<Buffer | string> = []
      ping() {}
      send(frame: unknown) {
        if (typeof frame === "string") {
          this.sent.push(frame)
          return
        }
        const buf = Buffer.from(frame as Uint8Array)
        this.sent.push(buf)
        if (this.accumulateBytes) this.bufferedAmount += buf.byteLength
      }
      close() {
        this.readyState = WebSocket.CLOSED
      }
      terminate() {
        this.readyState = WebSocket.CLOSED
      }
    }

    const sockets: StalledSocket[] = []
    const readyConns = new Map<number, RelayConn>()
    const closedCodes = new Map<number, number | undefined>()
    const id = identity()
    const link = new RelayLink({
      base: "wss://relay.test",
      identity: id,
      host: {
        deviceKey: (deviceId) => keysByDevice.get(deviceId) ?? null,
        pairingToken: () => null,
        ready: (conn) => readyConns.set(conn.connId, conn),
        text() {},
        closed: (conn) => closedCodes.set(conn.connId, conn.closeCode),
      },
      openSocket: () => {
        const socket = new StalledSocket()
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })

    const toArrayBuffer = (buf: Buffer) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
    const deliverMux = (socket: StalledSocket, frame: Buffer) => {
      socket.dispatchEvent(new MessageEvent("message", { data: toArrayBuffer(frame) }))
    }
    const openAndConfirm = (socket: StalledSocket, connId: number, deviceId: string, key: string) => {
      deliverMux(socket, encodeMux("open", connId, Buffer.from(JSON.stringify({ deviceId, tier: "pro" }))))
      const hs = new NoiseHandshake("initiator", { psk: relayPsk(key), prologue: relayPrologue(id.slotId, deviceId) })
      deliverMux(socket, encodeMux("data", connId, hs.writeMessage()))
      const reply = socket.sent.findLast((item) => Buffer.isBuffer(item) && decodeMux(item).type === "data" && decodeMux(item).connId === connId) as Buffer
      hs.readMessage(decodeMux(reply).payload)
      const split = hs.split()
      const channel = new SecureChannel(split.send, split.receive)
      for (const chunk of channel.seal('{"type":"hello"}')) deliverMux(socket, encodeMux("data", connId, chunk))
      return { conn: readyConns.get(connId)!, channel }
    }

    try {
      link.start()
      const socket = sockets[0]!
      socket.readyState = WebSocket.OPEN
      socket.dispatchEvent(new Event("open"))

      const light = openAndConfirm(socket, 100, "dev-light", SESSION_KEY_LIGHT)
      expect(light.conn.isReady).toBe(true)

      socket.accumulateBytes = true
      const heavyChunk = "H".repeat(60_000)
      const hardCeiling = 2 * 1024 * 1024 + 256 * 1024

      // Simulate 4+ sequential heavy phone reconnects on a stalled uplink (connIds 1..6).
      for (let connId = 1; connId <= 6; connId += 1) {
        const hog = openAndConfirm(socket, connId, "dev-hog", SESSION_KEY_HOG)
        expect(hog.conn.isReady).toBe(true)
        for (let i = 0; i < 30 && !hog.conn.isClosed; i += 1) {
          hog.conn.send(heavyChunk)
        }
        expect(hog.conn.isClosed).toBe(true)
        expect(closedCodes.get(connId)).toBe(RelayClose.backpressure)
        expect(socket.bufferedAmount).toBeLessThanOrEqual(hardCeiling)
      }

      // Raw bufferedAmount must stay strictly bounded <= 2 MiB + 256 KiB (well below 4 MiB).
      expect(socket.bufferedAmount).toBeLessThanOrEqual(hardCeiling)
      expect(socket.bufferedAmount).toBeLessThan(4 * 1024 * 1024)

      // Light phone's 1 KiB message still passes through the bounded post-shed grace allowance.
      const sentBefore = socket.sent.length
      expect(light.conn.send("L".repeat(1024))).toBeGreaterThan(0)
      expect(light.conn.isClosed).toBe(false)
      expect(socket.bufferedAmount).toBeLessThanOrEqual(hardCeiling)
      const lightFrames = socket.sent
        .slice(sentBefore)
        .filter((item): item is Buffer => Buffer.isBuffer(item))
        .map((buf) => decodeMux(buf))
        .filter((frame) => frame.type === "data" && frame.connId === 100)
      expect(lightFrames.length).toBe(1)
    } finally {
      link.stop()
    }
  })

  test("sendControl catches synchronous socket.send throws on window checkpoint receipt", () => {
    class ThrowingReceiptSocket extends EventTarget {
      readyState: number = WebSocket.CONNECTING
      binaryType = "arraybuffer"
      bufferedAmount = 0
      terminated = 0
      ping() {}
      send() {
        throw new Error("EPIPE")
      }
      close() {
        this.readyState = WebSocket.CLOSED
      }
      terminate() {
        this.terminated += 1
        this.readyState = WebSocket.CLOSED
      }
    }

    const sockets: ThrowingReceiptSocket[] = []
    const link = new RelayLink({
      base: "wss://relay.test",
      identity: identity(),
      minBackoffMs: 5_000,
      maxBackoffMs: 10_000,
      host: { deviceKey: () => null, pairingToken: () => null, ready() {}, text() {}, closed() {} },
      openSocket: () => {
        const socket = new ThrowingReceiptSocket()
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })

    try {
      link.start()
      const socket = sockets[0]!
      socket.readyState = WebSocket.OPEN
      socket.dispatchEvent(new Event("open"))
      const nonce = "0123abcd-0123-4567-89ab-0123456789ab"
      expect(() => {
        socket.dispatchEvent(new MessageEvent("message", { data: `rudder-window-checkpoint:${nonce}` }))
      }).not.toThrow()
      expect(socket.terminated).toBe(1)
      expect(link.state).toBe("waiting")
      expect(link.report().lastClose?.reason).toBe("send failed")
    } finally {
      link.stop()
    }
  })
})

describe("relay handshake replay (audit P3)", () => {
  test("a replayed first message gets an answer but never attaches, and is cut after CONFIRM_MS", () => {
    jest.useFakeTimers()
    try {
      const SESSION_KEY = "ab".repeat(32)
      const open = (frames: Buffer[], events: string[]) =>
        new RelayConn(
          9,
          { deviceId: "dev-1", tier: "pro", limits: { bytes: null, seconds: null } },
          "slot",
          (frame) => {
            frames.push(frame)
            return true
          },
          {
            deviceKey: () => SESSION_KEY,
            pairingToken: () => null,
            ready: () => events.push("ready"),
            text: (_, raw) => events.push(raw),
            closed: () => events.push("closed"),
          },
        )
      const phone = new NoiseHandshake("initiator", { psk: relayPsk(SESSION_KEY), prologue: relayPrologue("slot", "dev-1") })
      const msg1 = phone.writeMessage()

      // The real phone: answered, then attached by its first transport message.
      const realFrames: Buffer[] = []
      const realEvents: string[] = []
      const real = open(realFrames, realEvents)
      real.receive(msg1)
      expect(realEvents).toEqual([])
      phone.readMessage(decodeMux(realFrames.at(-1)!).payload)
      const keys = phone.split()
      for (const message of new SecureChannel(keys.send, keys.receive).seal('{"type":"invoke"}')) real.receive(message)
      expect(realEvents).toEqual(["ready", '{"type":"invoke"}'])

      // Someone who recorded msg1 replays it: the daemon answers, but nothing attaches and the connection is cut.
      const replayFrames: Buffer[] = []
      const replayEvents: string[] = []
      const replay = open(replayFrames, replayEvents)
      replay.receive(msg1)
      expect(decodeMux(replayFrames.at(-1)!).type).toBe("data")
      expect(replay.isReady).toBe(false)
      expect(replay.send("event")).toBe(0)
      jest.advanceTimersByTime(CONFIRM_MS + 1)
      expect(replay.isClosed).toBe(true)
      expect(parseClose(decodeMux(replayFrames.at(-1)!).payload).code).toBe(RelayClose.handshake)
      expect(replayEvents).toEqual([])
      real.close()
    } finally {
      jest.useRealTimers()
    }
  })

  test("an open that never sends a first message is closed after CONFIRM_MS", () => {
    jest.useFakeTimers()
    try {
      const frames: Buffer[] = []
      const conn = new RelayConn(
        5,
        { deviceId: "", tier: "free", limits: { bytes: null, seconds: null } },
        "slot",
        (frame) => {
          frames.push(frame)
          return true
        },
        { deviceKey: () => null, pairingToken: () => null, ready() {}, text() {}, closed() {} },
      )
      expect(conn.isClosed).toBe(false)
      jest.advanceTimersByTime(CONFIRM_MS + 1)
      expect(conn.isClosed).toBe(true)
      expect(parseClose(decodeMux(frames.at(-1)!).payload).code).toBe(RelayClose.handshake)
    } finally {
      jest.useRealTimers()
    }
  })

  test("daemon identity emits strictly monotonic timestamps per host when omitted", () => {
    const id = identity()
    const a = id.sign("relay-a.test")
    const b = id.sign("relay-a.test")
    const c = id.sign("relay-b.test")
    expect(Number(b["x-rudder-time"])).toBeGreaterThan(Number(a["x-rudder-time"]))
    expect(Number(c["x-rudder-time"])).toBeLessThanOrEqual(Number(b["x-rudder-time"]))
  })
})

describe("relay hotpath optimizations", () => {
  test("RelayLink disables perMessageDeflate when constructing WebSocket", async () => {
    let upgradeExtensions: string | null | undefined = "not-seen"
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        upgradeExtensions = req.headers.get("sec-websocket-extensions")
        if (srv.upgrade(req)) return
        return new Response("ok")
      },
      websocket: {
        open() {},
        message() {},
      },
    })
    const captured: Array<{ url: string; options: unknown }> = []
    const OriginalWebSocket = globalThis.WebSocket
    const TrackingWebSocket = function (this: unknown, url: string | URL, options?: unknown) {
      captured.push({ url: String(url), options })
      return new OriginalWebSocket(url, options as never)
    } as unknown as typeof WebSocket
    Object.assign(TrackingWebSocket, OriginalWebSocket)
    Object.setPrototypeOf(TrackingWebSocket, OriginalWebSocket)
    globalThis.WebSocket = TrackingWebSocket

    const id = identity()
    const link = new RelayLink({
      base: `ws://127.0.0.1:${server.port}`,
      identity: id,
      host: { deviceKey: () => null, pairingToken: () => null, ready() {}, text() {}, closed() {} },
      minBackoffMs: 10,
      maxBackoffMs: 50,
    })
    try {
      link.start()
      await until(() => link.state === "connected", "tracking relay link")
      expect(captured.length).toBeGreaterThanOrEqual(1)
      expect(captured[0]!.options).toMatchObject({
        perMessageDeflate: false,
        headers: expect.objectContaining({ "x-rudder-relay-window": "1" }),
      })
      expect(upgradeExtensions).toBeNull()
    } finally {
      link.stop()
      globalThis.WebSocket = OriginalWebSocket
      server.stop(true)
    }
  })

  test("readComputerKey caches parsed key on repeated reads and invalidates on mtime change or deletion", async () => {
    const dir1 = mkdtempSync(join(tmpdir(), "rudder-claim-cache-1-"))
    const dir2 = mkdtempSync(join(tmpdir(), "rudder-claim-cache-2-"))
    const openSpy = jest.spyOn(fs, "openSync")
    try {
      const key1 = await loadComputerKey(dir1)
      const key2 = await loadComputerKey(dir2)
      const path = join(dir1, ACCOUNT_KEY_FILE)
      openSpy.mockClear()

      expect(readComputerKey(path)).toEqual(key1)
      expect(readComputerKey(path)).toEqual(key1)
      const opensForPath = () => openSpy.mock.calls.filter((call) => call[0] === path).length
      expect(opensForPath()).toBe(1)

      // Overwrite key and advance mtime so cache must invalidate immediately.
      writeFileSync(path, `${JSON.stringify(key2)}\n`, { mode: 0o600 })
      const future = new Date(Date.now() + 5_000)
      utimesSync(path, future, future)

      expect(readComputerKey(path)).toEqual(key2)
      expect(opensForPath()).toBe(2)
      expect(readComputerKey(path)).toEqual(key2)
      expect(opensForPath()).toBe(2)

      // Deleting the key file invalidates the cache immediately.
      rmSync(path)
      expect(readComputerKey(path)).toBeNull()
    } finally {
      openSpy.mockRestore()
      rmSync(dir1, { recursive: true, force: true })
      rmSync(dir2, { recursive: true, force: true })
    }
  })

  test("RelayLink ignores wall-clock jumps because FSM uses monotonic clock", async () => {
    jest.useFakeTimers()
    let wallMs = 1_700_000_000_000
    let monoMs = 1_000
    const dateSpy = jest.spyOn(Date, "now").mockImplementation(() => wallMs)
    const perfSpy = jest.spyOn(performance, "now").mockImplementation(() => monoMs)

    class FakeSocket extends EventTarget {
      readyState: number = WebSocket.CONNECTING
      binaryType = "arraybuffer"
      bufferedAmount = 0
      closed: Array<{ code?: number; reason?: string }> = []
      terminated = 0
      pings = 0
      ping() {
        this.pings += 1
      }
      send() {}
      close(code?: number, reason?: string) {
        this.closed.push({ code, reason })
        this.readyState = WebSocket.CLOSING
      }
      terminate() {
        this.terminated += 1
        this.readyState = WebSocket.CLOSED
      }
    }

    const sockets: FakeSocket[] = []
    const link = new RelayLink({
      base: "wss://relay.test",
      identity: identity(),
      host: { deviceKey: () => null, pairingToken: () => null, ready() {}, text() {}, closed() {} },
      openSocket: () => {
        const socket = new FakeSocket()
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
    })
    try {
      link.start()
      expect(sockets).toHaveLength(1)
      sockets[0]!.readyState = WebSocket.OPEN
      sockets[0]!.dispatchEvent(new Event("open"))
      expect(link.state).toBe("connected")

      // Wall clock jumps +120s (far beyond 25s silenceMs), while monotonic clock advances only 5s.
      wallMs += 120_000
      monoMs += 5_000
      jest.advanceTimersByTime(5_000)

      expect(link.state).toBe("connected")
      expect(sockets).toHaveLength(1)
      expect(sockets[0]!.terminated).toBe(0)
      expect(sockets[0]!.closed).toEqual([])

      // External report timestamps still use wall-clock epoch, not monotonic uptime.
      link.reconnectNow()
      expect(sockets[0]!.terminated).toBe(1)
      expect(link.report().lastClose?.at).toBe(wallMs)
    } finally {
      link.stop()
      dateSpy.mockRestore()
      perfSpy.mockRestore()
      jest.useRealTimers()
    }
  })

  test("net-watch detects macOS sleep/wake jump even when IP snapshot is unchanged", () => {
    jest.useFakeTimers()
    let wallMs = 1_700_000_000_000
    let monoMs = 1_000
    const dateSpy = jest.spyOn(Date, "now").mockImplementation(() => wallMs)
    const perfSpy = jest.spyOn(performance, "now").mockImplementation(() => monoMs)
    const reasons: string[] = []
    const stop = startNetWatch((reason) => reasons.push(reason), {
      intervalMs: 5_000,
      read: () => "en0/192.168.1.5",
    })
    try {
      // Normal 5s tick with unchanged IP does not fire.
      wallMs += 5_000
      monoMs += 5_000
      jest.advanceTimersByTime(5_000)
      expect(reasons).toEqual([])

      // Simulate 45s macOS sleep: wall clock jumps +50s while monotonic clock advances only +5s, IP unchanged.
      wallMs += 50_000
      monoMs += 5_000
      jest.advanceTimersByTime(5_000)
      expect(reasons).toEqual(["wake"])

      // Simulate sleep on runtimes where monotonic clock also advances during sleep: both jump +25s (> intervalMs + 15s).
      wallMs += 25_000
      monoMs += 25_000
      jest.advanceTimersByTime(5_000)
      expect(reasons).toEqual(["wake", "wake"])
    } finally {
      stop()
      dateSpy.mockRestore()
      perfSpy.mockRestore()
      jest.useRealTimers()
    }
  })

  test("Reassembler.push handles single-chunk FIN zero-copy, multi-chunk assembly, and bounds checks", () => {
    const r = new Reassembler()
    const payload = Buffer.from('{"hello":"world"}')
    const singleChunk = Buffer.concat([Buffer.from([0x01]), payload])
    const singleOut = r.push(singleChunk)
    expect(singleOut).not.toBeNull()
    expect(singleOut!.equals(payload)).toBe(true)
    expect(singleOut!.buffer).toBe(singleChunk.buffer)
    expect(singleOut!.byteOffset).toBe(singleChunk.byteOffset + 1)

    const p1 = Buffer.concat([Buffer.from([0x00]), Buffer.from("abc")])
    const p2 = Buffer.concat([Buffer.from([0x01]), Buffer.from("def")])
    expect(r.push(p1)).toBeNull()
    const multiOut = r.push(p2)
    expect(multiOut?.toString("utf8")).toBe("abcdef")

    expect(() => r.push(Buffer.from([0x02, 0x01]))).toThrow(/unknown chunk flags/)
    expect(() => r.push(Buffer.alloc(0))).toThrow(/flag byte/)
    expect(() => r.push(Buffer.concat([Buffer.from([0x01]), Buffer.alloc(MAX_FRAME_BYTES + 1)]))).toThrow(/over/)
    expect(CHUNK_BYTES).toBe(65_000)
  })

  test("applyRelayRuntimeMode syncs allowedBlobBases and wires onUpgradeRequired on toggle", () => {
    const events: string[] = []
    let lastRelay: { bases: string[]; onUpgradeRequired: () => void } | null = null
    let allowedBases: string[] = ["wss://stale.example"]
    let upgrades = 0
    const target = {
      setRelay: (relay: { bases: string[]; onUpgradeRequired: () => void } | null) => {
        events.push(relay ? "setRelay:on" : "setRelay:off")
        lastRelay = relay
      },
      setAllowedBlobBases: (bases: string[]) => {
        events.push(`blob:${bases.join(",")}`)
        allowedBases = bases
      },
    }

    const off = applyRelayRuntimeMode("off", target, {
      onState: () => {},
      onUpgradeRequired: () => { upgrades += 1 },
    })
    expect(off).toEqual([])
    expect(lastRelay).toBeNull()
    expect(allowedBases).toEqual([])

    const on = applyRelayRuntimeMode("on", target, {
      identity: identity(),
      bases: ["wss://relay1.example", "wss://relay2.example"],
      onState: () => {},
      onUpgradeRequired: () => { upgrades += 1 },
    })
    expect(on).toEqual(["wss://relay1.example", "wss://relay2.example"])
    expect(allowedBases).toEqual(["wss://relay1.example", "wss://relay2.example"])
    expect(lastRelay).not.toBeNull()
    lastRelay!.onUpgradeRequired()
    expect(upgrades).toBe(1)
    expect(events).toEqual([
      "setRelay:off",
      "blob:",
      "blob:wss://relay1.example,wss://relay2.example",
      "setRelay:on",
    ])
  })
})
