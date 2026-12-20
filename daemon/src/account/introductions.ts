import { access } from "node:fs/promises"
import { join } from "node:path"
import { kindForPlatform } from "../pair"
import { printableName } from "../pair-events"
import type { DeviceKind, Store } from "../store"
import { ACCOUNT_FILE, loadComputerKey } from "./claim"
import type { AccountDevice } from "./device-list"
import { keyIdFor, LetterError, openLetter, sealLetter } from "./letter"

/**
 * A device asking to join, as a paired controller sees it. `fingerprint`: the first 8 bytes of the new device's key
 * hash (16 hex), proved by the letter; the new device shows the same 8 emoji for its own key. `computerFingerprint`: this
 * computer's key, which the new device got from the account service and shows too, so the person can check both.
 */
export type JoinRequest = { id: string; name: string; fingerprint: string; computerFingerprint: string }

/** As long as the account mailbox keeps a letter: a request outlives its letter by no more than one poll. */
export const JOIN_REQUEST_TTL_MS = 10 * 60 * 1000

/** A connect letter is checked against an account device list no older than this (contract C5 step 2). */
export const DEVICE_LIST_MAX_AGE_MS = 60_000

/** How long one mailbox post may take before the answer that sent it fails (a hung POST must not hang device.joinAnswer). */
export const MAILBOX_REQUEST_TIMEOUT_MS = 15_000

/** Maximum clock skew / freshness window accepted for connect/join letters carrying `sentAt`. */
export const LETTER_CLOCK_SKEW_MS = 5 * 60_000

/** Maximum number of distinct pending join requests kept in memory while waiting for approval. */
export const WAITING_LIMIT = 32

const PLATFORMS = new Set(["ios", "ipados", "mac", "android", "watchos"])

export type IntroductionDeps = {
  api: string
  dataDir: string
  fetch?: typeof fetch
  /** A fresh one-time pairing link for the new device. */
  mintPairLink: (expiresAt: number, memberId: string, kind: DeviceKind) => string
  /** Tells paired controllers a device asks to join; they answer with device.joinAnswer. */
  announce: (request: JoinRequest) => void
  /** The account's device list (C4): only a listed sender is answered at all. */
  devices: { lookup(publicKey: string, maxAgeMs: number, readAt?: number): Promise<AccountDevice | null | "unavailable"> }
  /** Whether a listed device still waits for a paired controller's approval (`computer.approval.*`). */
  approvalRequired: () => boolean
  /** Persistent replay protection store; omitted only in standalone unit helpers, which fall back to memory. */
  store?: Pick<Store, "hasSeenLetter" | "markLetterSeen">
  /** Where a refusal that could not be posted is reported; defaults to stderr. */
  log?: (message: string) => void
  now?: () => number
  /** Tests shorten it; defaults to `MAILBOX_REQUEST_TIMEOUT_MS`. */
  requestTimeoutMs?: number
}

type ApprovalDelivery = { link: string; wireBody?: string; attempt?: Promise<void> }
type PendingJoin = JoinRequest & { publicKey: string; memberId: string; expiresAt: number; platform: string | null; approval?: ApprovalDelivery; approving?: Promise<void> }

/**
 * Introductions for a computer that joined an account (contract C5): a device drops a sealed connect letter in this
 * computer's mailbox. A sender the account does not list is ignored. A listed one gets a one-time pairing link sealed
 * back at once, unless device approval is on: then a paired controller approves it over its existing end-to-end link
 * first, and a refusal seals {type: "refusal"} instead, so the new device stops waiting. The account service carries
 * the letters and reads none, and it cannot approve anything.
 */
async function hasAccountFile(dataDir: string): Promise<boolean> {
  try {
    await access(join(dataDir, ACCOUNT_FILE))
    return true
  } catch {
    return false
  }
}

export class Introductions {
  private readonly waiting = new Map<string, PendingJoin>()
  /** Letters already read: the mailbox only expires them. */
  private readonly seen = new Set<string>()
  /** In-memory replay fallback when no SQLite Store is passed (standalone unit helpers). */
  private readonly seenHashes = new Map<string, number>()
  /** Sealed introductions the mailbox has not taken yet, by the letter that asked: a retry posts the same letter. */
  private readonly undelivered = new Map<string, { memberId: string; wireBody: string }>()
  private polling: Promise<void> | null = null
  private epoch = 0
  private readonly revokedMembers = new Map<string, number>()

  constructor(private readonly deps: IntroductionDeps) {}

  clearPending(memberId?: string): void {
    if (memberId === undefined) {
      this.epoch += 1
      this.waiting.clear()
      this.undelivered.clear()
      return
    }
    this.revokedMembers.set(memberId, (this.revokedMembers.get(memberId) ?? 0) + 1)
    for (const [id, entry] of this.waiting) {
      if (entry.memberId === memberId) this.waiting.delete(id)
    }
    for (const [letterId, entry] of this.undelivered) {
      if (entry.memberId === memberId) this.undelivered.delete(letterId)
    }
  }

  pending(): JoinRequest[] {
    this.dropLapsed()
    return [...this.waiting.values()].map(({ id, name, fingerprint, computerFingerprint }) => ({ id, name, fingerprint, computerFingerprint }))
  }

  /** Nothing to do until `rudder login` wrote account.json; a running daemon starts polling then, with no restart. */
  poll(): Promise<void> {
    if (this.polling) return this.polling
    this.polling = this.pollOnce().finally(() => {
      this.polling = null
    })
    return this.polling
  }

  private async pollOnce(): Promise<void> {
    if (!(await hasAccountFile(this.deps.dataDir))) return
    const pollEpoch = this.epoch
    const key = await loadComputerKey(this.deps.dataDir)
    // Every letter in this batch was posted before now, so a device list asked for after now speaks for its sender.
    const readAt = this.now()
    const response = await this.fetch(`/v1/mailbox?recipientKeyId=${await keyIdFor(key.publicKey)}`, {
      signal: AbortSignal.timeout(this.deps.requestTimeoutMs ?? MAILBOX_REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw new Error(`the account mailbox answered ${response.status}`)
    }
    let parsed: unknown
    try {
      parsed = await response.json()
    } catch (error) {
      throw new Error(`the account mailbox sent an unreadable answer: ${error instanceof Error ? error.message : String(error)}`)
    }
    const rawLetters = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as { letters?: unknown }).letters : undefined
    if (!Array.isArray(rawLetters)) throw new Error("the account mailbox sent an unexpected answer")
    const letters = rawLetters.filter(
      (item): item is { id: string; ciphertext: string } =>
        typeof item === "object" && item !== null && typeof (item as { id?: unknown }).id === "string" && typeof (item as { ciphertext?: unknown }).ciphertext === "string",
    )
    if (pollEpoch !== this.epoch || !(await hasAccountFile(this.deps.dataDir))) return
    const computerFingerprint = await fingerprintOf(key.publicKey)
    const listed = new Set(letters.map((letter) => letter.id))
    for (const id of this.seen) if (!listed.has(id)) this.seen.delete(id)
    for (const id of this.undelivered.keys()) if (!listed.has(id)) this.undelivered.delete(id)
    this.dropLapsed()
    for (const letter of letters) {
      if (pollEpoch !== this.epoch || !(await hasAccountFile(this.deps.dataDir))) return
      if (this.seen.has(letter.id)) continue
      const now = this.now()
      const ctHash = await sha256Hex(`ct:${letter.ciphertext}`)
      if (this.hasSeenHash(ctHash, now)) {
        this.seen.add(letter.id)
        continue
      }
      const request = await this.readLetter(key, letter.ciphertext, now)
      if (!request) {
        this.markProcessed(letter.id, ctHash, undefined, now)
        continue
      }
      const senderId = await keyIdFor(request.publicKey)
      const revokeGen = this.revokedMembers.get(senderId) ?? 0
      // No answer from the account service is no answer about the sender: the letter waits for the next poll.
      const device = await this.deps.devices.lookup(request.publicKey, DEVICE_LIST_MAX_AGE_MS, readAt)
      if (pollEpoch !== this.epoch || !(await hasAccountFile(this.deps.dataDir))) return
      if ((this.revokedMembers.get(senderId) ?? 0) !== revokeGen) continue
      if (device === "unavailable") continue
      if (device === null) {
        this.markProcessed(letter.id, ctHash, request.nonceHash, this.now())
        continue
      }
      if (this.deps.approvalRequired()) {
        const handledAt = this.now()
        this.markProcessed(letter.id, ctHash, request.nonceHash, handledAt)
        this.dropLapsed()
        for (const [existingId, existing] of this.waiting) {
          if (existing.publicKey === request.publicKey) this.waiting.delete(existingId)
        }
        if (this.waiting.size >= WAITING_LIMIT) continue
        const entry: PendingJoin = {
          name: request.name,
          platform: device.platform,
          publicKey: request.publicKey,
          fingerprint: request.fingerprint,
          memberId: device.memberId,
          computerFingerprint,
          id: crypto.randomUUID(),
          expiresAt: handledAt + JOIN_REQUEST_TTL_MS,
        }
        this.waiting.set(entry.id, entry)
        this.deps.announce({ id: entry.id, name: entry.name, fingerprint: entry.fingerprint, computerFingerprint })
        continue
      }
      await this.introduce(letter.id, ctHash, request.nonceHash, request.publicKey, device.memberId, kindForPlatform(device.platform), pollEpoch, revokeGen)
    }
  }

  /** A listed device with approval off: its pairing link goes straight back; a failed post is retried next poll. */
  private async introduce(
    letterId: string,
    ctHash: string,
    nonceHash: string | undefined,
    publicKey: string,
    memberId: string,
    kind: DeviceKind,
    pollEpoch: number,
    revokeGen: number,
  ) {
    let entry = this.undelivered.get(letterId)
    // A link that cannot be minted (the cap is full) or posted only holds this letter back to the next poll, never
    // the letters behind it.
    try {
      if (!entry) {
        if (pollEpoch !== this.epoch || (this.revokedMembers.get(memberId) ?? 0) !== revokeGen || !(await hasAccountFile(this.deps.dataDir))) return
        const link = this.deps.mintPairLink(this.now() + JOIN_REQUEST_TTL_MS, memberId, kind)
        const wireBody = await this.seal(publicKey, { type: "introduction", link })
        if (pollEpoch !== this.epoch || (this.revokedMembers.get(memberId) ?? 0) !== revokeGen || !(await hasAccountFile(this.deps.dataDir))) return
        entry = { memberId, wireBody }
        this.undelivered.set(letterId, entry)
      }
      await this.send(entry.wireBody, "introduction")
    } catch (error) {
      const log = this.deps.log ?? console.error
      log(`rudderd: account mailbox: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.undelivered.delete(letterId)
    this.markProcessed(letterId, ctHash, nonceHash, this.now())
  }

  async answer(id: string, approve: boolean): Promise<void> {
    this.dropLapsed()
    const request = this.waiting.get(id)
    if (!request) throw Object.assign(new Error("no such join request"), { code: "not_found" })
    if (approve) {
      if (!(await hasAccountFile(this.deps.dataDir))) {
        this.waiting.delete(id)
        throw Object.assign(new Error("this computer is not in an account"), { code: "unauthorized" })
      }
      request.approving ??= this.approveRequest(id, request).finally(() => {
        request.approving = undefined
      })
      return request.approving
    }
    if (request.approval || request.approving) throw Object.assign(new Error("approval delivery has already started"), { code: "conflict" })
    this.waiting.delete(id)
    // The refusal only spares the new device its wait: if it does not arrive, the device falls back to expiry, so the
    // controller that refused is not told about a mailbox error.
    try {
      await this.send(await this.seal(request.publicKey, { type: "refusal" }), "refusal")
    } catch (error) {
      const log = this.deps.log ?? console.error
      log(`rudderd: account mailbox: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async approveRequest(id: string, request: PendingJoin): Promise<void> {
    const dev = await this.deps.devices.lookup(request.publicKey, 0, this.now())
    if (this.waiting.get(id) !== request) {
      throw Object.assign(new Error("no such join request"), { code: "not_found" })
    }
    if (!(await hasAccountFile(this.deps.dataDir))) {
      this.waiting.delete(id)
      throw Object.assign(new Error("this computer is not in an account"), { code: "unauthorized" })
    }
    if (dev === null) {
      this.waiting.delete(id)
      throw Object.assign(new Error("device is no longer in the account"), { code: "unauthorized" })
    }
    if (dev === "unavailable") {
      throw Object.assign(new Error("could not verify device with the account service"), { code: "unavailable" })
    }
    request.approval ??= { link: this.deps.mintPairLink(request.expiresAt, dev.memberId, kindForPlatform(dev.platform)) }
    const delivery = request.approval
    delivery.attempt ??= this.deliverApproval(request, delivery).finally(() => { delivery.attempt = undefined })
    return delivery.attempt
  }

  private async deliverApproval(request: PendingJoin, delivery: ApprovalDelivery) {
    delivery.wireBody ??= await this.seal(request.publicKey, { type: "introduction", link: delivery.link })
    if (this.waiting.get(request.id) !== request) throw Object.assign(new Error("no such join request"), { code: "not_found" })
    await this.send(delivery.wireBody, "introduction")
    if (this.waiting.get(request.id) === request) this.waiting.delete(request.id)
  }

  private async seal(recipientPublicKey: string, body: object): Promise<string> {
    const key = await loadComputerKey(this.deps.dataDir)
    const ciphertext = await sealLetter(key, recipientPublicKey, JSON.stringify(body))
    return JSON.stringify({ recipientKeyId: await keyIdFor(recipientPublicKey), ciphertext, repeatable: true })
  }

  private async send(wireBody: string, kind: string) {
    const posted = await this.fetch("/v1/mailbox", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: wireBody,
      signal: AbortSignal.timeout(this.deps.requestTimeoutMs ?? MAILBOX_REQUEST_TIMEOUT_MS),
    })
    void posted.body?.cancel().catch(() => undefined)
    if (!posted.ok) throw new Error(`the account mailbox answered ${posted.status} to the ${kind}`)
  }

  private dropLapsed() {
    const now = this.now()
    for (const [id, request] of this.waiting) if (request.expiresAt <= now) this.waiting.delete(id)
  }

  private hasSeenHash(hash: string, now: number): boolean {
    if (this.deps.store) return this.deps.store.hasSeenLetter(hash, now)
    const expiresAt = this.seenHashes.get(hash)
    return expiresAt !== undefined && expiresAt > now
  }

  private markHashSeen(hash: string, expiresAt: number, now: number): void {
    if (this.deps.store) {
      this.deps.store.markLetterSeen(hash, expiresAt, now)
      return
    }
    for (const [key, expiry] of this.seenHashes) {
      if (expiry <= now) this.seenHashes.delete(key)
    }
    if (expiresAt > now) this.seenHashes.set(hash, expiresAt)
  }

  private markProcessed(letterId: string, ctHash: string, nonceHash: string | undefined, now: number): void {
    this.seen.add(letterId)
    const expiresAt = now + JOIN_REQUEST_TTL_MS
    this.markHashSeen(ctHash, expiresAt, now)
    if (nonceHash) this.markHashSeen(nonceHash, expiresAt, now)
  }

  private now() {
    return (this.deps.now ?? Date.now)()
  }

  /**
   * A connect letter is {type: "connect", name, platform?, sentAt?, nonce?}; a 1.1 TestFlight app still sends
   * {type: "join", name}, read the same way. Its sender key is the device's, proved by the letter itself.
   * An unknown platform is dropped.
   *
   * Rollout compatibility: `sentAt` (epoch ms within +-5 min) and `nonce` (16-64 chars) are validated whenever
   * present, while legacy 1.0 clients that omit them continue to work (guarded by ciphertext hash replay checks)
   * until all clients include both fields.
   */
  private async readLetter(key: { publicKey: string; privateKey: string }, ciphertext: string, now = this.now()) {
    try {
      const opened = await openLetter(key, ciphertext)
      const parsed: unknown = JSON.parse(opened.plaintext)
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
      const body = parsed as {
        type?: unknown
        name?: unknown
        platform?: unknown
        sentAt?: unknown
        nonce?: unknown
      }
      if (body.type !== "connect" && body.type !== "join") return null
      if (typeof body.name !== "string" || body.name.length === 0 || body.name.length > 64) return null
      const name = printableName(body.name, "")
      if (name.length === 0) return null
      if (body.sentAt !== undefined) {
        if (typeof body.sentAt !== "number" || !Number.isFinite(body.sentAt) || Math.abs(now - body.sentAt) > LETTER_CLOCK_SKEW_MS) {
          return null
        }
      }
      let nonceHash: string | undefined
      if (body.nonce !== undefined) {
        if (typeof body.nonce !== "string" || body.nonce.length < 16 || body.nonce.length > 64) return null
        nonceHash = await sha256Hex(`nonce:${opened.senderPublicKey}:${body.nonce}`)
        if (this.hasSeenHash(nonceHash, now)) return null
      }
      const platform = typeof body.platform === "string" && PLATFORMS.has(body.platform) ? body.platform : undefined
      return { name, platform, publicKey: opened.senderPublicKey, fingerprint: await fingerprintOf(opened.senderPublicKey), nonceHash }
    } catch (error) {
      if (error instanceof LetterError || error instanceof SyntaxError) return null
      throw error
    }
  }

  private fetch(path: string, init?: RequestInit) {
    return (this.deps.fetch ?? fetch)(`${this.deps.api}${path}`, { ...init, redirect: "error" })
  }
}

async function sha256Hex(input: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)))
  return Buffer.from(digest).toString("hex")
}

/** The first `bytes` bytes of SHA-256 of a key, hex: the apps show one emoji per byte (8 for an approval). */
export async function fingerprintOf(publicKey: string, bytes = 8): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Buffer.from(publicKey, "base64url")))
  return Buffer.from(digest.slice(0, bytes)).toString("hex")
}
