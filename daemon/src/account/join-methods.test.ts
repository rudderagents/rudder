import { expect, test } from "bun:test"
import { FAKE_SPEC } from "../adapter/fake"
import type { AgentAdapter } from "../adapter/types"
import { SessionService } from "../session-service"
import { Store } from "../store"
import { APPROVAL_MIN_DEVICE_AGE_MS } from "./approval"

const adapter: AgentAdapter = { spec: { ...FAKE_SPEC, id: "s", label: "s" }, async reply() {} }

test("paired controllers list and answer join requests through the daemon", async () => {
  const answered: Array<{ id: string; approve: boolean }> = []
  const store = new Store(":memory:")
  store.putDevice({
    id: "old-controller",
    session_key: "old-controller-key",
    name: "iPhone",
    created_at: Date.now() - APPROVAL_MIN_DEVICE_AGE_MS - 60_000,
    push_token: null,
  })
  const service = new SessionService(store, adapter, () => {}, {
    introductions: {
      pending: () => [{ id: "j1", name: "iPad", fingerprint: "0a1b2c3d", computerFingerprint: "11223344" }],
      answer: async (id, approve) => {
        answered.push({ id, approve })
      },
    },
  })
  expect((await service.invoke("device.joinRequests", {}, "1")).result).toEqual({ requests: [{ id: "j1", name: "iPad", fingerprint: "0a1b2c3d", computerFingerprint: "11223344" }] })
  expect((await service.invoke("device.joinAnswer", { id: "j1", approve: true }, "2", { deviceKey: "old-controller-key" })).result).toEqual({ ok: true })
  expect(answered).toEqual([{ id: "j1", approve: true }])
})

test("device.joinAnswer enforces paired caller and 24h too_new guard for both approve and reject", async () => {
  const answered: Array<{ id: string; approve: boolean }> = []
  const store = new Store(":memory:")
  store.putDevice({ id: "young", session_key: "young-key", name: "New iPad", created_at: Date.now() - 60_000, push_token: null })
  const service = new SessionService(store, adapter, () => {}, {
    introductions: {
      pending: () => [{ id: "j1", name: "iPad", fingerprint: "0a1b2c3d", computerFingerprint: "11223344" }],
      answer: async (id, approve) => {
        answered.push({ id, approve })
      },
    },
  })
  expect(await service.invoke("device.joinAnswer", { id: "j1", approve: true }, "no-key")).toMatchObject({ type: "error", error: { code: "forbidden" } })
  expect(await service.invoke("device.joinAnswer", { id: "j1", approve: true }, "young-approve", { deviceKey: "young-key" })).toMatchObject({ type: "error", error: { code: "too_new" } })
  expect(await service.invoke("device.joinAnswer", { id: "j1", approve: false }, "young-reject", { deviceKey: "young-key" })).toMatchObject({ type: "error", error: { code: "too_new" } })
  expect(answered).toEqual([])
})

test("a computer outside any account has no join requests", async () => {
  const service = new SessionService(new Store(":memory:"), adapter, () => {})
  expect((await service.invoke("device.joinRequests", {}, "1")).result).toEqual({ requests: [] })
})
