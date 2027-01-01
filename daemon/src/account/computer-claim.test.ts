import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACCOUNT_FILE, ACCOUNT_KEY_FILE, base64UrlDecode, loadComputerKey } from "./claim"
import { AccountClaimError, accountMemberId, CLAIM_TTL_MS, currentMembership, JOIN_URL_BASE, joinUrl, leaveAccount, requestClaim, watchClaim } from "./computer-claim"
import { fetchAccountDevices } from "./device-list"
import { Introductions } from "./introductions"
import { keyIdFor, newLetterKey, sealLetter } from "./letter"

// `rudder login` / `rudder logout` against a fake account service (spec 2026-11-24 computer-pairing-redesign §6.3, §8).

const home = () => mkdtempSync(join(tmpdir(), "rudder-claim-"))

/** A fake account service: seals its answers to the key in the request, like the real one. */
function service(script: { states?: Array<{ state: string; accountId?: string; maskedEmail?: string | null }>; account?: { accountId: string; maskedEmail: string } | null }) {
  const calls: Array<{ method: string; path: string; body?: unknown; secret?: string | null }> = []
  const polls = [...(script.states ?? [])]
  const fetch = async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, string>) : undefined
    calls.push({ method: init?.method ?? "GET", path, body, secret: new Headers(init?.headers).get("x-rudder-computer-secret") })
    const sealed = async (plain: unknown) => ({ letter: await sealLetter(await newLetterKey(), body!.publicKey!, JSON.stringify(plain)) })
    if (path === "/v1/computer-claims") return Response.json(await sealed({ claimId: "claim-123456789012345678", computerSecret: "secret", expiresAt: 1_000 }))
    if (path === "/v1/computers/self/challenge") return Response.json(await sealed({ nonce: "n-1", expiresAt: 1_000 }))
    if (path === "/v1/computers/self") return Response.json({ account: script.account ?? null })
    if (path === "/v1/computers/self/leave") return new Response(null, { status: script.account ? 204 : 404 })
    if (path.startsWith("/v1/computer-claims/")) return Response.json(polls.shift() ?? { state: "open" })
    return new Response(null, { status: 404 })
  }
  return { calls, fetch: fetch as typeof globalThis.fetch }
}

describe("computer claims", () => {
  test("requestOpensTheSealedLetter", async () => {
    const dir = home()
    const s = service({})
    const claim = await requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac Studio", fetch: s.fetch })
    expect(claim).toEqual({ claimId: "claim-123456789012345678", computerSecret: "secret", expiresAt: 1_000 })
    const key = await loadComputerKey(dir)
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/computer-claims", body: { publicKey: key.publicKey, name: "Mac Studio" } })
  })

  test("loginMovesAccountFile", async () => {
    const dir = home()
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "old", joinedAt: 1 }))
    const s = service({ states: [{ state: "open" }, { state: "accepted", accountId: "acct-b", maskedEmail: "z•••@x.com" }] })
    const claim = await requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac", fetch: s.fetch })
    const seen: string[] = []
    const joined = await watchClaim(claim, { api: "https://api.example", dataDir: dir, fetch: s.fetch, pollMs: 1, now: () => 0 }, (state) => seen.push(state))
    expect(joined).toEqual({ accountId: "acct-b", maskedEmail: "z•••@x.com" })
    const saved = JSON.parse(readFileSync(join(dir, ACCOUNT_FILE), "utf8")) as Record<string, unknown>
    expect(saved.accountId).toBe("acct-b")
    expect(saved.maskedEmail).toBe("z•••@x.com")
    expect(seen).toEqual(["open", "accepted"])
    expect(s.calls.filter((call) => call.path.startsWith("/v1/computer-claims/")).every((call) => call.secret === "secret")).toBe(true)
  })

  test("a cancelled watch cannot write an accepted membership returned by an in-flight response body", async () => {
    const dir = home()
    const previous = JSON.stringify({ accountId: "current", joinedAt: 1 })
    writeFileSync(join(dir, ACCOUNT_FILE), previous)
    const controller = new AbortController()
    const reading = Promise.withResolvers<void>()
    const body = Promise.withResolvers<unknown>()
    const accepted = new Response(null, { status: 200 })
    Object.defineProperty(accepted, "json", { value: () => {
      reading.resolve()
      return body.promise
    } })

    let signal: AbortSignal | null | undefined
    const fetch = (async (_input: string | URL, init?: RequestInit) => {
      signal = init?.signal
      return accepted
    }) as typeof globalThis.fetch
    const states: string[] = []
    const watched = watchClaim({ claimId: "old", computerSecret: "secret", expiresAt: Number.MAX_SAFE_INTEGER },
      { api: "https://api.example", dataDir: dir, fetch, signal: controller.signal }, (state) => states.push(state))
    await reading.promise
    controller.abort()
    expect(signal?.aborted).toBe(true)
    body.resolve({ state: "accepted", accountId: "obsolete" })
    await expect(watched).rejects.toThrow("stopped")
    expect(readFileSync(join(dir, ACCOUNT_FILE), "utf8")).toBe(previous)
    expect(states).toEqual([])
  })

  test("watchStopsWhenTheClaimExpires", async () => {
    const dir = home()
    const s = service({ states: [{ state: "expired" }] })
    const claim = await requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac", fetch: s.fetch })
    await expect(watchClaim(claim, { api: "https://api.example", dataDir: dir, fetch: s.fetch, pollMs: 1, now: () => 0 }, () => {})).rejects.toThrow(/expired/)
    expect(existsSync(join(dir, ACCOUNT_FILE))).toBe(false)
  })

  test("membershipProvesTheKeyWithANonce", async () => {
    const dir = home()
    const s = service({ account: { accountId: "acct-a", maskedEmail: "a•••@x.com" } })
    expect(await currentMembership({ api: "https://api.example", dataDir: dir, fetch: s.fetch })).toEqual({ accountId: "acct-a", maskedEmail: "a•••@x.com" })
    expect(s.calls.map((call) => call.path)).toEqual(["/v1/computers/self/challenge", "/v1/computers/self"])
    expect(s.calls[1]!.body).toMatchObject({ nonce: "n-1" })
  })

  test("logoutDeletesAccountFile", async () => {
    const dir = home()
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-a", joinedAt: 1 }))
    await leaveAccount({ api: "https://api.example", dataDir: dir, fetch: service({ account: { accountId: "acct-a", maskedEmail: "" } }).fetch })
    expect(existsSync(join(dir, ACCOUNT_FILE))).toBe(false)
  })

  test("memberIdIsNullWithoutAccountFile", async () => {
    const dir = home()
    expect(await accountMemberId(dir)).toBeNull()
    expect(existsSync(join(dir, ACCOUNT_KEY_FILE))).toBe(false)
    const key = await loadComputerKey(dir)
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "a", joinedAt: 1 }))
    expect(await accountMemberId(dir)).toEqual({ memberId: await keyIdFor(key.publicKey), publicKey: key.publicKey, maskedEmail: null })
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "a", joinedAt: 2, maskedEmail: "a•••@gmail.com\u202e\n" }))
    expect(await accountMemberId(dir)).toEqual({ memberId: await keyIdFor(key.publicKey), publicKey: key.publicKey, maskedEmail: "a•••@gmail.com" })
  })

  test("watchClaimPersistsNullMaskedEmailForAppleOnlyAndSanitizesBidi", async () => {
    const dir = home()
    const s1 = service({ states: [{ state: "accepted", accountId: "acct-apple", maskedEmail: null }] })
    const c1 = await requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac", fetch: s1.fetch })
    const j1 = await watchClaim(c1, { api: "https://api.example", dataDir: dir, fetch: s1.fetch, pollMs: 1, now: () => 0 }, () => {})
    expect(j1).toEqual({ accountId: "acct-apple", maskedEmail: null })
    const saved1 = JSON.parse(readFileSync(join(dir, ACCOUNT_FILE), "utf8")) as Record<string, unknown>
    expect(Object.hasOwn(saved1, "maskedEmail")).toBe(true)
    expect(saved1.maskedEmail).toBeNull()

    const s2 = service({ states: [{ state: "accepted", accountId: "acct-email", maskedEmail: " \u202ea•••@gmail.com\u0007 " }] })
    const c2 = await requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac", fetch: s2.fetch })
    const j2 = await watchClaim(c2, { api: "https://api.example", dataDir: dir, fetch: s2.fetch, pollMs: 1, now: () => 0 }, () => {})
    expect(j2).toEqual({ accountId: "acct-email", maskedEmail: "a•••@gmail.com" })
    expect(JSON.parse(readFileSync(join(dir, ACCOUNT_FILE), "utf8")).maskedEmail).toBe("a•••@gmail.com")
  })
})

describe("join link", () => {
  test("joinUrlCarriesClaimKeyAndName", async () => {
    const key = await loadComputerKey(home())
    const url = new URL(await joinUrl({ claimId: "c".repeat(22) }, { publicKey: key.publicKey, name: "Mac Studio 工作站" }))
    expect(`${url.origin}${url.pathname}`).toBe(JOIN_URL_BASE)
    expect(JOIN_URL_BASE).toBe("https://rudderagents.com/join")
    expect(url.search).toBe("")
    const frag = new URLSearchParams(url.hash.slice(1))
    expect(frag.get("c")).toBe("c".repeat(22))
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", base64UrlDecode(key.publicKey) as Uint8Array<ArrayBuffer>))
    expect(frag.get("k")).toBe(Buffer.from(digest).subarray(0, 8).toString("hex"))
    expect(frag.get("k")).toMatch(/^[0-9a-f]{16}$/)
    expect(Buffer.from(frag.get("n")!, "base64url").toString("utf8")).toBe("Mac Studio 工作站")
  })
})

test("leaveAccountAcceptsOnlyNotMemberAs404", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-leave-"))
  const computer = await loadComputerKey(dir)
  writeFileSync(join(dir, ACCOUNT_FILE), "{}")
  const answering = (leave: () => Response) =>
    (async (url: string | URL) => {
      const path = new URL(String(url)).pathname
      if (path === "/v1/computers/self/challenge") return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n", expiresAt: 1 })) })
      return leave()
    }) as typeof globalThis.fetch
  for (const bare of [new Response(null, { status: 404 }), Response.json({ error: "not_found" }, { status: 404 })]) {
    await expect(leaveAccount({ api: "https://api.example", dataDir: dir, fetch: answering(() => bare) })).rejects.toThrow("404")
    expect(existsSync(join(dir, ACCOUNT_FILE))).toBe(true)
  }
  await leaveAccount({ api: "https://api.example", dataDir: dir, fetch: answering(() => Response.json({ error: "not_member" }, { status: 404 })) })
  expect(existsSync(join(dir, ACCOUNT_FILE))).toBe(false)
})

describe("watchClaim resilience, clock skew, and key validation", () => {
  test("watchClaim survives consecutive 502 and network errors and finishes accepted on the 3rd poll", async () => {
    const dir = home()
    const key = await loadComputerKey(dir)
    let poll = 0
    const fetch = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname
      if (path === "/v1/computer-claims") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), key.publicKey, JSON.stringify({ claimId: "claim-retry", computerSecret: "secret", expiresAt: 1000 })) })
      }
      poll += 1
      if (poll === 1) return new Response("bad gateway", { status: 502 })
      if (poll === 2) throw new Error("ECONNRESET")
      return Response.json({ state: "accepted", accountId: "acct-retry", maskedEmail: "r@example.com" })
    }) as typeof globalThis.fetch
    const claim = await requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac", fetch })
    const states: string[] = []
    const joined = await watchClaim(claim, { api: "https://api.example", dataDir: dir, fetch, pollMs: 1, now: () => 500 }, (s) => states.push(s))
    expect(joined).toEqual({ accountId: "acct-retry", maskedEmail: "r@example.com" })
    expect(poll).toBe(3)
    expect(states).toEqual(["accepted"])
    expect(JSON.parse(readFileSync(join(dir, ACCOUNT_FILE), "utf8")).accountId).toBe("acct-retry")
  })

  test("watchClaim retries 429 and stops immediately on 401 and 404 with failed kind", async () => {
    const dir = home()
    const key = await loadComputerKey(dir)
    let poll = 0
    const fetch429 = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname
      if (path === "/v1/computer-claims") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), key.publicKey, JSON.stringify({ claimId: "claim-429", computerSecret: "secret", expiresAt: 1000 })) })
      }
      poll += 1
      if (poll === 1) return new Response("slow down", { status: 429 })
      return Response.json({ state: "accepted", accountId: "acct-429", maskedEmail: null })
    }) as typeof globalThis.fetch
    const c429 = await requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac", fetch: fetch429 })
    expect((await watchClaim(c429, { api: "https://api.example", dataDir: dir, fetch: fetch429, pollMs: 1 }, () => {})).accountId).toBe("acct-429")
    expect(poll).toBe(2)

    for (const status of [401, 404]) {
      let count = 0
      const fetchFatal = (async (_url: string | URL) => {
        count += 1
        return new Response(null, { status })
      }) as typeof globalThis.fetch
      let thrown: unknown
      try {
        await watchClaim({ claimId: `c-${status}`, computerSecret: "s", expiresAt: 1000 }, { api: "https://api.example", dataDir: dir, fetch: fetchFatal, pollMs: 1 }, () => {})
      } catch (error) {
        thrown = error
      }
      expect(count).toBe(1)
      expect(thrown).toBeInstanceOf(AccountClaimError)
      expect((thrown as AccountClaimError).kind).toBe("failed")
      expect((thrown as Error).message).toContain(String(status))
    }
  })

  test("watchClaim ignores forward Date.now() +15m skew and tracks monotonic CLAIM_TTL_MS + 5000", async () => {
    const dir = home()
    const ticket = { claimId: "claim-skew", computerSecret: "secret", expiresAt: 1_000_000 }
    const shiftedNow = () => ticket.expiresAt + 15 * 60_000
    let mono = 0
    let polls = 0
    const fetch = (async (_url: string | URL) => {
      polls += 1
      if (polls < 3) return Response.json({ state: "open" })
      if (polls === 3) return Response.json({ state: "accepted", accountId: "acct-skew", maskedEmail: null })
      return Response.json({ state: "open" })
    }) as typeof globalThis.fetch

    const joined = await watchClaim(
      ticket,
      { api: "https://api.example", dataDir: dir, fetch, pollMs: 1, now: shiftedNow, monotonicNow: () => mono },
      () => {},
    )
    expect(joined.accountId).toBe("acct-skew")
    expect(polls).toBe(3)

    let pollsBeforeDeadline = 0
    const openOnly = (async (_url: string | URL) => {
      pollsBeforeDeadline += 1
      if (pollsBeforeDeadline >= 2) mono += CLAIM_TTL_MS + 5_000
      return Response.json({ state: "open" })
    }) as typeof globalThis.fetch
    let thrown: unknown
    try {
      await watchClaim(
        ticket,
        { api: "https://api.example", dataDir: dir, fetch: openOnly, pollMs: 1, now: shiftedNow, monotonicNow: () => mono },
        () => {},
      )
    } catch (error) {
      thrown = error
    }
    expect(pollsBeforeDeadline).toBe(2)
    expect(thrown).toBeInstanceOf(AccountClaimError)
    expect((thrown as AccountClaimError).kind).toBe("expired")
  })

  test("leaveAccount reports left: true on 204 and left: false on 404 not_member", async () => {
    const dir = home()
    const computer = await loadComputerKey(dir)
    const answering = (status: number, body?: unknown) =>
      (async (url: string | URL) => {
        const path = new URL(String(url)).pathname
        if (path === "/v1/computers/self/challenge") return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n", expiresAt: 1 })) })
        return body === undefined ? new Response(null, { status }) : Response.json(body, { status })
      }) as typeof globalThis.fetch
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "a" }))
    expect(await leaveAccount({ api: "https://api.example", dataDir: dir, fetch: answering(204) })).toEqual({ left: true })
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "a" }))
    expect(await leaveAccount({ api: "https://api.example", dataDir: dir, fetch: answering(404, { error: "not_member" }) })).toEqual({ left: false })
  })

  test("accountMemberId rejects symlinked, oversized, and mismatched account-key.json", async () => {
    const dirSym = home()
    const target = join(home(), ACCOUNT_KEY_FILE)
    await loadComputerKey(join(target, ".."))
    writeFileSync(join(dirSym, ACCOUNT_FILE), JSON.stringify({ accountId: "a" }))
    symlinkSync(target, join(dirSym, ACCOUNT_KEY_FILE))
    await expect(accountMemberId(dirSym)).rejects.toThrow()

    const dirBig = home()
    const keyBig = await loadComputerKey(dirBig)
    writeFileSync(join(dirBig, ACCOUNT_FILE), JSON.stringify({ accountId: "a" }))
    writeFileSync(join(dirBig, ACCOUNT_KEY_FILE), `${JSON.stringify({ ...keyBig, pad: "x".repeat(4200) })}\n`)
    await expect(accountMemberId(dirBig)).rejects.toThrow("invalid computer account key")

    const dirMismatch = home()
    const keyOwn = await loadComputerKey(dirMismatch)
    const keyOther = await loadComputerKey(home())
    writeFileSync(join(dirMismatch, ACCOUNT_FILE), JSON.stringify({ accountId: "a" }))
    writeFileSync(join(dirMismatch, ACCOUNT_KEY_FILE), JSON.stringify({ publicKey: keyOther.publicKey, privateKey: keyOwn.privateKey }))
    await expect(accountMemberId(dirMismatch)).rejects.toThrow("invalid computer account key")
  })
})

describe("task D5 hardening: captive portals, redirects, claimId/schema, and 64-char hostnames", () => {
  test("captive portal HTTP 200 HTML, LetterError, and corrupt account-key.json throw AccountClaimError", async () => {
    const dir = home()
    const htmlFetch = (async () => new Response("<html><body>Sign in to Wi-Fi</body></html>", { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof globalThis.fetch
    await expect(requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac", fetch: htmlFetch })).rejects.toBeInstanceOf(AccountClaimError)
    await expect(currentMembership({ api: "https://api.example", dataDir: dir, fetch: htmlFetch })).rejects.toBeInstanceOf(AccountClaimError)

    const badLetterFetch = (async () => Response.json({ letter: "not-a-valid-letter" })) as unknown as typeof globalThis.fetch
    await expect(requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac", fetch: badLetterFetch })).rejects.toBeInstanceOf(AccountClaimError)

    const key = await loadComputerKey(dir)
    const badMembershipFetch = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), key.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: 1 })) })
      }
      return new Response("<html>portal</html>", { status: 200 })
    }) as typeof globalThis.fetch
    await expect(currentMembership({ api: "https://api.example", dataDir: dir, fetch: badMembershipFetch })).rejects.toBeInstanceOf(AccountClaimError)

    const corruptDir = home()
    writeFileSync(join(corruptDir, ACCOUNT_KEY_FILE), "{corrupt")
    await expect(requestClaim({ api: "https://api.example", dataDir: corruptDir, name: "Mac", fetch: htmlFetch })).rejects.toBeInstanceOf(AccountClaimError)
    await expect(currentMembership({ api: "https://api.example", dataDir: corruptDir, fetch: htmlFetch })).rejects.toBeInstanceOf(AccountClaimError)
  })

  test("malformed claimId is rejected in requestClaim, watchClaim, and joinUrl", async () => {
    const dir = home()
    const key = await loadComputerKey(dir)
    for (const badId of ["../x", "a/b", "claim?x=1", "claim#frag", ""]) {
      const badTicketFetch = (async () =>
        Response.json({
          letter: await sealLetter(await newLetterKey(), key.publicKey, JSON.stringify({ claimId: badId, computerSecret: "sec", expiresAt: 1000 })),
        })) as unknown as typeof globalThis.fetch
      await expect(requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac", fetch: badTicketFetch })).rejects.toBeInstanceOf(AccountClaimError)
      await expect(watchClaim({ claimId: badId, computerSecret: "sec", expiresAt: 1000 }, { api: "https://api.example", dataDir: dir, fetch: badTicketFetch }, () => {})).rejects.toBeInstanceOf(AccountClaimError)
      await expect(joinUrl({ claimId: badId }, { publicKey: key.publicKey, name: "Mac" })).rejects.toBeInstanceOf(AccountClaimError)
    }
  })

  test("outbound account fetch calls pass redirect: error", async () => {
    const dir = home()
    await loadComputerKey(dir)
    writeFileSync(join(dir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1", joinedAt: 1 }))
    const redirects: Array<string | undefined> = []
    const s = service({ states: [{ state: "accepted", accountId: "acct-1", maskedEmail: null }], account: { accountId: "acct-1", maskedEmail: "" } })
    const trackingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      redirects.push(init?.redirect)
      const path = new URL(String(input)).pathname
      if (path === "/v1/computers/self/devices") return Response.json({ accountId: "acct-1", revision: 1, devices: [] })
      if (path === "/v1/mailbox" && init?.method === "POST") return Response.json({ id: "m1" }, { status: 201 })
      if (path === "/v1/mailbox") return Response.json({ letters: [] })
      return s.fetch(input as string | URL, init)
    }) as typeof globalThis.fetch

    const claim = await requestClaim({ api: "https://api.example", dataDir: dir, name: "Mac", fetch: trackingFetch })
    await watchClaim(claim, { api: "https://api.example", dataDir: dir, fetch: trackingFetch, pollMs: 1 }, () => {})
    await currentMembership({ api: "https://api.example", dataDir: dir, fetch: trackingFetch })
    await fetchAccountDevices({ api: "https://api.example", dataDir: dir, fetch: trackingFetch })
    const intro = new Introductions({
      api: "https://api.example",
      dataDir: dir,
      fetch: trackingFetch,
      mintPairLink: () => "rudder://pair?token=t",
      announce: () => {},
      devices: { lookup: async () => null },
      approvalRequired: () => false,
    })
    await intro.poll()
    await leaveAccount({ api: "https://api.example", dataDir: dir, fetch: trackingFetch })

    expect(redirects.length).toBeGreaterThanOrEqual(7)
    expect(redirects.every((mode) => mode === "error")).toBe(true)
  })

  test("hostname over 64 chars with .local is trimmed and sanitized to <= 64 chars before requestClaim", async () => {
    const dir = home()
    const s = service({})
    const rawName = `${"long-mac-host-".repeat(6)}end\u001b[2J.local`
    await requestClaim({ api: "https://api.example", dataDir: dir, name: rawName, fetch: s.fetch })
    const sentName = (s.calls[0]?.body as { name?: string })?.name ?? ""
    expect(sentName.length).toBeLessThanOrEqual(64)
    expect(sentName.length).toBeGreaterThan(0)
    expect(sentName).not.toContain(".local")
    expect(sentName).not.toContain("\u001b")

    const emojiName = `${"🚀".repeat(40)}.local`
    await requestClaim({ api: "https://api.example", dataDir: dir, name: emojiName, fetch: s.fetch })
    const sentEmoji = (s.calls[1]?.body as { name?: string })?.name ?? ""
    expect(sentEmoji.length).toBeLessThanOrEqual(64)
    expect(sentEmoji).not.toContain(".local")
  })
})
