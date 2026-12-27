import { rmSync } from "node:fs"
import { join } from "node:path"
import { APP_VERSION } from "../config"
import type { DeviceRow, Store } from "../store"
import { ACCOUNT_FILE, base64UrlDecode, invalidateAccountFileCache, loadComputerKey, readAccountId, readAccountIdAsync } from "./claim"
import { challengeNonce } from "./computer-claim"
import { keyIdFor } from "./letter"

/**
 * The devices the account says belong to it (contract C4, computer side). A pairing made through the account keeps
 * `account_member_id`; when the account no longer lists that member, the pairing is revoked within one poll.
 * Only a clear "this computer is not in the account" answer ever takes devices away; a failed read changes nothing.
 */

export const ACCOUNT_DEVICES_POLL_MS = 60_000
export const CACHE_KEY = "account_devices"
export const RECOVERY_ALERT_KEY = "account_recovery_alerted"
const DAY_MS = 86_400_000
const MIN_FORCED_REFRESH_MS = 5000
const REQUEST_TIMEOUT_MS = 15_000

export type AccountDevice = { memberId: string; publicKey: string; name: string; platform: string | null; addedAt: number }
export type PendingRecoveryNotice = { id: string; initiatorProvider: string; createdAt: number; unlockAt: number; expiresAt: number }
export type RecoveryMilestone = "started" | "day3" | "day6"
export type DeviceListResult =
  | { kind: "list"; accountId: string; revision: number; devices: AccountDevice[]; skipped?: string[]; pendingRecovery?: PendingRecoveryNotice }
  | { kind: "notMember" }
  | { kind: "failed"; reason: string }

type AlertedRecovery = { id: string; milestones: RecoveryMilestone[] }

type Deps = { api: string; dataDir: string; fetch?: typeof globalThis.fetch }
/** `startedAt`: when the request behind this list was sent; anything registered before then is in it. */
type Cache = { accountId: string; revision: number; fetchedAt: number; startedAt?: number; devices: AccountDevice[] }

const failed = (reason: string): DeviceListResult => ({ kind: "failed", reason })

/**
 * Entries that do not check out (a key that is not 32 bytes in canonical base64url, or a member id that is not that
 * key's) are skipped and named in `skipped`, so one bad row neither voids the list nor revokes the device it names.
 */
async function parseDevices(raw: unknown): Promise<{ devices: AccountDevice[]; skipped: string[] } | null> {
  if (!Array.isArray(raw)) return null
  const devices: AccountDevice[] = []
  const skipped: string[] = []
  for (const entry of raw) {
    const { memberId, publicKey, name, platform, addedAt } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>
    const bytes = typeof publicKey === "string" ? base64UrlDecode(publicKey) : new Uint8Array()
    const valid =
      typeof memberId === "string" &&
      typeof publicKey === "string" &&
      typeof name === "string" &&
      bytes.length === 32 &&
      Buffer.from(bytes).toString("base64url") === publicKey &&
      (await keyIdFor(publicKey)) === memberId
    if (!valid) {
      skipped.push(typeof memberId === "string" ? memberId : "(no member id)")
      continue
    }
    devices.push({ memberId, publicKey, name, platform: typeof platform === "string" ? platform : null, addedAt: typeof addedAt === "number" ? addedAt : 0 })
  }
  return { devices, skipped }
}

function parsePendingRecovery(raw: unknown): PendingRecoveryNotice | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const entry = raw as Record<string, unknown>
  if (
    typeof entry.id !== "string" ||
    entry.id.length === 0 ||
    typeof entry.initiatorProvider !== "string" ||
    entry.initiatorProvider.length === 0 ||
    typeof entry.createdAt !== "number" ||
    !Number.isFinite(entry.createdAt) ||
    typeof entry.unlockAt !== "number" ||
    !Number.isFinite(entry.unlockAt) ||
    typeof entry.expiresAt !== "number" ||
    !Number.isFinite(entry.expiresAt)
  ) {
    return undefined
  }
  return {
    id: entry.id,
    initiatorProvider: entry.initiatorProvider,
    createdAt: entry.createdAt,
    unlockAt: entry.unlockAt,
    expiresAt: entry.expiresAt,
  }
}

export async function fetchAccountDevices(deps: Deps): Promise<DeviceListResult> {
  const doFetch = deps.fetch ?? globalThis.fetch
  try {
    const key = await loadComputerKey(deps.dataDir)
    const nonce = await challengeNonce(deps, key)
    const response = await doFetch(new URL("/v1/computers/self/devices", deps.api), {
      method: "POST",
      headers: { "content-type": "application/json", "x-rudder-client": `rudderd/${APP_VERSION}/0` },
      body: JSON.stringify({ publicKey: key.publicKey, nonce }),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (response.status === 404) {
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null
      return body?.error === "not_member" ? { kind: "notMember" } : failed("the account service answered 404")
    }
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined)
      return failed(`the account service answered ${response.status}`)
    }
    const rawBody: unknown = await response.json()
    const body = (typeof rawBody === "object" && rawBody !== null && !Array.isArray(rawBody) ? rawBody : {}) as {
      accountId?: unknown
      revision?: unknown
      devices?: unknown
      pendingRecovery?: unknown
    }
    const parsed = await parseDevices(body.devices)
    if (!parsed || typeof body.accountId !== "string" || body.accountId.length === 0 || typeof body.revision !== "number") return failed("the device list is malformed")
    const pendingRecovery = parsePendingRecovery(body.pendingRecovery)
    return {
      kind: "list",
      accountId: body.accountId,
      revision: body.revision,
      devices: parsed.devices,
      skipped: parsed.skipped,
      ...(pendingRecovery ? { pendingRecovery } : {}),
    }
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error))
  }
}

export class AccountDevices {
  private inflight: Promise<DeviceListResult> | null = null
  private inflightEpoch = 0
  private accountEpoch = 0
  private stopped = false
  private lastAttempt = 0
  private lastFailed = false
  private cacheSnapshot: Cache | null = null
  private lastCacheRaw: string | null | undefined = undefined
  private recoveryAlertPresent: boolean | null = null

  constructor(
    private deps: Deps & {
      store: Store
      now?: () => number
      revoke: (device: DeviceRow, why: "removed" | "left") => void
      onAdded?: (added: AccountDevice[]) => void
      onCleared?: () => void
      onMemberRevoked?: (memberId: string) => void
      onRecoveryAlert?: (recovery: PendingRecoveryNotice, milestone: RecoveryMilestone) => void
      log?: (line: string) => void
    },
  ) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private readCache(): Cache | null {
    const raw = this.deps.store.getMeta(CACHE_KEY)
    if (raw === this.lastCacheRaw) return this.cacheSnapshot
    this.lastCacheRaw = raw
    if (!raw) {
      this.cacheSnapshot = null
      return null
    }
    try {
      const cache = JSON.parse(raw) as Cache
      this.cacheSnapshot =
        typeof cache.accountId === "string" && Array.isArray(cache.devices) && typeof cache.fetchedAt === "number" ? cache : null
      return this.cacheSnapshot
    } catch {
      this.cacheSnapshot = null
      return null
    }
  }

  stop(): void {
    this.stopped = true
    this.bumpEpoch()
  }

  bumpEpoch(): number {
    this.accountEpoch += 1
    this.inflight = null
    this.lastAttempt = 0
    this.lastFailed = false
    return this.accountEpoch
  }

  /**
   * This computer is out of its account (the service said so, or `POST /local/logout` left it): the devices that
   * connected through the account are revoked ("left"), the cached list, introduction tokens, and account.json are forgotten.
   */
  forgetAccount(devices: DeviceRow[] = this.deps.store.devicesWithAccountMember()): number {
    this.bumpEpoch()
    for (const device of devices) this.deps.revoke(device, "left")
    this.deps.store.deleteMeta(CACHE_KEY)
    this.deps.store.deleteMeta(RECOVERY_ALERT_KEY)
    this.lastCacheRaw = null
    this.cacheSnapshot = null
    this.recoveryAlertPresent = false
    this.deps.store.deleteAllIntroductionTokens()
    // hotpath-lint: allow(no-sync-fs-hotpath) synchronous forgetAccount() API removes account.json immediately on logout/notMember
    rmSync(join(this.deps.dataDir, ACCOUNT_FILE), { force: true })
    invalidateAccountFileCache(this.deps.dataDir)
    this.deps.onCleared?.()
    return devices.length
  }

  onAccountJoined(previousAccountId: string | null, joinedAccountId: string): void {
    const prior = previousAccountId ?? this.readCache()?.accountId ?? null
    this.bumpEpoch()
    if (prior !== joinedAccountId) {
      for (const device of this.deps.store.devicesWithAccountMember()) {
        this.deps.revoke(device, "left")
      }
      this.deps.store.deleteMeta(CACHE_KEY)
      this.deps.store.deleteMeta(RECOVERY_ALERT_KEY)
      this.lastCacheRaw = null
      this.cacheSnapshot = null
      this.recoveryAlertPresent = false
      this.deps.store.deleteAllIntroductionTokens()
      this.deps.onCleared?.()
    }
    void this.sync()
  }

  cached(): AccountDevice[] {
    const cache = this.readCache()
    const currentAccountId = readAccountId(this.deps.dataDir)
    if (!cache || !currentAccountId || cache.accountId !== currentAccountId) return []
    return cache.devices
  }

  sync(): Promise<DeviceListResult> {
    if (this.stopped) return Promise.resolve(failed("stopped"))
    const epoch = this.accountEpoch
    if (!this.inflight || this.inflightEpoch !== epoch) {
      const run = this.run(epoch).finally(() => {
        if (this.inflight === run) this.inflight = null
      })
      this.inflight = run
      this.inflightEpoch = epoch
    }
    return this.inflight
  }

  private async run(epoch: number): Promise<DeviceListResult> {
    if (this.stopped) return failed("stopped")
    const { store, dataDir } = this.deps
    const log = this.deps.log ?? ((line: string) => console.log(line))
    const initialAccount = await readAccountIdAsync(dataDir)
    if (this.stopped || epoch !== this.accountEpoch) return failed("stopped")
    if (!initialAccount) return failed("not joined")
    // A device paired while the request is in flight is missing from the answer through no fault of its own.
    const startedAt = this.now()
    this.lastAttempt = startedAt
    const settled = () => store.devicesWithAccountMember().filter((device) => device.created_at <= startedAt)
    const result = await fetchAccountDevices(this.deps)
    if (this.stopped || epoch !== this.accountEpoch) return failed("account changed")
    const currentAccount = await readAccountIdAsync(dataDir)
    if (this.stopped || epoch !== this.accountEpoch || !currentAccount) {
      return failed("account changed")
    }
    this.lastFailed = result.kind === "failed"
    if (result.kind === "failed") {
      log(`rudderd: the account device list could not be read: ${result.reason}`)
      return result
    }
    if (result.kind === "notMember") {
      // Out of the account: every device that came through it goes, including one paired during this request.
      this.forgetAccount()
      log("rudderd: this computer is no longer in its Rudder account; devices paired through it were revoked")
      return result
    }
    const previous = this.readCache()
    if (result.skipped?.length) log(`rudderd: the account device list has entries that do not check out, skipped: ${result.skipped.join(", ")}`)
    const listed = new Set([...result.devices.map((device) => device.memberId), ...(result.skipped ?? [])])
    const revokedMembers = new Set<string>()
    for (const device of settled()) {
      if (!listed.has(device.account_member_id!)) {
        this.deps.revoke(device, "removed")
        revokedMembers.add(device.account_member_id!)
      }
    }
    if (previous && previous.accountId === result.accountId) {
      for (const prev of previous.devices) {
        if (!listed.has(prev.memberId)) revokedMembers.add(prev.memberId)
      }
    }
    for (const memberId of revokedMembers) {
      store.deleteIntroductionTokensForMember(memberId)
      this.deps.onMemberRevoked?.(memberId)
    }
    const nextCache: Cache = {
      accountId: result.accountId,
      revision: result.revision,
      fetchedAt: this.now(),
      startedAt,
      devices: result.devices,
    }
    const unchanged =
      previous !== null &&
      previous.accountId === result.accountId &&
      previous.revision === result.revision &&
      sameAccountDevices(previous.devices, result.devices)
    if (unchanged) {
      // Keep fetchedAt/startedAt updated in memory without rewriting identical SQLite meta rows on idle polls.
      this.cacheSnapshot = nextCache
    } else {
      const serialized = JSON.stringify(nextCache)
      store.setMeta(CACHE_KEY, serialized)
      this.lastCacheRaw = serialized
      this.cacheSnapshot = nextCache
    }
    if (previous && previous.accountId === result.accountId) {
      const known = new Set(previous.devices.map((device) => device.memberId))
      const added = result.devices.filter((device) => !known.has(device.memberId))
      if (added.length > 0) this.deps.onAdded?.(added)
    }
    this.syncRecoveryAlert(result.pendingRecovery)
    return result
  }

  private readRecoveryAlert(): AlertedRecovery | null {
    const raw = this.deps.store.getMeta(RECOVERY_ALERT_KEY)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as Partial<AlertedRecovery>
      if (typeof parsed.id !== "string" || !Array.isArray(parsed.milestones)) return null
      return {
        id: parsed.id,
        milestones: parsed.milestones.filter(
          (item): item is RecoveryMilestone => item === "started" || item === "day3" || item === "day6",
        ),
      }
    } catch {
      return null
    }
  }

  private syncRecoveryAlert(recovery: PendingRecoveryNotice | undefined): void {
    if (!recovery) {
      if (this.recoveryAlertPresent === null) {
        this.recoveryAlertPresent = this.deps.store.getMeta(RECOVERY_ALERT_KEY) !== null
      }
      if (!this.recoveryAlertPresent) return
      this.deps.store.deleteMeta(RECOVERY_ALERT_KEY)
      this.recoveryAlertPresent = false
      return
    }
    const elapsed = this.now() - recovery.createdAt
    const due: RecoveryMilestone[] = ["started"]
    if (elapsed >= 3 * DAY_MS) due.push("day3")
    if (elapsed >= 6 * DAY_MS) due.push("day6")
    const prior = this.readRecoveryAlert()
    const seen = new Set<RecoveryMilestone>(prior?.id === recovery.id ? prior.milestones : [])
    const unseen = due.filter((milestone) => !seen.has(milestone))
    if (unseen.length === 0) return
    this.deps.store.setMeta(RECOVERY_ALERT_KEY, JSON.stringify({ id: recovery.id, milestones: due } satisfies AlertedRecovery))
    this.recoveryAlertPresent = true
    // Fire only the latest unseen milestone so a computer waking after several days does not send duplicate pushes.
    this.deps.onRecoveryAlert?.(recovery, unseen[unseen.length - 1]!)
  }

  /**
   * The account's entry for a device key (contract C5 step 2). A hit in a list no older than `maxAgeMs` answers at
   * once. A miss is only final (`null`) when the list was asked for after `readAt` (when the letter was read, so the
   * device had registered by then); otherwise one refresh is forced, no more often than every 5 s, and inside that
   * floor the letter waits (`"unavailable"`) for the next poll rather than being dropped.
   */
  async lookup(publicKey: string, maxAgeMs: number, readAt = this.now()): Promise<AccountDevice | null | "unavailable"> {
    const currentAccountId = await readAccountIdAsync(this.deps.dataDir)
    const find = (cache: Cache) => cache.devices.find((device) => device.publicKey === publicKey) ?? null
    const cache = this.readCache()
    if (maxAgeMs > 0 && cache && currentAccountId && cache.accountId === currentAccountId && this.now() - cache.fetchedAt <= maxAgeMs) {
      const hit = find(cache)
      if (hit || (cache.startedAt ?? -Infinity) >= readAt) return hit
    }
    if (this.now() - this.lastAttempt >= MIN_FORCED_REFRESH_MS || (maxAgeMs <= 0 && !this.lastFailed)) {
      if ((await this.sync()).kind !== "list") return "unavailable"
    } else {
      await this.inflight
      if (this.lastFailed) return "unavailable"
    }
    const afterAccountId = await readAccountIdAsync(this.deps.dataDir)
    const after = this.readCache()
    if (!after || !afterAccountId || after.accountId !== afterAccountId) return "unavailable"
    const hit = find(after)
    // A shared request sent before the letter was read cannot say the sender is missing.
    return hit || (after.startedAt ?? -Infinity) >= readAt ? hit : "unavailable"
  }
}

function sameAccountDevices(a: AccountDevice[], b: AccountDevice[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.memberId !== right.memberId ||
      left.publicKey !== right.publicKey ||
      left.name !== right.name ||
      left.platform !== right.platform ||
      left.addedAt !== right.addedAt
    ) {
      return false
    }
  }
  return true
}
