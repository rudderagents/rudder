import { APP_VERSION } from "../config"
import { MANIFEST_URL, releasePubkeys } from "./keys"
import { type Manifest, parseManifest, verifyManifest } from "./manifest"
import type { UpdateStateStore } from "./state"

export type CheckResult =
  | { kind: "ok"; manifest: Manifest }
  | { kind: "unchanged" }
  | { kind: "failed"; reason: "network" | "signature" | "replay" | "parse" }

/** Retry delays after consecutive failed checks (index = backoffStep, capped at the last). */
export const BACKOFF_MS = [60 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000] as const

type Opts = {
  state: UpdateStateStore
  fetch?: typeof fetch
  url?: string
  keys?: Uint8Array[]
  timeoutMs?: number
  now?: () => number
  log: (line: string) => void
}

const MAX_BODY_BYTES = 256 * 1024

type Got = { status: number; ok: boolean; etag: string | null; bytes: Uint8Array }

class NetworkError extends Error {}

export class ReleaseSource {
  private readonly fetchFn: typeof fetch
  private readonly url: string
  private readonly keys: Uint8Array[]
  private readonly timeoutMs: number
  private readonly now: () => number
  private manifest: Manifest | null = null
  private checkedAt = 0
  private etag: string | null = null
  private lastBadSig = ""
  private inflight: Promise<CheckResult> | null = null

  constructor(private readonly opts: Opts) {
    this.fetchFn = opts.fetch ?? fetch
    this.url = opts.url ?? MANIFEST_URL
    this.keys = opts.keys ?? releasePubkeys()
    this.timeoutMs = opts.timeoutMs ?? 3000
    this.now = opts.now ?? Date.now
  }

  current(): Manifest | null {
    return this.manifest
  }

  cachedWithin(ms: number): Manifest | null {
    return this.manifest && this.now() - this.checkedAt <= ms ? this.manifest : null
  }

  /** Concurrent callers share one fetch. */
  check(): Promise<CheckResult> {
    this.inflight ??= this.run().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  /** One deadline covers the request and the body read; bodies over MAX_BODY_BYTES count as network failures. */
  private async get(url: string, headers: Record<string, string>): Promise<Got> {
    const ctl = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort()
        reject(new NetworkError(`timeout after ${this.timeoutMs} ms: ${url}`))
      }, this.timeoutMs)
    })
    const load = async (): Promise<Got> => {
      const res = await this.fetchFn(url, { signal: ctl.signal, headers })
      const etag = res.headers.get("etag")
      if (res.status === 304 || !res.ok) {
        void res.body?.cancel().catch(() => {})
        return { status: res.status, ok: res.ok, etag, bytes: new Uint8Array(0) }
      }
      const declared = Number(res.headers.get("content-length") ?? 0)
      if (declared > MAX_BODY_BYTES) throw new NetworkError(`body too large (${declared}): ${url}`)
      const chunks: Uint8Array[] = []
      let total = 0
      const reader = res.body?.getReader()
      for (;;) {
        const part = reader ? await reader.read() : { done: true as const, value: undefined }
        if (part.done) break
        total += part.value.length
        if (total > MAX_BODY_BYTES) {
          void reader?.cancel().catch(() => {})
          throw new NetworkError(`body too large (>${MAX_BODY_BYTES}): ${url}`)
        }
        chunks.push(part.value)
      }
      const bytes = new Uint8Array(total)
      let off = 0
      for (const c of chunks) {
        bytes.set(c, off)
        off += c.length
      }
      return { status: res.status, ok: true, etag, bytes }
    }
    try {
      return await Promise.race([load(), timeout])
    } catch (e) {
      ctl.abort()
      throw e instanceof NetworkError ? e : new NetworkError(`${url}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      clearTimeout(timer)
    }
  }

  private async fail(reason: "network" | "signature" | "replay" | "parse"): Promise<CheckResult> {
    const at = this.now()
    await this.opts.state.update((s) => {
      s.lastCheckAt = at
      s.lastCheckOk = false
      s.backoffStep = Math.min(s.backoffStep + 1, BACKOFF_MS.length - 1)
    })
    return { kind: "failed", reason }
  }

  private async run(): Promise<CheckResult> {
    const headers: Record<string, string> = { "User-Agent": `rudderd/${APP_VERSION} update` }
    const manifestHeaders = this.etag ? { ...headers, "If-None-Match": this.etag } : headers
    let body: Uint8Array
    let sig: string
    let etag: string | null
    try {
      const [mRes, sRes] = await Promise.all([
        this.get(this.url, manifestHeaders),
        this.get(`${this.url}.sig`, headers),
      ])
      if (mRes.status === 304 && this.manifest) {
        const at = this.now()
        this.checkedAt = at
        await this.opts.state.update((s) => {
          s.lastCheckAt = at
          s.lastCheckOk = true
          s.backoffStep = 0
        })
        return { kind: "unchanged" }
      }
      if (!mRes.ok || !sRes.ok) throw new NetworkError(`HTTP ${mRes.status}/${sRes.status}`)
      body = mRes.bytes
      sig = new TextDecoder().decode(sRes.bytes)
      etag = mRes.etag
    } catch (e) {
      this.opts.log(`update check: network failure: ${e instanceof Error ? e.message : String(e)}`)
      return this.fail("network")
    }

    if (!verifyManifest(body, sig, this.keys)) {
      if (sig !== this.lastBadSig) this.opts.log("update check: manifest signature invalid, dropped")
      this.lastBadSig = sig
      return this.fail("signature")
    }
    const manifest = parseManifest(new TextDecoder().decode(body))
    if (!manifest) {
      this.opts.log("update check: signed manifest could not be parsed")
      return this.fail("parse")
    }
    if (manifest.serial < this.opts.state.get().maxSerial) {
      this.opts.log(`update check: replayed manifest serial ${manifest.serial} < ${this.opts.state.get().maxSerial}`)
      return this.fail("replay")
    }

    const at = this.now()
    await this.opts.state.update((s) => {
      s.maxSerial = Math.max(s.maxSerial, manifest.serial)
      // A signed manifest may set or clear control and halted; failed fetches never touch them (sticky).
      if (manifest.control) s.control = manifest.control
      if (manifest.rudderd) {
        if (manifest.rudderd.rollout.halted) s.halted[manifest.rudderd.version] = true
        else delete s.halted[manifest.rudderd.version]
      }
      s.lastCheckAt = at
      s.lastCheckOk = true
      s.backoffStep = 0
    })
    this.manifest = manifest
    this.checkedAt = at
    this.etag = etag
    this.lastBadSig = ""
    return { kind: "ok", manifest }
  }
}
