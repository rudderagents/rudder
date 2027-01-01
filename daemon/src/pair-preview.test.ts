import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { ACCOUNT_FILE, loadComputerKey } from "./account/claim"
import { keyIdFor, newLetterKey, sealLetter } from "./account/letter"
import { localRequest, localSocketPath } from "./local"
import { startServer } from "./server"
import { Store } from "./store"

// The pair preview (spec 2026-11-24 computer-pairing-redesign §6.2, §6.6): the phone sees which computer it scanned
// before it spends the code; the account member id rides in the pair answer so phones list one row per computer.

function boot(dataDir = mkdtempSync(join(tmpdir(), "rudder-preview-"))) {
  const store = new Store(":memory:")
  const started = startServer({ store, host: "127.0.0.1", port: 0, account: { api: "https://api.example", dataDir } })
  return { started, dataDir, origin: `http://127.0.0.1:${started.server.port}` }
}

const preview = (origin: string, token: string, claim?: string) =>
  fetch(`${origin}/v1/pair/preview?token=${encodeURIComponent(token)}${claim ? `&claim=${claim}` : ""}`)
const pair = (origin: string, token: string) =>
  fetch(`${origin}/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, name: "zy 的 iPhone" }) })

describe("pair preview", () => {
  test("previewIncludesOptionalModelWhenKnown", async () => {
    const { started, origin } = boot()
    const origMachine = started.service.machine.bind(started.service)
    started.service.machine = () => ({ ...origMachine(), model: "Apple M4 Pro" })
    try {
      const { token } = started.pairLink()
      const res = await preview(origin, token!)
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.model).toBe("Apple M4 Pro")
      started.pairWindow.open("terminal")
      const win = (await (await fetch(`${origin}/v1/pair/window`)).json()) as Record<string, unknown>
      expect(win.model).toBe("Apple M4 Pro")
    } finally {
      started.server.stop(true)
    }
  })

  test("previewDoesNotConsumeTheToken", async () => {
    const { started, origin } = boot()
    try {
      const { token } = started.pairLink()
      const res = await preview(origin, token!)
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(typeof body.machine).toBe("string")
      expect(body.claim).toBeUndefined()
      expect(body.accountMemberId).toBeUndefined()
      expect((await pair(origin, token!)).status).toBe(200)
    } finally {
      started.server.stop(true)
    }
  })

  test("previewRejectsAStaleTokenLikePair", async () => {
    const { started, origin } = boot()
    try {
      const res = await preview(origin, "wrong")
      expect(res.status).toBe(401)
      expect((await pair(origin, "wrong")).status).toBe(401)
    } finally {
      started.server.stop(true)
    }
  })

  test("previewNeverEchoesAClaim and says scanned once", async () => {
    const { started, origin } = boot()
    try {
      const { token } = started.pairLink()
      const start = started.pairLobby.events.latest
      expect(((await (await preview(origin, token!, "claim-123456789012345678")).json()) as Record<string, unknown>).claim).toBeUndefined()
      expect(((await (await preview(origin, token!)).json()) as Record<string, unknown>).claim).toBeUndefined()
      expect(started.pairLobby.events.after(start).map((event) => event.kind)).toEqual(["scanned"])
    } finally {
      started.server.stop(true)
    }
  })

  test("pairResultCarriesMemberIdWhenJoined", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rudder-preview-"))
    const key = await loadComputerKey(dataDir)
    writeFileSync(join(dataDir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct", joinedAt: 1, maskedEmail: "a•••@gmail.com" }))
    const { started, origin } = boot(dataDir)
    try {
      const { token } = started.pairLink()
      const shown = (await (await preview(origin, token!)).json()) as Record<string, unknown>
      expect(shown.accountMemberId).toBe(await keyIdFor(key.publicKey))
      expect(shown.accountPublicKey).toBe(key.publicKey)
      expect(shown.accountMaskedEmail).toBeUndefined()
      const start = started.pairLobby.events.latest
      const paired = (await (await pair(origin, token!)).json()) as Record<string, unknown>
      expect(paired.accountMemberId).toBe(await keyIdFor(key.publicKey))
      expect(paired.accountMaskedEmail).toBe("a•••@gmail.com")
      expect(started.pairLobby.events.after(start).map((event) => [event.kind, event.device])).toEqual([["paired", "zy 的 iPhone"], ["rotated", undefined]])
    } finally {
      started.server.stop(true)
    }
  })

  test("pairLinkHasNoAccountClaim", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rudder-preview-"))
    const key = await loadComputerKey(dataDir)
    const fetch = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname
      if (path === "/v1/computer-claims") {
        const plain = { claimId: "claim-123456789012345678", computerSecret: "s", expiresAt: Date.now() + 60_000 }
        return Response.json({ letter: await sealLetter(await newLetterKey(), key.publicKey, JSON.stringify(plain)) })
      }
      return Response.json({ state: "open" })
    }) as typeof globalThis.fetch
    const store = new Store(":memory:")
    chmodSync(dataDir, 0o700)
    const socket = localSocketPath(dataDir)
    const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, account: { api: "https://api.example", dataDir, fetch } })
    const origin = `http://127.0.0.1:${started.server.port}`
    try {
      const start = started.pairLobby.events.latest
      const answer = await localRequest(socket, "POST", "/local/login", {})
      expect(answer?.status).toBe(200)
      const login = answer!.body as { url: string; claimId: string; machine: string }
      expect(login.url.startsWith("https://rudderagents.com/join#c=claim-123456789012345678&k=")).toBe(true)
      expect(login.claimId).toBe("claim-123456789012345678")
      const { token } = started.pairLink()
      expect(started.pairLink().url).not.toContain("claim=")
      expect((await pair(origin, token!)).status).toBe(200)
      const rotated = started.pairLobby.events.after(start).filter((event) => event.kind === "rotated")
      expect(rotated.length).toBeGreaterThan(0)
      expect(JSON.stringify(rotated)).not.toContain("claim=")
    } finally {
      started.server.stop(true)
      started.local?.stop()
      started.service.stopScheduler()
    }
  })
})
