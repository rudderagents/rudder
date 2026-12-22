// Optional agent CLI version for hello.agents[].version. Probed again when the binary on PATH changes (an upgrade).
// `--version` is appended to the binary only: launch subcommands (`agent stdio`, `app-server`) would
// start a session instead of printing a version. npx keeps its package spec so the pinned package is asked.

import { realpathSync, statSync } from "node:fs"
import { killTree, planSpawn } from "../platform/spawn"

const SEMVER = /\d+\.\d+(?:\.\d+)?/

export function firstSemver(text: string): string | undefined {
  return SEMVER.exec(text)?.[0]
}

export function versionArgv(command: string[]): string[] {
  const bin = command[0]
  if (!bin) return []
  // Launch subcommands stay off this argv; only npx needs the package spec that follows the binary.
  if (bin === "npx") return [...command, "--version"]
  return [bin, "--version"]
}

// Resolves to the first semver on stdout, or undefined when the command is missing, fails, or exceeds `timeoutMs`.
export async function probeCliVersion(argv: string[], timeoutMs = 2_000): Promise<string | undefined> {
  if (argv.length === 0) return undefined
  const plan = planSpawn(argv)
  let child: ReturnType<typeof Bun.spawn>
  try {
    child = Bun.spawn(plan.argv, {
      ...plan.options,
      ...(plan.env ? { env: plan.env } : {}),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    })
  } catch {
    return undefined
  }
  let timedOut = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return
    timedOut = true
    if (!killTree(child.pid)) {
      try {
        child.kill("SIGTERM")
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {}
      }, 250)
      killTimer.unref?.()
    }
  }, timeoutMs)
  timer.unref?.()
  try {
    const stdout = await new Response(child.stdout as ReadableStream).text()
    await child.exited
    if (timedOut) return undefined
    return firstSemver(stdout)
  } catch {
    if (!killTree(child.pid)) {
      try {
        child.kill("SIGKILL")
      } catch {}
    }
    return undefined
  } finally {
    clearTimeout(timer)
    clearTimeout(killTimer)
  }
}

/** Numeric compare of dotted versions ("0.52" < "0.52.1" < "0.100.0"); missing parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0)
  const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

const WHICH_CACHE_TTL_MS = 15_000
const FP_CACHE_TTL_MS = 15_000
const WHICH_CACHE_MAX = 64
const whichCache = new Map<string, { at: number; path: string | undefined }>()
const resolvedCache = new Map<string, { at: number; path: string | undefined }>()
const stampCache = new Map<string, { at: number; stamp: string }>()
const fingerprintCache = new Map<string, { at: number; fp: string }>()

/** Clears binary path, stamp, and fingerprint caches (call after CLI upgrade, forgetDetect, or spawn failure). */
export function invalidateBinaryCache(bin?: string): void {
  if (!bin) {
    whichCache.clear()
    resolvedCache.clear()
    stampCache.clear()
    fingerprintCache.clear()
    return
  }
  whichCache.delete(bin)
  resolvedCache.delete(bin)
  stampCache.delete(bin)
  for (const key of fingerprintCache.keys()) {
    if (key === bin || key.startsWith(`${bin}\0`)) fingerprintCache.delete(key)
  }
}

function cachedWhich(bin: string): string | undefined {
  const now = Date.now()
  const hit = whichCache.get(bin)
  if (hit && now - hit.at < WHICH_CACHE_TTL_MS) return hit.path
  // hotpath-lint: allow(no-sync-fs-hotpath) cached PATH resolution fallback with 15 s TTL
  const resolved = Bun.which(bin) ?? undefined
  whichCache.delete(bin)
  whichCache.set(bin, { at: now, path: resolved })
  if (whichCache.size > WHICH_CACHE_MAX) {
    const oldest = whichCache.keys().next().value
    if (oldest !== undefined) whichCache.delete(oldest)
  }
  return resolved
}

/** Where `bin` resolves on PATH, symlinks followed (a native installer swaps the link target on update). */
export function resolvedBinary(bin: string): string | undefined {
  const found = cachedWhich(bin)
  if (!found) return undefined
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) uncached binary resolution helper; hot callers use resolvedBinaryCached
    return realpathSync(found)
  } catch {
    return found
  }
}

/** TTL-cached variant of `resolvedBinary` for hot runtime callers (`agentList`, `currentFingerprint`, `upgradeCommand`). */
export function resolvedBinaryCached(bin: string, ttlMs = FP_CACHE_TTL_MS): string | undefined {
  const now = Date.now()
  const hit = resolvedCache.get(bin)
  if (hit && now - hit.at < ttlMs) return hit.path
  const resolved = resolvedBinary(bin)
  resolvedCache.delete(bin)
  resolvedCache.set(bin, { at: now, path: resolved })
  if (resolvedCache.size > WHICH_CACHE_MAX) {
    const oldest = resolvedCache.keys().next().value
    if (oldest !== undefined) resolvedCache.delete(oldest)
  }
  return resolved
}

// Changes when the binary is replaced: an upgrade moves the link target or rewrites the file.
export function binaryStamp(bin: string): string {
  const path = resolvedBinary(bin)
  if (!path) return ""
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) uncached binary stamp helper; hot callers use binaryStampCached
    return `${path}:${statSync(path).mtimeMs}`
  } catch {
    return path
  }
}

/** TTL-cached variant of `binaryStamp` for hot runtime callers (`detectCache`, `commandCache`). */
export function binaryStampCached(bin: string, ttlMs = FP_CACHE_TTL_MS): string {
  const now = Date.now()
  const hit = stampCache.get(bin)
  if (hit && now - hit.at < ttlMs) return hit.stamp
  const stamp = binaryStamp(bin)
  stampCache.delete(bin)
  stampCache.set(bin, { at: now, stamp })
  if (stampCache.size > WHICH_CACHE_MAX) {
    const oldest = stampCache.keys().next().value
    if (oldest !== undefined) stampCache.delete(oldest)
  }
  return stamp
}

function statFingerprint(target: string): string {
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) stat-based binary fingerprint for upgrade detection
    const stat = statSync(target)
    return `${target}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
  } catch {
    return `${target}:missing`
  }
}

function pathFingerprint(path: string): string {
  let target = path
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) realpath for watched binary companion files
    target = realpathSync(path)
  } catch {
    // Keep original path when realpath fails so missing/unlinked files still produce a deterministic stamp.
  }
  return statFingerprint(target)
}

/**
 * Inode-, size-, and mtime-aware fingerprint for `bin` plus optional companion files (wrappers, unpacked bundles).
 * Skips redundant `Bun.which` calls when `bin` is already an absolute path.
 * Returns "" when `bin` does not resolve on PATH.
 */
export function binaryFingerprint(bin: string, extraPaths: readonly string[] = []): string {
  if (!bin) return ""
  const isAbs = bin.startsWith("/") || /^[A-Za-z]:[\\/]/.test(bin)
  const found = isAbs ? bin : cachedWhich(bin)
  if (!found) return ""
  let real = found
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) uncached binaryFingerprint helper; hot callers use binaryFingerprintCached
    real = realpathSync(found)
  } catch {}
  const parts = [found !== real ? `link=${found}` : "", statFingerprint(real), ...extraPaths.map(pathFingerprint)].filter(Boolean)
  return parts.join("|")
}

/** TTL-cached variant of `binaryFingerprint` for hot runtime callers (`evaluateProcessReuse`, `currentFingerprint`). */
export function binaryFingerprintCached(bin: string, extraPaths: readonly string[] = [], ttlMs = FP_CACHE_TTL_MS): string {
  if (!bin) return ""
  const key = extraPaths.length === 0 ? bin : `${bin}\0${extraPaths.join("\0")}`
  const now = Date.now()
  const hit = fingerprintCache.get(key)
  if (hit && now - hit.at < ttlMs) return hit.fp
  const fp = binaryFingerprint(bin, extraPaths)
  fingerprintCache.delete(key)
  fingerprintCache.set(key, { at: now, fp })
  if (fingerprintCache.size > WHICH_CACHE_MAX) {
    const oldest = fingerprintCache.keys().next().value
    if (oldest !== undefined) fingerprintCache.delete(oldest)
  }
  return fp
}

/** True when both running and disk versions are known and refer to different versions. */
export function versionChanged(running: string | undefined, disk: string | undefined): boolean {
  const normalize = (value: string | undefined) => {
    if (!value) return ""
    return firstSemver(value) ?? value.trim()
  }
  const left = normalize(running)
  const right = normalize(disk)
  return Boolean(left && right && left !== right)
}

export type CliVersionTracker = (() => Promise<string | undefined>) & {
  /** Non-blocking read of the settled disk version, returning undefined if not yet probed or binary changed. */
  peek(): string | undefined
  invalidate(): void
}

// One probe per binary: callers share the promise until the binary changes; a failure stays undefined.
export function cachedCliVersion(
  argv: string[],
  timeoutMs = 2_000,
  extraPaths?: () => readonly string[],
): CliVersionTracker {
  let cached: { stamp: string; value: Promise<string | undefined>; settled?: string } | undefined
  const currentStamp = () => (argv[0] === "npx" ? "npx" : binaryFingerprint(argv[0] ?? "", extraPaths?.() ?? []))
  const read = () => {
    const stamp = currentStamp()
    if (!cached || cached.stamp !== stamp) {
      const entry: { stamp: string; value: Promise<string | undefined>; settled?: string } = {
        stamp,
        value: Promise.resolve(undefined),
      }
      entry.value = probeCliVersion(argv, timeoutMs)
        .catch(() => undefined)
        .then((version) => {
          entry.settled = version
          return version
        })
      cached = entry
    }
    return cached.value
  }
  return Object.assign(read, {
    peek() {
      const stamp = currentStamp()
      if (!cached || cached.stamp !== stamp) {
        cached = undefined
        return undefined
      }
      return cached.settled
    },
    invalidate() {
      cached = undefined
      if (argv[0] && argv[0] !== "npx") invalidateBinaryCache(argv[0])
    },
  })
}
