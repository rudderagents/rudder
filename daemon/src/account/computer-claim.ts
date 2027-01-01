import { rm } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { APP_VERSION } from "../config"
import { ACCOUNT_FILE, ACCOUNT_KEY_FILE, AccountClaimError, base64UrlDecode, COMPUTER_SECRET_HEADER, type ComputerKey, invalidateAccountFileCache, loadComputerKey, readAccountFileAsync, readAccountIdAsync, readComputerKeyAsync, sanitizeMaskedEmail, writeAccountFileAsync } from "./claim"
import { keyIdFor, openLetter } from "./letter"

export { AccountClaimError }

/**
 * This computer joining a Rudder account from its own side (spec 2026-11-24 computer-pairing-redesign §6.3, §8):
 * `rudder login` asks the account service for a claim with this computer's account key, the answer comes sealed to
 * that key, and the claim id goes into an https join link (`joinUrl`). The device that opens it accepts the claim with its account token;
 * this side only watches for that. Pairing never needs any of this.
 */

export const JOIN_URL_BASE = "https://rudderagents.com/join"
const CLAIM_NAME_LIMIT = 64
const CLAIM_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

/** Sanitizes a computer name for account claims: strips trailing `.local`, removes control/format chars, and caps UTF-16 length at 64. */
export function cleanComputerName(raw: unknown, fallback = "Rudder"): string {
  const stripped = String(raw ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().replace(/\.local$/i, "").trim()
  let out = ""
  for (const ch of stripped) {
    if (out.length + ch.length > CLAIM_NAME_LIMIT) break
    out += ch
  }
  out = out.trim()
  return out === "" ? fallback : out
}

export function validateClaimId(claimId: unknown): string {
  if (typeof claimId !== "string" || !CLAIM_ID_RE.test(claimId)) {
    throw new AccountClaimError("the account service sent an invalid claim id")
  }
  return claimId
}

/**
 * The universal link `rudder login` shows (contract C8). Everything sits in the fragment, which browsers never send:
 * the claim id, the first 8 bytes of SHA-256 of this computer's raw account public key (hex), and its name (base64url).
 */
export async function joinUrl(ticket: { claimId: string }, computer: { publicKey: string; name: string }): Promise<string> {
  const claimId = validateClaimId(ticket.claimId)
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", base64UrlDecode(computer.publicKey) as Uint8Array<ArrayBuffer>))
  const k = Buffer.from(digest.subarray(0, 8)).toString("hex")
  const n = Buffer.from(cleanComputerName(computer.name), "utf8").toString("base64url")
  return `${JOIN_URL_BASE}#c=${claimId}&k=${k}&n=${n}`
}

export type ClaimDeps = { api: string; dataDir: string; fetch?: typeof globalThis.fetch }
export type ClaimTicket = { claimId: string; computerSecret: string; expiresAt: number }
export type Membership = { accountId: string; maskedEmail: string | null }

export const CLAIM_TTL_MS = 10 * 60_000
// One claim polled every 3 s: 20 a minute, inside the account service's 120 a minute per claim.
const POLL_MS = 3000
const MAX_RETRY_BACKOFF_MS = 10_000
/** No account-service request may hang a caller (a stuck challenge would stall every device-list read behind it). */
const REQUEST_TIMEOUT_MS = 15_000

async function call(deps: ClaimDeps, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
  const fetch = deps.fetch ?? globalThis.fetch
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  try {
    return await fetch(new URL(path, deps.api), {
      method,
      headers: { "content-type": "application/json", "x-rudder-client": `rudderd/${APP_VERSION}/0`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (error) {
    if (signal?.aborted) throw new AccountClaimError("stopped")
    throw new AccountClaimError(`could not reach the Rudder account service: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function readJsonObject(response: Response, what: string): Promise<Record<string, unknown>> {
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch (error) {
    throw new AccountClaimError(`the account service sent an unreadable answer for ${what}`, "failed", { cause: error })
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AccountClaimError(`the account service sent an unexpected answer for ${what}`)
  }
  return parsed as Record<string, unknown>
}

async function sealedAnswer<T>(key: ComputerKey, response: Response, what: string): Promise<T> {
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => undefined)
    throw new AccountClaimError(`the account service answered ${response.status} for ${what}`)
  }
  const body = await readJsonObject(response, what)
  if (typeof body.letter !== "string") throw new AccountClaimError(`the account service sent no letter for ${what}`)
  let plaintext: string
  try {
    plaintext = (await openLetter(key, body.letter)).plaintext
  } catch (error) {
    throw new AccountClaimError(`the account service sent an unreadable letter for ${what}`, "failed", { cause: error })
  }
  try {
    const parsed: unknown = JSON.parse(plaintext)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("unexpected payload shape")
    }
    return parsed as T
  } catch (error) {
    throw new AccountClaimError(`the account service sent an invalid payload for ${what}`, "failed", { cause: error })
  }
}

/** A claim for this computer; replaces any open one on the service. */
export async function requestClaim(deps: ClaimDeps & { name: string }): Promise<ClaimTicket> {
  const key = await loadComputerKey(deps.dataDir)
  const name = cleanComputerName(deps.name)
  const ticket = await sealedAnswer<Partial<ClaimTicket>>(key, await call(deps, "POST", "/v1/computer-claims", { publicKey: key.publicKey, name }), "a claim")
  const claimId = validateClaimId(ticket.claimId)
  if (typeof ticket.computerSecret !== "string" || ticket.computerSecret.length === 0 || typeof ticket.expiresAt !== "number" || !Number.isFinite(ticket.expiresAt)) {
    throw new AccountClaimError("the account service sent an invalid claim ticket")
  }
  return { claimId, computerSecret: ticket.computerSecret, expiresAt: ticket.expiresAt }
}

/**
 * Waits until a phone accepts the claim, then records the account in RUDDER_HOME/account.json (replacing an older
 * one: a computer is in one account). Tracks elapsed monotonic time against `CLAIM_TTL_MS + 5_000` so forward wall-clock
 * skew cannot prematurely abort polling, and retries transient network / 5xx / 429 errors with capped exponential backoff.
 */
export async function watchClaim(
  ticket: ClaimTicket,
  deps: ClaimDeps & {
    pollMs?: number
    now?: () => number
    monotonicNow?: () => number
    signal?: AbortSignal
    onJoined?: (previousAccountId: string | null, joinedAccountId: string) => void
  },
  onState: (state: "open" | "accepted") => void,
): Promise<Membership> {
  const claimId = validateClaimId(ticket.claimId)
  const now = deps.now ?? Date.now
  const monotonicNow = deps.monotonicNow ?? (() => performance.now())
  const startedAt = monotonicNow()
  const basePollMs = deps.pollMs ?? POLL_MS
  const deadlineMs = CLAIM_TTL_MS + 5_000
  const check = () => {
    if (deps.signal?.aborted) throw new AccountClaimError("stopped")
  }
  const expiredError = () => new AccountClaimError("the code expired; run rudder login again", "expired")
  let consecutiveFailures = 0
  let lastTransientReason: string | null = null
  for (;;) {
    check()
    if (monotonicNow() - startedAt >= deadlineMs) {
      if (lastTransientReason !== null) throw new AccountClaimError(lastTransientReason, "failed")
      throw expiredError()
    }
    let response: Response | null = null
    let transientReason: string | null = null
    try {
      response = await call(deps, "GET", `/v1/computer-claims/${claimId}`, undefined, { [COMPUTER_SECRET_HEADER]: ticket.computerSecret }, deps.signal)
    } catch (error) {
      check()
      transientReason = error instanceof Error ? error.message : String(error)
    }
    check()

    if (response) {
      if (response.status === 200) {
        let answer: { state?: unknown; accountId?: unknown; maskedEmail?: unknown } = {}
        try {
          answer = await readJsonObject(response, "the claim")
        } catch (error) {
          check()
          transientReason = error instanceof Error ? error.message : String(error)
        }
        check()
        if (transientReason === null) {
          if (answer.state === "accepted" && typeof answer.accountId === "string" && answer.accountId.length > 0) {
            if (answer.maskedEmail !== undefined && answer.maskedEmail !== null && typeof answer.maskedEmail !== "string") {
              throw new AccountClaimError("the account service sent an invalid claim answer", "failed")
            }
            const maskedEmail = sanitizeMaskedEmail(answer.maskedEmail)
            const previousAccountId = await readAccountIdAsync(deps.dataDir)
            await writeAccountFileAsync(deps.dataDir, answer.accountId, now(), maskedEmail)
            deps.onJoined?.(previousAccountId, answer.accountId)
            onState("accepted")
            return { accountId: answer.accountId, maskedEmail }
          }
          if (answer.state === "expired" || answer.state === "replaced") throw expiredError()
          if (answer.state !== "open") {
            throw new AccountClaimError(`the account service sent an unexpected claim state: ${String(answer.state)}`, "failed")
          }
          consecutiveFailures = 0
          lastTransientReason = null
          if (monotonicNow() - startedAt >= deadlineMs) throw expiredError()
          onState("open")
          await delay(basePollMs, undefined, { signal: deps.signal }).catch((error: unknown) => {
            check()
            throw error
          })
          continue
        }
      } else if (response.status === 429 || response.status >= 500) {
        const retryRaw = response.headers.get("retry-after")
        const retrySec = retryRaw ? Number.parseInt(retryRaw, 10) : Number.NaN
        void response.body?.cancel().catch(() => undefined)
        transientReason = `the account service answered ${response.status} for the claim`
        if (Number.isFinite(retrySec) && retrySec > 0) {
          await delay(Math.min(60, retrySec) * 1000, undefined, { signal: deps.signal }).catch((error: unknown) => {
            check()
            throw error
          })
          continue
        }
      } else {
        void response.body?.cancel().catch(() => undefined)
        throw new AccountClaimError(`the account service answered ${response.status} for the claim`, "failed")
      }
    }

    consecutiveFailures += 1
    lastTransientReason = transientReason ?? "could not reach the Rudder account service"
    if (monotonicNow() - startedAt >= deadlineMs) {
      throw new AccountClaimError(lastTransientReason, "failed")
    }
    const baseBackoffMs = Math.min(MAX_RETRY_BACKOFF_MS, basePollMs * 2 ** Math.min(consecutiveFailures - 1, 10))
    const backoffMs = Math.round(baseBackoffMs * (1 + Math.random() * 0.25))
    await delay(backoffMs, undefined, { signal: deps.signal }).catch((error: unknown) => {
      check()
      throw error
    })
  }
}

/** A fresh challenge nonce for a request signed by this computer's key. */
export async function challengeNonce(deps: ClaimDeps, key: ComputerKey): Promise<string> {
  const answer = await sealedAnswer<{ nonce?: unknown }>(key, await call(deps, "POST", "/v1/computers/self/challenge", { publicKey: key.publicKey }), "a challenge")
  if (typeof answer.nonce !== "string" || answer.nonce.length === 0) {
    throw new AccountClaimError("the account service sent an invalid challenge")
  }
  return answer.nonce
}

/** The account this computer is in, asked with proof of its key; null when it is in none. */
export async function currentMembership(deps: ClaimDeps): Promise<Membership | null> {
  const key = await loadComputerKey(deps.dataDir)
  const response = await call(deps, "POST", "/v1/computers/self", { publicKey: key.publicKey, nonce: await challengeNonce(deps, key) })
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => undefined)
    throw new AccountClaimError(`the account service answered ${response.status} for this computer's account`)
  }
  const body = await readJsonObject(response, "this computer's account")
  const account = body.account
  if (account === null) return null
  if (
    typeof account !== "object" ||
    Array.isArray(account) ||
    typeof (account as { accountId?: unknown }).accountId !== "string" ||
    (account as { accountId: string }).accountId.length === 0 ||
    ((account as { maskedEmail?: unknown }).maskedEmail !== undefined &&
      (account as { maskedEmail?: unknown }).maskedEmail !== null &&
      typeof (account as { maskedEmail?: unknown }).maskedEmail !== "string")
  ) {
    throw new AccountClaimError("the account service sent an invalid account membership")
  }
  const member = account as { accountId: string; maskedEmail?: string | null }
  return { accountId: member.accountId, maskedEmail: sanitizeMaskedEmail(member.maskedEmail) }
}

/** `rudder logout`: leaves the account (404 `not_member`, already out, is fine; any other 404 is an error) and forgets it locally. Pairings stay. */
export async function leaveAccount(deps: ClaimDeps): Promise<{ left: boolean }> {
  const key = await loadComputerKey(deps.dataDir)
  const response = await call(deps, "POST", "/v1/computers/self/leave", { publicKey: key.publicKey, nonce: await challengeNonce(deps, key) })
  let left = true
  if (response.status !== 204) {
    if (response.status !== 404) {
      void response.body?.cancel().catch(() => undefined)
      throw new AccountClaimError(`the account service answered ${response.status} for leaving the account`)
    }
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null
    if (body?.error !== "not_member") throw new AccountClaimError(`the account service answered ${response.status} for leaving the account`)
    left = false
  }
  await rm(join(deps.dataDir, ACCOUNT_FILE), { force: true })
  invalidateAccountFileCache(deps.dataDir)
  return { left }
}

/**
 * The member id (and key) the account knows this computer by, for `/v1/pair`, the pair preview and hello; null unless
 * this computer joined an account. Reads only: a computer that never ran `rudder login` gets no account key.
 */
export async function accountMemberId(dataDir: string): Promise<{ memberId: string; publicKey: string; maskedEmail: string | null } | null> {
  const record = await readAccountFileAsync(dataDir)
  if (!record) return null
  const key = await readComputerKeyAsync(join(dataDir, ACCOUNT_KEY_FILE))
  if (!key) return null
  return { memberId: await keyIdFor(key.publicKey), publicKey: key.publicKey, maskedEmail: record.maskedEmail }
}
