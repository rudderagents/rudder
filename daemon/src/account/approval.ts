import type { DeviceRow, Store } from "../store"

/**
 * Whether a device the account lists still needs a paired controller's approval before it gets a pairing link
 * (contract C5 step 6). Off by default: a listed device is introduced directly.
 */
export const APPROVAL_META_KEY = "require_device_approval"

/** A device must have been paired to this computer this long before it may change the switch. */
export const APPROVAL_MIN_DEVICE_AGE_MS = 86_400_000

export function approvalRequired(store: Store): boolean {
  return store.getMeta(APPROVAL_META_KEY) === "1"
}

/** Direct local toggle (owner-only local channel or offline database), without waiting 24 hours. */
export function writeApprovalRequired(store: Store, required: boolean): void {
  if (required) store.setMeta(APPROVAL_META_KEY, "1")
  else store.deleteMeta(APPROVAL_META_KEY)
}

function assertEstablishedDevice(caller: DeviceRow, message: string, now = Date.now()): void {
  if (now - caller.created_at < APPROVAL_MIN_DEVICE_AGE_MS) {
    throw Object.assign(new Error(message), { code: "too_new" })
  }
}

/** Throws `{code: "too_new"}` for a caller paired less than a day ago, the Mac app on this computer included. */
export function setApprovalRequired(store: Store, caller: DeviceRow, required: boolean, now = Date.now()): void {
  assertEstablishedDevice(caller, "only a device paired to this computer for at least a day may change device approval", now)
  writeApprovalRequired(store, required)
}

/** Throws `{code: "too_new"}` when a device paired less than a day ago attempts to answer a join request. */
export function assertCanApproveJoin(caller: DeviceRow, now = Date.now()): void {
  assertEstablishedDevice(caller, "only a device paired to this computer for at least a day may answer device join requests", now)
}

/**
 * Prevents a newly paired device (< 24h) from kicking existing devices over remote RPC while an older device exists.
 * Self-revoke stays allowed regardless of device age.
 */
export function assertCanRevokeDevice(store: Store, caller: DeviceRow, targetId: string, now = Date.now()): void {
  if (targetId === caller.id) return
  if (now - caller.created_at >= APPROVAL_MIN_DEVICE_AGE_MS) return
  if (store.listDevices().some((device) => device.id !== caller.id && device.created_at < caller.created_at)) {
    throw Object.assign(
      new Error("only a device paired to this computer for at least a day may revoke another device while an older device exists"),
      { code: "too_new" },
    )
  }
}
