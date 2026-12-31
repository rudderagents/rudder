import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, test } from "bun:test"
import { ACCOUNT_FILE, ACCOUNT_KEY_FILE } from "./account/claim"
import { localRequest, localSocketPath } from "./local"
import { cpaceIsk, cpaceShare, lanTags, scalarMultVfy } from "./lan-cpace"
import { startServer } from "./server"
import { Store } from "./store"
import { ensureTlsMaterial } from "./tls"

// Six-digit code pairing over the LAN (spec 2026-11-26 connect-redesign, contract C3).

const tlsDir = mkdtempSync(join(tmpdir(), "rudder-connect-rudderd-code-"))
const material = ensureTlsMaterial(tlsDir, { generator: "builtin" })
afterAll(() => rmSync(tlsDir, { recursive: true, force: true }))

function boot(withTls = true, account?: { api: string; dataDir: string }, localSocket?: string) {
  let now = 1_700_000_000_000
  const store = new Store(":memory:")
  const started = startServer({ store, host: "127.0.0.1", port: 0, tls: withTls ? material : null, now: () => now, account, localSocket })
  const origin = `${withTls ? "https" : "http"}://127.0.0.1:${started.server.port}`
  const call = async (path: string, body?: unknown) => {
    const res = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      tls: { rejectUnauthorized: false },
    } as RequestInit)
    const text = await res.text()
    return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, unknown> | null }
  }
  return {
    store,
    started,
    call,
    advance: (ms: number) => (now += ms),
    F: Buffer.from(started.fingerprint ?? "", "hex"),
    stop: () => started.server.stop(true),
  }
}

type Booted = ReturnType<typeof boot>
type Started = Awaited<ReturnType<typeof startAttempt>>

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url")
const NOT_A_TAG = "A".repeat(43)

/** `start`, and the code the computer shows for it (read off the pair event, as the owner reads the screen). */
async function startAttempt(b: Booted, deviceName = "zy 的 iPhone") {
  const since = b.started.pairLobby.events.latest
  const res = await b.call("/v1/pair/code/start", { deviceName })
  const shown = b.started.pairLobby.events.after(since).find((event) => event.kind === "code")
  return { res, attempt: res.body?.attempt as string, sid: Buffer.from(String(res.body?.sid ?? ""), "base64url"), K: shown?.digits ?? "" }
}

/** The phone's half of CPace: the code it was typed and the certificate it saw at `start`. */
async function exchange(b: Booted, a: Started, K = a.K, F: Uint8Array = b.F) {
  const own = cpaceShare(K, F, a.sid)
  const res = await b.call("/v1/pair/code/exchange", { attempt: a.attempt, Ya: b64(own.Y) })
  if (res.status !== 200) return { res, tagsMatch: false, tagP: "" }
  const Yb = Buffer.from(String(res.body!.Yb), "base64url")
  const Kab = scalarMultVfy(own.y, Yb)
  if (!Kab) throw new Error("the computer sent an invalid Yb")
  const tags = lanTags(cpaceIsk(a.sid, Kab, own.Y, Yb))
  return { res, tagsMatch: b64(tags.tagC) === res.body!.tagC, tagP: b64(tags.tagP) }
}

async function exchangeAndFinish(b: Booted, a: Started, K = a.K) {
  const x = await exchange(b, a, K)
  return b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })
}

const codeDone = (b: Booted, since: number) =>
  b.started.pairLobby.events
    .after(since)
    .filter((event) => event.kind === "codeDone")
    .map((event) => [event.ok, event.reason ?? null, event.attemptsLeft ?? null])

test("aFullCodePairingAddsTheDeviceAndClosesTheWindow", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const since = b.started.pairLobby.events.latest
    const a = await startAttempt(b)
    expect(a.res.status).toBe(200)
    expect(Object.keys(a.res.body!).sort()).toEqual(["attempt", "expiresAt", "machine", "platform", "sid"])
    expect(a.attempt).toMatch(/^[0-9a-f]{32}$/)
    expect(String(a.res.body!.sid)).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(a.res.body!.machine).toBe(b.started.service.machine().name)
    expect(a.res.body!.platform).toBe(process.platform)
    expect(a.res.body!.expiresAt).toBe(1_700_000_000_000 + 120_000)
    // The code is shown as soon as the phone starts, and only on this computer.
    const shown = b.started.pairLobby.events.after(since).find((event) => event.kind === "code")
    expect(shown).toMatchObject({ kind: "code", device: "zy 的 iPhone", expiresAt: 1_700_000_120_000 })
    expect(a.K).toMatch(/^\d{6}$/)

    const x = await exchange(b, a)
    expect(x.res.status).toBe(200)
    expect(Object.keys(x.res.body!).sort()).toEqual(["Yb", "tagC"])
    expect(String(x.res.body!.Yb)).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(String(x.res.body!.tagC)).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(x.tagsMatch).toBe(true)

    const before = b.store.listDevices().length
    const finished = await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })
    expect(finished.status).toBe(200)
    expect(Object.keys(finished.body!).sort()).toEqual(["deviceId", "sessionKey"])
    const devices = b.store.listDevices()
    expect(devices.length).toBe(before + 1)
    expect(devices.at(-1)).toMatchObject({ id: finished.body!.deviceId, session_key: finished.body!.sessionKey, name: "zy 的 iPhone" })
    expect(b.started.pairWindow.state().open).toBe(false)
    const tail = b.started.pairLobby.events.after(since).filter((event) => event.kind !== "code")
    expect(tail.map((event) => [event.kind, event.ok ?? event.open ?? null])).toEqual([
      ["codeDone", true],
      ["paired", null],
      ["window", false],
    ])

    // QR success body has the same keys (no account here).
    const qr = await b.call("/v1/pair", { token: b.started.pairLink().token, name: "other" })
    expect(Object.keys(qr.body!).sort()).toEqual(Object.keys(finished.body!).sort())
  } finally {
    b.stop()
  }
})

test("theCodeIsFreshForEveryAttempt", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const codes = new Set<string>()
    for (let i = 0; i < 5; i++) codes.add((await startAttempt(b)).K)
    // Five uniform draws from a million collide with probability about 1e-5.
    expect(codes.size).toBe(5)
  } finally {
    b.stop()
  }
})

test("aClientThatDoesNotKnowTheCodeCannotPair", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    const guess = a.K === "000000" ? "000001" : "000000"
    const x = await exchange(b, a, guess)
    expect(x.res.status).toBe(200)
    // The computer's tag does not match a wrong code, so a phone knows before it sends anything else.
    expect(x.tagsMatch).toBe(false)
    expect(await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })).toEqual({ status: 401, body: { error: "code_wrong", attemptsLeft: 2 } })
    expect(b.store.listDevices().length).toBe(0)
    expect(b.started.pairWindow.state().open).toBe(true)
  } finally {
    b.stop()
  }
})

test("aDifferentCertificateFailsTheHandshake", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    // A man in the middle shows the phone its own certificate: the phone's CI differs from the computer's.
    const F = Buffer.from(b.F)
    F[0]! ^= 1
    const x = await exchange(b, a, a.K, F)
    expect(x.res.status).toBe(200)
    expect(x.tagsMatch).toBe(false)
    expect((await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })).status).toBe(401)
    expect(b.store.listDevices().length).toBe(0)
  } finally {
    b.stop()
  }
})

test("threeExchangesPerAttempt", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    const since = b.started.pairLobby.events.latest
    const guess = a.K === "000000" ? "000001" : "000000"
    const answers: string[] = []
    for (let i = 0; i < 3; i++) {
      const x = await exchange(b, a, guess)
      expect(x.res.status).toBe(200)
      expect(x.tagsMatch).toBe(false)
      answers.push(String(x.res.body!.Yb))
    }
    // Every exchange answers with a fresh share.
    expect(new Set(answers).size).toBe(3)
    expect((await exchange(b, a)).res).toEqual({ status: 429, body: { error: "exchange_limit" } })
    // Each new exchange tells the terminal the code before it was wrong; the fourth spends the attempt.
    expect(codeDone(b, since)).toEqual([
      [false, "code_wrong", 2],
      [false, "code_wrong", 1],
      [false, "used_up", 0],
    ])
    expect(await b.call("/v1/pair/code/cancel", { attempt: a.attempt })).toEqual({ status: 404, body: { error: "not_found" } })
    expect((await startAttempt(b)).res.status).toBe(200)
    expect(b.store.listDevices().length).toBe(0)
  } finally {
    b.stop()
  }
})

test("invalidPointsAreRefusedAndThreeEndTheAttempt", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    let a = await startAttempt(b)
    const identity = b64(new Uint8Array(32))
    const notAPoint = b64(Buffer.from("2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c", "hex"))
    expect(await b.call("/v1/pair/code/exchange", { attempt: a.attempt, Ya: 42 })).toEqual({ status: 400, body: { error: "body" } })
    for (const Ya of [identity, notAPoint, `${identity}=`]) {
      expect(await b.call("/v1/pair/code/exchange", { attempt: a.attempt, Ya })).toEqual({ status: 400, body: { error: "invalid_point" } })
    }
    const since = b.started.pairLobby.events.latest
    expect((await exchange(b, a)).res).toEqual({ status: 429, body: { error: "exchange_limit" } })
    expect(codeDone(b, since)).toEqual([[false, "used_up", 0]])
    // A malformed body and a valid point spend nothing.
    a = await startAttempt(b)
    expect(await b.call("/v1/pair/code/exchange", { attempt: a.attempt, Ya: 42 })).toEqual({ status: 400, body: { error: "body" } })
    expect((await exchangeAndFinish(b, a)).status).toBe(200)
  } finally {
    b.stop()
  }
})

test("aWrongTagCountsTowardTheAttempt", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    const since = b.started.pairLobby.events.latest
    await exchange(b, a)
    expect(await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: NOT_A_TAG })).toEqual({ status: 401, body: { error: "code_wrong", attemptsLeft: 2 } })
    // The tag of that exchange is spent: finishing again needs a new exchange.
    expect(await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: NOT_A_TAG })).toEqual({ status: 404, body: { error: "not_found" } })
    expect((await exchangeAndFinish(b, a)).status).toBe(200)
    expect(codeDone(b, since)).toEqual([
      [false, "code_wrong", 2],
      [true, null, null],
    ])
    expect(await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: "bad" })).toEqual({ status: 404, body: { error: "not_found" } })
  } finally {
    b.stop()
  }
})

test("threeWrongTagsVoidTheAttempt", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    const since = b.started.pairLobby.events.latest
    for (const left of [2, 1, 0]) {
      await exchange(b, a)
      expect(await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: NOT_A_TAG })).toEqual({ status: 401, body: { error: "code_wrong", attemptsLeft: left } })
    }
    expect((await exchange(b, a)).res).toEqual({ status: 404, body: { error: "not_found" } })
    // The terminal says how many tries are left (v159 「配对码不对（还能试 %d 次）」).
    expect(codeDone(b, since)).toEqual([
      [false, "code_wrong", 2],
      [false, "code_wrong", 1],
      [false, "used_up", 0],
    ])
    expect(b.store.listDevices().length).toBe(0)
  } finally {
    b.stop()
  }
})

test("finishBeforeExchangeIsNotFoundAndSpendsNoTry", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    expect(await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: NOT_A_TAG })).toEqual({ status: 404, body: { error: "not_found" } })
    expect((await exchangeAndFinish(b, a)).status).toBe(200)
  } finally {
    b.stop()
  }
})

test("startNeedsAnOpenWindow", async () => {
  const b = boot()
  try {
    const a = await startAttempt(b)
    expect(a.res).toEqual({ status: 409, body: { error: "window_closed" } })
  } finally {
    b.stop()
  }
})

test("plainHttpDaemonRefusesCodes", async () => {
  const b = boot(false)
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    expect(a.res).toEqual({ status: 409, body: { error: "tls_required" } })
  } finally {
    b.stop()
  }
})

test("startRejectsAMalformedBody", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    expect(await b.call("/v1/pair/code/start", { deviceName: 42 })).toEqual({ status: 400, body: { error: "body" } })
    const big = await b.call("/v1/pair/code/start", { deviceName: "x".repeat(5000) })
    expect(big.status).toBe(413)
  } finally {
    b.stop()
  }
})

test("oneAttemptAtATime", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    // An exchanged attempt holds the computer for its 120 seconds.
    const first = await startAttempt(b)
    expect((await exchange(b, first)).res.status).toBe(200)
    expect((await startAttempt(b)).res).toEqual({ status: 409, body: { error: "busy" } })
    expect((await b.call("/v1/pair/code/cancel", { attempt: first.attempt })).status).toBe(204)

    // An attempt nobody exchanged on is replaced by a new start.
    const quiet = await startAttempt(b)
    const replacing = await startAttempt(b)
    expect(replacing.res.status).toBe(200)
    expect(replacing.attempt).not.toBe(quiet.attempt)
    expect((await exchange(b, quiet)).res).toEqual({ status: 404, body: { error: "not_found" } })
    expect((await exchangeAndFinish(b, replacing)).status).toBe(200)
  } finally {
    b.stop()
  }
})

test("cancelFreesTheAttemptForANewStart", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const old = await startAttempt(b)
    expect((await exchange(b, old)).res.status).toBe(200)
    const since = b.started.pairLobby.events.latest
    expect(await b.call("/v1/pair/code/cancel", { attempt: old.attempt })).toEqual({ status: 204, body: null })
    expect(b.started.pairLobby.events.after(since).map((event) => [event.kind, event.reason])).toEqual([["codeDone", "cancelled"]])
    const fresh = await startAttempt(b)
    expect(fresh.res.status).toBe(200)
    expect(fresh.attempt).not.toBe(old.attempt)
    expect(await b.call("/v1/pair/code/cancel", { attempt: old.attempt })).toEqual({ status: 404, body: { error: "not_found" } })
    expect((await exchange(b, old)).res).toEqual({ status: 404, body: { error: "not_found" } })
    b.started.pairWindow.close("manual")
    expect(await b.call("/v1/pair/code/cancel", { attempt: "0".repeat(32) })).toEqual({ status: 404, body: { error: "not_found" } })
  } finally {
    b.stop()
  }
})

test("expiredCodeIs410", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const late = await startAttempt(b)
    b.advance(120_001)
    let since = b.started.pairLobby.events.latest
    expect((await exchange(b, late)).res).toEqual({ status: 410, body: { error: "code_expired" } })
    expect(codeDone(b, since)).toEqual([[false, "code_expired", null]])

    const a = await startAttempt(b)
    const x = await exchange(b, a)
    b.advance(120_000)
    since = b.started.pairLobby.events.latest
    expect(await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })).toEqual({ status: 410, body: { error: "code_expired" } })
    expect(codeDone(b, since)).toEqual([[false, "code_expired", null]])
    // An expired exchanged attempt no longer holds the computer.
    expect((await startAttempt(b)).res.status).toBe(200)
    expect(b.store.listDevices().length).toBe(0)
  } finally {
    b.stop()
  }
})

test("codeAttemptLimitClosesTheWindow", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    for (let i = 0; i < 10; i++) {
      const a = await startAttempt(b)
      expect(a.res.status).toBe(200)
      await exchange(b, a, a.K === "000000" ? "000001" : "000000")
      await b.call("/v1/pair/code/cancel", { attempt: a.attempt })
    }
    const since = b.started.pairLobby.events.latest
    expect((await startAttempt(b)).res).toEqual({ status: 409, body: { error: "window_closed" } })
    expect(b.started.pairWindow.state().open).toBe(false)
    expect(b.started.pairLobby.events.after(since).map((event) => [event.kind, event.open, event.reason])).toEqual([["window", false, "attempts"]])

    // A new window gets a fresh allowance.
    b.started.pairWindow.open("terminal")
    expect((await startAttempt(b)).res.status).toBe(200)
  } finally {
    b.stop()
  }
})

test("windowExpiryVoidsTheAttempt", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    const x = await exchange(b, a)
    b.started.pairWindow.close("expired")
    expect(await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })).toEqual({ status: 409, body: { error: "window_closed" } })
    // Reopening does not bring the old attempt back.
    b.started.pairWindow.open("terminal")
    expect(await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })).toEqual({ status: 404, body: { error: "not_found" } })
    expect((await exchange(b, a)).res).toEqual({ status: 404, body: { error: "not_found" } })
    expect(b.store.listDevices().length).toBe(0)
  } finally {
    b.stop()
  }
})

test("controlCharactersNeverReachTheTerminal", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const since = b.started.pairLobby.events.latest
    await startAttempt(b, "a\u001b]0;pwn\u0007b")
    expect(b.started.pairLobby.events.after(since).find((event) => event.kind === "code")?.device).toBe("a]0;pwnb")
  } finally {
    b.stop()
  }
})

test("qrPairingStillWorksWithTheWindowClosed", async () => {
  const b = boot()
  try {
    const res = await b.call("/v1/pair", { token: b.started.pairLink().token, name: "zy 的 iPhone" })
    expect(res.status).toBe(200)
    expect(b.store.listDevices().length).toBe(1)
  } finally {
    b.stop()
  }
})

test("windowProbeNamesTheComputerOnlyWhileOpen", async () => {
  const b = boot()
  try {
    expect(await b.call("/v1/pair/window")).toEqual({ status: 200, body: { open: false } })
    b.started.pairWindow.open("terminal")
    expect(await b.call("/v1/pair/window")).toEqual({
      status: 200,
      body: { open: true, machine: b.started.service.machine().name, platform: process.platform },
    })
  } finally {
    b.stop()
  }
})

test("theOldRevealRouteIsGone", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    const res = await fetch(`https://127.0.0.1:${b.started.server.port}/v1/pair/code/reveal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attempt: a.attempt, nD: NOT_A_TAG }),
      tls: { rejectUnauthorized: false },
    } as RequestInit)
    expect(res.status).toBe(404)
  } finally {
    b.stop()
  }
})

test("finishPairsWithoutAccountMemberIdWhenAccountKeyIsUnreadable", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rudder-connect-rudderd-member-"))
  writeFileSync(join(dataDir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct", joinedAt: 1 }))
  writeFileSync(join(dataDir, ACCOUNT_KEY_FILE), "not json")
  const b = boot(true, { api: "https://api.example", dataDir })
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    const x = await exchange(b, a)
    const res = await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })
    expect(res.status).toBe(200)
    expect(typeof res.body?.deviceId).toBe("string")
    expect(typeof res.body?.sessionKey).toBe("string")
    expect(res.body?.accountMemberId).toBeUndefined()
    expect(b.store.listDevices().length).toBe(1)
    expect(b.started.pairWindow.state().open).toBe(false)
  } finally {
    b.stop()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test("phoneCancelEmitsCancelled", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b, "a\u0007b")
    const since = b.started.pairLobby.events.latest
    expect((await b.call("/v1/pair/code/cancel", { attempt: a.attempt })).status).toBe(204)
    expect(await b.call("/v1/pair/code/cancel", { attempt: a.attempt })).toEqual({ status: 404, body: { error: "not_found" } })
    expect(b.started.pairLobby.events.after(since).map((event) => [event.kind, event.ok, event.reason, event.device])).toEqual([["codeDone", false, "cancelled", "ab"]])
  } finally {
    b.stop()
  }
})

test("localCloseCancelsTheLiveAttempt", async () => {
  const home = mkdtempSync(join(tmpdir(), "rudder-connect-rudderd-local-"))
  chmodSync(home, 0o700)
  const socket = localSocketPath(home)
  const b = boot(true, undefined, socket)
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    const x = await exchange(b, a)
    const since = b.started.pairLobby.events.latest
    const closed = await localRequest(socket, "POST", "/local/pair/window", { open: false })
    expect(closed?.status).toBe(200)
    expect(b.started.pairLobby.events.after(since).map((event) => [event.kind, event.ok ?? event.open, event.reason])).toEqual([
      ["codeDone", false, "cancelled"],
      ["window", false, "manual"],
    ])
    expect((await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })).status).not.toBe(200)
    b.started.pairWindow.open("terminal")
    expect((await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })).status).not.toBe(200)
    expect(b.store.listDevices().length).toBe(0)
  } finally {
    b.started.local?.stop()
    b.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test("aFreshLocalOpenVoidsTheLiveAttemptAndRenewsTheWindow", async () => {
  const home = mkdtempSync(join(tmpdir(), "rudder-connect-rudderd-local-"))
  chmodSync(home, 0o700)
  const socket = localSocketPath(home)
  const b = boot(true, undefined, socket)
  try {
    b.started.pairWindow.open("terminal")
    const id = b.started.pairWindow.txtId
    const a = await startAttempt(b)
    const x = await exchange(b, a)
    const renewed = await localRequest(socket, "POST", "/local/pair/window", { opener: "terminal", fresh: true })
    expect(renewed?.status).toBe(200)
    expect(b.started.pairWindow.state().open).toBe(true)
    expect(b.started.pairWindow.txtId).not.toBe(id)
    expect((await b.call("/v1/pair/code/finish", { attempt: a.attempt, tagP: x.tagP })).status).not.toBe(200)
    expect((await localRequest(socket, "POST", "/local/pair/window", { opener: "terminal", fresh: "yes" }))?.status).toBe(400)
  } finally {
    b.started.local?.stop()
    b.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test("expiryCloseDoesNotSayCancelled", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    const a = await startAttempt(b)
    await exchange(b, a)
    const since = b.started.pairLobby.events.latest
    for (const reason of ["expired", "attempts"] as const) {
      b.started.pairWindow.close(reason)
      b.started.pairWindow.open("terminal")
    }
    b.started.pairWindow.close("paired")
    expect(b.started.pairLobby.events.after(since).some((event) => event.reason === "cancelled")).toBe(false)
  } finally {
    b.stop()
  }
})

test("replacingAnExpiredAttemptSaysExpired", async () => {
  const b = boot()
  try {
    b.started.pairWindow.open("terminal")
    await startAttempt(b, "zy 的 iPhone")
    b.advance(120_000)
    const since = b.started.pairLobby.events.latest
    expect((await startAttempt(b, "other")).res.status).toBe(200)
    expect(b.started.pairLobby.events.after(since).map((event) => [event.kind, event.ok, event.reason, event.device])).toEqual([
      ["codeDone", false, "code_expired", "zy 的 iPhone"],
      ["code", undefined, undefined, "other"],
    ])
    // A live attempt nobody exchanged on gives way quietly: the new code is printed in its place.
    const quiet = b.started.pairLobby.events.latest
    expect((await startAttempt(b)).res.status).toBe(200)
    expect(b.started.pairLobby.events.after(quiet).map((event) => event.kind)).toEqual(["code"])
  } finally {
    b.stop()
  }
})

test("rejects cross-origin, non-JSON pairing POSTs and malformed bracketed Host headers", async () => {
  const b = boot(false)
  try {
    b.started.pairWindow.open("terminal")
    const origin = `http://127.0.0.1:${b.started.server.port}`

    for (const route of ["/v1/pair", "/v1/pair/code/start", "/v1/pair/code/cancel"]) {
      const withOrigin = await fetch(`${origin}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ deviceName: "attacker" }),
      })
      expect(withOrigin.status).toBe(403)

      const withCrossSite = await fetch(`${origin}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
        body: JSON.stringify({ deviceName: "attacker" }),
      })
      expect(withCrossSite.status).toBe(403)

      const withSameSite = await fetch(`${origin}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": "same-site" },
        body: JSON.stringify({ deviceName: "attacker" }),
      })
      expect(withSameSite.status).toBe(403)

      const textPlain = await fetch(`${origin}${route}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ deviceName: "attacker" }),
      })
      expect(textPlain.status).toBe(415)
    }

    // Raw TCP check: Bun's fetch may normalize Host headers, so verify hostOnly directly on the socket.
    const badHostStatus = await new Promise<string>((resolve, reject) => {
      Bun.connect({
        hostname: "127.0.0.1",
        port: b.started.server.port!,
        socket: {
          open(socket) {
            socket.write("GET /health HTTP/1.1\r\nHost: [::1]evil.example\r\nConnection: close\r\n\r\n")
          },
          data(_socket, chunk) {
            const firstLine = Buffer.from(chunk).toString("utf8").split("\r\n")[0] ?? ""
            resolve(firstLine)
          },
          error(_socket, err) {
            reject(err)
          },
        },
      }).catch(reject)
    })
    expect(badHostStatus).toContain("403")
  } finally {
    b.stop()
  }
})
