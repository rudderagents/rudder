import { type BigIntStats, constants, type Dirent } from "node:fs"
import { AsyncLocalStorage } from "node:async_hooks"
import { homedir } from "node:os"
import { type FileHandle, lstat, open, readdir, realpath, stat } from "node:fs/promises"
import { basename, dirname, join, posix, relative, resolve, win32 } from "node:path"
import { openConfinedFile, type StatIdentity } from "./confined-file"
import { copyError, phoneCopy } from "./phone-copy"
import { defaultDataDir, isWindows, isUncPath, NATIVE_PATH_HOST, type PathHost, pathFor, windowsPathProblem } from "./platform"
import { sharedGitQueue } from "./worker-pool"

export const WORKSPACE_ROOT = process.env.RUDDER_WORKSPACE ?? homedir()

export function outsideWorkspace(): Error {
  return Object.assign(new Error("path outside workspace"), { code: "forbidden" })
}

function hiddenPath(): Error {
  return copyError(phoneCopy.hiddenPath(), { code: "forbidden" })
}

function protectedPath(): Error {
  return Object.assign(new Error("Rudder's own data is not open to the phone"), { code: "forbidden" })
}

/**
 * Folders and files that hold the daemon's own state and the computer's secrets, refused to the phone wherever the
 * workspace is: RUDDER_HOME (device store, TLS and relay keys, the CLI socket), the default data dir, a RUDDER_DB kept
 * elsewhere, the LaunchAgent plists and logs, and the login keychains. None of them is a dot path, so the hidden
 * segment rule alone lets them through (the home folder is the default workspace).
 */
export function protectedRoots(env: NodeJS.ProcessEnv = process.env, home: string = homedir(), platform: NodeJS.Platform = process.platform): string[] {
  const path = pathFor(platform)
  const roots = [defaultDataDir(platform, env, home)]
  if (env.RUDDER_HOME) roots.push(path.resolve(env.RUDDER_HOME))
  if (env.RUDDER_DB) {
    const db = path.resolve(env.RUDDER_DB)
    roots.push(db, `${db}-wal`, `${db}-shm`, `${db}-journal`)
  }
  if (!isWindows(platform)) {
    roots.push(path.join(home, "Library", "Logs", "Rudder"), path.join(home, "Library", "LaunchAgents"), path.join(home, "Library", "Keychains"))
  }
  return roots
}

type ProtectedEntry = { exact: string; prefix: string }
const rootsCache = new WeakMap<PathHost, { key: string; entries: ProtectedEntry[]; warmed: boolean }>()

function protectedRootsKey(host: PathHost): { key: string; caseFold: boolean; platform: NodeJS.Platform } {
  const caseFold = host.windows || process.platform === "darwin"
  const platform: NodeJS.Platform = host.windows ? "win32" : process.platform
  const key = [process.env.HOME, process.env.USERPROFILE, process.env.LOCALAPPDATA, process.env.RUDDER_HOME, process.env.RUDDER_DB, caseFold ? "i" : "s"].join("\0")
  return { key, caseFold, platform }
}

function buildProtectedEntries(roots: Set<string>, host: PathHost, caseFold: boolean): ProtectedEntry[] {
  return [...roots].map((root) => {
    const folded = caseFold ? root.toLowerCase() : root
    const prefix = folded.endsWith(host.path.sep) ? folded : `${folded}${host.path.sep}`
    return { exact: folded, prefix }
  })
}

/** Asynchronously warms symlink-resolved spellings of `protectedRoots` without blocking the event loop. */
export async function warmProtectedRoots(host: PathHost = NATIVE_PATH_HOST): Promise<ProtectedEntry[]> {
  const { key, caseFold, platform } = protectedRootsKey(host)
  const cached = rootsCache.get(host)
  if (cached?.key === key && cached.warmed) return cached.entries
  const roots = new Set<string>()
  const baseRoots = protectedRoots(process.env, homedir(), platform)
  await Promise.all(
    baseRoots.map(async (root) => {
      roots.add(root)
      try {
        roots.add(await realpathDeepAsync(root, host))
      } catch {
        // A dangling link at a root: the spelled form still guards it.
      }
    }),
  )
  const entries = buildProtectedEntries(roots, host, caseFold)
  rootsCache.set(host, { key, entries, warmed: true })
  return entries
}

// Fast cached lookup for per-entry directory checks; kicks off async warming on cache miss instead of blocking synchronously.
function protectedSpellings(host: PathHost): ProtectedEntry[] {
  const { key, caseFold, platform } = protectedRootsKey(host)
  const cached = rootsCache.get(host)
  if (cached?.key === key) return cached.entries
  const roots = new Set<string>(protectedRoots(process.env, homedir(), platform))
  const entries = buildProtectedEntries(roots, host, caseFold)
  rootsCache.set(host, { key, entries, warmed: false })
  void warmProtectedRoots(host).catch(() => {})
  return entries
}

/**
 * Whether `path` is, or lies under, one of `protectedRoots`. Compared case-insensitively on macOS and Windows, whose
 * default file systems (APFS, NTFS) treat `~/library/application support/rudder` as the same folder.
 */
export function isProtectedPath(path: string, host: PathHost = NATIVE_PATH_HOST): boolean {
  const resolved = host.path.resolve(path)
  const target = host.windows || process.platform === "darwin" ? resolved.toLowerCase() : resolved
  for (const entry of protectedSpellings(host)) {
    if (target === entry.exact || target.startsWith(entry.prefix)) return true
  }
  return false
}

/** Throws `forbidden` when either spelling of a path lands in `protectedRoots`. */
export function assertNotProtected(paths: string[], host: PathHost = NATIVE_PATH_HOST): void {
  if (paths.some((path) => isProtectedPath(path, host))) throw protectedPath()
}

const POSIX_SENSITIVE_ROOTS = ["/etc", "/private/etc", "/var/db", "/private/var/db", "/System", "/proc", "/sys", "/dev"]
const WINDOWS_SENSITIVE_USER_DIRS = [
  "\\google\\chrome\\user data",
  "\\microsoft\\edge\\user data",
  "\\microsoft\\protect",
  "\\microsoft\\credentials",
  "\\microsoft\\vault",
  "\\bravesoftware",
  "\\mozilla\\firefox\\profiles",
  "\\1password",
  "\\appdata\\roaming\\gh",
  "\\appdata\\local\\gh",
  "\\gnupg",
]

export function hasPathHiddenSegment(path: string): boolean {
  return path.split(/[\\/]+/).some((segment) => segment.startsWith(".") && segment !== "." && segment !== "..")
}

export function isSystemSensitivePath(path: string, windows: boolean): boolean {
  if (windows) {
    const unified = win32.normalize(path.replace(/\//g, "\\")).toLowerCase().replace(/^[a-z]:/, "")
    return unified === "\\windows\\system32\\config"
      || unified.startsWith("\\windows\\system32\\config\\")
      || unified === "\\windows\\ntds"
      || unified.startsWith("\\windows\\ntds\\")
  }
  const normalized = posix.normalize(path.replace(/\\/g, "/")).replace(/\/+$/, "") || "/"
  const fold = process.platform === "darwin"
  const candidate = fold ? normalized.toLowerCase() : normalized
  for (const root of POSIX_SENSITIVE_ROOTS) {
    const target = fold ? root.toLowerCase() : root
    if (candidate === target || candidate.startsWith(`${target}/`)) return true
  }
  return false
}

export function isSensitiveUserLibraryPath(path: string, windows: boolean): boolean {
  if (windows) {
    const unified = win32.normalize(path.replace(/\//g, "\\")).toLowerCase()
    return WINDOWS_SENSITIVE_USER_DIRS.some((segment) => unified.includes(`${segment}\\`) || unified.endsWith(segment))
  }
  const normalized = posix.normalize(path.replace(/\\/g, "/")).replace(/\/+$/, "") || "/"
  const fold = process.platform === "darwin"
  const candidate = fold ? normalized.toLowerCase() : normalized
  const rawLibRoot = posix.normalize(join(homedir(), "Library").replace(/\\/g, "/")).replace(/\/+$/, "")
  const libRoot = fold ? rawLibRoot.toLowerCase() : rawLibRoot
  const icloudRoot = `${libRoot}/${fold ? "mobile documents" : "Mobile Documents"}`
  if (candidate === icloudRoot || candidate.startsWith(`${icloudRoot}/`)) return false
  return candidate === libRoot || candidate.startsWith(`${libRoot}/`)
}

function assertExternalPathAllowed(rawPath: string, normalized: string, windows: boolean, host: PathHost): void {
  if (windows && (isUncPath(rawPath) || windowsPathProblem(rawPath) || isUncPath(normalized) || windowsPathProblem(normalized))) {
    throw outsideWorkspace()
  }
  if (!windows && normalized === "/") throw outsideWorkspace()
  assertNotProtected([rawPath, normalized], host)
  if (isSystemSensitivePath(normalized, windows) || isSensitiveUserLibraryPath(normalized, windows)) {
    throw outsideWorkspace()
  }
  if (hasPathHiddenSegment(rawPath) || hasPathHiddenSegment(normalized)) throw hiddenPath()
}

async function classifyFsPath(input: string, root: string, host: PathHost) {
  if (input.includes("\0")) throw Object.assign(new Error("path required"), { code: "invalid" })
  const trimmed = input.trim()
  const resolvedRoot = host.path.resolve(root)
  if (!trimmed || !host.path.isAbsolute(trimmed)) {
    return { external: false as const, input, root: resolvedRoot }
  }
  if (host.windows && (isUncPath(trimmed) || windowsPathProblem(trimmed))) {
    throw outsideWorkspace()
  }
  const candidate = host.path.resolve(trimmed)
  if (!escapes(resolvedRoot, candidate, host)) {
    return { external: false as const, input, root: resolvedRoot }
  }
  const realRoot = await realpathDeepAsync(resolvedRoot, host)
  if (!escapes(realRoot, candidate, host)) {
    return { external: false as const, input: candidate, root: realRoot }
  }
  return { external: true as const, raw: trimmed, candidate }
}

function isDirentUnknown(entry: Dirent): boolean {
  return !entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink()
    && !entry.isBlockDevice() && !entry.isCharacterDevice() && !entry.isFIFO() && !entry.isSocket()
}

async function assertExternalParentAllowed(candidate: string, windows: boolean, host: PathHost): Promise<void> {
  const candidateParent = host.path.dirname(candidate)
  if (candidateParent === candidate) return
  const resolvedParent = await realpathDeepAsync(candidateParent, host).catch((error) => {
    const code = (error as { code?: string }).code
    if (code === "forbidden") throw error
    if (code === "ELOOP" || code === "EACCES" || code === "EPERM") throw outsideWorkspace()
    throw error
  })
  const resolvedCandidate = host.path.join(resolvedParent, host.path.basename(candidate))
  assertExternalPathAllowed(resolvedCandidate, host.path.resolve(resolvedCandidate), windows, host)
}

export type ResolvedFsFile = {
  path: string
  real: string
  confineRoot: string
  confineRootIdentity?: BigIntStats
  info: BigIntStats
  external: boolean
  singleLink: boolean
}

/**
 * Resolves a file for `fs.read` or `/v1/fs/file`. Relative and in-workspace paths keep strict `resolveSafeAsync`
 * confinement; explicit absolute external local paths are allowed unless protected, sensitive, hidden, symlinked,
 * non-regular, or hard-linked.
 */
export async function resolveFsFileAsync(
  input: string,
  root = WORKSPACE_ROOT,
  host: PathHost = NATIVE_PATH_HOST,
  options?: { nonRegularCode?: "invalid" | "forbidden" },
): Promise<ResolvedFsFile> {
  const nonRegularCode = options?.nonRegularCode ?? "invalid"
  const classified = await classifyFsPath(input, root, host)
  if (!classified.external) {
    const abs = await resolveSafeAsync(classified.input, classified.root, host)
    const [real, realRoot] = await Promise.all([realpath(abs), realpath(classified.root)])
    const checked = await resolveSafeAsync(real, realRoot, host)
    const info = await stat(checked, { bigint: true })
    if (info.isDirectory()) throw Object.assign(new Error("is a directory"), { code: "invalid" })
    if (!info.isFile()) throw Object.assign(new Error("not a regular file"), { code: nonRegularCode })
    return { path: abs, real: checked, confineRoot: realRoot, info, external: false, singleLink: false }
  }
  const windows = host.windows
  await warmProtectedRoots(host)
  assertExternalPathAllowed(classified.raw, classified.candidate, windows, host)
  await assertExternalParentAllowed(classified.candidate, windows, host)
  const linkStat = await lstat(classified.candidate, { bigint: true })
  if (linkStat.isSymbolicLink()) throw outsideWorkspace()
  const real = await realpath(classified.candidate)
  assertExternalPathAllowed(classified.raw, host.path.resolve(real), windows, host)
  if (linkStat.isDirectory()) throw Object.assign(new Error("is a directory"), { code: "invalid" })
  if (!linkStat.isFile()) throw Object.assign(new Error("not a regular file"), { code: nonRegularCode })
  if (linkStat.nlink !== 1n) throw Object.assign(new Error("file has other names"), { code: "forbidden" })
  const parent = host.path.dirname(real)
  const parentIdentity = await lstat(parent, { bigint: true })
  return { path: real, real, confineRoot: parent, confineRootIdentity: parentIdentity, info: linkStat, external: true, singleLink: true }
}

/**
 * Resolves a directory for `fs.list` or `fs.search`. Relative and in-workspace paths keep strict `resolveSafeAsync`
 * confinement; explicit absolute external local directories are allowed under the same external guards.
 */
export async function resolveFsDirectoryAsync(
  input: string,
  root = WORKSPACE_ROOT,
  host: PathHost = NATIVE_PATH_HOST,
): Promise<{ path: string; external: boolean; root: string | null }> {
  const classified = await classifyFsPath(input, root, host)
  if (!classified.external) {
    const abs = await resolveSafeAsync(classified.input, classified.root, host)
    return { path: abs, external: false, root: classified.root }
  }
  const windows = host.windows
  await warmProtectedRoots(host)
  assertExternalPathAllowed(classified.raw, classified.candidate, windows, host)
  await assertExternalParentAllowed(classified.candidate, windows, host)
  const linkStat = await lstat(classified.candidate, { bigint: true })
  if (linkStat.isSymbolicLink()) throw outsideWorkspace()
  const real = await realpath(classified.candidate)
  assertExternalPathAllowed(classified.raw, host.path.resolve(real), windows, host)
  if (!linkStat.isDirectory()) throw Object.assign(new Error("not a directory"), { code: "invalid" })
  return { path: real, external: true, root: null }
}

/** Any segment of a root-relative path starting with `.`: `.ssh/id_ed25519`, `proj/.env`, `.git/config`. */
export function hasHiddenSegment(rel: string, host: PathHost = NATIVE_PATH_HOST): boolean {
  return rel.split(host.path.sep).some((segment) => segment.startsWith("."))
}

// On Windows `relative` answers with an absolute path for another drive or UNC share; that is outside too.
// (path.win32.relative already compares case-insensitively, as NTFS does.)
export function escapes(root: string, candidate: string, host: PathHost = NATIVE_PATH_HOST): boolean {
  const rel = host.path.relative(root, candidate)
  return rel.startsWith(`..${host.path.sep}`) || rel === ".." || host.path.isAbsolute(rel)
}

// Resolves symlinks in the deepest existing ancestor, so a path that does not exist yet is judged by
// where it would land. A dangling symlink cannot be judged and is refused.
function realpathDeep(path: string, host: PathHost = NATIVE_PATH_HOST): string {
  const missing: string[] = []
  let current = path
  for (;;) {
    try {
      return host.path.join(host.realpath(current), ...missing)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error
      let isLink = false
      try {
        isLink = host.isSymbolicLink(current)
      } catch {
        isLink = false
      }
      if (isLink) throw outsideWorkspace()
      const parent = host.path.dirname(current)
      if (parent === current) return path
      missing.unshift(host.path.basename(current))
      current = parent
    }
  }
}

export async function realpathDeepAsync(path: string, host: PathHost = NATIVE_PATH_HOST): Promise<string> {
  const realpathOf = host.realpathAsync ?? (async (value: string) => host.realpath(value))
  const linkOf = host.isSymbolicLinkAsync ?? (async (value: string) => host.isSymbolicLink(value))
  const missing: string[] = []
  let current = path
  for (;;) {
    try {
      return host.path.join(await realpathOf(current), ...missing)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error
      let isLink = false
      try {
        isLink = await linkOf(current)
      } catch {
        isLink = false
      }
      if (isLink) throw outsideWorkspace()
      const parent = host.path.dirname(current)
      if (parent === current) return path
      missing.unshift(host.path.basename(current))
      current = parent
    }
  }
}

// The lexical part runs before any file system call, so Windows device / UNC paths are refused without touching them.
function lexicalCandidate(input: string | undefined, root: string, host: PathHost): string {
  if (host.windows && input && windowsPathProblem(input)) throw outsideWorkspace()
  const candidate = host.path.resolve(root, input?.trim() ? input : ".")
  if (escapes(root, candidate, host)) throw outsideWorkspace()
  return candidate
}

function judgeResolved(root: string, candidate: string, realRoot: string, real: string, host: PathHost): void {
  if (escapes(realRoot, real, host)) throw outsideWorkspace()
  if (hasHiddenSegment(host.path.relative(root, candidate), host) || hasHiddenSegment(host.path.relative(realRoot, real), host)) {
    throw hiddenPath()
  }
  assertNotProtected([candidate, real], host)
  if (
    isSystemSensitivePath(candidate, host.windows)
    || isSystemSensitivePath(real, host.windows)
    || isSensitiveUserLibraryPath(candidate, host.windows)
    || isSensitiveUserLibraryPath(real, host.windows)
  ) {
    throw outsideWorkspace()
  }
}

// Returns the requested spelling; both it and its symlink-resolved target must stay under root, and neither may
// pass through a hidden (dot) file or directory: those hold keys, tokens and repository internals.
// On Windows, device paths, alternate data streams and reserved names are refused first (platform/index.ts).
export function resolveSafe(input: string | undefined, root = WORKSPACE_ROOT, host: PathHost = NATIVE_PATH_HOST): string {
  const candidate = lexicalCandidate(input, root, host)
  const realRoot = realpathDeep(host.path.resolve(root), host)
  const real = realpathDeep(candidate, host)
  judgeResolved(root, candidate, realRoot, real, host)
  return candidate
}


/** The part of `resolveSafe` that needs no file system: escape, hidden segment and Rudder's own folders as spelled. */
export function writableLexically(input: string, root = WORKSPACE_ROOT, host: PathHost = NATIVE_PATH_HOST): boolean {
  try {
    const candidate = lexicalCandidate(input, root, host)
    if (hasHiddenSegment(host.path.relative(root, candidate), host)) return false
    if (isSystemSensitivePath(candidate, host.windows) || isSensitiveUserLibraryPath(candidate, host.windows)) return false
    return !isProtectedPath(candidate, host)
  } catch {
    return false
  }
}

/** `resolveSafe` with the realpath walk off the event loop: the same checks, the same errors. */
export async function resolveSafeAsync(input: string | undefined, root = WORKSPACE_ROOT, host: PathHost = NATIVE_PATH_HOST): Promise<string> {
  const candidate = lexicalCandidate(input, root, host)
  const [realRoot, real] = await Promise.all([
    realpathDeepAsync(host.path.resolve(root), host),
    realpathDeepAsync(candidate, host),
    warmProtectedRoots(host),
  ])
  judgeResolved(root, candidate, realRoot, real, host)
  return candidate
}

const STALL_MEMORY_MS = 30_000
const inFlight = new Map<string, Promise<boolean>>()
const stalledAt = new Map<string, number>()

/**
 * Whether `path` can be stat-ed within `ms`; a stall on a hung mount counts as missing. One probe per path is in
 * flight at a time, and a path that stalled stays "missing" for 30 s without a new probe, so repeated lists cannot
 * park more and more stats in the fs worker pool. A Windows UNC path is false without being touched.
 */
export async function existsWithin(path: string, ms = 2000, probe: (path: string) => Promise<unknown> = stat, windows = isWindows()): Promise<boolean> {
  if (windows && isUncPath(path)) return false
  const now = Date.now()
  const stalled = stalledAt.get(path)
  if (stalled !== undefined) {
    if (now - stalled < STALL_MEMORY_MS) return false
    stalledAt.delete(path)
  }
  if (stalledAt.size > 256) {
    for (const [entryPath, ts] of stalledAt) {
      if (now - ts >= STALL_MEMORY_MS) stalledAt.delete(entryPath)
    }
  }
  let running = inFlight.get(path)
  if (!running) {
    const operation = probe(path).then(() => true, () => false).finally(() => {
      if (inFlight.get(path) === operation) inFlight.delete(path)
    })
    inFlight.set(path, operation)
    running = operation
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((done) => {
    timer = setTimeout(() => {
      stalledAt.set(path, Date.now())
      done(false)
    }, ms)
    timer.unref?.()
  })
  return Promise.race([running, timeout]).finally(() => clearTimeout(timer))
}

/** Test hook: forget every stall and in-flight probe. */
export function resetExistsWithin(): void {
  inFlight.clear()
  stalledAt.clear()
}

const LIST_LIMIT = 200

export async function listDir(path: string, root = WORKSPACE_ROOT) {
  const resolved = await resolveFsDirectoryAsync(path, root)
  const abs = resolved.path
  const windows = isWindows()
  const entries = await readdir(abs, { withFileTypes: true })
  const visible = entries.filter((entry) => {
    if (entry.name.startsWith(".")) return false
    const full = join(abs, entry.name)
    if (isProtectedPath(full) || isSystemSensitivePath(full, windows) || isSensitiveUserLibraryPath(full, windows)) return false
    if (resolved.external && entry.isSymbolicLink()) return false
    return true
  })
  const prepared = await Promise.all(
    visible.map(async (entry) => {
      const full = join(abs, entry.name)
      if (resolved.external && isDirentUnknown(entry)) {
        try {
          const info = await lstat(full)
          if (info.isSymbolicLink()) return null
          return { name: entry.name, path: full, directory: info.isDirectory(), size: info.size as number | undefined }
        } catch {
          return null
        }
      }
      return { name: entry.name, path: full, directory: entry.isDirectory(), size: undefined as number | undefined }
    }),
  )
  const kept = prepared.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
  // Sort before the cut so the first page is the same folders-first order the phone shows, not readdir order.
  kept.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))
  const items = (
    await Promise.all(
      kept.slice(0, LIST_LIMIT).map(async (entry) => {
        if (resolved.external) {
          if (entry.size !== undefined) {
            return { name: entry.name, path: entry.path, directory: entry.directory, size: entry.size }
          }
          try {
            const info = await lstat(entry.path)
            if (info.isSymbolicLink()) return null
            return { name: entry.name, path: entry.path, directory: info.isDirectory(), size: info.size }
          } catch {
            return { name: entry.name, path: entry.path, directory: entry.directory, size: 0 }
          }
        }
        let size = 0
        try {
          const info = await stat(entry.path)
          size = info.size
        } catch {
          size = 0
        }
        return { name: entry.name, path: entry.path, directory: entry.directory, size }
      }),
    )
  ).filter((item): item is NonNullable<typeof item> => item !== null)
  let parent: string | null
  if (!resolved.external) {
    parent = abs === resolved.root ? null : dirname(abs)
  } else {
    const candidateParent = dirname(abs)
    parent =
      candidateParent === abs
      || (!windows && candidateParent === "/")
      || isProtectedPath(candidateParent)
      || isSystemSensitivePath(candidateParent, windows)
      || isSensitiveUserLibraryPath(candidateParent, windows)
      || hasPathHiddenSegment(candidateParent)
        ? null
        : candidateParent
  }
  return {
    path: abs,
    parent,
    entries: items,
    truncated: kept.length > LIST_LIMIT,
  }
}

// Reads at most limit + 1 bytes; `bytes` is the size on disk. FIFOs and devices are refused before open.
export async function readWorkspaceFile(path: string, limit = 32_000, root = WORKSPACE_ROOT) {
  const resolved = await resolveFsFileAsync(path, root)
  const handle = await openRegular(resolved.real, resolved.info, resolved.confineRoot, resolved.confineRootIdentity, { singleLink: resolved.singleLink })
  let buf: Buffer
  try {
    const chunk = Buffer.alloc(limit + 1)
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, 0)
    buf = chunk.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
  const truncated = buf.byteLength > limit || resolved.info.size > BigInt(limit)
  // Same heuristic as git: a NUL byte in the first 8000 bytes means binary.
  const binary = buf.subarray(0, 8000).includes(0)
  return { path: resolved.path, text: binary ? "" : buf.subarray(0, limit).toString("utf8"), truncated, bytes: Math.max(Number(resolved.info.size), buf.byteLength), binary }
}

/**
 * Opens `path` only if it is still the regular file `expected` described. O_NONBLOCK keeps a FIFO swapped in after the
 * stat from blocking the open forever; the fstat then rejects it, or anything else with a different dev/ino.
 */
export async function openRegular(
  path: string,
  expected: StatIdentity,
  root?: string,
  expectedRoot?: StatIdentity,
  options?: { singleLink?: boolean },
): Promise<FileHandle> {
  const changed = () => Object.assign(new Error("file changed while opening"), { code: "invalid" })
  const opening = root ? openConfinedFile(root, path, expected, expectedRoot) : open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const handle = await opening.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP") throw changed()
    throw error
  })
  try {
    const big = typeof expected.ino === "bigint"
    const opened: StatIdentity = big ? await handle.stat({ bigint: true }) : await handle.stat()
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) throw changed()
    if (options?.singleLink && opened.nlink !== (big ? 1n : 1)) {
      throw Object.assign(new Error("file has other names"), { code: "forbidden" })
    }
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

/** Up to `limit` bytes of a stream; past it the rest is not read and `over` is set. Cut back to a whole UTF-8 character. */
async function readUpTo(stream: ReadableStream<Uint8Array>, limit: number): Promise<{ text: string; over: boolean }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let over = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (size + value.byteLength > limit) {
        chunks.push(value.subarray(0, limit - size))
        size = limit
        over = true
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      size += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  let bytes = chunks.length === 1 ? Buffer.from(chunks[0]!.buffer, chunks[0]!.byteOffset, chunks[0]!.byteLength) : Buffer.concat(chunks, size)
  if (over) {
    // Drop a trailing partial character: back up over continuation bytes to the lead byte and drop it if incomplete.
    let start = bytes.length - 1
    while (start > 0 && (bytes[start]! & 0xc0) === 0x80) start--
    const lead = bytes[start] ?? 0
    const width = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2
    if (start + width > bytes.length) bytes = bytes.subarray(0, start)
  }
  return { text: bytes.toString("utf8"), over }
}

/**
 * Runs `argv` reading at most `limit` bytes of stdout: past that the process is killed rather than read to the end,
 * and `truncated` is set (its exit code is then whatever the kill left).
 */
export async function spawnCapped(argv: string[], limit: number, signal?: AbortSignal) {
  return sharedGitQueue().run(
    async (queueSignal) => {
      const combined = signal ? AbortSignal.any([signal, queueSignal]) : queueSignal
      combined.throwIfAborted()
      const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", signal: combined })
      const [out, err] = await Promise.all([readUpTo(proc.stdout, limit), readUpTo(proc.stderr, GIT_STDERR_LIMIT)])
      if (out.over || err.over) proc.kill()
      const code = await proc.exited
      combined.throwIfAborted()
      return { stdout: out.text, stderr: err.text, code, truncated: out.over }
    },
    { signal },
  )
}

/** Git output past this is not something the phone can use; the cap only guards against a runaway repository. */
export const GIT_OUTPUT_LIMIT = 16 * 1024 * 1024
const GIT_STDERR_LIMIT = 64 * 1024

/**
 * argv for a git command run on the phone's behalf in a repository Rudder did not vet (a cloned one may carry a hostile
 * `.git/config` or `.gitattributes`). The fsmonitor hook would run on every status, an external diff or textconv
 * driver on every diff, and a filter driver on every status, add or restore of a file its attributes name; none is
 * needed to read a status, a patch or a snapshot. `--no-optional-locks` keeps a status from rewriting the index under
 * the agent. `--no-lazy-fetch`: a repository that calls itself a partial clone would otherwise fetch a missing object
 * from its promisor remote, running the transport (`core.sshCommand`) its config names. Status and diff skip
 * submodules (`--ignore-submodules=all`): checking one runs git inside it under its own config, whose filter drivers
 * the overrides below don't cover. `args` starts `-C <dir> <subcommand>`.
 */
/** Git config env overrides neutralizing repo-local execution hooks for subprocesses such as `gh` that invoke `git`. */
export function hardenedGitConfigEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const pairs: Array<[string, string]> = [
    ["core.fsmonitor", "false"],
    ["core.hooksPath", "/dev/null"],
    ["submodule.recurse", "false"],
    ["core.gitProxy", ""],
    ["core.askPass", ""],
    ["core.pager", "cat"],
    ["diff.external", ""],
    ["protocol.ext.allow", "never"],
    ["protocol.fd.allow", "never"],
  ]
  const rawCount = Number(baseEnv.GIT_CONFIG_COUNT ?? "0")
  const offset = Number.isInteger(rawCount) && rawCount >= 0 ? rawCount : 0
  const env: Record<string, string> = {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ASKPASS: "",
    GIT_PAGER: "cat",
    GIT_CONFIG_COUNT: String(offset + pairs.length),
  }
  pairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${offset + index}`] = key
    env[`GIT_CONFIG_VALUE_${offset + index}`] = value
  })
  return env
}

const UNSAFE_LOCAL_CONFIG_REGEX =
  "^(core\\.(sshcommand|gitproxy|askpass|pager|editor)|sequence\\.editor|pager\\.|diff\\.external$|diff\\..*\\.(command|textconv)$|filter\\.|merge\\..*\\.driver$|alias\\.|credential\\.|protocol\\.|ssh\\.variant$|remote\\..*\\.(uploadpack|receivepack)$|url\\..*\\.(insteadof|pushinsteadof)$|gpg\\.)"
const SAFE_GIT_URL_SCHEMES = new Set(["https", "http", "ssh", "git", "file"])

function isSafeGitRemoteUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!trimmed || trimmed.startsWith("-") || /[\0\r\n]/.test(trimmed)) return false
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed)
  if (schemeMatch) return SAFE_GIT_URL_SCHEMES.has(schemeMatch[1]!.toLowerCase())
  // Block git remote-helper transports such as `ext::...` and `fd::...`.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*::/.test(trimmed)) return false
  return true
}

/** Rejects repo-local/worktree config keys and remote URL schemes capable of arbitrary command execution. */
export async function assertSafeRepoConfig(top: string, options: { remote?: string; signal?: AbortSignal } = {}): Promise<void> {
  const cfg = await gitCapped(
    ["-C", top, "config", "--show-scope", "-z", "--name-only", "--get-regexp", UNSAFE_LOCAL_CONFIG_REGEX],
    [0, 1],
    64 * 1024,
    options.signal,
  )
  const fields = cfg.stdout.split("\0")
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const scope = fields[i]
    const key = fields[i + 1] ?? ""
    if (scope === "local" || scope === "worktree") {
      throw Object.assign(new Error(`refusing operation because repository local config overrides ${key}`), { code: "unsafe_git_config" })
    }
  }
  if (options.remote) {
    const [fetchOut, pushOut] = await Promise.all([
      gitCapped(["-C", top, "remote", "get-url", "--all", "--", options.remote], [0, 2], 16 * 1024, options.signal),
      gitCapped(["-C", top, "remote", "get-url", "--push", "--all", "--", options.remote], [0, 2], 16 * 1024, options.signal),
    ])
    for (const url of [...fetchOut.stdout.split("\n"), ...pushOut.stdout.split("\n")]) {
      const trimmed = url.trim()
      if (!trimmed) continue
      if (!isSafeGitRemoteUrl(trimmed)) {
        throw Object.assign(new Error(`refusing push to unsafe remote URL on ${options.remote}: ${trimmed.slice(0, 64)}`), { code: "unsafe_git_config" })
      }
    }
  }
}

export async function hardenedGit(args: string[], signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted()
  const [flag, dir, subcommand, ...rest] = args
  const submodules = subcommand === "diff" || subcommand === "status" ? ["--ignore-submodules=all"] : []
  const diffFlags = subcommand === "diff" ? ["--no-ext-diff", "--no-textconv"] : []
  const command = flag === "-C" && subcommand !== undefined ? [flag, dir!, subcommand, ...diffFlags, ...submodules, ...rest] : args
  const filters = flag === "-C" && dir !== undefined ? await scopedFilterOverrides(dir, subcommand, rest, signal) : []
  return [
    "git",
    "--no-optional-locks",
    "--no-lazy-fetch",
    "--literal-pathspecs",
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-c", "submodule.recurse=false",
    "-c", "core.gitProxy=",
    "-c", "protocol.ext.allow=never",
    "-c", "protocol.fd.allow=never",
    ...filters,
    ...command,
  ]
}

/**
 * Subcommands that never run a filter driver: they read refs, the index or objects, or (`clean`) only delete. Only
 * `worktree list` is filter-free (`worktree add` checks out files and can invoke smudge/process filters).
 */
const FILTER_FREE_SUBCOMMANDS = new Set(["rev-parse", "write-tree", "ls-files", "ls-tree", "pack-objects", "cat-file", "clean"])

function isFilterFreeSubcommand(subcommand: string | undefined, rest: readonly string[]): boolean {
  if (subcommand === undefined) return false
  if (subcommand === "worktree") return rest[0] === "list"
  return FILTER_FREE_SUBCOMMANDS.has(subcommand)
}

/** Per operation and directory: the latest read of the filter overrides, and the read still running, if any. */
type OperationReads = Map<string, { latest: Promise<string[]>; pending: Promise<string[]> | undefined }>
const gitOperationScope = new AsyncLocalStorage<OperationReads>()

/**
 * Runs `fn` as one git operation, so its commands spawn fewer `git config` reads (review2-1117: each is ~11.7 ms). A
 * command that may run a filter driver still gets overrides read right before it (commands started together share
 * that read), so a driver configured while the operation runs, say by a turn's background task between a snapshot's
 * listing and its `git add`, is neutralized too; only filter-free commands reuse the operation's latest read. Nothing
 * is kept past the operation. Nested calls join the outer operation.
 */
export function gitOperation<T>(fn: () => Promise<T>): Promise<T> {
  return gitOperationScope.getStore() ? fn() : gitOperationScope.run(new Map(), fn)
}

/** `fn` with each call run as one `gitOperation`. */
export function asGitOperation<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return (...args) => gitOperation(() => fn(...args))
}

function scopedFilterOverrides(dir: string, subcommand: string | undefined, rest: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const reads = gitOperationScope.getStore()
  if (!reads) return repoFilterOverrides(dir, signal)
  const entry = reads.get(dir)
  if (entry && isFilterFreeSubcommand(subcommand, rest)) return entry.latest
  // Join a read that is still running: it started no earlier than this command was asked for, give or take its own
  // few milliseconds, which is the window every hardened command has had.
  if (entry?.pending) return entry.pending
  const read = repoFilterOverrides(dir, signal)
  const next: { latest: Promise<string[]>; pending: Promise<string[]> | undefined } = { latest: read, pending: read }
  reads.set(dir, next)
  const settle = () => {
    if (next.pending === read) next.pending = undefined
  }
  read.then(settle, settle)
  return read
}

/**
 * `-c` pairs that turn every filter driver the repository's own config defines (`.git/config`, its includes, the
 * worktree config) into a pass-through. The owner's global and system drivers (git-lfs) are theirs and stay. Reading
 * config runs nothing. A driver name git's `-c` can't spell (it holds `=`) is refused rather than left to run.
 */
async function repoFilterOverrides(dir: string, signal?: AbortSignal): Promise<string[]> {
  return sharedGitQueue().run(
    async (queueSignal) => {
      const combined = signal ? AbortSignal.any([signal, queueSignal]) : queueSignal
      combined.throwIfAborted()
      const proc = Bun.spawn(["git", "-C", dir, "config", "--show-scope", "-z", "--name-only", "--get-regexp", "^filter\\."], {
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
        signal: combined,
      })
      const fields = (await new Response(proc.stdout).text()).split("\0")
      await proc.exited
      combined.throwIfAborted()
      const names = new Set<string>()
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const scope = fields[i]
        const key = fields[i + 1] ?? ""
        if (scope === "global" || scope === "system") continue
        // An empty name (`filter..clean`) is a driver too: `filter=` in an attributes file selects it.
        names.add(key.slice("filter.".length, key.lastIndexOf(".")))
      }
      const overrides: string[] = []
      for (const name of names) {
        if (name.includes("=")) throw Object.assign(new Error(`git refused: filter driver "${name}" in ${dir}`), { code: "git" })
        for (const [key, value] of [["clean", "cat"], ["smudge", "cat"], ["process", ""], ["required", "false"]]) {
          overrides.push("-c", `filter.${name}.${key}=${value}`)
        }
      }
      return overrides
    },
    { signal },
  )
}

/** Git's stdout, at most `limit` bytes; `truncated` output counts as success, since the kill decided the exit code. */
export async function gitCapped(args: string[], okCodes: number[], limit: number, signal?: AbortSignal) {
  const { stdout, stderr, code, truncated } = await spawnCapped(await hardenedGit(args, signal), limit, signal)
  if (!truncated && !okCodes.includes(code)) throw Object.assign(new Error(stderr.trim() || `git ${args[2] ?? ""} failed`), { code: "git" })
  return { stdout, truncated }
}

export async function git(args: string[], okCodes = [0], signal?: AbortSignal) {
  return (await gitCapped(args, okCodes, GIT_OUTPUT_LIMIT, signal)).stdout
}

/** `git hash-object -t tree /dev/null`: diff base for a repository with no commits yet. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
const GIT_FILE_LIMIT = 500
const GIT_PATCH_LIMIT = 64_000

export type GitFileStatus = "M" | "A" | "D" | "R" | "C" | "U" | "?"

export interface GitFile {
  /** Relative to `root` (see `repoView`). */
  path: string
  origPath?: string
  status: GitFileStatus
  /** Porcelain v2 XY: index and worktree codes, `.` for unchanged. */
  index: string
  worktree: string
  /** Derived convenience flags for staging checkboxes (v263, additive). */
  staged?: boolean
  unstaged?: boolean
  /** `git diff --numstat HEAD`; absent for untracked files, both absent for binary files. */
  added?: number
  removed?: number
  binary?: boolean
}

function fileStatus(xy: string): GitFileStatus {
  const [x = ".", y = "."] = xy
  if (x === "R") return "R"
  if (x === "C") return "C"
  if (x === "A") return "A"
  if (x === "D" || y === "D") return "D"
  return "M"
}

/** Parses `git status --porcelain=v2 --branch -z`. */
export function parseStatusV2(out: string) {
  const tokens = out.split("\0")
  let branch: string | null = null
  let oid: string | null = null
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  const files: GitFile[] = []
  const fields = (line: string, count: number) => {
    const parts = line.split(" ")
    return { head: parts.slice(0, count), path: parts.slice(count).join(" ") }
  }
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i]!
    if (!line) continue
    if (line.startsWith("# branch.oid ")) {
      const value = line.slice(13)
      oid = value === "(initial)" ? null : value
    } else if (line.startsWith("# branch.head ")) {
      const value = line.slice(14)
      branch = value === "(detached)" ? null : value
    } else if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice(18)
    } else if (line.startsWith("# branch.ab ")) {
      const [a = "+0", b = "-0"] = line.slice(12).split(" ")
      ahead = Math.abs(Number(a)) || 0
      behind = Math.abs(Number(b)) || 0
    } else if (line.startsWith("1 ")) {
      const { head, path } = fields(line, 8)
      const xy = head[1] ?? ".."
      files.push({ path, status: fileStatus(xy), index: xy[0]!, worktree: xy[1]! })
    } else if (line.startsWith("2 ")) {
      const { head, path } = fields(line, 9)
      const xy = head[1] ?? ".."
      files.push({ path, origPath: tokens[++i], status: fileStatus(xy), index: xy[0]!, worktree: xy[1]! })
    } else if (line.startsWith("u ")) {
      const { head, path } = fields(line, 10)
      const xy = head[1] ?? "UU"
      files.push({ path, status: "U", index: xy[0]!, worktree: xy[1]! })
    } else if (line.startsWith("? ")) {
      files.push({ path: line.slice(2), status: "?", index: "?", worktree: "?" })
    }
  }
  return { branch, oid, upstream, ahead, behind, files }
}

/** Parses `git diff --numstat -z --no-renames`: `added\tremoved\tpath\0`, `-\t-\t` for binary. */
export function parseNumstat(out: string) {
  const counts = new Map<string, { added?: number; removed?: number; binary?: boolean }>()
  for (const record of out.split("\0")) {
    const [added, removed, ...rest] = record.split("\t")
    if (added === undefined || removed === undefined || rest.length === 0) continue
    const path = rest.join("\t")
    counts.set(path, added === "-" ? { binary: true } : { added: Number(added), removed: Number(removed) })
  }
  return counts
}

async function repoRoot(abs: string, signal?: AbortSignal) {
  return (await git(["-C", abs, "rev-parse", "--show-toplevel"], [0], signal)).trim()
}

/** Registered worktrees next to the checkout containing `cwd`. */
export async function siblingWorktrees(cwd: string, signal: AbortSignal): Promise<Map<string, string>> {
  return gitOperation(async () => {
    const top = await repoRoot(cwd, signal)
    const { stdout, truncated } = await gitCapped(["-C", cwd, "worktree", "list", "--porcelain", "-z"], [0], GIT_OUTPUT_LIMIT, signal)
    const siblings = new Map<string, string>()
    if (truncated) return siblings
    for (const record of stdout.split("\0\0")) {
      const [line, ...fields] = record.split("\0")
      if (!line?.startsWith("worktree ") || fields.some((field) => field === "bare" || field.startsWith("prunable"))) continue
      const path = line.slice("worktree ".length)
      if (path !== top && dirname(path) === dirname(top)) siblings.set(basename(path), path)
    }
    return siblings
  })
}

/**
 * `dir` spelled under `root`. Git reports a repository's real path, while `root` may reach it through a symlink;
 * `resolveSafe` judges a path as spelled under `root`, so a file in `dir` is named this way before it is checked.
 */
export async function spelledUnder(dir: string, root: string): Promise<string> {
  const [realRoot, realDir] = await Promise.all([realpathDeepAsync(resolve(root)), realpathDeepAsync(dir)])
  return resolve(root, relative(realRoot, realDir))
}

/**
 * The repository holding `abs`, as far as the phone may see it. `top` is git's root. When the workspace is a
 * subdirectory of the repository, `root` is the workspace instead and `scope` (the workspace relative to `top`)
 * is the pathspec that keeps every listing inside it, so no name or path outside the workspace is sent.
 * Paths sent to the phone are relative to `root`.
 */
export async function repoView(abs: string, workspace: string, signal?: AbortSignal) {
  const [top, real] = await Promise.all([repoRoot(abs, signal), realpathDeepAsync(resolve(workspace))])
  if (!escapes(real, top)) return { top, root: top, scope: "" }
  if (escapes(top, real)) throw outsideWorkspace()
  return { top, root: resolve(workspace), scope: relative(top, real) }
}

/** Rebases `top`-relative paths onto the workspace (`scope`), dropping any that lie outside it. */
function rebaseFiles(files: GitFile[], scope: string): GitFile[] {
  if (!scope) return files
  const prefix = `${scope}/`
  // The workspace itself untracked as a whole shows as `scope/`; `git status --short` spells that `./`.
  const inside = (path: string) => (path.startsWith(prefix) ? path.slice(prefix.length) || "./" : undefined)
  return files.flatMap(({ origPath, ...file }) => {
    const path = inside(file.path)
    if (path === undefined) return []
    const orig = origPath === undefined ? undefined : inside(origPath)
    return [{ ...file, path, ...(orig === undefined ? {} : { origPath: orig }) }]
  })
}

/** Wall-clock budget for listing the files inside untracked folders; past it the folders stay one row each. */
const UNTRACKED_LIST_BUDGET_MS = 3000

/**
 * Replaces each untracked folder row (`? lib/`, git's default spelling) with a row per file inside it, as
 * `git status --untracked-files=all` would, but bounded: `git ls-files --others --exclude-standard` (filter-free, so no
 * extra config read) names at most `limit + 1` files in total, its output is capped so git is stopped there, and it gets
 * `budgetMs`. A folder it could not list in full stays a folder row, and `truncated` says the list is incomplete.
 * A nested repository is listed by git as the folder itself, so it stays a folder row. `top`-relative paths in and out.
 */
export async function expandUntrackedDirs(top: string, files: GitFile[], limit: number, budgetMs = UNTRACKED_LIST_BUDGET_MS) {
  const dirs = files.filter((file) => file.status === "?" && file.path.endsWith("/")).map((file) => file.path)
  if (dirs.length === 0) return { files, truncated: false }
  // Enough bytes for `limit + 1` paths of any length git allows: the record past the limit proves there are more.
  const cap = (limit + 1) * 4097
  let listed: string[]
  let cut: boolean
  try {
    const signal = AbortSignal.timeout(budgetMs)
    const { stdout, truncated } = await gitCapped(["-C", top, "ls-files", "--others", "--exclude-standard", "-z", "--", ...dirs], [0], cap, signal)
    const records = stdout.split("\0")
    // The last record is either empty (output ended on its NUL) or cut short by the cap.
    records.pop()
    listed = records
    cut = truncated
  } catch (error) {
    if ((error as Error)?.name !== "TimeoutError" && (error as Error)?.name !== "AbortError") throw error
    return { files, truncated: true }
  }
  const inside = new Map<string, GitFile[]>(dirs.map((dir) => [dir, []]))
  for (const path of listed) {
    let slash = path.indexOf("/")
    while (slash !== -1) {
      const candidate = path.slice(0, slash + 1)
      const bucket = inside.get(candidate)
      if (bucket) {
        bucket.push({ path, status: "?", index: "?", worktree: "?" })
        break
      }
      slash = path.indexOf("/", slash + 1)
    }
  }
  // A cut listing still holds more than `limit` files (see `cap`), so whatever it left out is past the limit anyway.
  const out = files.flatMap((file) => {
    const rows = file.status === "?" ? inside.get(file.path) : undefined
    return rows && rows.length > 0 ? rows : [file]
  })
  return { files: out, truncated: cut || out.length > limit }
}

async function diffBase(abs: string) {
  const head = await git(["-C", abs, "rev-parse", "--verify", "--quiet", "HEAD"], [0, 1])
  return head.trim() ? "HEAD" : EMPTY_TREE
}

function formatPorcelainV1(parsed: ReturnType<typeof parseStatusV2>): string {
  const lines: string[] = []
  if (parsed.branch === null) {
    lines.push("## HEAD (no branch)")
  } else {
    let head = parsed.oid === null ? `## No commits yet on ${parsed.branch}` : `## ${parsed.branch}`
    if (parsed.upstream) {
      head += `...${parsed.upstream}`
      if (parsed.ahead > 0 || parsed.behind > 0) {
        const parts: string[] = []
        if (parsed.ahead > 0) parts.push(`ahead ${parsed.ahead}`)
        if (parsed.behind > 0) parts.push(`behind ${parsed.behind}`)
        head += ` [${parts.join(", ")}]`
      }
    }
    lines.push(head)
  }
  for (const file of parsed.files) {
    if (file.status === "?") {
      lines.push(`?? ${file.path}`)
      continue
    }
    const xy = `${file.index === "." ? " " : file.index}${file.worktree === "." ? " " : file.worktree}`
    if (file.origPath !== undefined && (file.status === "R" || file.status === "C")) {
      lines.push(`${xy} ${file.origPath} -> ${file.path}`)
    } else {
      lines.push(`${xy} ${file.path}`)
    }
  }
  return `${lines.join("\n")}\n`
}

/**
 * `text` is the original `git status --porcelain -b` output (synthesized from the single `--porcelain=v2` scan);
 * the structured fields (`root`, `branch`, `upstream`, `ahead` / `behind`, `files[]` with per-file counts against HEAD)
 * are additive. Everything is limited to the workspace (`repoView`); `text` keeps git's repository-relative spelling.
 */
async function detectDefaultBranch(top: string): Promise<string | null> {
  const sym = (await git(["-C", top, "symbolic-ref", "--short", "--quiet", "refs/remotes/origin/HEAD"], [0, 1])).trim()
  if (sym.startsWith("origin/")) return sym.slice("origin/".length)
  for (const name of ["main", "master"]) {
    const exists = (await git(["-C", top, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`], [0, 1])).trim()
    if (exists) return name
  }
  return null
}

async function gitStatusOnce(cwd: string, root = WORKSPACE_ROOT) {
  const abs = await resolveSafeAsync(cwd, root)
  const view = await repoView(abs, root)
  const scope = view.scope ? ["--", view.scope] : []
  const [v2, base, defaultBranch, remotesRaw] = await Promise.all([
    git(["-C", view.top, "status", "--porcelain=v2", "--branch", "-z", ...scope]),
    diffBase(abs),
    detectDefaultBranch(view.top),
    git(["-C", view.top, "remote"], [0, 1]),
  ])
  const parsed = parseStatusV2(v2)
  const hasRemote = remotesRaw.split("\n").some((line) => line.trim().length > 0)
  const isDefaultBranch = parsed.branch !== null && (parsed.branch === defaultBranch || parsed.branch === "main" || parsed.branch === "master")
  const text = formatPorcelainV1(parsed)
  const expanded = await expandUntrackedDirs(view.top, parsed.files, GIT_FILE_LIMIT)
  const all = rebaseFiles(expanded.files, view.scope)
  // `--relative` from `root`: paths relative to it, nothing outside it.
  const [counts, aheadOfDefaultRaw] = await Promise.all([
    git(["-C", view.root, "diff", "--numstat", "-z", "--no-renames", "--relative", base]).then(parseNumstat),
    !isDefaultBranch && defaultBranch && parsed.oid
      ? git(["-C", view.top, "rev-list", "--count", `${defaultBranch}..HEAD`], [0, 1, 128])
      : Promise.resolve(""),
  ])
  const aheadOfDefault = /^\d+$/.test(aheadOfDefaultRaw.trim()) ? Number(aheadOfDefaultRaw.trim()) : 0
  const files = all.slice(0, GIT_FILE_LIMIT).map((file) => ({
    ...file,
    staged: file.index !== "." && file.index !== "?" && file.index !== "!",
    unstaged: file.worktree !== ".",
    ...(counts.get(file.path) ?? {}),
  }))
  let stagedCount = 0
  let unstagedCount = 0
  let untrackedCount = 0
  let conflictedCount = 0
  for (const file of all) {
    if (file.status === "U") conflictedCount += 1
    else if (file.status === "?") untrackedCount += 1
    else {
      if (file.index !== "." && file.index !== "!") stagedCount += 1
      if (file.worktree !== ".") unstagedCount += 1
    }
  }
  return {
    cwd: abs,
    text,
    root: view.root,
    ...parsed,
    files,
    filesTruncated: expanded.truncated || all.length > GIT_FILE_LIMIT,
    stagedCount,
    unstagedCount,
    untrackedCount,
    conflictedCount,
    defaultBranch,
    isDefaultBranch,
    hasRemote,
    aheadOfDefault,
  }
}
export const gitStatus = asGitOperation(gitStatusOnce)

/**
 * Without `path`: the original `git diff --stat` text, limited to the workspace. With `path` (relative to `root`,
 * as `git.status` reports it): that file's unified diff against HEAD in `patch` (also `text`), untracked files as
 * all-added, capped at 64 KB with `truncated`. Dot files are refused (`resolveSafe`): `git.status` and the stat text
 * still name a changed `.gitignore`, since that is the repository's own change, but its content is not sent. A
 * directory is refused too, because its diff would carry the dot files inside it.
 */
const GIT_DIFF_TIMEOUT_MS = 15_000

async function gitDiffOnce(cwd: string, path?: string, root = WORKSPACE_ROOT) {
  const abs = await resolveSafeAsync(cwd, root)
  const view = await repoView(abs, root)
  const signal = AbortSignal.timeout(GIT_DIFF_TIMEOUT_MS)
  if (!path) {
    const { stdout, truncated } = await gitCapped(["-C", view.root, "diff", "--stat", "--relative"], [0], GIT_PATCH_LIMIT, signal)
    return { cwd: abs, text: stdout || "(clean)", truncated }
  }
  const base = await spelledUnder(view.root, root)
  const target = await resolveSafeAsync(resolve(base, path), root)
  const linkInfo = await lstat(target).catch(() => null)
  if (linkInfo && !linkInfo.isFile() && !linkInfo.isSymbolicLink()) {
    throw Object.assign(new Error("not a regular file"), { code: "invalid" })
  }
  const info = await stat(target).catch(() => null)
  if (info?.isDirectory()) throw Object.assign(new Error("is a directory"), { code: "invalid" })
  if (info && !info.isFile()) throw Object.assign(new Error("not a regular file"), { code: "invalid" })
  const rel = relative(base, target)
  const untracked = (await git(["-C", view.root, "status", "--porcelain=v1", "-z", "--", rel], [0], signal)).startsWith("?? ")
  // Read only up to the limit: git is stopped there instead of producing a huge patch nobody reads.
  const { stdout: text, truncated } = untracked
    ? await gitCapped(["-C", view.root, "diff", "--no-index", "--", "/dev/null", rel], [0, 1], GIT_PATCH_LIMIT, signal)
    : await gitCapped(["-C", view.root, "diff", "--relative", "--no-renames", await diffBase(abs), "--", rel], [0], GIT_PATCH_LIMIT, signal)
  const binary = /^Binary files .* differ$/m.test(text) && !text.includes("\n@@")
  return { cwd: abs, path: rel, root: view.root, text, patch: text, truncated, binary, untracked }
}
export const gitDiff = asGitOperation(gitDiffOnce)

const SEARCH_SKIP = new Set(["Library", "node_modules", ".git", "Movies", "Pictures", "Applications"])

/** Wall-clock budget for one `fs.search`: a huge tree (or a slow network mount) answers with what it found so far. */
export const SEARCH_BUDGET_MS = 1500

type SearchEntry = { name: string; path: string; directory: boolean; size: number }

/**
 * Names containing `query` (case-insensitive) in `root` and three levels below, at most `limit`. `truncated` (as on
 * `fs.list`) says the list is not complete: there were more than `limit` matches, or `budgetMs` ran out first.
 */
export async function searchFiles(
  query: string,
  root = WORKSPACE_ROOT,
  limit = 50,
  workspace = WORKSPACE_ROOT,
  budgetMs = SEARCH_BUDGET_MS,
  now: () => number = Date.now,
) {
  const needle = query.trim().toLowerCase()
  const resolved = await resolveFsDirectoryAsync(root, workspace)
  const start = resolved.path
  const windows = isWindows()
  if (!needle) return { query: needle, path: start, entries: [] as SearchEntry[], truncated: false }
  const entries: SearchEntry[] = []
  const deadline = now() + budgetMs
  let outOfTime = false
  // One match past `limit` proves there are more without walking the rest.
  const full = () => entries.length > limit
  const expired = () => {
    if (!outOfTime && now() >= deadline) outOfTime = true
    return outOfTime
  }

  async function walk(dir: string, depth: number) {
    if (full() || depth > 3 || expired()) return
    let items: Dirent[]
    try {
      items = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of items) {
      if (full() || expired()) return
      if (entry.name.startsWith(".") || SEARCH_SKIP.has(entry.name)) continue
      const path = join(dir, entry.name)
      if (isProtectedPath(path) || isSystemSensitivePath(path, windows) || isSensitiveUserLibraryPath(path, windows)) continue
      if (resolved.external && entry.isSymbolicLink()) {
        continue
      }
      let isDir = entry.isDirectory()
      let knownInfo: Awaited<ReturnType<typeof lstat>> | null = null
      if (resolved.external && isDirentUnknown(entry)) {
        knownInfo = await lstat(path).catch(() => null)
        if (!knownInfo || knownInfo.isSymbolicLink()) continue
        isDir = knownInfo.isDirectory()
      }
      if (entry.name.toLowerCase().includes(needle)) {
        if (resolved.external) {
          let info = knownInfo
          if (!info) {
            info = await lstat(path).catch(() => null)
          }
          if (info?.isSymbolicLink()) continue
          entries.push({ name: entry.name, path, directory: info ? info.isDirectory() : isDir, size: info?.size ?? 0 })
        } else {
          let size = 0
          try {
            size = (await stat(path)).size
          } catch {
            size = 0
          }
          entries.push({ name: entry.name, path, directory: isDir, size })
        }
      }
      if (isDir) await walk(path, depth + 1)
    }
  }

  await walk(start, 0)
  return { query: needle, path: start, entries: entries.slice(0, limit), truncated: full() || outOfTime }
}

export const MODELS = [
  // CLI aliases stay valid across releases; the live list comes from the adapter's list_models.
  { id: "sonnet", label: "Sonnet" },
  { id: "opus", label: "Opus" },
  { id: "haiku", label: "Haiku" },
]

export const SKILLS = [
  { id: "explain", trigger: "$explain", title: "Explain", detail: "Explain the following" },
  { id: "review", trigger: "$review", title: "Review", detail: "Review the following change" },
  { id: "test", trigger: "$test", title: "Test plan", detail: "Write a test plan" },
]
