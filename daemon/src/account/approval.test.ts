import { expect, test } from "bun:test"
import type { DeviceRow } from "../store"
import { Store } from "../store"
import {
  APPROVAL_META_KEY,
  APPROVAL_MIN_DEVICE_AGE_MS,
  approvalRequired,
  assertCanApproveJoin,
  assertCanRevokeDevice,
  setApprovalRequired,
  writeApprovalRequired,
} from "./approval"

const HOUR = 3_600_000
const device = (createdAt: number, kind = "phone", id = "d"): DeviceRow => ({ id, session_key: `k-${id}`, name: "iPhone", created_at: createdAt, push_token: null, kind })

test("theSwitchIsOffUntilSomeoneTurnsItOn", () => {
  const store = new Store(":memory:")
  expect(approvalRequired(store)).toBe(false)
  store.setMeta(APPROVAL_META_KEY, "1")
  expect(approvalRequired(store)).toBe(true)
  store.setMeta(APPROVAL_META_KEY, "0")
  expect(approvalRequired(store)).toBe(false)
})

test("aDevicePairedLessThanADayAgoCannotChangeTheSwitch", () => {
  const store = new Store(":memory:")
  const now = 10 * APPROVAL_MIN_DEVICE_AGE_MS
  expect(() => setApprovalRequired(store, device(now - 23 * HOUR), true, now)).toThrow(expect.objectContaining({ code: "too_new" }))
  expect(approvalRequired(store)).toBe(false)
  setApprovalRequired(store, device(now - 25 * HOUR), true, now)
  expect(approvalRequired(store)).toBe(true)
  setApprovalRequired(store, device(now - 25 * HOUR), false, now)
  expect(approvalRequired(store)).toBe(false)
  expect(store.getMeta(APPROVAL_META_KEY)).toBeNull()
})

test("aNewMacDeviceIsAlsoTooNew", () => {
  const store = new Store(":memory:")
  const now = 10 * APPROVAL_MIN_DEVICE_AGE_MS
  expect(() => setApprovalRequired(store, device(now, "mac"), true, now)).toThrow(expect.objectContaining({ code: "too_new" }))
  expect(approvalRequired(store)).toBe(false)
})

test("writeApprovalRequired toggles approval locally without device age wait", () => {
  const store = new Store(":memory:")
  writeApprovalRequired(store, true)
  expect(approvalRequired(store)).toBe(true)
  writeApprovalRequired(store, false)
  expect(approvalRequired(store)).toBe(false)
  expect(store.getMeta(APPROVAL_META_KEY)).toBeNull()
})

test("assertCanApproveJoin blocks devices paired less than 24h ago", () => {
  const now = 10 * APPROVAL_MIN_DEVICE_AGE_MS
  expect(() => assertCanApproveJoin(device(now - 23 * HOUR), now)).toThrow(expect.objectContaining({ code: "too_new" }))
  expect(() => assertCanApproveJoin(device(now, "mac"), now)).toThrow(expect.objectContaining({ code: "too_new" }))
  expect(() => assertCanApproveJoin(device(now - APPROVAL_MIN_DEVICE_AGE_MS), now)).not.toThrow()
})

test("assertCanRevokeDevice enforces 24h guard when another older device exists and allows self-revoke", () => {
  const store = new Store(":memory:")
  const now = 10 * APPROVAL_MIN_DEVICE_AGE_MS
  const older = device(now - 2 * HOUR, "phone", "older")
  const newer = device(now - HOUR, "phone", "newer")
  const established = device(now - 25 * HOUR, "phone", "established")
  store.putDevice(older)
  store.putDevice(newer)
  // Newer (<24h) cannot revoke older or another device while an older device exists.
  expect(() => assertCanRevokeDevice(store, newer, older.id, now)).toThrow(expect.objectContaining({ code: "too_new" }))
  expect(() => assertCanRevokeDevice(store, newer, "nonexistent", now)).toThrow(expect.objectContaining({ code: "too_new" }))
  // Self-revoke is always allowed even when newer than another device.
  expect(() => assertCanRevokeDevice(store, newer, newer.id, now)).not.toThrow()
  // Oldest device (<24h, no older device exists) can revoke newer.
  expect(() => assertCanRevokeDevice(store, older, newer.id, now)).not.toThrow()
  // Device >=24h old can revoke even when an older device exists.
  store.putDevice(established)
  const mid = device(now - APPROVAL_MIN_DEVICE_AGE_MS, "phone", "mid")
  expect(() => assertCanRevokeDevice(store, mid, established.id, now)).not.toThrow()
})
