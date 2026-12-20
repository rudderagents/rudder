import { afterEach, expect, test } from "bun:test"
import { AccountDevices, type AccountDevice } from "./device-list"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACCOUNT_FILE, loadComputerKey } from "./claim"
import { fingerprintOf, Introductions, JOIN_REQUEST_TTL_MS, type JoinRequest, WAITING_LIMIT } from "./introductions"
import { keyIdFor, newLetterKey, openLetter, sealLetter } from "./letter"
import { Store } from "../store"
import fingerprintVector from "./fixtures/fingerprint-vector.json"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The account mailbox in memory, keyed like the service. */
function fakeMailbox() {
  const letters = new Map<string, { id: string; recipientKeyId: string; ciphertext: string }>()
  let next = 0
  let postFailure: number | "network" | null = null
  let loseReply = false
  const postedCiphertexts: string[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === "/v1/mailbox" && init?.method === "POST") {
      if (postFailure === "network") throw new TypeError("offline")
      if (postFailure !== null) return Response.json({ error: "unavailable" }, { status: postFailure })
      const body = JSON.parse(String(init.body)) as { recipientKeyId: string; ciphertext: string; repeatable?: boolean }
      postedCiphertexts.push(body.ciphertext)
      const already = body.repeatable && [...letters.values()].find((letter) => letter.recipientKeyId === body.recipientKeyId && letter.ciphertext === body.ciphertext)
      if (already) return Response.json({ id: already.id }, { status: 201 })
      const id = `00000000-0000-0000-0000-${String(next++).padStart(12, "0")}`
      letters.set(id, { id, ...body })
      if (loseReply) {
        loseReply = false
        throw new TypeError("response lost")
      }
      return Response.json({ id }, { status: 201 })
    }
    if (url.pathname === "/v1/mailbox") {
      const recipient = url.searchParams.get("recipientKeyId")
      return Response.json({ letters: [...letters.values()].filter((letter) => letter.recipientKeyId === recipient).map(({ id, ciphertext }) => ({ id, ciphertext })) })
    }
    const pickup = url.pathname.match(/^\/v1\/mailbox\/(.+)$/)
    if (pickup && init?.method === "DELETE") {
      letters.delete(pickup[1]!)
      return new Response(null, { status: 204 })
    }
    return Response.json({ error: "not_found" }, { status: 404 })
  }) as typeof fetch
  return { letters, fetchImpl, postedCiphertexts, loseNextReply: () => { loseReply = true }, failPosts: (failure: number | "network") => (postFailure = failure), healPosts: () => (postFailure = null) }
}

type Lookup = AccountDevice | null | "unavailable"
type SetupOptions = { now?: () => number; approval?: boolean; lookup?: (publicKey: string) => Lookup; mint?: (memberId: string) => string; platform?: string; store?: Store }

/** Listed in the account, as the C4 device list would give it. */
async function listed(publicKey: string, platform = "ipados"): Promise<AccountDevice> {
  return { memberId: await keyIdFor(publicKey), publicKey, name: "iPad", platform, addedAt: 0 }
}

async function setup(nowOrOptions: (() => number) | SetupOptions = {}) {
  const options = typeof nowOrOptions === "function" ? { now: nowOrOptions } : nowOrOptions
  const now = options.now ?? Date.now
  const dir = mkdtempSync(join(tmpdir(), "rudder-intro-"))
  dirs.push(dir)
  const computer = await loadComputerKey(dir)
  writeFileSync(join(dir, "account.json"), JSON.stringify({ accountId: "acct-1" }))
  const mailbox = fakeMailbox()
  const announced: JoinRequest[] = []
  const logged: string[] = []
  const minted: Array<{ expiresAt: number; memberId: string; kind: string }> = []
  const lookups: string[] = []
  const lookupMaxAges: number[] = []
  const newDevice = await newLetterKey()
  const newDeviceListed = await listed(newDevice.publicKey, options.platform)
  const approval = { required: options.approval ?? true }
  const intro = new Introductions({
    api: "https://api.rudder.example",
    dataDir: dir,
    fetch: mailbox.fetchImpl,
    mintPairLink: (expiresAt, memberId, kind) => {
      minted.push({ expiresAt, memberId, kind })
      return options.mint ? options.mint(memberId) : "rudder://pair?host=10.0.0.5:7749&fp=ab&token=fresh"
    },
    announce: (request) => announced.push(request),
    devices: {
      lookup: async (publicKey, maxAgeMs) => {
        expect(maxAgeMs === 60_000 || maxAgeMs === 0).toBe(true)
        lookups.push(publicKey)
        lookupMaxAges.push(maxAgeMs)
        if (options.lookup) return options.lookup(publicKey)
        return publicKey === newDevice.publicKey ? newDeviceListed : null
      },
    },
    approvalRequired: () => approval.required,
    log: (message) => logged.push(message),
    now,
    store: options.store,
  })
  const send = async (body: object) =>
    mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
      method: "POST",
      body: JSON.stringify({ recipientKeyId: await keyIdFor(computer.publicKey), ciphertext: await sealLetter(newDevice, computer.publicKey, JSON.stringify(body)) }),
    })
  const ask = () => send({ type: "join", name: "iPad" })
  const connect = () => send({ type: "connect", name: "iPad", platform: "ipados" })
  const deviceLetters = async () => {
    const id = await keyIdFor(newDevice.publicKey)
    return [...mailbox.letters.values()].filter((letter) => letter.recipientKeyId === id)
  }
  return { intro, mailbox, announced, logged, minted, lookups, lookupMaxAges, approval, newDevice, newDeviceListed, ask, connect, send, deviceLetters, dataDir: dir, failPosts: mailbox.failPosts }
}

test("joinRequestNeedsApprovalFromAPairedController", async () => {
  const s = await setup()
  await s.ask()
  await s.intro.poll()
  expect(s.announced).toEqual([
    { id: expect.any(String), name: "iPad", fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/), computerFingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) },
  ])
  await s.intro.poll()
  expect(s.announced).toHaveLength(1)
  // Nothing goes to the new device until a paired controller approves.
  const deviceLetters = async () => {
    const id = await keyIdFor(s.newDevice.publicKey)
    return [...s.mailbox.letters.values()].filter((letter) => letter.recipientKeyId === id)
  }
  expect(await deviceLetters()).toHaveLength(0)
  await s.intro.answer(s.announced[0]!.id, true)
  const deviceKeyId = await keyIdFor(s.newDevice.publicKey)
  const letters = [...s.mailbox.letters.values()].filter((letter) => letter.recipientKeyId === deviceKeyId)
  expect(letters).toHaveLength(1)
  const opened = await openLetter(s.newDevice, letters[0]!.ciphertext)
  expect(JSON.parse(opened.plaintext)).toEqual({ type: "introduction", link: "rudder://pair?host=10.0.0.5:7749&fp=ab&token=fresh" })
  expect(s.intro.pending()).toEqual([])
  // Letters only expire: an answered request is not announced again.
  await s.intro.poll()
  expect(s.announced).toHaveLength(1)
})

test("an approval whose mailbox reply is lost remains pending and retries the same sealed letter", async () => {
  const s = await setup()
  await s.ask()
  await s.intro.poll()
  const id = s.announced[0]!.id
  s.mailbox.loseNextReply()
  await expect(s.intro.answer(id, true)).rejects.toThrow("response lost")
  expect(s.intro.pending().map((request) => request.id)).toEqual([id])
  await expect(s.intro.answer(id, false)).rejects.toMatchObject({ code: "conflict" })
  await Promise.all([s.intro.answer(id, true), s.intro.answer(id, true)])
  expect(s.intro.pending()).toEqual([])
  const posted = s.mailbox.postedCiphertexts.slice(1)
  expect(posted).toHaveLength(2)
  expect(posted[0]).toBe(posted[1])
  const deviceKeyId = await keyIdFor(s.newDevice.publicKey)
  expect([...s.mailbox.letters.values()].filter((letter) => letter.recipientKeyId === deviceKeyId)).toHaveLength(1)
})

test("a refused join sends a sealed refusal and is forgotten", async () => {
  const s = await setup()
  await s.ask()
  await s.intro.poll()
  await s.intro.answer(s.announced[0]!.id, false)
  expect(s.intro.pending()).toEqual([])
  const deviceKeyId = await keyIdFor(s.newDevice.publicKey)
  const letters = [...s.mailbox.letters.values()].filter((letter) => letter.recipientKeyId === deviceKeyId)
  expect(letters).toHaveLength(1)
  const opened = await openLetter(s.newDevice, letters[0]!.ciphertext)
  expect(JSON.parse(opened.plaintext)).toEqual({ type: "refusal" })
  // Sealed by this computer's account key, the same key the new device checks an introduction against.
  expect(opened.senderPublicKey).toBe((await loadComputerKey(s.dataDir)).publicKey)
  await s.intro.poll()
  expect(s.announced).toHaveLength(1)
  await expect(s.intro.answer(s.announced[0]!.id, false)).rejects.toMatchObject({ code: "not_found" })
})

test("a refusal the mailbox does not take still ends the request without an error", async () => {
  const s = await setup()
  await s.ask()
  await s.intro.poll()
  s.failPosts(503)
  await s.intro.answer(s.announced[0]!.id, false)
  expect(s.intro.pending()).toEqual([])
  expect(s.logged).toEqual([expect.stringContaining("503")])
})

test("a refusal that cannot reach the mailbox at all still ends the request without an error", async () => {
  const s = await setup()
  await s.ask()
  await s.intro.poll()
  s.failPosts("network")
  await s.intro.answer(s.announced[0]!.id, false)
  expect(s.intro.pending()).toEqual([])
  expect(s.logged).toEqual([expect.stringContaining("offline")])
})

test("a join request lapses with its letter and cannot be approved after", async () => {
  let clock = 1_000_000
  const s = await setup(() => clock)
  await s.ask()
  await s.intro.poll()
  clock += JOIN_REQUEST_TTL_MS
  expect(s.intro.pending()).toEqual([])
  await expect(s.intro.answer(s.announced[0]!.id, true)).rejects.toMatchObject({ code: "not_found" })
  const deviceKeyId = await keyIdFor(s.newDevice.publicKey)
  expect([...s.mailbox.letters.values()].filter((letter) => letter.recipientKeyId === deviceKeyId)).toHaveLength(0)
})

test("letters the mailbox no longer lists are forgotten", async () => {
  const s = await setup()
  await s.ask()
  await s.intro.poll()
  s.mailbox.letters.clear()
  await s.intro.poll()
  expect((s.intro as unknown as { seen: Set<string> }).seen.size).toBe(0)
})

test("a letter that is not a join request is dropped without asking anyone", async () => {
  const s = await setup()
  const computer = await loadComputerKey((s.intro as unknown as { deps: { dataDir: string } }).deps.dataDir)
  await s.mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
    method: "POST",
    body: JSON.stringify({ recipientKeyId: await keyIdFor(computer.publicKey), ciphertext: "AQ" }),
  })
  await s.intro.poll()
  expect(s.announced).toEqual([])
})

test("a computer that never joined an account does not poll", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-intro-"))
  dirs.push(dir)
  let calls = 0
  const intro = new Introductions({
    api: "https://api.rudder.example",
    dataDir: dir,
    fetch: (async () => {
      calls++
      return Response.json({ letters: [] })
    }) as unknown as typeof fetch,
    mintPairLink: () => "",
    announce: () => {},
    devices: { lookup: async () => null },
    approvalRequired: () => true,
  })
  await intro.poll()
  expect(calls).toBe(0)
})

test("approvalFingerprintMatchesTheSharedVector", async () => {
  expect(await fingerprintOf(fingerprintVector.publicKey)).toBe(fingerprintVector.approvalFingerprint)
  expect(await fingerprintOf(fingerprintVector.publicKey, 4)).toBe(fingerprintVector.fingerprint)
})

test("theApprovalEmojiAreTheSharedTableReadByteByByte", async () => {
  const table = (await Bun.file(join(import.meta.dir, "../fixtures/vectors/account-emoji.json")).json()) as string[] | { emoji: string[] }
  const emoji = Array.isArray(table) ? table : table.emoji
  const bytes = Buffer.from(fingerprintVector.approvalFingerprint, "hex")
  expect(fingerprintVector.approvalEmoji).toEqual([...bytes].map((byte) => emoji[byte]!))
  expect(fingerprintVector.emoji).toEqual(fingerprintVector.approvalEmoji.slice(0, 4))
})

test("aListedDeviceGetsAnIntroductionWithoutApproval", async () => {
  let clock = 1_000_000
  const s = await setup({ approval: false, now: () => clock })
  await s.connect()
  await s.intro.poll()
  expect(s.lookups).toEqual([s.newDevice.publicKey])
  expect(s.announced).toEqual([])
  expect(s.intro.pending()).toEqual([])
  expect(s.minted).toEqual([{ expiresAt: clock + JOIN_REQUEST_TTL_MS, memberId: s.newDeviceListed.memberId, kind: "phone" }])
  const letters = await s.deviceLetters()
  expect(letters).toHaveLength(1)
  const opened = await openLetter(s.newDevice, letters[0]!.ciphertext)
  expect(JSON.parse(opened.plaintext)).toEqual({ type: "introduction", link: "rudder://pair?host=10.0.0.5:7749&fp=ab&token=fresh" })
  expect(opened.senderPublicKey).toBe((await loadComputerKey(s.dataDir)).publicKey)
  clock += 1000
  await s.intro.poll()
  expect(s.minted).toHaveLength(1)
  expect(await s.deviceLetters()).toHaveLength(1)
})

test("anUnlistedDeviceIsDroppedSilently", async () => {
  const s = await setup({ approval: false, lookup: () => null })
  await s.connect()
  await s.intro.poll()
  await s.intro.poll()
  expect(s.lookups).toHaveLength(1)
  expect(s.mailbox.postedCiphertexts).toHaveLength(1)
  expect(await s.deviceLetters()).toHaveLength(0)
  expect(s.announced).toEqual([])
  expect(s.minted).toEqual([])
})

test("anUnlistedDeviceIsDroppedEvenWhenApprovalIsOn", async () => {
  const s = await setup({ approval: true, lookup: () => null })
  await s.connect()
  await s.intro.poll()
  expect(s.announced).toEqual([])
  expect(s.intro.pending()).toEqual([])
})

test("listOutageKeepsTheLetterForTheNextPoll", async () => {
  let answer: Lookup = "unavailable"
  const s = await setup({ approval: false, lookup: () => answer })
  await s.connect()
  await s.intro.poll()
  expect(await s.deviceLetters()).toHaveLength(0)
  expect(s.announced).toEqual([])
  expect(s.logged).toEqual([])
  answer = await listed(s.newDevice.publicKey)
  await s.intro.poll()
  expect(s.lookups).toHaveLength(2)
  expect(await s.deviceLetters()).toHaveLength(1)
})

test("anIntroductionTheMailboxRefusesIsRetriedWithTheSameLetter", async () => {
  const s = await setup({ approval: false })
  await s.connect()
  s.failPosts(503)
  await s.intro.poll()
  expect(await s.deviceLetters()).toHaveLength(0)
  expect(s.logged).toEqual([expect.stringContaining("503")])
  s.mailbox.healPosts()
  await s.intro.poll()
  expect(await s.deviceLetters()).toHaveLength(1)
  expect(s.minted).toHaveLength(1)
})

test("approvalOnRoutesThroughJoinRequestsWithEightEmoji", async () => {
  const s = await setup({ approval: true })
  await s.connect()
  await s.intro.poll()
  expect(s.announced).toEqual([
    { id: expect.any(String), name: "iPad", fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/), computerFingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) },
  ])
  expect(s.announced[0]!.fingerprint).toBe(await fingerprintOf(s.newDevice.publicKey))
  expect(s.announced[0]!.computerFingerprint).toBe(await fingerprintOf((await loadComputerKey(s.dataDir)).publicKey))
  expect(await s.deviceLetters()).toHaveLength(0)
  await s.intro.answer(s.announced[0]!.id, true)
  expect(await s.deviceLetters()).toHaveLength(1)
  expect(s.minted.map((entry) => entry.memberId)).toEqual([s.newDeviceListed.memberId])
})

test("oldJoinLettersAreTreatedAsConnect", async () => {
  const s = await setup({ approval: false })
  await s.ask()
  await s.intro.poll()
  expect(s.announced).toEqual([])
  expect(await s.deviceLetters()).toHaveLength(1)
})

test("aConnectLetterWithAnOddPlatformOrBadNameIsHandledAsTheContractSays", async () => {
  const s = await setup({ approval: true })
  await s.send({ type: "connect", name: "iPad", platform: "toaster" })
  await s.send({ type: "connect", name: "" })
  await s.send({ type: "connect", name: "x".repeat(65) })
  await s.send({ type: "hello", name: "iPad" })
  await s.intro.poll()
  expect(s.announced.map((request) => request.name)).toEqual(["iPad"])
})

test("aHungMailboxPostTimesOutInsteadOfHangingTheAnswer", async () => {
  const s = await setup()
  await s.ask()
  let signal: AbortSignal | undefined
  const hung = new Introductions({
    api: "https://api.rudder.example",
    dataDir: s.dataDir,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== "POST") return s.mailbox.fetchImpl(input, init)
      signal = init.signal ?? undefined
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      })
    }) as typeof fetch,
    mintPairLink: () => "rudder://pair?host=10.0.0.5:7749&fp=ab&token=fresh",
    announce: () => {},
    devices: { lookup: async (publicKey) => listed(publicKey) },
    approvalRequired: () => true,
    requestTimeoutMs: 50,
  })
  await hung.poll()
  const started = Date.now()
  await expect(hung.answer(hung.pending()[0]!.id, true)).rejects.toThrow()
  expect(Date.now() - started).toBeLessThan(2000)
  expect(signal).toBeDefined()
})

function wrapped(s: Awaited<ReturnType<typeof setup>>, fetchImpl: typeof fetch, requestTimeoutMs?: number) {
  const announced: JoinRequest[] = []
  const intro = new Introductions({
    api: "https://api.rudder.example",
    dataDir: s.dataDir,
    fetch: fetchImpl,
    mintPairLink: () => "rudder://pair?host=10.0.0.5:7749&fp=ab&token=fresh",
    announce: (request) => announced.push(request),
    devices: { lookup: async (publicKey) => listed(publicKey) },
    approvalRequired: () => true,
    requestTimeoutMs,
  })
  return { intro, announced }
}

test("aPollWhileOneRunsJoinsIt", async () => {
  const s = await setup()
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const { intro } = wrapped(s, (async (input: string | URL | Request, init?: RequestInit) => {
    calls++
    await gate
    return s.mailbox.fetchImpl(input, init)
  }) as typeof fetch)
  const first = intro.poll()
  const second = intro.poll()
  release()
  await Promise.all([first, second])
  expect(calls).toBe(1)
})

test("aStalledMailboxGetIsAborted", async () => {
  const s = await setup()
  let calls = 0
  let stall = true
  const { intro } = wrapped(
    s,
    (async (input: string | URL | Request, init?: RequestInit) => {
      calls++
      if (!stall) return s.mailbox.fetchImpl(input, init)
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      })
    }) as typeof fetch,
    20,
  )
  await expect(intro.poll()).rejects.toThrow()
  stall = false
  await intro.poll()
  expect(calls).toBe(2)
})

test("aLetterIsAnnouncedOnceAcrossBackToBackPolls", async () => {
  const s = await setup()
  await s.ask()
  const { intro, announced } = wrapped(s, s.mailbox.fetchImpl)
  await Promise.all([intro.poll(), intro.poll()])
  await intro.poll()
  expect(announced.length).toBe(1)
})

test("aLinkThatCannotBeMintedSkipsThatLetterAndTheRestAreStillIntroduced", async () => {
  const other = await newLetterKey()
  const otherId = await keyIdFor(other.publicKey)
  const otherListed: AccountDevice = { memberId: otherId, publicKey: other.publicKey, name: "Pixel", platform: "android", addedAt: 0 }
  const s = await setup({
    approval: false,
    lookup: (publicKey) => (publicKey === other.publicKey ? otherListed : listedNew),
    mint: (memberId) => {
      if (memberId !== otherId) throw Object.assign(new Error("too many active introduction links"), { code: "busy" })
      return "rudder://pair?host=10.0.0.5:7749&fp=ab&token=fresh"
    },
  })
  const listedNew = s.newDeviceListed
  // The new device's letter comes first and its link cannot be minted; the other device's letter follows.
  await s.connect()
  const computer = await loadComputerKey(s.dataDir)
  await s.mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
    method: "POST",
    body: JSON.stringify({ recipientKeyId: await keyIdFor(computer.publicKey), ciphertext: await sealLetter(other, computer.publicKey, JSON.stringify({ type: "connect", name: "Pixel", platform: "android" })) }),
  })
  await s.intro.poll()
  expect(s.logged).toEqual([expect.stringContaining("too many active introduction links")])
  expect([...s.mailbox.letters.values()].filter((letter) => letter.recipientKeyId === otherId)).toHaveLength(1)
  expect(await s.deviceLetters()).toHaveLength(0)
})

test("aListedWatchIsMintedAWatchLinkAndAPhoneStaysAPhone", async () => {
  const watch = await setup({ approval: false, platform: "watchos" })
  await watch.connect()
  await watch.intro.poll()
  expect(watch.minted.map((entry) => entry.kind)).toEqual(["watch"])
  const phone = await setup({ approval: false, platform: "ios" })
  await phone.connect()
  await phone.intro.poll()
  expect(phone.minted.map((entry) => entry.kind)).toEqual(["phone"])
})

test("anApprovedWatchIsMintedAWatchLinkFromTheListedPlatformNotTheLetter", async () => {
  const s = await setup({ approval: true, platform: "watchos" })
  // The letter claims iOS; the account device list says watchOS.
  await s.send({ type: "connect", name: "Watch", platform: "ios" })
  await s.intro.poll()
  await s.intro.answer(s.announced[0]!.id, true)
  expect(s.minted.map((entry) => entry.kind)).toEqual(["watch"])
})

test("aWatchOsLetterPlatformIsKept", async () => {
  const s = await setup({ approval: false, platform: "watchos" })
  await s.send({ type: "connect", name: "Watch", platform: "watchos" })
  await s.intro.poll()
  expect(s.minted.map((entry) => entry.kind)).toEqual(["watch"])
})

test("clearPendingDropsMatchingWaitingAndUndeliveredEntries", async () => {
  const other = await newLetterKey()
  const otherListed = await listed(other.publicKey, "ios")
  let allow = true
  const s = await setup({
    approval: true,
    lookup: (publicKey) => (!allow ? null : publicKey === other.publicKey ? otherListed : s.newDeviceListed),
  })
  await s.ask()
  const computer = await loadComputerKey(s.dataDir)
  await s.mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
    method: "POST",
    body: JSON.stringify({
      recipientKeyId: await keyIdFor(computer.publicKey),
      ciphertext: await sealLetter(other, computer.publicKey, JSON.stringify({ type: "join", name: "Phone" })),
    }),
  })
  await s.intro.poll()
  expect(s.intro.pending()).toHaveLength(2)

  s.intro.clearPending(s.newDeviceListed.memberId)
  expect(s.intro.pending().map((entry) => entry.name)).toEqual(["Phone"])

  s.intro.clearPending()
  expect(s.intro.pending()).toEqual([])

  // Also clears undelivered letters held back by mailbox failure.
  s.approval.required = false
  allow = true
  await s.connect()
  await s.mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
    method: "POST",
    body: JSON.stringify({
      recipientKeyId: await keyIdFor(computer.publicKey),
      ciphertext: await sealLetter(other, computer.publicKey, JSON.stringify({ type: "connect", name: "Phone", platform: "ios" })),
    }),
  })
  s.failPosts(503)
  await s.intro.poll()
  expect(s.minted).toHaveLength(2)
  s.intro.clearPending(s.newDeviceListed.memberId)
  // Simulate member re-appearing without its old undelivered sealed link: other reuses its undelivered entry (0 new mints),
  // whereas clearing newDevice's undelivered entry forces a fresh mint instead of reusing the cleared link.
  s.mailbox.healPosts()
  await s.intro.poll()
  const otherLetters = [...s.mailbox.letters.values()].filter((letter) => letter.recipientKeyId === otherListed.memberId)
  expect(otherLetters).toHaveLength(1)
  expect(s.minted).toHaveLength(3)
  expect(await s.deviceLetters()).toHaveLength(1)

  // With clearPending() (no arg), all pending undelivered entries are dropped too.
  await s.connect()
  s.failPosts(503)
  await s.intro.poll()
  expect(s.minted).toHaveLength(4)
  s.intro.clearPending()
  allow = false
  s.mailbox.healPosts()
  await s.intro.poll()
  expect(await s.deviceLetters()).toHaveLength(1)
})

test("answerApproveAfterLogoutOrMemberRemovalThrowsWithoutMintingOrSending", async () => {
  // After logout (account.json removed): throws unauthorized/not_found without minting or sending.
  const sLogout = await setup({ approval: true })
  await sLogout.ask()
  await sLogout.intro.poll()
  const reqId = sLogout.announced[0]!.id
  rmSync(join(sLogout.dataDir, ACCOUNT_FILE), { force: true })
  await expect(sLogout.intro.answer(reqId, true)).rejects.toMatchObject({ code: expect.stringMatching(/^(not_found|unauthorized)$/) })
  expect(sLogout.minted).toEqual([])
  expect(await sLogout.deviceLetters()).toHaveLength(0)

  // After member removal (real AccountDevices lookup(..., 0) returns null immediately even within 5s):
  const dir = mkdtempSync(join(tmpdir(), "rudder-intro-recheck-"))
  dirs.push(dir)
  writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1" }))
  const computer = await loadComputerKey(dir)
  const dev = await newLetterKey()
  const devListed = await listed(dev.publicKey, "ios")
  let currentDevices: AccountDevice[] = [devListed]
  const mailbox = fakeMailbox()
  const store = new Store(":memory:")
  const devices = new AccountDevices({
    api: "https://api.rudder.example",
    dataDir: dir,
    store,
    fetch: (async (url: string | URL) => {
      const path = new URL(String(url)).pathname
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: 1 })) })
      }
      if (path === "/v1/computers/self/devices") {
        return Response.json({ accountId: "acct-1", revision: 1, devices: currentDevices })
      }
      return mailbox.fetchImpl(url)
    }) as typeof fetch,
    revoke: (device) => store.deleteDevice(device.id),
    log: () => {},
  })
  const minted: string[] = []
  const announced: JoinRequest[] = []
  const intro = new Introductions({
    api: "https://api.rudder.example",
    dataDir: dir,
    fetch: mailbox.fetchImpl,
    mintPairLink: () => {
      minted.push("minted")
      return "rudder://pair?host=10.0.0.5:7749&token=fresh"
    },
    announce: (request) => announced.push(request),
    devices,
    approvalRequired: () => true,
  })
  await mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
    method: "POST",
    body: JSON.stringify({
      recipientKeyId: await keyIdFor(computer.publicKey),
      ciphertext: await sealLetter(dev, computer.publicKey, JSON.stringify({ type: "join", name: "iPhone" })),
    }),
  })
  await intro.poll()
  expect(announced).toHaveLength(1)
  // Remove member right after poll() cached it (0 ms elapsed).
  currentDevices = []
  await expect(intro.answer(announced[0]!.id, true)).rejects.toMatchObject({ code: expect.stringMatching(/^(not_found|unauthorized)$/) })
  expect(minted).toEqual([])
  const devKeyId = await keyIdFor(dev.publicKey)
  expect([...mailbox.letters.values()].filter((letter) => letter.recipientKeyId === devKeyId)).toHaveLength(0)
})

test("answerApproveWhenLookupUnavailablePreservesRequestWithoutMinting", async () => {
  let available = true
  const s = await setup({
    approval: true,
    lookup: () => (available ? s.newDeviceListed : "unavailable"),
  })
  await s.ask()
  await s.intro.poll()
  const id = s.announced[0]!.id
  available = false
  await expect(s.intro.answer(id, true)).rejects.toMatchObject({ code: "unavailable" })
  expect(s.minted).toEqual([])
  expect(s.intro.pending()).toHaveLength(1)
  available = true
  await s.intro.answer(id, true)
  expect(s.minted).toHaveLength(1)
  expect(await s.deviceLetters()).toHaveLength(1)
})

test("pollStopsBeforeReadingRemainingLettersAfterEpochBump", async () => {
  const other = await newLetterKey()
  const otherListed = await listed(other.publicKey, "ios")
  const dir = mkdtempSync(join(tmpdir(), "rudder-intro-epoch-loop-"))
  dirs.push(dir)
  const computer = await loadComputerKey(dir)
  writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1" }))
  const mailbox = fakeMailbox()
  const dev = await newLetterKey()
  const devListed = await listed(dev.publicKey, "ios")
  await mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
    method: "POST",
    body: JSON.stringify({
      recipientKeyId: await keyIdFor(computer.publicKey),
      ciphertext: await sealLetter(dev, computer.publicKey, JSON.stringify({ type: "join", name: "First" })),
    }),
  })
  await mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
    method: "POST",
    body: JSON.stringify({
      recipientKeyId: await keyIdFor(computer.publicKey),
      ciphertext: await sealLetter(other, computer.publicKey, JSON.stringify({ type: "join", name: "Second" })),
    }),
  })
  const lookups: string[] = []
  let clearedDuringFirstSend = false
  const intro = new Introductions({
    api: "https://api.rudder.example",
    dataDir: dir,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST" && !clearedDuringFirstSend) {
        clearedDuringFirstSend = true
        intro.clearPending()
      }
      return mailbox.fetchImpl(input, init)
    }) as typeof fetch,
    mintPairLink: () => "rudder://pair?host=10.0.0.5:7749&token=fresh",
    announce: () => {},
    devices: {
      lookup: async (publicKey) => {
        lookups.push(publicKey)
        return publicKey === dev.publicKey ? devListed : otherListed
      },
    },
    approvalRequired: () => false,
  })
  const readSpy = (intro as unknown as { readLetter: (...args: unknown[]) => unknown }).readLetter.bind(intro)
  let decrypts = 0
  ;(intro as unknown as { readLetter: (...args: unknown[]) => unknown }).readLetter = (...args: unknown[]) => {
    decrypts++
    return readSpy(...args)
  }
  await intro.poll()
  expect(lookups).toHaveLength(1)
  expect(decrypts).toBe(1)
  expect(intro.pending()).toEqual([])
})

test("replayed ciphertext under a new server id or across a daemon restart within 10 min is ignored", async () => {
  let clock = 1_000_000
  const store = new Store(":memory:")
  try {
    const s = await setup({ approval: false, now: () => clock, store })
    const computer = await loadComputerKey(s.dataDir)
    const ciphertext = await sealLetter(s.newDevice, computer.publicKey, JSON.stringify({ type: "connect", name: "iPad", platform: "ipados" }))
    await s.mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
      method: "POST",
      body: JSON.stringify({ recipientKeyId: await keyIdFor(computer.publicKey), ciphertext }),
    })
    await s.intro.poll()
    expect(s.minted).toHaveLength(1)
    expect(await s.deviceLetters()).toHaveLength(1)

    // Re-POST the identical ciphertext under a new server letter.id.
    s.mailbox.letters.clear()
    await s.mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
      method: "POST",
      body: JSON.stringify({ recipientKeyId: await keyIdFor(computer.publicKey), ciphertext }),
    })
    await s.intro.poll()
    expect(s.minted).toHaveLength(1)
    expect(s.lookups).toHaveLength(1)

    // Simulate daemon restart within 10 min: new Introductions instance sharing the same Store.
    clock += 9 * 60_000
    const announcedAfterRestart: JoinRequest[] = []
    const restartedMinted: string[] = []
    const restarted = new Introductions({
      api: "https://api.rudder.example",
      dataDir: s.dataDir,
      fetch: s.mailbox.fetchImpl,
      mintPairLink: () => {
        restartedMinted.push("minted")
        return "rudder://pair?host=10.0.0.5:7749&fp=ab&token=replayed"
      },
      announce: (request) => announcedAfterRestart.push(request),
      devices: { lookup: async () => s.newDeviceListed },
      approvalRequired: () => true,
      now: () => clock,
      store,
    })
    await restarted.poll()
    expect(restartedMinted).toEqual([])
    expect(announcedAfterRestart).toEqual([])
    expect(restarted.pending()).toEqual([])

    // Also test in-memory fallback (without Store) + retry preservation on transient lookup/mailbox failures.
    let available = false
    const memStore = new Store(":memory:")
    try {
      const retrySetup = await setup({
        approval: false,
        now: () => clock,
        store: memStore,
        lookup: () => (available ? retrySetup.newDeviceListed : "unavailable"),
      })
      const retryComputer = await loadComputerKey(retrySetup.dataDir)
      const retryCt = await sealLetter(
        retrySetup.newDevice,
        retryComputer.publicKey,
        JSON.stringify({ type: "connect", name: "iPad", sentAt: clock, nonce: "retry-nonce-0123456" }),
      )
      await retrySetup.mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
        method: "POST",
        body: JSON.stringify({ recipientKeyId: await keyIdFor(retryComputer.publicKey), ciphertext: retryCt }),
      })
      // 1st poll: lookup unavailable -> must NOT mark ciphertext or nonce seen yet.
      await retrySetup.intro.poll()
      expect(retrySetup.minted).toHaveLength(0)

      // 2nd poll: lookup available, mailbox POST fails 503 -> still must NOT mark seen yet.
      available = true
      retrySetup.failPosts(503)
      await retrySetup.intro.poll()
      expect(await retrySetup.deviceLetters()).toHaveLength(0)

      // 3rd poll: mailbox heals -> succeeds, and subsequent re-POST replay is ignored.
      retrySetup.mailbox.healPosts()
      await retrySetup.intro.poll()
      expect(await retrySetup.deviceLetters()).toHaveLength(1)
      retrySetup.mailbox.letters.clear()
      await retrySetup.mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
        method: "POST",
        body: JSON.stringify({ recipientKeyId: await keyIdFor(retryComputer.publicKey), ciphertext: retryCt }),
      })
      await retrySetup.intro.poll()
      expect(retrySetup.minted).toHaveLength(1)
    } finally {
      memStore.db.close()
    }
  } finally {
    store.db.close()
  }
})

test("sentAt outside +-5 min and duplicate nonces per sender are rejected while 1.0 letters without them remain valid", async () => {
  const clock = 10_000_000
  const store = new Store(":memory:")
  try {
    const other = await newLetterKey()
    const otherListed = await listed(other.publicKey, "ios")
    const s = await setup({
      approval: true,
      now: () => clock,
      store,
      lookup: (publicKey) => (publicKey === other.publicKey ? otherListed : s.newDeviceListed),
    })
    const computer = await loadComputerKey(s.dataDir)
    const postFrom = async (sender: typeof s.newDevice, body: object) =>
      s.mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
        method: "POST",
        body: JSON.stringify({
          recipientKeyId: await keyIdFor(computer.publicKey),
          ciphertext: await sealLetter(sender, computer.publicKey, JSON.stringify(body)),
        }),
      })

    // Expired (>5m old), future (>5m ahead), invalid nonce length, valid sentAt+nonce, duplicate nonce (new ciphertext), and 1.0 legacy.
    await postFrom(s.newDevice, { type: "connect", name: "TooOld", sentAt: clock - 5 * 60_000 - 1, nonce: "nonce-0123456789aa" })
    await postFrom(s.newDevice, { type: "connect", name: "TooNew", sentAt: clock + 5 * 60_000 + 1, nonce: "nonce-0123456789ab" })
    await postFrom(s.newDevice, { type: "connect", name: "ShortNonce", sentAt: clock, nonce: "too-short" })
    await postFrom(s.newDevice, { type: "connect", name: "LongNonce", sentAt: clock, nonce: "n".repeat(65) })
    await postFrom(s.newDevice, { type: "connect", name: "FreshOne", sentAt: clock, nonce: "nonce-0123456789ac" })
    await postFrom(s.newDevice, { type: "connect", name: "DupNonce", sentAt: clock, nonce: "nonce-0123456789ac" })
    // Different sender reusing the same nonce string is allowed (scoped per sender publicKey).
    await postFrom(other, { type: "connect", name: "OtherSender", sentAt: clock, nonce: "nonce-0123456789ac" })
    await s.intro.poll()

    expect(s.announced.map((entry) => entry.name)).toEqual(["FreshOne", "OtherSender"])

    // Legacy 1.0 client omitting sentAt and nonce still works with fresh ciphertext.
    await postFrom(other, { type: "join", name: "Legacy10" })
    await s.intro.poll()
    expect(s.announced.map((entry) => entry.name)).toEqual(["FreshOne", "OtherSender", "Legacy10"])
  } finally {
    store.db.close()
  }
})

test("waiting deduplicates by publicKey and enforces WAITING_LIMIT = 32", async () => {
  const devices = await Promise.all(
    Array.from({ length: 33 }, async (_, index) => {
      const key = await newLetterKey()
      const member = await listed(key.publicKey, "ios")
      return { index, key, member }
    }),
  )
  const byKey = new Map(devices.map((entry) => [entry.key.publicKey, entry.member]))
  const s = await setup({
    approval: true,
    lookup: (publicKey) => byKey.get(publicKey) ?? null,
  })
  const computer = await loadComputerKey(s.dataDir)
  const postFrom = async (sender: typeof s.newDevice, body: object) =>
    s.mailbox.fetchImpl("https://api.rudder.example/v1/mailbox", {
      method: "POST",
      body: JSON.stringify({
        recipientKeyId: await keyIdFor(computer.publicKey),
        ciphertext: await sealLetter(sender, computer.publicKey, JSON.stringify(body)),
      }),
    })

  // Same publicKey sending twice keeps only the latest entry in waiting.
  await postFrom(devices[0]!.key, { type: "connect", name: "Device0-Old" })
  await postFrom(devices[0]!.key, { type: "connect", name: "Device0-New" })
  await s.intro.poll()
  expect(s.intro.pending().map((entry) => entry.name)).toEqual(["Device0-New"])
  const staleId = s.announced[0]!.id
  await expect(s.intro.answer(staleId, true)).rejects.toMatchObject({ code: "not_found" })

  // Fill slots 1..31 so total reaches 32, then 33rd distinct device (index 32) is ignored.
  for (let i = 1; i < 32; i++) {
    await postFrom(devices[i]!.key, { type: "connect", name: `Device-${i}` })
  }
  await postFrom(devices[32]!.key, { type: "connect", name: "Device-Overflow" })
  await s.intro.poll()

  expect(s.intro.pending()).toHaveLength(WAITING_LIMIT)
  expect(WAITING_LIMIT).toBe(32)
  expect(s.intro.pending().some((entry) => entry.name === "Device-Overflow")).toBe(false)

  // Replacement letter from an already-waiting device still succeeds at cap 32.
  await postFrom(devices[1]!.key, { type: "connect", name: "Device-1-Updated" })
  await s.intro.poll()
  expect(s.intro.pending()).toHaveLength(32)
  expect(s.intro.pending().some((entry) => entry.name === "Device-1-Updated")).toBe(true)
  expect(s.intro.pending().some((entry) => entry.name === "Device-1")).toBe(false)
})

test("control, ANSI, and BiDi characters in join names are stripped and all-control names are rejected", async () => {
  const s = await setup({ approval: true })
  await s.send({ type: "connect", name: "\u202eEvil\x1b[31m" })
  await s.send({ type: "connect", name: "\u202e\x1b\u0007\u200f" })
  await s.send({ type: "connect", name: "   \n\t  " })
  await s.intro.poll()
  expect(s.announced.map((request) => request.name)).toEqual(["Evil[31m"])
})
