import { createPrivateKey, createPublicKey } from "node:crypto"
import { type BigIntStats, closeSync, constants, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isWindows } from "../platform"
import { restrictToUser } from "../platform/win32-acl"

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

/** Writes RUDDER_HOME/account.json atomically via a private temp file and renameSync. */
export function writeAccountFile(dataDir: string, accountId: string, joinedAt: number): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, ACCOUNT_FILE)
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify({ accountId, joinedAt })}\n`, { mode: 0o600, flag: "wx", flush: true })
    if (isWindows()) restrictToUser(temporary, { directory: false })
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function readAccountId(dataDir: string): string | null {
  const file = join(dataDir, ACCOUNT_FILE)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { accountId?: unknown }
    return typeof parsed?.accountId === "string" && parsed.accountId.length > 0 ? parsed.accountId : null
  } catch {
    return null
  }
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
  const existing = readComputerKey(file)
  if (existing) return existing
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as unknown as CryptoKeyPair
  const key: ComputerKey = {
    publicKey: base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    privateKey: base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))),
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const temporary = mkdtempSync(join(dataDir, ".account-key-"))
  const candidate = join(temporary, ACCOUNT_KEY_FILE)
  try {
    writeFileSync(candidate, `${JSON.stringify(key)}\n`, { mode: 0o600, flag: "wx", flush: true })
    if (isWindows()) restrictToUser(candidate, { directory: false })
    try {
      linkSync(candidate, file)
      return key
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const winner = readComputerKey(file)
      if (!winner) throw new AccountClaimError("computer account key disappeared during creation")
      return winner
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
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

export function readComputerKey(file: string, options?: { platform?: NodeJS.Platform; restrict?: (path: string) => void }): ComputerKey | null {
  const platform = options?.platform ?? process.platform
  // Check lstat metadata before opening/parsing so repeated `hello` calls avoid re-reading and re-deriving X25519 keys.
  let stat: BigIntStats
  try {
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
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    computerKeyCache.delete(file)
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new AccountClaimError("invalid computer account key", "failed", { cause: error })
  }
  try {
    let info = fstatSync(fd, { bigint: true })
    if (!info.isFile() || info.size > 4096n) throw new Error("unexpected key file type or size")
    if (isWindows(platform)) {
      const restrict = options?.restrict ?? ((target: string) => restrictToUser(target, { directory: false }))
      restrict(file)
    } else if ((Number(info.mode) & 0o077) !== 0) {
      fchmodSync(fd, 0o600)
      info = fstatSync(fd, { bigint: true })
    }
    const size = Number(info.size)
    const bytes = Buffer.alloc(size + 1)
    let length = 0
    while (length < bytes.byteLength) {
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
    closeSync(fd)
  }
}
