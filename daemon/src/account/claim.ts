import { createPrivateKey, createPublicKey } from "node:crypto"
import { type BigIntStats, closeSync, constants, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { isWindows } from "../platform"
import { restrictToUser, restrictToUserAsync } from "../platform/win32-acl"

/**
 * This computer's account files: its account key and, once it joined an account (`rudder login`,
 * `computer-claim.ts`), the account it is in. The account service never holds a key that opens this computer: joining
 * only lets the account's devices see it and ask it for an introduction.
 */

export const ACCOUNT_KEY_FILE = "account-key.json"
export const ACCOUNT_FILE = "account.json"
/** The claim secret travels in this header, never in the query string (which ends up in access logs). */
export const COMPUTER_SECRET_HEADER = "x-rudder-computer-secret"

export class AccountClaimError extends Error {
  readonly kind: "expired" | "failed"

  constructor(message: string, kind: "expired" | "failed" = "failed", options?: ErrorOptions) {
    super(message, options)
    this.kind = kind
  }
}

export type AccountFileRecord = { accountId: string; maskedEmail: string | null; hasMaskedEmail: boolean }

const accountIdCache = new Map<
  string,
  { mtimeNs: bigint; ctimeNs: bigint; ino: bigint; size: bigint; accountId: string | null; maskedEmail: string | null; hasMaskedEmail: boolean }
>()

/** Removes control and Unicode format/BiDi characters from a masked email; returns null when invalid or empty. */
export function sanitizeMaskedEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}]/gu, "").trim()
  if (cleaned.length === 0 || cleaned.length > 254) return null
  return cleaned
}

export function invalidateAccountFileCache(dataDir: string): void {
  accountIdCache.delete(join(dataDir, ACCOUNT_FILE))
}

function accountFilePayload(accountId: string, joinedAt: number, maskedEmail?: string | null): string {
  if (maskedEmail === undefined) return `${JSON.stringify({ accountId, joinedAt })}\n`
  return `${JSON.stringify({ accountId, joinedAt, maskedEmail: sanitizeMaskedEmail(maskedEmail) })}\n`
}

function parseAccountFile(raw: string): { accountId: string | null; maskedEmail: string | null; hasMaskedEmail: boolean } {
  const parsed = JSON.parse(raw) as { accountId?: unknown; maskedEmail?: unknown }
  const accountId = typeof parsed?.accountId === "string" && parsed.accountId.length > 0 ? parsed.accountId : null
  const hasMaskedEmail = accountId !== null && typeof parsed === "object" && parsed !== null && Object.hasOwn(parsed, "maskedEmail")
  const maskedEmail = hasMaskedEmail ? sanitizeMaskedEmail(parsed.maskedEmail) : null
  return { accountId, maskedEmail, hasMaskedEmail }
}

/** Writes RUDDER_HOME/account.json atomically via a private temp file and renameSync. */
export function writeAccountFile(dataDir: string, accountId: string, joinedAt: number, maskedEmail?: string | null): void {
  // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses writeAccountFileAsync
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, ACCOUNT_FILE)
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses writeAccountFileAsync
    writeFileSync(temporary, accountFilePayload(accountId, joinedAt, maskedEmail), { mode: 0o600, flag: "wx", flush: true })
    if (isWindows()) restrictToUser(temporary, { directory: false })
    // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses writeAccountFileAsync
    renameSync(temporary, file)
    accountIdCache.delete(file)
  } finally {
    // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses writeAccountFileAsync
    rmSync(temporary, { force: true })
  }
}

async function writePrivateFileSyncedAsync(path: string, content: string): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
  try {
    await handle.writeFile(content, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function writeAccountFileAsync(dataDir: string, accountId: string, joinedAt: number, maskedEmail?: string | null): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, ACCOUNT_FILE)
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    await writePrivateFileSyncedAsync(temporary, accountFilePayload(accountId, joinedAt, maskedEmail))
    if (isWindows()) await restrictToUserAsync(temporary, { directory: false })
    await rename(temporary, file)
    accountIdCache.delete(file)
  } finally {
    await rm(temporary, { force: true })
  }
}

export function readAccountId(dataDir: string): string | null {
  const file = join(dataDir, ACCOUNT_FILE)
  let info: BigIntStats
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses readAccountIdAsync
    info = statSync(file, { bigint: true })
  } catch {
    accountIdCache.delete(file)
    return null
  }
  const cached = accountIdCache.get(file)
  if (
    cached &&
    cached.mtimeNs === info.mtimeNs &&
    cached.ctimeNs === info.ctimeNs &&
    cached.ino === info.ino &&
    cached.size === info.size
  ) {
    return cached.accountId
  }
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses readAccountIdAsync
    const parsed = parseAccountFile(readFileSync(file, "utf8"))
    accountIdCache.set(file, { mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, ino: info.ino, size: info.size, ...parsed })
    return parsed.accountId
  } catch {
    accountIdCache.set(file, { mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, ino: info.ino, size: info.size, accountId: null, maskedEmail: null, hasMaskedEmail: false })
    return null
  }
}

export async function readAccountFileAsync(dataDir: string): Promise<AccountFileRecord | null> {
  const file = join(dataDir, ACCOUNT_FILE)
  let info: BigIntStats
  try {
    info = await stat(file, { bigint: true })
  } catch {
    accountIdCache.delete(file)
    return null
  }
  const cached = accountIdCache.get(file)
  if (
    cached &&
    cached.mtimeNs === info.mtimeNs &&
    cached.ctimeNs === info.ctimeNs &&
    cached.ino === info.ino &&
    cached.size === info.size
  ) {
    return cached.accountId === null ? null : { accountId: cached.accountId, maskedEmail: cached.maskedEmail, hasMaskedEmail: cached.hasMaskedEmail }
  }
  try {
    const parsed = parseAccountFile(await readFile(file, "utf8"))
    accountIdCache.set(file, { mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, ino: info.ino, size: info.size, ...parsed })
    return parsed.accountId === null ? null : { accountId: parsed.accountId, maskedEmail: parsed.maskedEmail, hasMaskedEmail: parsed.hasMaskedEmail }
  } catch {
    accountIdCache.set(file, { mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, ino: info.ino, size: info.size, accountId: null, maskedEmail: null, hasMaskedEmail: false })
    return null
  }
}

export async function readAccountIdAsync(dataDir: string): Promise<string | null> {
  return (await readAccountFileAsync(dataDir))?.accountId ?? null
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url")
}

export function base64UrlDecode(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64url"))
}

export type ComputerKey = { publicKey: string; privateKey: string }

/** This computer's account key (X25519), made on first use and kept owner-only in RUDDER_HOME. */
export async function loadComputerKey(dataDir: string): Promise<ComputerKey> {
  const file = join(dataDir, ACCOUNT_KEY_FILE)
  const existing = await readComputerKeyAsync(file)
  if (existing) return existing
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as unknown as CryptoKeyPair
  const key: ComputerKey = {
    publicKey: base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    privateKey: base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))),
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const temporary = await mkdtemp(join(dataDir, ".account-key-"))
  const candidate = join(temporary, ACCOUNT_KEY_FILE)
  try {
    await writePrivateFileSyncedAsync(candidate, `${JSON.stringify(key)}\n`)
    if (isWindows()) await restrictToUserAsync(candidate, { directory: false })
    try {
      await link(candidate, file)
      return key
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const winner = await readComputerKeyAsync(file)
      if (!winner) throw new AccountClaimError("computer account key disappeared during creation")
      return winner
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

type ComputerKeyCacheEntry = {
  mtimeNs: bigint
  ctimeNs: bigint
  size: bigint
  ino: bigint
  platform: NodeJS.Platform
  key: ComputerKey
}

const computerKeyCache = new Map<string, ComputerKeyCacheEntry>()

export async function readComputerKeyAsync(file: string, options?: { platform?: NodeJS.Platform; restrict?: (path: string) => Promise<void> | void }): Promise<ComputerKey | null> {
  const platform = options?.platform ?? process.platform
  let statInfo: BigIntStats
  try {
    statInfo = await lstat(file, { bigint: true })
  } catch (error) {
    computerKeyCache.delete(file)
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new AccountClaimError("invalid computer account key", "failed", { cause: error })
  }
  if (!statInfo.isFile() || statInfo.size > 4096n) {
    computerKeyCache.delete(file)
    throw new AccountClaimError("invalid computer account key", "failed", {
      cause: new Error("unexpected key file type or size"),
    })
  }
  const cached = computerKeyCache.get(file)
  const permissionsOk = isWindows(platform) ? !options?.restrict : (Number(statInfo.mode) & 0o077) === 0
  if (
    cached &&
    permissionsOk &&
    cached.platform === platform &&
    cached.mtimeNs === statInfo.mtimeNs &&
    cached.ctimeNs === statInfo.ctimeNs &&
    cached.size === statInfo.size &&
    cached.ino === statInfo.ino
  ) {
    return { publicKey: cached.key.publicKey, privateKey: cached.key.privateKey }
  }

  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    computerKeyCache.delete(file)
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new AccountClaimError("invalid computer account key", "failed", { cause: error })
  }
  try {
    let info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.size > 4096n) throw new Error("unexpected key file type or size")
    if (isWindows(platform)) {
      if (options?.restrict) await options.restrict(file)
      else await restrictToUserAsync(file, { directory: false })
    } else if ((Number(info.mode) & 0o077) !== 0) {
      await handle.chmod(0o600)
      info = await handle.stat({ bigint: true })
    }
    const size = Number(info.size)
    const bytes = Buffer.alloc(size + 1)
    let length = 0
    while (length < bytes.byteLength) {
      const { bytesRead } = await handle.read(bytes, length, bytes.byteLength - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== size) throw new Error("key file changed while reading")
    const stored: unknown = JSON.parse(bytes.subarray(0, size).toString("utf8"))
    if (typeof stored !== "object" || stored === null || !("publicKey" in stored) || !("privateKey" in stored)
      || typeof stored.publicKey !== "string" || typeof stored.privateKey !== "string") throw new Error("missing key fields")
    const privateKey = createPrivateKey({ key: Buffer.from(stored.privateKey, "base64url"), format: "der", type: "pkcs8" })
    if (privateKey.asymmetricKeyType !== "x25519" || createPublicKey(privateKey).export({ format: "jwk" }).x !== stored.publicKey) {
      throw new Error("keypair does not match")
    }
    const key: ComputerKey = { publicKey: stored.publicKey, privateKey: stored.privateKey }
    computerKeyCache.set(file, {
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
      size: info.size,
      ino: info.ino,
      platform,
      key,
    })
    return { publicKey: key.publicKey, privateKey: key.privateKey }
  } catch (cause) {
    computerKeyCache.delete(file)
    throw new AccountClaimError("invalid computer account key", "failed", { cause })
  } finally {
    await handle.close()
  }
}

export function readComputerKey(file: string, options?: { platform?: NodeJS.Platform; restrict?: (path: string) => void }): ComputerKey | null {
  const platform = options?.platform ?? process.platform
  // Check lstat metadata before opening/parsing so repeated `hello` calls avoid re-reading and re-deriving X25519 keys.
  let stat: BigIntStats
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses readComputerKeyAsync
    stat = lstatSync(file, { bigint: true })
  } catch (error) {
    computerKeyCache.delete(file)
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new AccountClaimError("invalid computer account key", "failed", { cause: error })
  }
  if (!stat.isFile() || stat.size > 4096n) {
    computerKeyCache.delete(file)
    throw new AccountClaimError("invalid computer account key", "failed", {
      cause: new Error("unexpected key file type or size"),
    })
  }
  const cached = computerKeyCache.get(file)
  const permissionsOk = isWindows(platform) ? !options?.restrict : (Number(stat.mode) & 0o077) === 0
  if (
    cached &&
    permissionsOk &&
    cached.platform === platform &&
    cached.mtimeNs === stat.mtimeNs &&
    cached.ctimeNs === stat.ctimeNs &&
    cached.size === stat.size &&
    cached.ino === stat.ino
  ) {
    return { publicKey: cached.key.publicKey, privateKey: cached.key.privateKey }
  }

  let fd: number
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses readComputerKeyAsync
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    computerKeyCache.delete(file)
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new AccountClaimError("invalid computer account key", "failed", { cause: error })
  }
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses readComputerKeyAsync
    let info = fstatSync(fd, { bigint: true })
    if (!info.isFile() || info.size > 4096n) throw new Error("unexpected key file type or size")
    if (isWindows(platform)) {
      const restrict = options?.restrict ?? ((target: string) => restrictToUser(target, { directory: false }))
      restrict(file)
    } else if ((Number(info.mode) & 0o077) !== 0) {
      // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses readComputerKeyAsync
      fchmodSync(fd, 0o600)
      // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses readComputerKeyAsync
      info = fstatSync(fd, { bigint: true })
    }
    const size = Number(info.size)
    const bytes = Buffer.alloc(size + 1)
    let length = 0
    while (length < bytes.byteLength) {
      // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses readComputerKeyAsync
      const count = readSync(fd, bytes, length, bytes.byteLength - length, length)
      if (!count) break
      length += count
    }
    if (length !== size) throw new Error("key file changed while reading")
    const stored: unknown = JSON.parse(bytes.subarray(0, size).toString("utf8"))
    if (typeof stored !== "object" || stored === null || !("publicKey" in stored) || !("privateKey" in stored)
      || typeof stored.publicKey !== "string" || typeof stored.privateKey !== "string") throw new Error("missing key fields")
    const privateKey = createPrivateKey({ key: Buffer.from(stored.privateKey, "base64url"), format: "der", type: "pkcs8" })
    if (privateKey.asymmetricKeyType !== "x25519" || createPublicKey(privateKey).export({ format: "jwk" }).x !== stored.publicKey) {
      throw new Error("keypair does not match")
    }
    const key: ComputerKey = { publicKey: stored.publicKey, privateKey: stored.privateKey }
    computerKeyCache.set(file, {
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
      size: info.size,
      ino: info.ino,
      platform,
      key,
    })
    return { publicKey: key.publicKey, privateKey: key.privateKey }
  } catch (cause) {
    computerKeyCache.delete(file)
    throw new AccountClaimError("invalid computer account key", "failed", { cause })
  } finally {
    // hotpath-lint: allow(no-sync-fs-hotpath) sync CLI/test helper; daemon runtime uses readComputerKeyAsync
    closeSync(fd)
  }
}
