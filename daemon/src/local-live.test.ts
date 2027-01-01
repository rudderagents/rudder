import { afterEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACCOUNT_FILE, ACCOUNT_KEY_FILE, loadComputerKey } from "./account/claim"
import { newLetterKey, sealLetter } from "./account/letter"
import { checkLocalSocket, EVENTS_REQUEST_TIMEOUT_MS, LocalChannelError, localRequest, localSocketPath, refuseIfDaemonRunning, socketIsLive, startLocalControl } from "./local"
import { currentPairingToken, pairDevice } from "./pair"
import { startServer } from "./server"
import { Store } from "./store"

let cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup()
  cleanups = []
})

function tmpDir() {
  return mkdtempSync(join(tmpdir(), "rudder-live-"))
}

function startChannel(dir: string) {
  const store = new Store(join(dir, "test.db"))
  const local = startLocalControl({
    path: join(dir, "rudder.sock"),
    store,
    machine: () => "mac-test",
    pairLink: () => ({ url: "", expiresAt: 0 }),
    rotatePairing: () => ({ url: "", expiresAt: 0 }),
    isConnected: () => false,
    revoke: () => null,
    activity: () => ({ runningTurns: 2, pendingApprovals: 1 }),
  })
  cleanups.push(() => local.stop())
  return local
}

test("a socket with a daemon behind it is live", async () => {
  const local = startChannel(tmpDir())
  expect(await socketIsLive(local.path)).toBe(true)
})

test("a missing socket is not live", async () => {
  expect(await socketIsLive(join(tmpDir(), "none.sock"))).toBe(false)
})

test("a socket left by a killed process is not live", async () => {
  const path = join(tmpDir(), "dead.sock")
  const child = Bun.spawn([process.execPath, "-e", "require('net').createServer().listen(process.argv[1]); console.log('up'); setInterval(() => {}, 1000)", path], {
    stdout: "pipe",
    stderr: "inherit",
  })
  const reader = child.stdout.getReader()
  await reader.read()
  child.kill("SIGKILL")
  await child.exited
  expect(existsSync(path)).toBe(true)
  expect(await socketIsLive(path)).toBe(false)
})

test("a second start on a live data dir is refused and the first channel keeps answering", async () => {
  const dir = tmpDir()
  const local = startChannel(dir)
  await expect(refuseIfDaemonRunning(dir)).rejects.toThrow(/^rudder is already running for /)
  expect((await localRequest(local.path, "GET", "/local/pair"))?.status).toBe(200)
})

test("a data dir with no daemon is not refused", async () => {
  await refuseIfDaemonRunning(tmpDir())
})

test("/local/activity reports running turns and pending approvals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-activity-"))
  const local = startChannel(dir)
  const answer = await localRequest(local.path, "GET", "/local/activity")
  expect(answer).toEqual({ status: 200, body: { runningTurns: 2, pendingApprovals: 1 } })
})

function bootServer() {
  const home = mkdtempSync(join(tmpdir(), "rudder-window-"))
  chmodSync(home, 0o700)
  const store = new Store(":memory:")
  const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: localSocketPath(home) })
  cleanups.push(() => {
    started.local?.stop()
    started.server.stop(true)
    rmSync(home, { recursive: true, force: true })
  })
  return { store, port: started.server.port as number, socket: localSocketPath(home) }
}

test("pairingClosesTheWindow", async () => {
  const { store, port, socket } = bootServer()
  const opened = await localRequest(socket, "POST", "/local/pair/window", { opener: "terminal" })
  expect(opened?.status).toBe(200)
  expect(opened?.body).toMatchObject({ open: true, opener: "terminal" })
  const paired = await fetch(`http://127.0.0.1:${port}/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: currentPairingToken(store).token, name: "iPhone" }),
  })
  expect(paired.status).toBe(200)
  expect((await localRequest(socket, "GET", "/local/pair/window"))?.body).toEqual({ open: false, expiresAt: null, opener: null })
})

test("manualCloseAndUnknownOpener", async () => {
  const { socket } = bootServer()
  const bad = await localRequest(socket, "POST", "/local/pair/window", { opener: "phone" })
  expect(bad?.status).toBe(400)
  expect(bad?.body).toEqual({ error: "opener must be terminal, menubar or onboarding" })
  await localRequest(socket, "POST", "/local/pair/window", { opener: "menubar" })
  const closed = await localRequest(socket, "POST", "/local/pair/window", { open: false })
  expect(closed).toEqual({ status: 200, body: { open: false, expiresAt: null, opener: null } })
})

test("eventsPollOutlivesTheDefaultTimeout", async () => {
  const { socket } = bootServer()
  const started = Date.now()
  const answer = await localRequest(socket, "GET", "/local/pair/events?wait=4000", undefined, EVENTS_REQUEST_TIMEOUT_MS)
  expect(Date.now() - started).toBeGreaterThanOrEqual(3500)
  expect(answer?.body).toMatchObject({ events: [] })
}, 15_000)

test("aFullLengthEventsPollIsNotCutOffBySocketIdle", async () => {
  // E2E-2 issue 1: Bun drops a socket idle for 10 s by default, while one events poll waits up to 25 s.
  const { socket } = bootServer()
  const started = Date.now()
  const answer = await localRequest(socket, "GET", "/local/pair/events", undefined, EVENTS_REQUEST_TIMEOUT_MS)
  expect(Date.now() - started).toBeGreaterThanOrEqual(24_000)
  expect(answer?.status).toBe(200)
  expect(answer?.body).toMatchObject({ events: [] })
}, 40_000)

async function bootAccountServer(leaveStatus: number, notMemberBody = true) {
  const home = mkdtempSync(join(tmpdir(), "rudder-logout-"))
  chmodSync(home, 0o700)
  writeFileSync(join(home, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1", joinedAt: 1 }))
  const computer = await loadComputerKey(home)
  const leaves: string[] = []
  const accountFetch = (async (url: string | URL) => {
    const path = new URL(String(url)).pathname
    if (path === "/v1/computers/self/challenge") {
      return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: 1 })) })
    }
    if (path === "/v1/computers/self/leave") {
      const first = leaves.length === 0
      leaves.push(path)
      if (leaveStatus === 204 && !first) return Response.json({ error: "not_member" }, { status: 404 })
      return leaveStatus === 404 ? (notMemberBody ? Response.json({ error: "not_member" }, { status: 404 }) : new Response(null, { status: 404 })) : new Response(null, { status: leaveStatus })
    }
    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch
  const store = new Store(":memory:")
  store.putDevice({ id: "dev-a", session_key: "key-a", name: "A", created_at: 1, push_token: null, account_member_id: "m-a" })
  store.putDevice({ id: "dev-c", session_key: "key-c", name: "C", created_at: 2, push_token: null })
  store.setMeta("account_devices", JSON.stringify({ accountId: "acct-1", revision: 1, fetchedAt: 1, devices: [] }))
  const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: localSocketPath(home), account: { api: "https://api.example", dataDir: home, fetch: accountFetch } })
  cleanups.push(() => {
    started.local?.stop()
    started.server.stop(true)
    started.service.stopScheduler()
    started.stopAccountDevices()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, store, port: started.server.port as number, socket: localSocketPath(home), leaves }
}

test("localLogoutLeavesAndDisconnectsAccountDevicesOnly", async () => {
  const { home, store, port, socket, leaves } = await bootAccountServer(204)
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: "Bearer key-a" } })
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)))
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve())
    ws.addEventListener("error", () => reject(new Error("ws error")))
  })
  const answer = await localRequest(socket, "POST", "/local/logout", undefined, 15_000)
  expect(answer).toEqual({ status: 200, body: { left: true, revoked: 1 } })
  expect(await closed).toBe(4001)
  expect(store.listDevices().map((d) => d.id)).toEqual(["dev-c"])
  expect(existsSync(join(home, ACCOUNT_FILE))).toBe(false)
  expect(store.getMeta("account_devices")).toBeFalsy()
  expect(leaves).toHaveLength(1)
  // Already out of the account: server replies 404 not_member, so left is false.
  expect(await localRequest(socket, "POST", "/local/logout", undefined, 15_000)).toEqual({ status: 200, body: { left: false, revoked: 0 } })
  expect(leaves).toHaveLength(2)
})

test("logoutServiceErrorChangesNothing", async () => {
  const { home, store, socket } = await bootAccountServer(500)
  const answer = await localRequest(socket, "POST", "/local/logout", undefined, 15_000)
  expect(answer?.status).toBe(502)
  expect(answer?.body).toMatchObject({ error: expect.any(String) })
  expect(store.listDevices().map((d) => d.id)).toEqual(["dev-a", "dev-c"])
  expect(existsSync(join(home, ACCOUNT_FILE))).toBe(true)
  expect(store.getMeta("account_devices")).toBeTruthy()
})

test("logoutOfAnAccountTheServiceNoLongerKnowsStillCleansUp", async () => {
  const { home, store, socket } = await bootAccountServer(404)
  expect(await localRequest(socket, "POST", "/local/logout", undefined, 15_000)).toEqual({ status: 200, body: { left: true, revoked: 1 } })
  expect(store.listDevices().map((d) => d.id)).toEqual(["dev-c"])
  expect(existsSync(join(home, ACCOUNT_FILE))).toBe(false)
})

test("logoutBareNotFoundIsAnErrorAndChangesNothing", async () => {
  const { home, store, socket } = await bootAccountServer(404, false)
  expect((await localRequest(socket, "POST", "/local/logout", undefined, 15_000))?.status).toBe(502)
  expect(store.listDevices().map((d) => d.id)).toEqual(["dev-a", "dev-c"])
  expect(existsSync(join(home, ACCOUNT_FILE))).toBe(true)
  expect(store.getMeta("account_devices")).toBeTruthy()
})

async function expectLocalTimeout(run: () => Promise<unknown>) {
  try {
    await run()
    throw new Error("expected LocalChannelError timeout")
  } catch (error) {
    expect(error).toBeInstanceOf(LocalChannelError)
    expect((error as Error).message).toMatch(/timed out/i)
  }
}

test("localRequest throws LocalChannelError with timeout context when the daemon hangs", async () => {
  const dir = tmpDir()
  chmodSync(dir, 0o700)
  const path = join(dir, "hang.sock")
  const hung = Bun.serve({
    unix: path,
    fetch: () => new Promise(() => {}),
  })
  chmodSync(path, 0o600)
  cleanups.push(() => {
    hung.stop(true)
    rmSync(dir, { recursive: true, force: true })
  })
  await expectLocalTimeout(() => localRequest(path, "POST", "/local/login", undefined, 40))
})

test("localRequest throws LocalChannelError when a response body stalls past timeoutMs", async () => {
  const dir = tmpDir()
  chmodSync(dir, 0o700)
  const path = join(dir, "stall-body.sock")
  const hung = Bun.serve({
    unix: path,
    fetch: () => new Response(new ReadableStream({ start() {} }), { status: 200 }),
  })
  chmodSync(path, 0o600)
  cleanups.push(() => {
    hung.stop(true)
    rmSync(dir, { recursive: true, force: true })
  })
  await expectLocalTimeout(() => localRequest(path, "GET", "/local/pair", undefined, 40))
})

test("localRequest throws LocalChannelError on AbortError", async () => {
  const local = startChannel(tmpDir())
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    throw new DOMException("aborted", "AbortError")
  }) as unknown as typeof fetch
  try {
    await expectLocalTimeout(() => localRequest(local.path, "GET", "/local/pair", undefined, 40))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("/local/approval reads and toggles approval on day 0 without waiting 24 hours", async () => {
  const { socket, store } = bootServer()
  expect(await localRequest(socket, "GET", "/local/approval")).toEqual({ status: 200, body: { required: false } })
  expect(await localRequest(socket, "POST", "/local/approval", null)).toMatchObject({ status: 400 })
  expect(await localRequest(socket, "POST", "/local/approval", { required: "yes" })).toMatchObject({ status: 400 })
  expect(await localRequest(socket, "POST", "/local/approval", { required: true })).toEqual({ status: 200, body: { required: true } })
  expect(store.getMeta("require_device_approval")).toBe("1")
  expect(await localRequest(socket, "GET", "/local/approval")).toEqual({ status: 200, body: { required: true } })
  expect(await localRequest(socket, "POST", "/local/approval", { required: false })).toEqual({ status: 200, body: { required: false } })
  expect(store.getMeta("require_device_approval")).toBeNull()
})

test("checkLocalSocket rejects group/world-accessible directory and socket permissions", async () => {
  const dir = tmpDir()
  chmodSync(dir, 0o700)
  const path = join(dir, "perm.sock")
  const srv = Bun.serve({ unix: path, fetch: () => new Response("") })
  cleanups.push(() => {
    srv.stop(true)
    rmSync(dir, { recursive: true, force: true })
  })

  for (const dirMode of [0o750, 0o755, 0o710]) {
    chmodSync(dir, dirMode)
    expect(() => checkLocalSocket(path)).toThrow(LocalChannelError)
  }
  chmodSync(dir, 0o700)

  for (const sockMode of [0o640, 0o644, 0o660, 0o666]) {
    chmodSync(path, sockMode)
    expect(() => checkLocalSocket(path)).toThrow(LocalChannelError)
  }
  chmodSync(path, 0o600)
  expect(checkLocalSocket(path)).toBe(true)

  // Symlinked directory (even with 0700 mode or pointing to a 0700 dir), non-directory parent (0700), and symlinked socket must all be rejected.
  const parent = tmpDir()
  const symDir = join(parent, "sym-dir")
  symlinkSync(dir, symDir)
  if (process.platform === "darwin") Bun.spawnSync(["chmod", "-h", "700", symDir])
  const fileParent = join(parent, "not-a-dir")
  writeFileSync(fileParent, "")
  chmodSync(fileParent, 0o700)
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }))
  expect(() => checkLocalSocket(join(symDir, "perm.sock"))).toThrow("must be a directory")
  expect(() => checkLocalSocket(join(fileParent, "perm.sock"))).toThrow("must be a directory")

  const symSock = join(dir, "sym.sock")
  symlinkSync(path, symSock)
  expect(() => checkLocalSocket(symSock)).toThrow(LocalChannelError)
})

test("POST /local/login/cancel aborts active claim polling and POST /local/logout { local: true } skips remote service", async () => {
  const home = mkdtempSync(join(tmpdir(), "rudder-d5-local-"))
  chmodSync(home, 0o700)
  writeFileSync(join(home, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1", joinedAt: 1 }))
  const computer = await loadComputerKey(home)
  let pollSignal: AbortSignal | undefined
  let leaveCalls = 0
  const pollStarted = Promise.withResolvers<void>()
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname
    if (path === "/v1/computer-claims") {
      return Response.json({
        letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ claimId: "claim-cancel", computerSecret: "sec", expiresAt: Date.now() + 60_000 })),
      })
    }
    if (path === "/v1/computer-claims/claim-cancel") {
      pollSignal = init?.signal ?? undefined
      pollStarted.resolve()
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      })
    }
    if (path === "/v1/computers/self/leave") {
      leaveCalls += 1
      return new Response("down", { status: 500 })
    }
    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch

  const store = new Store(":memory:")
  store.putDevice({ id: "dev-a", session_key: "key-a", name: "Account Phone", created_at: 1, push_token: null, account_member_id: "m-a" })
  store.putDevice({ id: "dev-c", session_key: "key-c", name: "QR Phone", created_at: 2, push_token: null })
  const socket = localSocketPath(home)
  const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, account: { api: "https://api.example", dataDir: home, fetch: fetchImpl } })
  cleanups.push(() => {
    started.stopAccountDevices()
    started.local?.stop()
    started.server.stop(true)
    rmSync(home, { recursive: true, force: true })
  })

  const devicesRes = await localRequest(socket, "GET", "/local/devices")
  expect(devicesRes?.body).toMatchObject({
    devices: [
      { id: "dev-a", origin: "account" },
      { id: "dev-c", origin: "paired" },
    ],
  })

  const loginRes = await localRequest(socket, "POST", "/local/login")
  expect(loginRes?.status).toBe(200)
  const after = (loginRes?.body as { eventsAfter: number } | undefined)?.eventsAfter ?? 0
  await pollStarted.promise

  // Wrong claimId does not cancel the active claim.
  expect(await localRequest(socket, "POST", "/local/login/cancel", { claimId: "other-claim" })).toEqual({ status: 200, body: { cancelled: false } })
  expect(pollSignal?.aborted).toBe(false)

  // Matching claimId cancels polling and emits a claimId-tagged failed event.
  expect(await localRequest(socket, "POST", "/local/login/cancel", { claimId: "claim-cancel" })).toEqual({ status: 200, body: { cancelled: true } })
  expect(pollSignal?.aborted).toBe(true)
  expect(started.pairLobby.events.after(after)).toEqual([{ seq: after + 1, kind: "failed", claimId: "claim-cancel", reason: "cancelled" }])

  // Local-only logout skips remote leave and clears local account state & account devices only.
  expect(await localRequest(socket, "POST", "/local/logout", { local: true })).toEqual({ status: 200, body: { left: true, revoked: 1 } })
  expect(leaveCalls).toBe(0)
  expect(existsSync(join(home, ACCOUNT_FILE))).toBe(false)
  expect(store.listDevices().map((d) => d.id)).toEqual(["dev-c"])
})

test("localAccountReturnsNullWithoutMintingKeyWhenKeyFileMissing", async () => {
  const home = mkdtempSync(join(tmpdir(), "rudder-acct-nokey-"))
  chmodSync(home, 0o700)
  let fetchCount = 0
  const accountFetch = (async (_url: string | URL) => {
    fetchCount += 1
    return new Response(null, { status: 500 })
  }) as typeof globalThis.fetch
  const store = new Store(":memory:")
  const socket = localSocketPath(home)
  const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, account: { api: "https://api.example", dataDir: home, fetch: accountFetch } })
  cleanups.push(() => {
    started.stopAccountDevices()
    started.local?.stop()
    started.server.stop(true)
    rmSync(home, { recursive: true, force: true })
  })

  expect(await localRequest(socket, "GET", "/local/account")).toEqual({
    status: 200,
    body: { account: null, localAccountId: null, pendingLeaveAccountId: null },
  })
  expect(fetchCount).toBe(0)
  expect(existsSync(join(home, ACCOUNT_KEY_FILE))).toBe(false)
})

test("localAccountQueriesMembershipAndSupportsLocalOnly", async () => {
  const home = mkdtempSync(join(tmpdir(), "rudder-acct-query-"))
  chmodSync(home, 0o700)
  writeFileSync(join(home, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1", joinedAt: 1 }))
  const computer = await loadComputerKey(home)
  let fetchCount = 0
  let failUpstream = false
  const initialDevicesDone = Promise.withResolvers<void>()
  const initialMailboxDone = Promise.withResolvers<void>()
  const accountFetch = (async (url: string | URL) => {
    fetchCount += 1
    const path = new URL(String(url)).pathname
    if (failUpstream) return new Response("down", { status: 500 })
    if (path === "/v1/computers/self/challenge") {
      return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
    }
    if (path === "/v1/computers/self") {
      return Response.json({ account: { accountId: "acct-1", maskedEmail: "a***@example.com" } })
    }
    if (path === "/v1/computers/self/devices") {
      initialDevicesDone.resolve()
      return Response.json({ accountId: "acct-1", revision: 1, devices: [] })
    }
    if (path === "/v1/mailbox") {
      initialMailboxDone.resolve()
      return Response.json({ letters: [] })
    }
    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch

  const store = new Store(":memory:")
  const socket = localSocketPath(home)
  const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, account: { api: "https://api.example", dataDir: home, fetch: accountFetch } })
  const unconfigured = bootServer()
  cleanups.push(() => {
    started.stopAccountDevices()
    started.local?.stop()
    started.server.stop(true)
    rmSync(home, { recursive: true, force: true })
  })
  // Wait for startup background sync so the local-only fetchCount assertion is isolated from it.
  await Promise.all([initialDevicesDone.promise, initialMailboxDone.promise])

  // Unconfigured account service returns 501.
  expect((await localRequest(unconfigured.socket, "GET", "/local/account"))?.status).toBe(501)

  // Default call verifies membership via upstream.
  expect(await localRequest(socket, "GET", "/local/account")).toEqual({
    status: 200,
    body: {
      account: { accountId: "acct-1", maskedEmail: "a***@example.com" },
      localAccountId: "acct-1",
      pendingLeaveAccountId: null,
    },
  })

  // ?source=local makes 0 upstream fetches and returns local-only fields.
  const beforeLocal = fetchCount
  expect(await localRequest(socket, "GET", "/local/account?source=local")).toEqual({
    status: 200,
    body: { localAccountId: "acct-1", pendingLeaveAccountId: null },
  })
  expect(fetchCount).toBe(beforeLocal)

  // Upstream failure returns 502.
  failUpstream = true
  expect((await localRequest(socket, "GET", "/local/account"))?.status).toBe(502)
  expect((await localRequest(socket, "POST", "/local/logout", { local: true, pendingLeaveAccountId: 123 }))?.status).toBe(400)
})

test("localLogoutWithPendingLeaveSuppressesStartupAutoHeal", async () => {
  const home = mkdtempSync(join(tmpdir(), "rudder-pending-heal-"))
  chmodSync(home, 0o700)
  writeFileSync(join(home, ACCOUNT_FILE), JSON.stringify({ accountId: "acct-1", joinedAt: 1 }))
  const computer = await loadComputerKey(home)
  const makeFetch = (log: string[]) =>
    (async (url: string | URL) => {
      const path = new URL(String(url)).pathname
      log.push(path)
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
      }
      if (path === "/v1/computers/self") {
        return Response.json({ account: { accountId: "acct-1", maskedEmail: "a***@example.com" } })
      }
      if (path === "/v1/computers/self/leave") {
        return new Response("offline", { status: 503 })
      }
      if (path === "/v1/computers/self/devices") {
        return Response.json({ accountId: "acct-1", revision: 1, devices: [] })
      }
      if (path === "/v1/mailbox") {
        return Response.json({ letters: [] })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch

  const store = new Store(":memory:")
  pairDevice(store, "Account Phone", 1, "m-a")
  pairDevice(store, "QR Phone", 2)
  const socket = localSocketPath(home)
  const firstPaths: string[] = []
  const first = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, account: { api: "https://api.example", dataDir: home, fetch: makeFetch(firstPaths) } })

  expect(await localRequest(socket, "POST", "/local/logout", { local: true, pendingLeaveAccountId: "acct-1" })).toEqual({
    status: 200,
    body: { left: true, revoked: 1 },
  })
  expect(existsSync(join(home, ACCOUNT_FILE))).toBe(false)
  expect(store.listDevices().map((d) => d.name)).toEqual(["QR Phone"])
  expect(store.getMeta("pending_account_leave")).toBe("acct-1")

  first.stopAccountDevices()
  first.local?.stop()
  first.server.stop(true)

  const secondPaths: string[] = []
  const second = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, account: { api: "https://api.example", dataDir: home, fetch: makeFetch(secondPaths) } })
  cleanups.push(() => {
    second.stopAccountDevices()
    second.local?.stop()
    second.server.stop(true)
    rmSync(home, { recursive: true, force: true })
  })

  const healDeadline = Date.now() + 2000
  while (!secondPaths.includes("/v1/computers/self/leave") && Date.now() < healDeadline) {
    await Bun.sleep(20)
  }
  expect(secondPaths).toContain("/v1/computers/self/leave")
  expect(existsSync(join(home, ACCOUNT_FILE))).toBe(false)
  expect(secondPaths).not.toContain("/v1/computers/self/devices")
  expect(secondPaths).not.toContain("/v1/mailbox")
  expect(store.getMeta("pending_account_leave")).toBe("acct-1")
  expect(await localRequest(socket, "GET", "/local/account?source=local")).toEqual({
    status: 200,
    body: { localAccountId: null, pendingLeaveAccountId: "acct-1" },
  })
})

test("pendingLeaveRetryLeavesMatchingAccountAndSkipsReboundAccount", async () => {
  async function runScenario(upstreamAccountId: string) {
    const home = mkdtempSync(join(tmpdir(), "rudder-pending-retry-"))
    chmodSync(home, 0o700)
    const computer = await loadComputerKey(home)
    let online = false
    let leaveCalls = 0
    let netState = "down"
    const accountFetch = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname
      if (!online) throw new TypeError("offline")
      if (path === "/v1/computers/self/challenge") {
        return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
      }
      if (path === "/v1/computers/self") {
        return Response.json({ account: { accountId: upstreamAccountId, maskedEmail: `${upstreamAccountId}@example.com` } })
      }
      if (path === "/v1/computers/self/leave") {
        leaveCalls += 1
        return new Response(null, { status: 204 })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch

    const store = new Store(":memory:")
    store.setMeta("pending_account_leave", "acct-1")
    const socket = localSocketPath(home)
    const started = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      localSocket: socket,
      account: { api: "https://api.example", dataDir: home, fetch: accountFetch },
      netWatch: { intervalMs: 20, read: () => netState },
    })
    cleanups.push(() => {
      started.stopAccountDevices()
      started.local?.stop()
      started.server.stop(true)
      rmSync(home, { recursive: true, force: true })
    })

    // Initially offline: pending_account_leave stays persisted.
    await Bun.sleep(60)
    expect(store.getMeta("pending_account_leave")).toBe("acct-1")
    expect(leaveCalls).toBe(0)

    // Back online with a network change event: retry executes.
    online = true
    netState = "en0/192.168.1.10"
    const deadline = Date.now() + 2000
    while (store.getMeta("pending_account_leave") !== null && Date.now() < deadline) {
      await Bun.sleep(20)
    }
    return { leaveCalls, pending: store.getMeta("pending_account_leave"), accountFileExists: existsSync(join(home, ACCOUNT_FILE)) }
  }

  expect(await runScenario("acct-1")).toEqual({ leaveCalls: 1, pending: null, accountFileExists: false })
  expect(await runScenario("acct-2")).toEqual({ leaveCalls: 0, pending: null, accountFileExists: false })
})

test("remoteLogoutAndLoginClaimClearPendingLeave", async () => {
  const home = mkdtempSync(join(tmpdir(), "rudder-pending-clear-"))
  chmodSync(home, 0o700)
  const computer = await loadComputerKey(home)
  const accountFetch = (async (url: string | URL) => {
    const path = new URL(String(url)).pathname
    if (path === "/v1/computers/self/challenge") {
      return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
    }
    if (path === "/v1/computers/self/leave") {
      return new Response(null, { status: 204 })
    }
    if (path === "/v1/computer-claims") {
      return Response.json({
        letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ claimId: "claim-clear", computerSecret: "sec", expiresAt: Date.now() + 60_000 })),
      })
    }
    if (path === "/v1/computer-claims/claim-clear") {
      return Response.json({ state: "accepted", accountId: "acct-2", maskedEmail: "b***@example.com" })
    }
    if (path === "/v1/computers/self/devices") {
      return Response.json({ accountId: "acct-2", revision: 1, devices: [] })
    }
    if (path === "/v1/mailbox") {
      return Response.json({ letters: [] })
    }
    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch

  const store = new Store(":memory:")
  const socket = localSocketPath(home)
  const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: socket, account: { api: "https://api.example", dataDir: home, fetch: accountFetch } })
  cleanups.push(() => {
    started.stopAccountDevices()
    started.local?.stop()
    started.server.stop(true)
    rmSync(home, { recursive: true, force: true })
  })

  // Case 1: successful remote POST /local/logout clears pending_account_leave.
  store.setMeta("pending_account_leave", "acct-1")
  expect(await localRequest(socket, "POST", "/local/logout", undefined, 15_000)).toEqual({ status: 200, body: { left: true, revoked: 0 } })
  expect(store.getMeta("pending_account_leave")).toBeNull()

  // Case 2: accepted POST /local/login claim clears pending_account_leave.
  store.setMeta("pending_account_leave", "acct-1")
  const loginRes = await localRequest(socket, "POST", "/local/login")
  expect(loginRes?.status).toBe(200)
  const deadline = Date.now() + 2000
  while (store.getMeta("pending_account_leave") !== null && Date.now() < deadline) {
    await Bun.sleep(20)
  }
  expect(store.getMeta("pending_account_leave")).toBeNull()
})

test("retryPendingLeaveSkipsActiveLoginWatchAndResumesAfterCancel", async () => {
  const home = mkdtempSync(join(tmpdir(), "rudder-pending-login-"))
  chmodSync(home, 0o700)
  const computer = await loadComputerKey(home)
  let online = false
  let leaveCalls = 0
  let netState = "down"
  const pollStarted = Promise.withResolvers<void>()
  const accountFetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname
    if (path === "/v1/computer-claims") {
      return Response.json({
        letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ claimId: "claim-active", computerSecret: "sec", expiresAt: Date.now() + 60_000 })),
      })
    }
    if (path === "/v1/computer-claims/claim-active") {
      pollStarted.resolve()
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      })
    }
    if (!online) throw new TypeError("offline")
    if (path === "/v1/computers/self/challenge") {
      return Response.json({ letter: await sealLetter(await newLetterKey(), computer.publicKey, JSON.stringify({ nonce: "n-1", expiresAt: Date.now() + 60_000 })) })
    }
    if (path === "/v1/computers/self") {
      return Response.json({ account: { accountId: "acct-1", maskedEmail: "a***@example.com" } })
    }
    if (path === "/v1/computers/self/leave") {
      leaveCalls += 1
      return new Response(null, { status: 204 })
    }
    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch

  const store = new Store(":memory:")
  store.setMeta("pending_account_leave", "acct-1")
  const socket = localSocketPath(home)
  const started = startServer({
    store,
    host: "127.0.0.1",
    port: 0,
    localSocket: socket,
    account: { api: "https://api.example", dataDir: home, fetch: accountFetch },
    netWatch: { intervalMs: 20, read: () => netState },
  })
  cleanups.push(() => {
    started.stopAccountDevices()
    started.local?.stop()
    started.server.stop(true)
    rmSync(home, { recursive: true, force: true })
  })

  await Bun.sleep(40)
  expect(store.getMeta("pending_account_leave")).toBe("acct-1")
  expect(leaveCalls).toBe(0)

  expect((await localRequest(socket, "POST", "/local/login"))?.status).toBe(200)
  await pollStarted.promise

  // Network returns while loginWatch is active: retryPendingLeave must not leave.
  online = true
  netState = "en0/192.168.1.10"
  await Bun.sleep(80)
  expect(leaveCalls).toBe(0)
  expect(store.getMeta("pending_account_leave")).toBe("acct-1")

  // Once loginWatch is cancelled, retryPendingLeave resumes on the next network recovery event.
  expect(await localRequest(socket, "POST", "/local/login/cancel", { claimId: "claim-active" })).toEqual({
    status: 200,
    body: { cancelled: true },
  })
  netState = "en0/192.168.1.11"
  const deadline = Date.now() + 2000
  while (store.getMeta("pending_account_leave") !== null && Date.now() < deadline) {
    await Bun.sleep(20)
  }
  expect(leaveCalls).toBe(1)
  expect(store.getMeta("pending_account_leave")).toBeNull()
})
