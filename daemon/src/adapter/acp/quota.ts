import { constants } from "node:fs"
import { access } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { errorMessage } from "../json"
import { BackgroundListSkipped, type AgentQuota, type QuotaReadOptions, type QuotaWindow } from "../types"

/** Stops a spawned quota helper cleanly with SIGTERM -> SIGKILL escalation and bounded exited wait. */
export async function killSubprocessWithEscalation(
  proc: { kill: (signal?: number | NodeJS.Signals) => void; exited: Promise<unknown> },
  graceMs = 500,
  waitCapMs = 1_000,
): Promise<void> {
  try {
    proc.kill("SIGTERM")
  } catch {}
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let capTimer: ReturnType<typeof setTimeout> | undefined
  killTimer = setTimeout(() => {
    try {
      proc.kill("SIGKILL")
    } catch {}
  }, graceMs)
  killTimer.unref?.()
  try {
    await Promise.race([
      proc.exited.catch(() => {}),
      new Promise<void>((resolve) => {
        capTimer = setTimeout(resolve, waitCapMs)
        capTimer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(killTimer)
    clearTimeout(capTimer)
  }
}

export const QUOTA_TTL_MS = 60_000
export const QUOTA_TIMEOUT_MS = 15_000
export const AUTH_BACKOFF_MS = 15 * 60_000
export const TRANSIENT_BACKOFF_MS = 30_000

export type QuotaErrorKind = "auth" | "transient"

export class QuotaReadError extends Error {
  readonly kind: QuotaErrorKind

  constructor(kind: QuotaErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "QuotaReadError"
    this.kind = kind
  }
}

const AUTH_ERROR_RE = /\b(?:authentication required|not authenticated|unauthenticated|unauthorized|invalid[_\s-]?token|login required|sign in required|401)\b/i

export function classifyQuotaError(error: unknown): QuotaErrorKind {
  if (error instanceof QuotaReadError) return error.kind
  return AUTH_ERROR_RE.test(errorMessage(error)) ? "auth" : "transient"
}

export type CachedQuotaOptions = {
  ttlMs?: number
  authBackoffMs?: number
  transientBackoffMs?: number
  now?: () => number
  credentialsChangedAt?: () => number
}

const PERIOD_TABLE: Record<string, { kind: string; minutes: number }> = {
  five_hour: { kind: "five_hour", minutes: 300 },
  "5h": { kind: "five_hour", minutes: 300 },
  "5_h": { kind: "five_hour", minutes: 300 },
  "5 hours": { kind: "five_hour", minutes: 300 },
  session: { kind: "five_hour", minutes: 300 },
  usage_period_type_five_hour: { kind: "five_hour", minutes: 300 },
  daily: { kind: "daily", minutes: 1440 },
  day: { kind: "daily", minutes: 1440 },
  "1d": { kind: "daily", minutes: 1440 },
  usage_period_type_daily: { kind: "daily", minutes: 1440 },
  weekly: { kind: "seven_day", minutes: 10080 },
  week: { kind: "seven_day", minutes: 10080 },
  "7d": { kind: "seven_day", minutes: 10080 },
  seven_day: { kind: "seven_day", minutes: 10080 },
  usage_period_type_weekly: { kind: "seven_day", minutes: 10080 },
  monthly: { kind: "monthly", minutes: 43200 },
  month: { kind: "monthly", minutes: 43200 },
  "30d": { kind: "monthly", minutes: 43200 },
  usage_period_type_monthly: { kind: "monthly", minutes: 43200 },
}

export function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)))
}

export function mapQuotaPeriod(raw: string): Pick<QuotaWindow, "kind" | "minutes"> {
  const key = raw.trim().toLowerCase()
  if (!key) return {}
  const exact = PERIOD_TABLE[key]
  if (exact) return exact
  const hours = /^(\d+)h$/.exec(key)
  if (hours) {
    const minutes = Number(hours[1]) * 60
    return minutes === 300 ? { kind: "five_hour", minutes } : { minutes }
  }
  const days = /^(\d+)d$/.exec(key)
  if (days) {
    const count = Number(days[1])
    const minutes = count * 1440
    if (count === 1) return { kind: "daily", minutes }
    if (count === 7) return { kind: "seven_day", minutes }
    if (count >= 28 && count <= 31) return { kind: "monthly", minutes }
    return { minutes }
  }
  return {}
}

export function parseResetTimestamp(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : undefined
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  return undefined
}

const EXECUTABLE_CACHE_POSITIVE_MS = 10_000
const EXECUTABLE_CACHE_NEGATIVE_MS = 5_000
const EXECUTABLE_CACHE_MAX = 64
const executableCache = new Map<string, { resolved: string | undefined; expiresAt: number }>()

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function resolveExecutableAsync(command: readonly string[]): Promise<string | undefined> {
  const bin = command[0]?.trim()
  if (!bin) return undefined
  const envPath = process.env.PATH ?? ""
  const cacheKey = `${bin}\0${envPath}`
  const now = Date.now()
  const cached = executableCache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.resolved

  let resolved: string | undefined
  if (bin.includes("/") || bin.includes("\\")) {
    resolved = (await isExecutableFile(bin)) ? bin : undefined
  } else {
    const dirs = envPath.split(delimiter).filter(Boolean)
    const exts =
      process.platform === "win32"
        ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
            .split(";")
            .filter(Boolean)
        : [""]
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, ext && !bin.toLowerCase().endsWith(ext.toLowerCase()) ? `${bin}${ext}` : bin)
        if (await isExecutableFile(candidate)) {
          resolved = candidate
          break
        }
      }
      if (resolved) break
    }
  }

  if (executableCache.size >= EXECUTABLE_CACHE_MAX) {
    const oldest = executableCache.keys().next().value
    if (oldest !== undefined) executableCache.delete(oldest)
  }
  executableCache.set(cacheKey, {
    resolved,
    expiresAt: now + (resolved ? EXECUTABLE_CACHE_POSITIVE_MS : EXECUTABLE_CACHE_NEGATIVE_MS),
  })
  return resolved
}

export function cachedQuota(
  label: string,
  read: (options?: QuotaReadOptions) => Promise<AgentQuota | undefined>,
  ttlOrOptions: number | CachedQuotaOptions = QUOTA_TTL_MS,
): (options?: QuotaReadOptions) => Promise<AgentQuota | undefined> {
  const opts = typeof ttlOrOptions === "number" ? { ttlMs: ttlOrOptions } : ttlOrOptions
  const ttlMs = opts.ttlMs ?? QUOTA_TTL_MS
  const authBackoffMs = opts.authBackoffMs ?? AUTH_BACKOFF_MS
  const transientBackoffMs = opts.transientBackoffMs ?? TRANSIENT_BACKOFF_MS
  const now = opts.now ?? Date.now
  const credentialsChangedAt = opts.credentialsChangedAt

  type CacheEntry =
    | { ok: true; at: number; value: AgentQuota | undefined }
    | { ok: false; at: number; until: number; error: QuotaReadError }

  let cached: CacheEntry | undefined
  let reading: Promise<AgentQuota | undefined> | undefined

  return (options?: QuotaReadOptions) => {
    const force = options?.force === true
    const current = now()
    if (!force && cached) {
      if (cached.ok) {
        if (current - cached.at < ttlMs) return Promise.resolve(cached.value)
      } else {
        const credAt = cached.error.kind === "auth" ? (credentialsChangedAt?.() ?? 0) : 0
        if (credAt > cached.at) {
          cached = undefined
        } else if (current < cached.until) {
          return Promise.reject(cached.error)
        }
      }
    }
    if (reading) return reading
    let call: Promise<AgentQuota | undefined>
    try {
      call = Promise.resolve(read(options))
    } catch (error) {
      call = Promise.reject(error)
    }
    reading = call
      .then(
        (value) => {
          cached = { ok: true, at: now(), value }
          return value
        },
        (error: unknown) => {
          if (error instanceof BackgroundListSkipped) throw error
          const kind = classifyQuotaError(error)
          const msg = errorMessage(error)
          const wrapped = error instanceof QuotaReadError ? error : new QuotaReadError(kind, msg, { cause: error })
          const backoffMs = kind === "auth" ? authBackoffMs : transientBackoffMs
          const failedAt = now()
          cached = { ok: false, at: failedAt, until: failedAt + backoffMs, error: wrapped }
          console.warn(`rudderd: ${label} quota failed (${kind}, backoff ${Math.round(backoffMs / 1000)}s): ${msg}`)
          throw wrapped
        },
      )
      .finally(() => {
        reading = undefined
      })
    return reading
  }
}
