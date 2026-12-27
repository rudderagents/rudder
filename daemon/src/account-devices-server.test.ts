import { expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeAdapter } from "./adapter/fake"
import { ACCOUNT_FILE, loadComputerKey } from "./account/claim"
import type { AccountDevice } from "./account/device-list"
import { keyIdFor, newLetterKey, sealLetter } from "./account/letter"
import type { PushNotifier, PushPayload } from "./push"
import { invokeFrame } from "./protocol"
import { startServer } from "./server"
import { Store } from "./store"
import { scaled } from "./test-support/wait"

// A device joining the account is announced once to the paired devices, as a push and as an event.

async function member(name: string): Promise<AccountDevice> {
  const key = await newLetterKey()
  return { memberId: await keyIdFor(key.publicKey), publicKey: key.publicKey, name, platform: "ipados", addedAt: 1 }
}

test("aNewAccountDeviceIsAnnouncedOnceToPairedDevices", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rudder-devadded-"))
  writeFileSync(join(dataDir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1", joinedAt: 1 }))
  const computer = await loadComputerKey(dataDir)
  const a = await member("A")
  const b = await member("B")
  let listed: AccountDevice[] = [a]
  const accountFetch = (async (url: string | URL) => {
    const path = new URL(String(url)).pathname
    if (path === "/v1/computers/self/challenge") {
      return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: 1 })) })
    }
    if (path === "/v1/computers/self/devices") return Response.json({ accountId: "acct-1", revision: 1, devices: listed })
    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch
  const pushed: PushPayload[] = []
  const collapse: Array<string | undefined> = []
  const push = {
    gateway: "https://g",
    notify: async () => {},
    notifyEach: async (make: (device: never) => PushPayload, options?: { collapseId?: string }) => {
      pushed.push(make({ id: "d", live_start: null } as never))
      collapse.push(options?.collapseId)
    },
  } as unknown as PushNotifier
  const store = new Store(":memory:")
  const started = startServer({ store, host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), push, account: { api: "https://api.example", dataDir, fetch: accountFetch } })
  const frames: string[] = []
  try {
    const paired = (await (await fetch2(started, "paired")).json()) as { sessionKey: string }
    const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: { authorization: `Bearer ${paired.sessionKey}` } })
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("ws error")))
    })
    ws.addEventListener("message", (event) => frames.push(String(event.data)))
    ws.send(JSON.stringify(invokeFrame("hello-1", "hello", { features: [] })))
    await waitFor(() => frames.length > 0)
    await started.accountDevices!.sync()
    expect(pushed).toHaveLength(0)
    listed = [a, b]
    await started.accountDevices!.sync()
    await waitFor(() => frames.some((f) => f.includes("account.deviceAdded")))
    expect(pushed).toHaveLength(1)
    expect(pushed[0]).toMatchObject({ kind: "deviceAdded", memberId: b.memberId, deviceName: "B", platform: "ipados", title: "New device signed in" })
    expect(collapse).toEqual([`device-${b.memberId}`])
    const events = frames.map((f) => JSON.parse(f) as { type: string; name?: string; payload?: unknown }).filter((f) => f.name === "account.deviceAdded")
    expect(events).toHaveLength(1)
    expect(events[0]!.payload).toEqual({ memberId: b.memberId, name: "B", platform: "ipados" })
    await started.accountDevices!.sync()
    await Bun.sleep(50)
    expect(pushed).toHaveLength(1)
    ws.close()
  } finally {
    started.server.stop(true)
    started.service.stopScheduler()
    started.stopAccountDevices()
  }
})

async function fetch2(started: ReturnType<typeof startServer>, name: string) {
  return fetch(`http://127.0.0.1:${started.server.port}/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: started.pairLink().token, name }),
  })
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

test("pendingRecovery is announced once to paired devices as push and websocket event", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rudder-recalert-srv-"))
  writeFileSync(join(dataDir, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1", joinedAt: 1 }))
  const computer = await loadComputerKey(dataDir)
  const a = await member("A")
  const pendingRecovery = { id: "rec-1", initiatorProvider: "google", createdAt: Date.now(), unlockAt: Date.now() + 7 * 86_400_000, expiresAt: Date.now() + 14 * 86_400_000 }
  let activePendingRecovery: typeof pendingRecovery | undefined
  const accountFetch = (async (url: string | URL) => {
    const path = new URL(String(url)).pathname
    if (path === "/v1/computers/self/challenge") {
      return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: 1 })) })
    }
    if (path === "/v1/computers/self/devices") {
      return Response.json({
        accountId: "acct-1",
        revision: activePendingRecovery ? 2 : 1,
        devices: [a],
        ...(activePendingRecovery ? { pendingRecovery: activePendingRecovery } : {}),
      })
    }
    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch
  const pushed: PushPayload[] = []
  const collapse: Array<string | undefined> = []
  const push = {
    gateway: "https://g",
    notify: async () => {},
    notifyEach: async (make: (device: never) => PushPayload, options?: { collapseId?: string }) => {
      pushed.push(make({ id: "d", live_start: null } as never))
      collapse.push(options?.collapseId)
    },
  } as unknown as PushNotifier
  const started = startServer({ store: new Store(":memory:"), host: "127.0.0.1", port: 0, adapter: createFakeAdapter(), push, account: { api: "https://api.example", dataDir, fetch: accountFetch } })
  const frames: string[] = []
  try {
    const paired = (await (await fetch2(started, "paired")).json()) as { sessionKey: string }
    const ws = new WebSocket(`ws://127.0.0.1:${started.server.port}/v1/ws`, { headers: { authorization: `Bearer ${paired.sessionKey}` } })
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("ws error")))
    })
    ws.addEventListener("message", (event) => frames.push(String(event.data)))
    ws.send(JSON.stringify(invokeFrame("hello-1", "hello", { features: [] })))
    await waitFor(() => frames.length > 0)
    await started.accountDevices!.sync()
    activePendingRecovery = pendingRecovery
    await started.accountDevices!.sync()
    await waitFor(() => frames.some((f) => f.includes("account.recoveryPending")))
    expect(pushed).toHaveLength(1)
    expect(pushed[0]).toMatchObject({ kind: "accountSecurity", recoveryId: "rec-1", title: "Account security alert" })
    expect(collapse).toEqual(["recovery-rec-1-started"])
    const events = frames.map((f) => JSON.parse(f) as { type: string; name?: string; payload?: unknown }).filter((f) => f.name === "account.recoveryPending")
    expect(events).toHaveLength(1)
    expect(events[0]!.payload).toMatchObject({ id: "rec-1", initiatorProvider: "google", milestone: "started" })
    ws.close()
  } finally {
    started.server.stop(true)
    started.service.stopScheduler()
    started.stopAccountDevices()
  }
})
