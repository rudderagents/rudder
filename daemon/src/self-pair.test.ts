// The Mac app on this computer pairs itself over the owner-only socket.
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { type LocalSelfPair, localRequest, localSocketPath } from "./local"
import { currentPairingToken, SELF_DEVICE_KIND, selfPair } from "./pair"
import { PushNotifier } from "./push"
import { invokeFrame } from "./protocol"
import { startServer } from "./server"
import { Store } from "./store"

function boot() {
  const home = mkdtempSync(join(tmpdir(), "rudder-self-pair-"))
  chmodSync(home, 0o700)
  const store = new Store(":memory:")
  const started = startServer({ store, host: "127.0.0.1", port: 0, localSocket: localSocketPath(home) })
  const stop = () => {
    started.local?.stop()
    started.server.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
  return { store, started, socket: localSocketPath(home), port: started.server.port as number, stop }
}

async function invoke(port: number, key: string, method: string, params: Record<string, unknown> = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${key}` } } as never)
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve())
    ws.addEventListener("error", () => reject(new Error("ws error")))
  })
  const frame = await new Promise<Record<string, unknown>>((resolve) => {
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as Record<string, unknown>
      if (frame.id === "self") resolve(frame)
    })
    ws.send(JSON.stringify(invokeFrame("self", method, params)))
  })
  ws.close()
  return frame
}

describe("self pairing", () => {
  test("a Mac device needs no pairing token and leaves the phone's QR code valid", () => {
    const store = new Store(":memory:")
    const before = currentPairingToken(store)
    const paired = selfPair(store, "Mac Studio")
    expect(paired.sessionKey).toHaveLength(64)
    expect(store.deviceByKey(paired.sessionKey)).toMatchObject({ name: "Mac Studio", kind: SELF_DEVICE_KIND })
    expect(currentPairingToken(store)).toEqual(before)
  })

  test("pairing again reuses the earlier Mac key and keeps every phone", () => {
    const store = new Store(":memory:")
    store.putDevice({ id: "p", session_key: "k".repeat(64), name: "iPhone", created_at: 1, push_token: null })
    const first = selfPair(store, "Mac")
    const second = selfPair(store, "Mac")
    expect(second).toEqual(first)
    expect(store.listDevices().map((device) => [device.name, device.kind])).toEqual([
      ["iPhone", "phone"],
      ["Mac", SELF_DEVICE_KIND],
    ])
    expect(store.deviceByKey(first.sessionKey)?.id).toBe(first.deviceId)
  })

  test("/local/pair/self answers on the socket only, with a working device key", async () => {
    const { started, socket, port, stop } = boot()
    try {
      const qr = started.pairLink().token
      expect((await fetch(`http://127.0.0.1:${port}/local/pair/self`, { method: "POST" })).status).toBe(404)
      const answer = await localRequest(socket, "POST", "/local/pair/self", { name: "Mac" })
      expect(answer?.status).toBe(200)
      const body = answer?.body as LocalSelfPair
      expect(body).toMatchObject({ port, fingerprint: null })
      expect(started.pairLink().token).toBe(qr)
      const listed = await invoke(port, body.sessionKey, "session.list")
      expect(listed.type).toBe("result")
      const devices = await localRequest(socket, "GET", "/local/devices")
      const devicesBody = devices?.body as { devices: { kind: string }[] } | undefined
      expect(devicesBody?.devices.map((device) => device.kind)).toEqual([SELF_DEVICE_KIND])
    } finally {
      stop()
    }
  })

  test("overlapping self-pairs leave the connected Mac live until explicit revocation", async () => {
    const { socket, port, stop } = boot()
    try {
      const pair = async () => (await localRequest(socket, "POST", "/local/pair/self", { name: "Mac" }))?.body as LocalSelfPair
      const earlier = await pair()
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${earlier.sessionKey}` } } as never)
      await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()))
      const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)))
      const overlap = await Promise.all([pair(), pair()])
      expect(overlap).toEqual([earlier, earlier])
      const result = await invoke(port, earlier.sessionKey, "session.list")
      expect(result.type).toBe("result")
      expect(ws.readyState).toBe(WebSocket.OPEN)

      const revoked = await localRequest(socket, "POST", "/local/devices/revoke", { target: earlier.deviceId })
      expect(revoked?.status).toBe(200)
      expect(await closed).toBe(4001)
      const newPair = await pair()
      expect(newPair.sessionKey).not.toBe(earlier.sessionKey)
    } finally {
      stop()
    }
  })

  test("the Mac device is never a push target and cannot register one", async () => {
    const { store, socket, port, stop } = boot()
    try {
      const mac = (await localRequest(socket, "POST", "/local/pair/self", { name: "Mac" }))?.body as LocalSelfPair
      const refused = await invoke(port, mac.sessionKey, "device.registerPush", { ticket: "a".repeat(43) })
      expect(refused.type).toBe("error")
      // Even a ticket written by an older build is skipped.
      store.setDevicePushToken(mac.sessionKey, "b".repeat(43))
      const sent: string[] = []
      const fetch = (async (url: string) => {
        sent.push(String(url))
        return new Response("{}")
      }) as unknown as typeof globalThis.fetch
      const push = new PushNotifier(store, { gateway: "https://gateway.invalid", fetch, log: () => {} })
      await push.notify({ kind: "done", sessionId: "s", title: "t", body: "b" } as never)
      expect(sent).toEqual([])
    } finally {
      stop()
    }
  })
})
