import { randomBytes, timingSafeEqual } from "node:crypto"
import { takeCodePoints, type DeviceKind, type DeviceRow, type Store } from "./store"

const PAIRING_TOKEN_KEY = "pairing_token"
const PAIRING_EXPIRES_KEY = "pairing_token_expires_at"
export const PAIRING_TTL_MS = 10 * 60 * 1000
const MAX_INTRODUCTION_TOKENS = 8
const REUSE_INTRODUCTION_MIN_MS = 60_000

export type PairingToken = { token: string; expiresAt: number }

export function mintPairingToken(store: Store, now = Date.now()): PairingToken {
  const minted = { token: randomBytes(16).toString("hex"), expiresAt: now + PAIRING_TTL_MS }
  store.transaction(() => {
    store.setMeta(PAIRING_TOKEN_KEY, minted.token)
    store.setMeta(PAIRING_EXPIRES_KEY, String(minted.expiresAt))
  })
  return minted
}

const introPruneState = new WeakMap<Store, { hasTokens: boolean; nextExpiryAt: number | null }>()

export function invalidateIntroductionPruneCache(store: Store): void {
  introPruneState.delete(store)
}

export function pruneIntroductionTokens(store: Store, now = Date.now()): void {
  let state = introPruneState.get(store)
  if (!state) {
    const row = store.db
      .query<{ min_expires_at: number | null }, []>("SELECT MIN(expires_at) AS min_expires_at FROM introduction_tokens")
      .get()
    const min = row?.min_expires_at ?? null
    state = { hasTokens: min !== null, nextExpiryAt: min }
    introPruneState.set(store, state)
  }
  if (!state.hasTokens || (state.nextExpiryAt !== null && now < state.nextExpiryAt)) return
  store.db.query("DELETE FROM introduction_tokens WHERE expires_at <= ?").run(now)
  const nextRow = store.db
    .query<{ min_expires_at: number | null }, []>("SELECT MIN(expires_at) AS min_expires_at FROM introduction_tokens")
    .get()
  const nextMin = nextRow?.min_expires_at ?? null
  state.hasTokens = nextMin !== null
  state.nextExpiryAt = nextMin
}

export function mintIntroductionToken(store: Store, deadline: number, now = Date.now(), memberId: string | null = null, kind: DeviceKind = "phone"): PairingToken {
  const expiresAt = Math.min(deadline, now + PAIRING_TTL_MS)
  if (!Number.isFinite(expiresAt) || expiresAt <= now) throw Object.assign(new Error("join request expired"), { code: "not_found" })
  const token = randomBytes(16).toString("hex")
  return store.transaction(() => {
    pruneIntroductionTokens(store, now)
    // One live introduction per account device: a repeated connect tap gets the same link back while it has a minute
    // left, so repeated taps cannot use up the cap for everyone else.
    let deleted = 0
    if (memberId !== null) {
      const live = store.db
        .query<{ token: string; expires_at: number }, [string]>("SELECT token, expires_at FROM introduction_tokens WHERE member_id = ? ORDER BY expires_at DESC LIMIT 1")
        .get(memberId)
      if (live && live.expires_at - now >= REUSE_INTRODUCTION_MIN_MS) return { token: live.token, expiresAt: live.expires_at }
      deleted = store.db.query("DELETE FROM introduction_tokens WHERE member_id = ?").run(memberId).changes
    }
    const inserted = store.db.query(
      "INSERT INTO introduction_tokens (token, expires_at, member_id, kind) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM introduction_tokens) < ?",
    ).run(token, expiresAt, memberId, kind, MAX_INTRODUCTION_TOKENS)
    if (inserted.changes !== 1) throw Object.assign(new Error("too many active introduction links; retry when one expires"), { code: "busy" })
    const prev = introPruneState.get(store)
    if (deleted === 0 && prev !== undefined) {
      introPruneState.set(store, {
        hasTokens: true,
        nextExpiryAt: prev.nextExpiryAt !== null ? Math.min(prev.nextExpiryAt, expiresAt) : expiresAt,
      })
    } else {
      const row = store.db
        .query<{ min_expires_at: number | null }, []>("SELECT MIN(expires_at) AS min_expires_at FROM introduction_tokens")
        .get()
      const minExpiry = row?.min_expires_at ?? expiresAt
      introPruneState.set(store, { hasTokens: true, nextExpiryAt: minExpiry })
    }
    return { token, expiresAt }
  })
}

export function introductionTokens(store: Store, now = Date.now()): string[] {
  return store.db.query<{ token: string }, [number]>("SELECT token FROM introduction_tokens WHERE expires_at > ?").all(now).map(({ token }) => token)
}

/** The live introduction tokens a watch may redeem over the relay's `watch.pair` lane; QR and phone tokens never are. */
export function watchIntroductionTokens(store: Store, now = Date.now()): string[] {
  return store.db
    .query<{ token: string }, [number]>("SELECT token FROM introduction_tokens WHERE expires_at > ? AND kind = 'watch'")
    .all(now)
    .map(({ token }) => token)
}

function storedToken(store: Store): PairingToken | null {
  const token = store.getMeta(PAIRING_TOKEN_KEY)
  const expiresAt = Number(store.getMeta(PAIRING_EXPIRES_KEY))
  // A token without an expiry predates the TTL and is treated as expired.
  if (!token || !Number.isFinite(expiresAt) || expiresAt <= 0) return null
  return { token, expiresAt }
}

/** The live token, minting a fresh one when there is none or it has expired. */
/** Whether `token` is still the unexpired pairing token (a relay pairing connection keyed with it may stay open). */
export function pairingTokenIsCurrent(store: Store, token: string | null, now = Date.now()): boolean {
  const stored = storedToken(store)
  if (token === null) return false
  if (stored && now < stored.expiresAt && sameToken(token, stored.token)) return true
  return introductionTokens(store, now).some((candidate) => sameToken(token, candidate))
}

export function currentPairingToken(store: Store, now = Date.now()): PairingToken {
  const stored = storedToken(store)
  if (stored && now < stored.expiresAt) return stored
  return mintPairingToken(store, now)
}

/**
 * `fp` is the SHA-256 of the served certificate's DER as 64 lowercase hex chars; its presence
 * tells the app to use https/wss and pin that certificate. No `fp` means plain http (RUDDER_TLS=0).
 * Each host is its own `host=`, in the order the app tries them (LAN, then MagicDNS); apps that predate
 * multi-host links read the first one only. A null token prints the link without its secret, for logs.
 * `relay` is this computer's relay slot (the relay design notes); apps that predate it ignore it.
 * `relayUrl` is set only when the daemon uses a relay other than the default one, so the phone dials that relay
 * for this computer.
 * `os` (`win32` / `darwin`) lets the phone's pairing-failure page name only that system's firewall; apps that predate
 * it ignore it, and other platforms leave it out.
 * `relayPass` (only with `relay`) is the pairing slot pass (the relay slot pass notes): the pairing connection
 * sends it so strangers cannot push it out of the relay's waiting pool. Base64url and dots, so it needs no escaping.
 */
export function pairUrl(
  hosts: string | string[],
  port: number,
  token: string | null,
  fingerprint: string | null = null,
  expiresAt: number | null = null,
  relaySlot: string | null = null,
  relayUrl: string | null = null,
  os: string | null = null,
  relayPass: string | null = null,
): string {
  const list = typeof hosts === "string" ? [hosts] : hosts
  if (list.length === 0) throw new Error("pairUrl needs at least one host")
  const host = list.map((entry) => `host=${entry}:${port}`).join("&")
  const fp = `${fingerprint ? `&fp=${fingerprint}` : ""}${relaySlot ? `&relay=${relaySlot}` : ""}${relaySlot && relayUrl ? `&relayUrl=${encodeURIComponent(relayUrl)}` : ""}`
  // Unix seconds, between fp and token. Only the app reads it; redeem still uses the stored TTL.
  const exp = expiresAt == null ? "" : `&exp=${Math.floor(expiresAt / 1000)}`
  const system = os === "win32" || os === "darwin" ? `&os=${os}` : ""
  const pass = relaySlot && relayPass ? `&pass=${relayPass}` : ""
  const secret = token ? `&token=${token}` : ""
  return `rudder://pair?${host}${fp}${exp}${system}${pass}${secret}`
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8")
  const b = Buffer.from(expected, "utf8")
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

export const DEVICE_NAME_MAX = 80

const DEVICE_NAME_STRIP = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/** A device name comes from the peer and lands in logs and UI: drop control, format (bidi, zero-width) and line-separator characters, cap the length. */
export function cleanDeviceName(raw: unknown, fallback: string): string {
  const cleaned = String(raw ?? "").slice(0, DEVICE_NAME_MAX * 8).replace(DEVICE_NAME_STRIP, "").trim()
  return takeCodePoints(cleaned, DEVICE_NAME_MAX).text || fallback
}

const DEVICE_IDENTITY = /^[A-Za-z0-9_-]{16,64}$/

/**
 * The phone's install-independent identity for this computer (`deviceIdentity` on a pairing request), or null. Phones
 * send base64url HMAC-SHA256 of a local secret keyed by this computer's TLS fingerprint (43 characters), so the value
 * means nothing to any other computer. Anything that is not 16–64 base64url characters counts as not sent: pairing goes
 * on as it did before the field.
 */
export function cleanDeviceIdentity(raw: unknown): string | null {
  return typeof raw === "string" && DEVICE_IDENTITY.test(raw) ? raw : null
}

export type RedeemPairingOptions = { accountActive?: () => boolean; deviceIdentity?: string | null }

/** Single use: a successful redeem rotates the token, so each printed link pairs one device. */
export function redeemPairing(store: Store, token: string, deviceName: unknown, now = Date.now(), opts?: RedeemPairingOptions) {
  const outcome = store.transaction(() => {
    const stored = storedToken(store)
    const qr = stored !== null && now < stored.expiresAt && sameToken(token, stored.token)
    let memberId: string | null = null
    let kind: DeviceKind = "phone"
    if (!qr) {
      const live = store.db.query<{ token: string; member_id: string | null; kind: string | null }, [number]>("SELECT token, member_id, kind FROM introduction_tokens WHERE expires_at > ?").all(now)
      const introduction = live.find((candidate) => sameToken(token, candidate.token))
      if (!introduction) throw Object.assign(new Error("invalid pairing token"), { code: "pair_invalid" })
      if (introduction.member_id !== null && opts?.accountActive && !opts.accountActive()) {
        // Return a rejection marker so SQLite commits the stale-token DELETE instead of rolling back on throw.
        store.db.query("DELETE FROM introduction_tokens WHERE token = ?").run(introduction.token)
        introPruneState.delete(store)
        return { rejected: true as const }
      }
      const consumed = store.db.query("DELETE FROM introduction_tokens WHERE token = ? AND expires_at > ?").run(introduction.token, now)
      if (consumed.changes !== 1) throw Object.assign(new Error("invalid pairing token"), { code: "pair_invalid" })
      introPruneState.delete(store)
      memberId = introduction.member_id
      kind = introduction.kind === "watch" ? "watch" : "phone"
    }
    const paired = pairDevice(store, deviceName, now, memberId, kind, opts?.deviceIdentity ?? null)
    if (qr) mintPairingToken(store, now)
    return { rejected: false as const, paired: { ...paired, via: qr ? ("qr" as const) : ("introduction" as const) } }
  })
  if (outcome.rejected) throw Object.assign(new Error("invalid pairing token"), { code: "pair_invalid" })
  return outcome.paired
}

/**
 * Adds a paired phone and returns its credentials: the part of a redeem that follows the proof (QR token or the
 * six-digit code). `accountMemberId` is the account device the phone stands for, when it said so: the new row is
 * stamped with it and any earlier row of the same account device is removed in this same transaction (the same
 * account key connecting again supersedes its old credential). `deviceIdentity` (already `cleanDeviceIdentity`d) does
 * the same for any earlier row of this kind paired with that identity: a phone re-paired after a reinstall or a
 * keychain wipe replaces its own row instead of adding one. `replaced` is those removed rows; the caller closes
 * their sockets and keeps them off the wire.
 */
export function pairDevice(
  store: Store,
  deviceName: unknown,
  now = Date.now(),
  accountMemberId: string | null = null,
  kind: DeviceKind = "phone",
  deviceIdentity: string | null = null,
) {
  return store.transaction(() => {
    const device = {
      id: crypto.randomUUID(),
      session_key: randomBytes(32).toString("hex"),
      name: cleanDeviceName(deviceName, kind === WATCH_DEVICE_KIND ? "Apple Watch" : "iPhone"),
      created_at: now,
      push_token: null,
      account_member_id: accountMemberId,
      kind,
      device_identity: deviceIdentity,
    }
    const earlier = new Map<string, DeviceRow>()
    if (accountMemberId) {
      for (const row of store.devicesWithAccountMember()) if (row.account_member_id === accountMemberId) earlier.set(row.id, row)
    }
    if (deviceIdentity) {
      for (const row of store.devicesWithIdentity(deviceIdentity, kind)) earlier.set(row.id, row)
    }
    const replaced: DeviceRow[] = []
    for (const row of earlier.values()) {
      if (kind === "phone") store.reparentWatchInvites(row.id, device.id)
      const removed = store.deleteDevice(row.id)
      if (removed) replaced.push(removed, ...removed.cascaded)
    }
    store.putDevice(device)
    return { deviceId: device.id, sessionKey: device.session_key, replaced }
  })
}

export const WATCH_DEVICE_KIND = "watch"
export const MAX_WATCHES_PER_PHONE = 4

export function kindForPlatform(platform: string | null | undefined): DeviceKind {
  return platform === "watchos" ? WATCH_DEVICE_KIND : "phone"
}

/** A paired phone adds an Apple Watch under itself; the watch has no account member and is capped per phone. */
export function inviteWatch(store: Store, inviter: DeviceRow, name: unknown, now = Date.now()): { deviceId: string; sessionKey: string } {
  if ((inviter.kind ?? "phone") !== "phone") throw Object.assign(new Error("only a phone can invite a watch"), { code: "forbidden" })
  return store.transaction(() => {
    if (store.watchesInvitedBy(inviter.id).length >= MAX_WATCHES_PER_PHONE) {
      throw Object.assign(new Error(`a phone can have at most ${MAX_WATCHES_PER_PHONE} watches`), { code: "busy" })
    }
    const device = {
      id: crypto.randomUUID(),
      session_key: randomBytes(32).toString("hex"),
      name: cleanDeviceName(name, "Apple Watch"),
      created_at: now,
      push_token: null,
      account_member_id: null,
      kind: WATCH_DEVICE_KIND,
      invited_by: inviter.id,
    }
    store.putDevice(device)
    return { deviceId: device.id, sessionKey: device.session_key }
  })
}

/** The device kind of the Mac app on this computer: paired over the owner-only socket, never pushed to. */
export const SELF_DEVICE_KIND = "mac"

/**
 * The owner-only local socket gives this installation the same local Mac credential until explicit revocation.
 * A retry must not invalidate a connection opened by another request or consume the phone's pairing token.
 */
export function selfPair(store: Store, deviceName: string, now = Date.now()) {
  return store.transaction(() => {
    const name = cleanDeviceName(deviceName, "Mac")
    const existing = store.deviceByKind(SELF_DEVICE_KIND)
    if (existing) {
      if (existing.name !== name) store.renameDevice(existing.id, name)
      return { deviceId: existing.id, sessionKey: existing.session_key }
    }
    const device = {
      id: crypto.randomUUID(),
      session_key: randomBytes(32).toString("hex"),
      name,
      created_at: now,
      push_token: null,
      kind: SELF_DEVICE_KIND,
    }
    store.putDevice(device)
    return { deviceId: device.id, sessionKey: device.session_key }
  })
}
