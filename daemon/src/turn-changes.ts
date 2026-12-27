// r47: what one turn changed in the workspace. A turn starts and ends with a snapshot of the working tree written
// as a git tree object through a throwaway index, so neither the user's index nor the work tree is touched and new
// untracked files are included (`git stash create` would miss them). `turn.changes` and `turn.diff` compare the two
// trees, which stay fixed after the turn even when the files move on. Outside a git repository the turn's tool diffs
// are summed instead (counts marked `approx`, since agents send truncated texts).
//
// The two trees hold everything written in the folder during the turn, also by another Rudder session, an agent
// outside Rudder, the editor or a git merge. A changed file stays only when this turn's tools account for it
// (`ownFiles`): a tool named it, or its mtime falls in a window when one of the turn's tools was running (agents
// change files only through their tools). A file another session's tool named in an overlapping window is that
// session's. A deleted file has no mtime: it stays when named, or when the turn ran a shell command at all.
import { createHash } from "node:crypto"
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, stat, unlink, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ToolDiff } from "./adapter/types"
import { sniffImage } from "./image-bytes"
import { mapConcurrent, sharedGitQueue } from "./worker-pool"
import { asGitOperation, hardenedGit, repoView, resolveSafeAsync, spelledUnder, WORKSPACE_ROOT } from "./workspace"

export type TurnFileStatus = "M" | "A" | "D"

export type TurnFile = {
  /** Relative to the workspace view's root (as `git.status` spells it). */
  path: string
  status: TurnFileStatus
  added: number
  removed: number
  binary: boolean
  /** Size at the end of the turn (at the start for a deleted file). */
  bytes: number
  /** Sizes at the start / end of the turn; absent for an added / deleted side, outside git and before v57. */
  oldBytes?: number
  newBytes?: number
  /** Blob ids at the start / end of the turn; absent for an added / deleted file and outside git. */
  before?: string
  after?: string
}

export type TurnChanges = {
  turnId: string
  sessionId: string
  /** "git": two snapshots. "tools": summed from the turn's tool diffs (no snapshot was possible). */
  source: "git" | "tools"
  root: string
  base?: string
  head?: string
  archive?: { objects: string; base: string; head: string }
  snapshotUnavailable?: true
  startedAt: number
  endedAt: number
  files: TurnFile[]
  /** Counts estimated from truncated tool diffs. */
  approx: boolean
  /** Hunks between the two trees, plus one for each binary file (no hunk). */
  edits?: number
  /** Only for `source: "tools"`: the diffs per path, so `turn.diff` can answer without a repository. */
  diffs?: Record<string, ToolDiff[]>
}

/** `skipped`: the untracked files left out as too big (`SNAPSHOT_UNTRACKED_LIMIT`), each as path, size and mtime. */
export type TurnSnapshot = {
  top: string
  root: string
  scope: string
  tree: string
  head?: string
  headTree?: string
  skipped?: string[]
}

/** A file list past this is cut; the totals still count every file. */
export const TURN_FILE_LIMIT = 200
/** `turn.diff` patch cap, the same as `git.diff`. */
export const TURN_PATCH_LIMIT = 64_000
/** An image side bigger than this gets its size only, no preview. */
export const TURN_PREVIEW_LIMIT = 2 * 1024 * 1024
/** Image files the binary page shows as before / after pictures; the bytes are still checked by magic when sent. */
const PREVIEW_EXTENSIONS = /\.(png|jpe?g|gif|webp)$/i
/** A snapshot slower than this is given up; the turn then falls back to tool diffs. */
export const SNAPSHOT_TIMEOUT_MS = 5000
/**
 * perf-1112 round two (R6): an untracked file bigger than this stays out of the snapshots (a 300 MB file took 4.9 s
 * to hash and grew `.git` by 288 MB per turn). A turn whose skipped files changed is marked `approx`; a rewind keeps
 * them in place. More than `SNAPSHOT_SKIP_MAX` of them and the snapshot is given up (tool diffs instead).
 */
export const SNAPSHOT_UNTRACKED_LIMIT = 2 * 1024 * 1024
const SNAPSHOT_SKIP_MAX = 200

type Run = { stdout: string; stderr: string; code: number; truncated: boolean }

const STDERR_LIMIT = 64 * 1024

async function run(argv: string[], options: { env?: Record<string, string>; stdin?: string; limit?: number; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Run> {
  return sharedGitQueue().run(
    async (queueSignal) => {
      const signal = options.signal ? AbortSignal.any([options.signal, queueSignal]) : queueSignal
      signal.throwIfAborted()
      const limit = options.limit ?? 16 * 1024 * 1024
      const proc = Bun.spawn(argv, {
        stdout: "pipe",
        stderr: "pipe",
        stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
        env: options.env ? { ...process.env, ...options.env } : undefined,
        signal,
      })
      let killTimer: ReturnType<typeof setTimeout> | undefined
      const timer = options.timeoutMs
        ? setTimeout(() => {
            proc.kill()
            killTimer = setTimeout(() => proc.kill("SIGKILL"), 2000)
            killTimer.unref?.()
          }, options.timeoutMs)
        : undefined
      timer?.unref?.()
      try {
        const [out, err] = await Promise.all([readCapped(proc.stdout, limit, () => proc.kill()), readCapped(proc.stderr, STDERR_LIMIT, () => {})])
        const code = await proc.exited
        signal.throwIfAborted()
        return { stdout: out.text, stderr: err.text, code, truncated: out.over }
      } finally {
        if (timer) clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
      }
    },
    { signal: options.signal, timeoutMs: options.timeoutMs },
  )
}

export async function readCapped(stream: ReadableStream<Uint8Array>, limit: number, stop: () => void) {
  const chunks: Uint8Array[] = []
  let size = 0
  let over = false
  for await (const chunk of stream) {
    if (size + chunk.length > limit) {
      chunks.push(chunk.subarray(0, limit - size))
      size = limit
      over = true
      stop()
      break
    }
    chunks.push(chunk)
    size += chunk.length
  }
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
  return { text: decoder.decode(Buffer.concat(chunks), { stream: over }), over }
}

async function git(args: string[], options: Parameters<typeof run>[1] = {}, okCodes = [0]) {
  const result = await run(await hardenedGit(args, options.signal), options)
  if (!result.truncated && !okCodes.includes(result.code)) {
    throw Object.assign(new Error(result.stderr.trim() || `git ${args[2] ?? ""} failed`), { code: "git" })
  }
  return result
}

/** Whether `dir` or a parent holds `.git`: checked without spawning git, so a turn outside a repository starts at once. */
export async function insideGitRepo(dir: string): Promise<boolean> {
  let current = resolve(dir)
  for (;;) {
    if (await access(join(current, ".git")).then(() => true, () => false)) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

/**
 * The working tree under the workspace view as a tree object, or null when `cwd` is not in a git repository (or the
 * snapshot failed or took too long; the turn then counts tool diffs). Starts from a copy of the real index so git
 * only rehashes files whose stat changed. The copy keeps the real index's mtime: `copyFile` would stamp the throwaway
 * "now", and `git add -u` would then trust the stat cache for a same-size rewrite whose mtime still matches the index
 * entry once this snapshot runs in a later second (racy-git).
 */
async function snapshotTreeOnce(cwd: string, workspace = WORKSPACE_ROOT, options: { signal?: AbortSignal } = {}): Promise<TurnSnapshot | null> {
  const signal = options.signal ?? AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS)
  let view: Awaited<ReturnType<typeof repoView>>
  try {
    signal.throwIfAborted()
    if (!(await insideGitRepo(cwd))) return null
    view = await repoView(await resolveSafeAsync(cwd, workspace), workspace, signal)
  } catch {
    return null
  }
  const index = join(tmpdir(), `rudder-turn-${crypto.randomUUID()}.index`)
  try {
    // Combine index path, HEAD and HEAD^{tree} into one rev-parse so snapshots add zero extra git processes.
    // On unborn repos exit code is 128 while line 0 still carries the index path.
    const rev = await git(["-C", view.top, "rev-parse", "--git-path", "index", "HEAD", "HEAD^{tree}"], { signal }, [0, 128])
    const revLines = rev.stdout.split("\n")
    const indexPath = revLines[0]?.trim()
    if (!indexPath) return null
    const real = resolve(view.top, indexPath)
    const oidRe = /^[0-9a-f]{40,64}$/
    const head = rev.code === 0 && oidRe.test(revLines[1]?.trim() ?? "") ? revLines[1]!.trim() : undefined
    const headTree = rev.code === 0 && oidRe.test(revLines[2]?.trim() ?? "") ? revLines[2]!.trim() : undefined
    const info = await stat(real).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined
      throw err
    })
    if (info) {
      await copyFile(real, index)
      await utimes(index, info.atimeMs / 1000, Math.floor(info.mtimeMs) / 1000)
    }
    const env = { GIT_INDEX_FILE: index }
    const untracked = await untrackedFiles(view.top, view.scope, signal)
    if (!untracked) return null
    const { big, small } = untracked
    // `add -A` without the big ones: pathspecs are literal (hardenedGit), so the small untracked files are named.
    if (info) {
      if (!view.scope) await git(["-C", view.top, "add", "-u"], { env, signal })
      else {
        const tracked = await git(["-C", view.top, "ls-files", "--", view.scope], { env, signal, limit: 1024 })
        if (tracked.stdout) await git(["-C", view.top, "add", "-u", "--", view.scope], { env, signal })
      }
    }
    if (small.length > 0) {
      await git(["-C", view.top, "add", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, signal, stdin: small.join("\0") })
    }
    const tree = (await git(["-C", view.top, "write-tree"], { env, signal })).stdout.trim()
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return null
    return {
      ...view,
      tree,
      ...(head ? { head } : {}),
      ...(headTree ? { headTree } : {}),
      ...(big.length > 0 ? { skipped: big.map((file) => file.sign) } : {}),
    }
  } catch (error) {
    if (signal.aborted) return null
    console.warn(`rudderd: turn snapshot in ${cwd} failed:`, error instanceof Error ? error.message : error)
    return null
  } finally {
    await rm(index, { force: true }).catch(() => undefined)
  }
}
export const snapshotTree = asGitOperation(snapshotTreeOnce)

/**
 * The untracked, not ignored files under `scope`, relative to `top`: `big` ones (over `SNAPSHOT_UNTRACKED_LIMIT`, with
 * a path / size / mtime signature) and the `small` rest. Null when more than `SNAPSHOT_SKIP_MAX` are big or the list
 * is cut.
 */
async function untrackedFiles(top: string, scope: string, signal?: AbortSignal): Promise<{ big: { path: string; sign: string }[]; small: string[] } | null> {
  const listed = await git(["-C", top, "ls-files", "-o", "--exclude-standard", "-z", "--", scope || "."], { timeoutMs: SNAPSHOT_TIMEOUT_MS, signal })
  if (listed.truncated) return null
  const paths = listed.stdout.split("\0").filter(Boolean)
  const big: { path: string; sign: string }[] = []
  const small: string[] = []
  for (let start = 0; start < paths.length; start += 64) {
    signal?.throwIfAborted()
    const batch = paths.slice(start, start + 64)
    const infos = await Promise.all(batch.map((path) => lstat(join(top, path)).catch(() => undefined)))
    for (const [offset, info] of infos.entries()) {
      const path = batch[offset]!
      if (info?.isFile() && info.size > SNAPSHOT_UNTRACKED_LIMIT) big.push({ path, sign: `${path}\0${info.size}\0${info.mtimeMs}` })
      else small.push(path)
    }
    if (big.length > SNAPSHOT_SKIP_MAX) return null
  }
  return { big, small }
}

/** Whether a file left out of the end snapshot was new or changed since the start one: its line counts are unknown. */
export function skippedChanged(start: TurnSnapshot, end: TurnSnapshot): boolean {
  const before = new Set(start.skipped ?? [])
  return before.size !== (end.skipped ?? []).length || (end.skipped ?? []).some((sign) => !before.has(sign))
}

/** The files left out of either snapshot that the turn added, changed or removed, listed by size only. */
async function skippedFiles(start: TurnSnapshot, end: TurnSnapshot): Promise<TurnFile[]> {
  const parse = (signs: string[] | undefined) =>
    new Map((signs ?? []).map((sign) => {
      const [path = "", size = "0"] = sign.split("\0")
      return [path, { sign, size: Number(size) }] as const
    }))
  const before = parse(start.skipped)
  const after = parse(end.skipped)
  const prefix = start.scope ? `${start.scope}/` : ""
  const files: TurnFile[] = []
  const file = (path: string, status: TurnFileStatus, bytes: number, sides: { oldBytes?: number; newBytes?: number }): TurnFile => ({
    path: prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path,
    status,
    added: 0,
    removed: 0,
    binary: true,
    bytes,
    ...sides,
  })
  for (const [path, now] of after) {
    const was = before.get(path)
    if (was?.sign === now.sign) continue
    files.push(file(path, was ? "M" : "A", now.size, was ? { oldBytes: was.size, newBytes: now.size } : { newBytes: now.size }))
  }
  // Gone at the end, and not because it shrank into the snapshot.
  const deletedMissing = [...before.entries()].filter(([path]) => !after.has(path))
  if (deletedMissing.length > 0) {
    const existsFlags = await Promise.all(
      deletedMissing.map(([path]) => access(join(start.top, path)).then(() => true, () => false)),
    )
    for (let i = 0; i < deletedMissing.length; i += 1) {
      if (!existsFlags[i]) {
        const [path, was] = deletedMissing[i]!
        files.push(file(path, "D", was.size, { oldBytes: was.size }))
      }
    }
  }
  return files
}

/** A gitignore pattern matching exactly `path` (relative to the repository top). */
function exactPattern(path: string): string {
  return `/${path.replace(/[\\*?[\]!# ]/g, (char) => `\\${char}`)}`
}

/** Parses `git diff --raw -z --no-abbrev`: `:old new oldsha newsha S\0path\0`. */
export function parseRaw(out: string) {
  const entries: { path: string; status: TurnFileStatus; before?: string; after?: string }[] = []
  const tokens = out.split("\0")
  const zero = /^0+$/
  for (let i = 0; i < tokens.length; i++) {
    const head = tokens[i]
    if (!head?.startsWith(":")) continue
    const path = tokens[++i]
    if (path === undefined) break
    const [, , oldSha = "", newSha = "", code = "M"] = head.slice(1).split(" ")
    const status: TurnFileStatus = code.startsWith("A") ? "A" : code.startsWith("D") ? "D" : "M"
    entries.push({
      path,
      status,
      ...(zero.test(oldSha) ? {} : { before: oldSha }),
      ...(zero.test(newSha) ? {} : { after: newSha }),
    })
  }
  return entries
}

async function blobSizes(top: string, ids: string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>()
  if (ids.length === 0) return sizes
  const { stdout } = await git(["-C", top, "cat-file", "--batch-check"], { stdin: `${ids.join("\n")}\n` })
  for (const line of stdout.split("\n")) {
    const [id, type, size] = line.split(" ")
    if (id && type === "blob" && size) sizes.set(id, Number(size))
  }
  return sizes
}

/**
 * The tree a rewind should put the folder back to: the start of the first removed turn that has a git snapshot.
 * A removed turn that changed files without a snapshot blocks the restore. Putting the folder back would leave
 * that turn's edits in place and look like a full undo.
 */
export function snapshotToRestore(changes: TurnChanges[]): string | null {
  for (const change of changes) {
    if (change.source === "tools") return null
    if (change.source === "git" && change.base) return change.base
  }
  return null
}

/**
 * Makes the workspace match `tree` (a snapshot from `snapshotTree`). Ignored files and untracked files too big for a
 * snapshot stay. Anything else that appeared under the workspace after that snapshot is removed. Returns false when
 * the tree is gone (or there are too many big untracked files to keep).
 */
async function restoreWorktreeOnce(cwd: string, tree: string, workspace = WORKSPACE_ROOT): Promise<boolean> {
  let view: Awaited<ReturnType<typeof repoView>>
  try {
    view = await repoView(await resolveSafeAsync(cwd, workspace), workspace)
  } catch {
    return false
  }
  const exists = await git(["-C", view.top, "cat-file", "-e", `${tree}^{tree}`], {}, [0, 1])
  if (exists.code !== 0) return false
  const spec = view.scope || "."
  // Read before the restore: a big untracked file was never in a snapshot, so the clean below must not remove it.
  const untracked = await untrackedFiles(view.top, view.scope)
  if (!untracked) return false
  await git(["-C", view.top, "restore", "--source", tree, "--worktree", "--staged", "--", spec])
  await git(["-C", view.top, "clean", "-fd", ...untracked.big.flatMap((file) => ["-e", exactPattern(file.path)]), "--", spec])
  return true
}
export const restoreWorktree = asGitOperation(restoreWorktreeOnce)

type GitFileVersion = { blob: string; executable: boolean }
type OwnedRestore = { path: string; absolute: string; base: string; archive?: TurnChanges["archive"]; before: GitFileVersion | null; after: GitFileVersion | null }

function sameVersion(a: GitFileVersion | null, b: GitFileVersion | null): boolean {
  return a?.blob === b?.blob && a?.executable === b?.executable
}

async function treeFilesBatch(
  top: string,
  tree: string,
  paths: string[],
  archive?: TurnChanges["archive"],
): Promise<Map<string, GitFileVersion | "invalid"> | null> {
  const out = new Map<string, GitFileVersion | "invalid">()
  if (paths.length === 0) return out
  const { stdout, truncated } = await git(["-C", top, "ls-tree", "-r", "-z", tree, "--", ...paths], { env: archiveEnvironment(archive) })
  if (truncated) return null
  const pathSet = new Set(paths)
  for (const record of stdout.split("\0")) {
    if (!record) continue
    const tab = record.indexOf("\t")
    if (tab < 0) continue
    const meta = record.slice(0, tab)
    const entryPath = record.slice(tab + 1)
    const parsed = /^(100644|100755) blob ([0-9a-f]{40,64})$/.exec(meta)
    if (pathSet.has(entryPath)) {
      out.set(entryPath, parsed ? { blob: parsed[2]!, executable: parsed[1] === "100755" } : "invalid")
    } else {
      for (const requested of pathSet) {
        if (entryPath.startsWith(`${requested}/`)) out.set(requested, "invalid")
      }
    }
  }
  return out
}

async function worktreeFile(top: string, absolute: string): Promise<GitFileVersion | null | undefined> {
  const info = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (!info) return null
  if (!info.isFile() || info.nlink !== 1 || await realpath(absolute) !== absolute) return undefined
  const { stdout } = await git(["-C", top, "hash-object", "--", absolute])
  const blob = stdout.trim()
  if (!/^[0-9a-f]{40,64}$/.test(blob)) return undefined
  return { blob, executable: (info.mode & 0o100) !== 0 }
}

async function worktreeFilesBatch(top: string, entries: OwnedRestore[]): Promise<Map<string, GitFileVersion | null> | null> {
  const versions = new Map<string, GitFileVersion | null>()
  if (entries.length === 0) return versions
  const present: Array<{ entry: OwnedRestore; executable: boolean }> = []
  let invalid = false
  await Promise.all(
    entries.map(async (entry) => {
      const info = await lstat(entry.absolute).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null
        throw error
      })
      if (!info) {
        versions.set(entry.path, null)
        return
      }
      if (!info.isFile() || info.nlink !== 1 || (await realpath(entry.absolute)) !== entry.absolute) {
        invalid = true
        return
      }
      present.push({ entry, executable: (info.mode & 0o100) !== 0 })
    }),
  )
  if (invalid) return null
  if (present.length === 0) return versions
  if (present.some((item) => item.entry.absolute.includes("\n"))) {
    const hashed = await Promise.all(
      present.map(async (item) => ({ item, version: await worktreeFile(top, item.entry.absolute) })),
    )
    for (const { item, version } of hashed) {
      if (version === undefined) return null
      versions.set(item.entry.path, version)
    }
    return versions
  }
  const { stdout } = await git(["-C", top, "hash-object", "--stdin-paths"], {
    stdin: `${present.map((item) => item.entry.absolute).join("\n")}\n`,
  })
  const ids = stdout.split("\n")
  for (let i = 0; i < present.length; i++) {
    const blob = ids[i]?.trim() ?? ""
    if (!/^[0-9a-f]{40,64}$/.test(blob)) return null
    const { entry, executable } = present[i]!
    versions.set(entry.path, { blob, executable })
  }
  return versions
}

/**
 * Only files attributed to the removed turns participate. A drift in a participating file keeps the worktree,
 * and staged changes are never rewritten. A partial write is an explicit error so the caller keeps the transcript.
 */
async function restoreOwnedPathsOnce(
  cwd: string,
  changes: TurnChanges[],
  workspace = WORKSPACE_ROOT,
  recordWrite?: (path: string, phase: "before" | "after") => void,
): Promise<"restored" | "kept"> {
  if (!changes.length || changes.some((change) => change.source !== "git" || change.snapshotUnavailable || !change.base || !change.head)) return "kept"
  const folder = await realpath(await resolveSafeAsync(cwd, workspace))
  const root = await realpath(workspace)
  const view = await repoView(folder, root)
  const changeRoot = await realpath(view.root)
  type PendingOwnedFile = {
    path: string
    absolute: string
    base: string
    head: string
    archive?: TurnChanges["archive"]
    expectedBefore?: string
    expectedAfter?: string
  }
  const pending: PendingOwnedFile[] = []
  const seenPaths = new Set<string>()
  const treeRequests = new Map<string, { tree: string; archive?: TurnChanges["archive"]; paths: Set<string> }>()
  const requestTreePath = (tree: string, archive: TurnChanges["archive"], path: string) => {
    const key = archive ? `${tree}\0${archive.objects}` : tree
    let req = treeRequests.get(key)
    if (!req) {
      req = { tree, archive, paths: new Set() }
      treeRequests.set(key, req)
    }
    req.paths.add(path)
    return key
  }
  for (const change of changes) {
    if (await realpath(change.root) !== changeRoot) return "kept"
    for (const file of change.files) {
      if (isAbsolute(file.path)) return "kept"
      const absolute = resolve(view.root, file.path)
      const withinFolder = relative(folder, absolute)
      if (!withinFolder || withinFolder === ".." || withinFolder.startsWith(`..${sep}`) || isAbsolute(withinFolder)) continue
      if ((!file.before && file.status !== "A") || (!file.after && file.status !== "D") || (!file.before && !file.after)) return "kept"
      await resolveSafeAsync(absolute, root)
      const path = relative(view.top, absolute).split(sep).join("/")
      if (!seenPaths.has(path)) {
        if (seenPaths.size >= TURN_FILE_LIMIT) return "kept"
        seenPaths.add(path)
      }
      const base = change.archive?.base ?? change.base!
      const head = change.archive?.head ?? change.head!
      requestTreePath(base, change.archive, path)
      requestTreePath(head, change.archive, path)
      pending.push({ path, absolute, base, head, archive: change.archive, expectedBefore: file.before, expectedAfter: file.after })
    }
  }
  if (!pending.length) return "kept"
  const treeEntries = [...treeRequests.entries()]
  const treeResults = new Map<string, Map<string, GitFileVersion | "invalid">>()
  try {
    const loaded = await Promise.all(
      treeEntries.map(async ([key, req]) => [key, await treeFilesBatch(view.top, req.tree, [...req.paths], req.archive)] as const),
    )
    for (const [key, map] of loaded) {
      if (!map) return "kept"
      treeResults.set(key, map)
    }
  } catch {
    return "kept"
  }
  const readTreeVersion = (
    tree: string,
    archive: TurnChanges["archive"],
    path: string,
    expected: string | undefined,
  ): GitFileVersion | null | undefined => {
    const key = archive ? `${tree}\0${archive.objects}` : tree
    const found = treeResults.get(key)?.get(path)
    if (found === "invalid") return undefined
    if (expected === undefined) return found === undefined ? null : undefined
    return found !== undefined && found.blob === expected ? found : undefined
  }
  const entries = new Map<string, OwnedRestore>()
  for (const item of pending) {
    const before = readTreeVersion(item.base, item.archive, item.path, item.expectedBefore)
    const after = readTreeVersion(item.head, item.archive, item.path, item.expectedAfter)
    const prior = entries.get(item.path)
    if (before === undefined || after === undefined || (prior && !sameVersion(prior.after, before))) return "kept"
    entries.set(item.path, {
      path: item.path,
      absolute: item.absolute,
      base: prior?.base ?? item.base,
      archive: prior ? prior.archive : item.archive,
      before: prior ? prior.before : before,
      after,
    })
  }
  if (!entries.size) return "kept"
  const worktreeVersions = await worktreeFilesBatch(view.top, [...entries.values()])
  if (!worktreeVersions) return "kept"
  const writes: OwnedRestore[] = []
  for (const entry of entries.values()) {
    const current = worktreeVersions.get(entry.path)
    if (current === undefined) return "kept"
    if (sameVersion(current, entry.before)) continue
    if (!sameVersion(current, entry.after)) return "kept"
    writes.push(entry)
  }
  if (writes.length > 0) {
    const staged = await git(["-C", view.top, "diff", "--cached", "--name-only", "-z", "--", ...writes.map((entry) => entry.path)])
    if (staged.stdout.length > 0) return "kept"
  }
  let writeStarted = false
  try {
    for (const entry of writes) {
      const current = await worktreeFile(view.top, entry.absolute)
      if (current === undefined || !sameVersion(current, entry.after)) {
        if (!writeStarted) return "kept"
        throw new Error(`worktree changed while restoring ${entry.path}`)
      }
      recordWrite?.(entry.path, "before")
      writeStarted = true
      if (entry.before) await git(["-C", view.top, "restore", "--worktree", "--source", entry.base, "--", entry.path], { env: archiveEnvironment(entry.archive) })
      else await unlink(entry.absolute)
      recordWrite?.(entry.path, "after")
    }
    return "restored"
  } catch (error) {
    if (!writeStarted) throw error
    throw Object.assign(new Error("File restoration did not finish. The conversation was kept; review the worktree before retrying.", { cause: error }), { code: "restore_incomplete" })
  }
}
export const restoreOwnedPaths = asGitOperation(restoreOwnedPathsOnce)

const ARCHIVE_BYTE_LIMIT = 64 * 1024 * 1024

function archiveSessionDirectory(database: string, session: string) {
  return join(dirname(resolve(database)), "turn-snapshots", createHash("sha256").update(session).digest("hex"))
}

function archiveEnvironment(archive: TurnChanges["archive"]): Record<string, string> | undefined {
  // Git parses this as a path list and accepts C-style quoted entries.
  return archive ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(archive.objects) } : undefined
}

export async function snapshotAvailable(changes: TurnChanges): Promise<boolean> {
  if (changes.source !== "git") return true
  if (changes.snapshotUnavailable || !changes.base || !changes.head) return false
  if (changes.archive) return await stat(join(changes.archive.objects, "pack")).then((info) => info.isDirectory(), () => false)
  // Older rows have no private pack. Git reports both trees in one bounded lookup.
  try {
    const { stdout } = await git(["-C", changes.root, "cat-file", "--batch-check=%(objecttype)"],
      { stdin: `${changes.base}\n${changes.head}\n`, signal: AbortSignal.timeout(500), limit: 512 })
    return stdout === "tree\ntree\n"
  } catch {
    return false
  }
}

export async function discardSnapshotArchive(archive: TurnChanges["archive"]) {
  if (archive) await rm(dirname(archive.objects), { recursive: true, force: true })
}

export const TURN_SNAPSHOT_RETENTION = {
  maxBytes: 512 * 1024 * 1024,
  maxAgeMs: 14 * 24 * 60 * 60_000,
}

const PRUNE_COOLDOWN_MS = 5 * 60_000
const lastSnapshotPruneByRoot = new Map<string, number>()

async function walkDirectory(path: string): Promise<{ bytes: number; newestFileMs: number }> {
  let bytes = 0
  let newestFileMs = 0
  const entries = await readdir(path, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) {
      const sub = await walkDirectory(child)
      bytes += sub.bytes
      if (sub.newestFileMs > newestFileMs) newestFileMs = sub.newestFileMs
    } else {
      const st = await lstat(child).catch(() => null)
      if (st) {
        bytes += st.size
        if (st.mtimeMs > newestFileMs) newestFileMs = st.mtimeMs
      }
    }
  }
  return { bytes, newestFileMs }
}

async function measureDirectory(path: string): Promise<{ bytes: number; mtimeMs: number }> {
  try {
    const rootStat = await lstat(path)
    const { bytes, newestFileMs } = await walkDirectory(path)
    return { bytes, mtimeMs: newestFileMs || rootStat.mtimeMs }
  } catch {
    return { bytes: 0, mtimeMs: 0 }
  }
}

export async function pruneTurnSnapshotArchives(
  database: string,
  opts: { maxBytes?: number; maxAgeMs?: number; now?: number } = {},
): Promise<void> {
  if (database === ":memory:") return
  const root = join(dirname(resolve(database)), "turn-snapshots")
  const maxBytes = opts.maxBytes ?? TURN_SNAPSHOT_RETENTION.maxBytes
  const maxAgeMs = opts.maxAgeMs ?? TURN_SNAPSHOT_RETENTION.maxAgeMs
  const now = opts.now ?? Date.now()

  const sessionDirs = await readdir(root, { withFileTypes: true }).catch(() => [])
  const archives: Array<{ sessionDir: string; turnDir: string; bytes: number; mtimeMs: number }> = []
  let totalBytes = 0

  for (const sessionEntry of sessionDirs) {
    if (!sessionEntry.isDirectory()) continue
    const sessionDir = join(root, sessionEntry.name)
    const turnDirs = await readdir(sessionDir, { withFileTypes: true }).catch(() => [])
    for (const turnEntry of turnDirs) {
      if (!turnEntry.isDirectory()) continue
      const turnDir = join(sessionDir, turnEntry.name)
      const measured = await measureDirectory(turnDir)
      if (maxAgeMs >= 0 && now - measured.mtimeMs > maxAgeMs) {
        await rm(turnDir, { recursive: true, force: true }).catch(() => {})
        continue
      }
      totalBytes += measured.bytes
      archives.push({ sessionDir, turnDir, ...measured })
    }
  }

  if (totalBytes > maxBytes) {
    archives.sort((a, b) => a.mtimeMs - b.mtimeMs || a.turnDir.localeCompare(b.turnDir))
    for (const entry of archives) {
      if (totalBytes <= maxBytes) break
      await rm(entry.turnDir, { recursive: true, force: true }).catch(() => {})
      totalBytes = Math.max(0, totalBytes - entry.bytes)
    }
  }

  for (const sessionEntry of sessionDirs) {
    if (!sessionEntry.isDirectory()) continue
    const sessionDir = join(root, sessionEntry.name)
    const remaining = await readdir(sessionDir).catch(() => null)
    if (remaining && remaining.length === 0) {
      await rm(sessionDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

function scheduleSnapshotPrune(database: string) {
  if (database === ":memory:") return
  const root = dirname(resolve(database))
  const now = Date.now()
  if (now - (lastSnapshotPruneByRoot.get(root) ?? 0) < PRUNE_COOLDOWN_MS) return
  lastSnapshotPruneByRoot.set(root, now)
  void pruneTurnSnapshotArchives(database).catch(() => {})
}

export async function removeSnapshotArchives(database: string, session: string) {
  if (database !== ":memory:") await rm(archiveSessionDirectory(database, session), { recursive: true, force: true })
}

/** Preserve just the paths the turn owns. No refs in the user's repository can publish these objects. */
export async function archiveTurnSnapshot(database: string, change: TurnChanges, view: TurnSnapshot): Promise<TurnChanges["archive"]> {
  if (database === ":memory:" || !change.base || !change.head) return undefined
  const paths = change.files.filter((file) => file.before || file.after)
  // Limit disk work by the sum of unique input blob sizes, before running pack-objects.
  const blobs = new Map<string, number>()
  for (const file of paths) {
    if (file.before) blobs.set(file.before, file.oldBytes ?? Infinity)
    if (file.after) blobs.set(file.after, file.newBytes ?? Infinity)
  }
  if (!paths.length || paths.length > 2_000 || [...blobs.values()].reduce((sum, size) => sum + size, 0) > ARCHIVE_BYTE_LIMIT) return undefined
  const signal = AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS)
  const directory = archiveSessionDirectory(database, change.sessionId)
  let temporary: string | undefined
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    // The archive directory is private even if the database lives under a shared parent.
    const parent = dirname(directory)
    if (!(await lstat(parent)).isDirectory() || !(await lstat(directory)).isDirectory()) return undefined
    await chmod(parent, 0o700)
    await chmod(directory, 0o700)
    temporary = await mkdtemp(join(directory, "turn-"))
    const objects = join(temporary, "objects")
    const pack = join(objects, "pack", "pack")
    await mkdir(dirname(pack), { recursive: true, mode: 0o700 })
    const include = paths.map((file) => view.scope ? `${view.scope}/${file.path}` : file.path)
    const trees: string[] = []
    for (const [index, tree] of [change.base, change.head].entries()) {
      const listing = await git(["-C", view.top, "ls-tree", "--full-tree", "-r", "-z", tree, "--", ...include], { signal, limit: 2 * 1024 * 1024 })
      if (listing.truncated) throw new Error("snapshot path listing exceeds its budget")
      const env = { GIT_INDEX_FILE: join(temporary, `index-${index}`) }
      await git(["-C", view.top, "update-index", "-z", "--index-info"], { signal, env, stdin: listing.stdout })
      const oid = (await git(["-C", view.top, "write-tree"], { signal, env })).stdout.trim()
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw new Error("snapshot tree has an invalid object ID")
      trees.push(oid)
      await unlink(env.GIT_INDEX_FILE)
    }
    await git(["-C", view.top, "pack-objects", "--revs", "--window=0", "--threads=1", pack],
      { signal, stdin: `${trees.join("\n")}\n` })
    temporary = undefined
    scheduleSnapshotPrune(database)
    return { objects, base: trees[0]!, head: trees[1]! }
  } catch (error) {
    console.warn("rudderd: could not retain turn snapshots:", error)
    return undefined
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true })
  }
}

/** Files changed between the two snapshots, relative to the workspace view's root. */
export class IncompleteSnapshotDiff extends Error {}

async function diffSnapshotsOnce(start: TurnSnapshot, end: TurnSnapshot, limit?: number): Promise<TurnFile[]> {
  const scope = start.scope ? ["--", start.scope] : []
  const [raw, numstat] = await Promise.all([
    git(["-C", start.top, "diff", "--raw", "-z", "--no-abbrev", "--no-renames", start.tree, end.tree, ...scope], { limit }),
    git(["-C", start.top, "diff", "--numstat", "-z", "--no-renames", start.tree, end.tree, ...scope], { limit }),
  ])
  if (raw.truncated || numstat.truncated) throw new IncompleteSnapshotDiff("Turn snapshot diff exceeds the output limit")
  const counts = new Map<string, { added: number; removed: number; binary: boolean }>()
  for (const record of numstat.stdout.split("\0")) {
    const [added, removed, ...rest] = record.split("\t")
    if (added === undefined || removed === undefined || rest.length === 0) continue
    counts.set(rest.join("\t"), added === "-" ? { added: 0, removed: 0, binary: true } : { added: Number(added), removed: Number(removed), binary: false })
  }
  const entries = parseRaw(raw.stdout)
  const sizes = await blobSizes(start.top, entries.flatMap((entry) => [entry.before, entry.after]).filter((id): id is string => !!id))
  const prefix = start.scope ? `${start.scope}/` : ""
  const files: TurnFile[] = entries.map((entry) => {
    const count = counts.get(entry.path) ?? { added: 0, removed: 0, binary: false }
    return {
      ...entry,
      path: prefix && entry.path.startsWith(prefix) ? entry.path.slice(prefix.length) : entry.path,
      ...count,
      bytes: sizes.get(entry.after ?? entry.before ?? "") ?? 0,
      ...(entry.before && sizes.has(entry.before) ? { oldBytes: sizes.get(entry.before) } : {}),
      ...(entry.after && sizes.has(entry.after) ? { newBytes: sizes.get(entry.after) } : {}),
    }
  })
  // A file that crossed the size limit is in one tree only: git sees it added or deleted, the skipped list the rest.
  const byPath = new Map(files.map((file) => [file.path, file]))
  const sizeOnly = new Map((start.skipped ?? []).map((sign) => [sign.split("\0")[0] ?? "", Number(sign.split("\0")[1])]))
  for (const file of files) {
    const was = sizeOnly.get(prefix + file.path)
    if (file.status === "A" && was !== undefined) Object.assign(file, { status: "M", oldBytes: was, before: undefined })
  }
  for (const skipped of await skippedFiles(start, end)) {
    const tracked = byPath.get(skipped.path)
    if (!tracked) files.push(skipped)
    else if (tracked.status === "D" && skipped.status === "A") Object.assign(tracked, { status: "M", bytes: skipped.bytes, newBytes: skipped.bytes, binary: true, added: 0, removed: 0 })
  }
  // A file still on disk was not deleted: it left the end snapshot because it became ignored (a `.gitignore` edit).
  const deletedFiles = files.filter((file) => file.status === "D")
  if (deletedFiles.length === 0) return files
  const stillOnDisk = new Set<TurnFile>()
  await Promise.all(
    deletedFiles.map(async (file) => {
      const exists = await lstat(join(start.top, prefix + file.path)).then(() => true, () => false)
      if (exists) stillOnDisk.add(file)
    }),
  )
  return stillOnDisk.size === 0 ? files : files.filter((file) => !stillOnDisk.has(file))
}
export const diffSnapshots = asGitOperation(diffSnapshotsOnce)

/** Line counts of one tool diff: a patch's +/- lines, or old / new texts compared line by line. */
export async function countToolDiff(diff: ToolDiff): Promise<{ added: number; removed: number }> {
  if (diff.patch !== undefined) {
    let added = 0
    let removed = 0
    for (const line of diff.patch.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue
      if (line.startsWith("+")) added++
      else if (line.startsWith("-")) removed++
    }
    return { added, removed }
  }
  const before = diff.oldText ? diff.oldText.split("\n") : []
  const after = diff.newText ? diff.newText.split("\n") : []
  const common = await commonLines(before, after)
  return { added: after.length - common, removed: before.length - common }
}

// The common ends are already in the LCS. Long changed interiors use one row and give the socket loop time.
async function commonLines(a: string[], b: string[]): Promise<number> {
  let start = 0
  let aEnd = a.length
  let bEnd = b.length
  while (start < aEnd && start < bEnd && a[start] === b[start]) start++
  let fixed = start
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--
    bEnd--
    fixed++
  }
  if (aEnd === start || bEnd === start) return fixed

  // Lines absent from the other interior cannot contribute to any common subsequence.
  const workPerYield = 32_768
  let remaining = workPerYield
  if ((aEnd - start) * (bEnd - start) > workPerYield) {
    const rightLines = new Set<string>()
    const shared = new Set<string>()
    for (let i = start; i < bEnd; i++) {
      rightLines.add(b[i]!)
      if (--remaining === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        remaining = workPerYield
      }
    }
    let write = start
    for (let i = start; i < aEnd; i++) {
      const line = a[i]!
      if (rightLines.has(line)) {
        shared.add(line)
        a[write++] = line
      }
      if (--remaining === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        remaining = workPerYield
      }
    }
    aEnd = write
    if (aEnd === start) return fixed
    write = start
    for (let i = start; i < bEnd; i++) {
      if (shared.has(b[i]!)) b[write++] = b[i]!
      if (--remaining === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        remaining = workPerYield
      }
    }
    bEnd = write
  }

  const width = bEnd - start
  const row = new Uint32Array(width + 1)
  for (let i = start; i < aEnd; i++) {
    let diagonal = 0
    for (let j = 1; j <= width; j++) {
      const above = row[j]!
      row[j] = a[i] === b[start + j - 1] ? diagonal + 1 : Math.max(above, row[j - 1]!)
      diagonal = above
      if (--remaining === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        remaining = workPerYield
      }
    }
  }
  return fixed + row[width]!
}

/** The fallback outside git: one entry per path the turn's edit tools touched. */
export async function summarizeToolDiffs(diffs: Map<string, ToolDiff[]>, root: string): Promise<{ files: TurnFile[]; approx: boolean }> {
  const files: TurnFile[] = []
  let approx = false
  for (const [path, list] of diffs) {
    let added = 0
    let removed = 0
    for (const diff of list) {
      const count = await countToolDiff(diff)
      added += count.added
      removed += count.removed
      if (diff.truncated) approx = true
    }
    const first = list[0]
    const last = list[list.length - 1]
    const status: TurnFileStatus = first && !first.oldText && first.patch === undefined ? "A" : last && last.newText === "" && last.patch === undefined ? "D" : "M"
    const rel = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
    files.push({ path: rel, status, added, removed, binary: false, bytes: Buffer.byteLength(last?.newText ?? "") })
  }
  return { files, approx }
}

/** Hunks in a unified diff (`@@`), plus one edit for each binary file the two trees disagree on. */
export function editsInTurn(diff: string, files: { binary: boolean }[]) {
  let hunks = diff.startsWith("@@ ") ? 1 : 0
  for (let at = diff.indexOf("\n@@ "); at !== -1; at = diff.indexOf("\n@@ ", at + 4)) hunks += 1
  let binaries = 0
  for (const file of files) if (file.binary) binaries += 1
  return hunks + binaries
}

/** `paths` (repository-relative) limits the count to those files; absent counts the whole difference. */
export async function countTreeEdits(top: string, base: string, head: string, files: TurnFile[], paths?: string[]) {
  const spec = paths ? ["--", ...paths] : []
  const argv = await hardenedGit(["-C", top, "diff", "--no-color", "--no-ext-diff", base, head, ...spec])
  const hunks = await sharedGitQueue().run(async (queueSignal) => {
    const proc = Bun.spawn(argv, {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      signal: queueSignal,
    })
    let count = 0
    // "\n@@ " is 4 ASCII bytes; carry the last 3 bytes across chunks so split markers are counted once.
    const needle = [0x0a, 0x40, 0x40, 0x20]
    let tail = new Uint8Array(0)
    const stderrTask = readCapped(proc.stderr, STDERR_LIMIT, () => {})
    for await (const chunk of proc.stdout) {
      const combined = tail.byteLength > 0 ? Buffer.concat([tail, chunk]) : chunk
      for (let i = 0; i + 4 <= combined.byteLength; i += 1) {
        if (
          combined[i] === needle[0]
          && combined[i + 1] === needle[1]
          && combined[i + 2] === needle[2]
          && combined[i + 3] === needle[3]
        ) {
          count += 1
          i += 3
        }
      }
      const keep = Math.min(3, combined.byteLength)
      tail = combined.subarray(combined.byteLength - keep).slice()
    }
    const [err, code] = await Promise.all([stderrTask, proc.exited])
    queueSignal.throwIfAborted()
    if (code !== 0) {
      throw Object.assign(new Error(err.text.trim() || "git diff failed"), { code: "git" })
    }
    return count
  })
  let binaries = 0
  for (const file of files) if (file.binary) binaries += 1
  return hunks + binaries
}

/** A span when one of a turn's tools ran; `end` is absent while it still runs. */
export type ToolWindow = { start: number; end?: number }
/** Slack either side of a tool window for an mtime: events reach rudderd a little after the write. */
export const TOOL_WINDOW_SLACK_MS = 2000
/** Tight slack used to detect when another session's active write window owns a file's mtime. */
export const TIGHT_WINDOW_SLACK_MS = 50

const READ_ONLY_EXECUTABLES = new Set([
  "cat", "head", "tail", "less", "more", "wc", "ls", "stat", "file", "which", "whereis", "type", "pwd", "echo",
  "printf", "true", "false", "date", "uname", "whoami", "id", "env", "printenv", "ps", "pgrep", "lsof", "du", "df",
  "rg", "grep", "egrep", "fgrep", "ack", "diff", "cmp", "md5", "shasum", "sha256sum", "jq", "sleep",
])
const FIND_MUTATING_FLAGS = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fls", "-fprintf"])
const SQLITE_MUTATING_DOT_CMD_RE = /\.(?:output|once|shell|system|save|backup|restore|import|clone|archive|excel|open)\b/i
const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "grep", "rev-parse", "ls-files", "ls-tree", "cat-file", "for-each-ref", "shortlog",
  "describe", "blame", "merge-base", "rev-list", "name-rev", "check-ignore", "check-attr", "var", "version", "help",
])
const GIT_BRANCH_MUTATING_FLAGS = new Set([
  "-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "-u", "--set-upstream-to", "--unset-upstream",
  "--edit-description",
])
const GIT_TAG_READ_ONLY_FLAGS = new Set(["-l", "--list", "--points-at", "--contains", "--merged", "--no-merged", "-v", "--verify"])
const GIT_TAG_MUTATING_FLAGS = new Set(["-d", "--delete", "-a", "-s", "-f", "-m", "-u", "--annotate", "--sign", "--force", "--message"])
const GIT_CONFIG_READ_ONLY_FLAGS = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l"])
const GIT_COMMIT_SUBCOMMANDS = new Set(["commit", "am", "cherry-pick", "revert"])
const MAX_LINEAGE_HOPS = 16

function splitShellSegments(command: string): string[] {
  const segments: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null
  let escaping = false
  const flush = () => {
    const trimmed = current.trim()
    if (trimmed) segments.push(trimmed)
    current = ""
  }
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (escaping) {
      current += ch
      escaping = false
      continue
    }
    if (ch === "\\" && quote !== "'") {
      current += ch
      escaping = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      const next = command[i + 1]
      if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) i += 1
      flush()
      continue
    }
    current += ch
  }
  flush()
  return segments
}

function shellTokens(segment: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null
  let escaping = false
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    if (escaping) {
      current += ch
      escaping = false
      continue
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function reposOverlap(a: string, b: string): boolean {
  const normA = resolve(a)
  const normB = resolve(b)
  return normA === normB || normA.startsWith(`${normB}${sep}`) || normB.startsWith(`${normA}${sep}`)
}

function parseGitSegment(tokens: string[], repoTop?: string): { canMutate: boolean; gitCommit: boolean; gitMerge: boolean } {
  let index = 1
  let gitDirTarget: string | undefined
  let unsafeGlobalFlag = false
  while (index < tokens.length) {
    const token = tokens[index]!
    if (token === "-C") {
      const value = tokens[index + 1]
      if (value) gitDirTarget = value
      index += 2
      continue
    }
    if (token.startsWith("-C") && token.length > 2) {
      gitDirTarget = token.slice(2)
      index += 1
      continue
    }
    if (token === "-c" || token === "--config-env" || token === "--git-dir" || token === "--work-tree") {
      unsafeGlobalFlag = true
      index += 2
      continue
    }
    if (token.startsWith("--git-dir=") || token.startsWith("--work-tree=") || token.startsWith("--config-env=")) {
      unsafeGlobalFlag = true
      index += 1
      continue
    }
    if (token === "--no-pager" || token === "-P" || token === "--no-optional-locks" || token === "--literal-pathspecs") {
      index += 1
      continue
    }
    if (token.startsWith("-")) {
      unsafeGlobalFlag = true
      index += 1
      continue
    }
    break
  }
  const subcommand = tokens[index]
  const subArgs = tokens.slice(index + 1)
  if (!subcommand) return { canMutate: unsafeGlobalFlag, gitCommit: false, gitMerge: false }
  if (!unsafeGlobalFlag && repoTop && gitDirTarget && isAbsolute(gitDirTarget) && !reposOverlap(gitDirTarget, repoTop)) {
    return { canMutate: false, gitCommit: false, gitMerge: false }
  }
  const gitCommit = GIT_COMMIT_SUBCOMMANDS.has(subcommand)
  const gitMerge = subcommand === "merge"
  if (unsafeGlobalFlag) return { canMutate: true, gitCommit, gitMerge }
  if (GIT_READ_ONLY_SUBCOMMANDS.has(subcommand)) {
    const writesOutput = subArgs.some((arg) => arg === "--output" || arg.startsWith("--output="))
    return { canMutate: writesOutput, gitCommit, gitMerge }
  }
  if (subcommand === "branch") {
    const readOnly = subArgs.every((arg) => arg.startsWith("-") && !GIT_BRANCH_MUTATING_FLAGS.has(arg))
    return { canMutate: !readOnly, gitCommit, gitMerge }
  }
  if (subcommand === "tag") {
    const readOnly = subArgs.length === 0 || (subArgs.some((arg) => GIT_TAG_READ_ONLY_FLAGS.has(arg)) && !subArgs.some((arg) => GIT_TAG_MUTATING_FLAGS.has(arg)))
    return { canMutate: !readOnly, gitCommit, gitMerge }
  }
  if (subcommand === "worktree") return { canMutate: subArgs[0] !== "list", gitCommit, gitMerge }
  if (subcommand === "remote") {
    const first = subArgs[0]
    const readOnly = first === undefined
      || (subArgs.length === 1 && (first === "-v" || first === "--verbose"))
      || first === "get-url"
      || first === "show"
    return { canMutate: !readOnly, gitCommit, gitMerge }
  }
  if (subcommand === "config") {
    return { canMutate: !subArgs.some((arg) => GIT_CONFIG_READ_ONLY_FLAGS.has(arg)), gitCommit, gitMerge }
  }
  if (subcommand === "stash") {
    return { canMutate: subArgs[0] !== "list" && subArgs[0] !== "show", gitCommit, gitMerge }
  }
  return { canMutate: true, gitCommit, gitMerge }
}

/** Conservatively classifies a shell command: returns `canMutate: false` only when every segment is provably read-only or targets another repo. */
export function classifyShellCommand(command: string, repoTop?: string): { canMutate: boolean; gitCommit: boolean; gitMerge: boolean } {
  const trimmed = command.trim()
  if (!trimmed) return { canMutate: true, gitCommit: false, gitMerge: false }
  const scrubbed = trimmed.replace(/\b\d*>\s*\/dev\/null\b/g, "").replace(/\b\d*>&\d+\b/g, "")
  const hasShellSyntax = scrubbed.includes(">") || scrubbed.includes("`") || scrubbed.includes("$(") || scrubbed.includes("<(")
  const segments = splitShellSegments(scrubbed)
  if (segments.length === 0) return { canMutate: hasShellSyntax, gitCommit: false, gitMerge: false }
  let canMutate = hasShellSyntax
  let gitCommit = false
  let gitMerge = false
  for (const segment of segments) {
    let tokens = shellTokens(segment)
    while (tokens.length > 0 && (tokens[0] === "command" || tokens[0] === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!))) {
      tokens = tokens.slice(1)
    }
    if (tokens.length === 0) continue
    const cmd = basename(tokens[0]!)
    if (cmd === "git") {
      const parsed = parseGitSegment(tokens, repoTop)
      if (parsed.canMutate) canMutate = true
      if (parsed.gitCommit) gitCommit = true
      if (parsed.gitMerge) gitMerge = true
    } else if (READ_ONLY_EXECUTABLES.has(cmd)) {
      // Provably read-only executable.
    } else if (cmd === "find") {
      if (tokens.slice(1).some((token) => FIND_MUTATING_FLAGS.has(token))) canMutate = true
    } else if (cmd === "sqlite3") {
      const args = tokens.slice(1)
      if (!args.includes("-readonly") || args.some((token) => SQLITE_MUTATING_DOT_CMD_RE.test(token))) canMutate = true
    } else {
      canMutate = true
    }
  }
  return { canMutate, gitCommit, gitMerge }
}

function parseLsTreeBlobs(out: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const record of out.split("\0")) {
    if (!record) continue
    const tab = record.indexOf("\t")
    if (tab < 0) continue
    const [, type, sha] = record.slice(0, tab).split(" ")
    const path = record.slice(tab + 1)
    if (type === "blob" && sha && path) map.set(path, sha)
  }
  return map
}

async function readCommitParents(top: string, oid: string): Promise<string[] | null> {
  try {
    const { stdout } = await git(["-C", top, "cat-file", "commit", oid], { limit: 64 * 1024 })
    const header = stdout.split("\n\n", 1)[0] ?? ""
    const parents: string[] = []
    for (const line of header.split("\n")) {
      if (line.startsWith("parent ")) {
        const parent = line.slice(7).trim()
        if (parent) parents.push(parent)
      }
    }
    return parents
  } catch {
    return null
  }
}

async function headTransitionExcludedPathsOnce(
  before: TurnSnapshot,
  after: TurnSnapshot,
  changed: TurnFile[],
  options: { ranGitCommit?: boolean; ranGitMerge?: boolean } = {},
): Promise<Set<string>> {
  const excluded = new Set<string>()
  if (
    before.head === after.head ||
    changed.length === 0 ||
    (before.headTree !== undefined && before.headTree === after.headTree)
  ) {
    return excluded
  }
  const scope = before.scope ? ["--", before.scope] : []
  const prefix = before.scope ? `${before.scope}/` : ""
  const stripScope = (path: string) => (prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path)
  const headEntries = new Map<string, { before?: string; after?: string }>()
  if (before.headTree && after.headTree) {
    const raw = await git(["-C", before.top, "diff", "--raw", "-z", "--no-abbrev", "--no-renames", before.headTree, after.headTree, ...scope])
    for (const entry of parseRaw(raw.stdout)) {
      headEntries.set(stripScope(entry.path), { before: entry.before, after: entry.after })
    }
  } else if (!before.headTree && after.headTree) {
    const listed = await git(["-C", before.top, "ls-tree", "-r", "-z", after.headTree, ...scope])
    for (const [path, sha] of parseLsTreeBlobs(listed.stdout)) {
      headEntries.set(stripScope(path), { after: sha })
    }
  } else if (before.headTree && !after.headTree) {
    const listed = await git(["-C", before.top, "ls-tree", "-r", "-z", before.headTree, ...scope])
    for (const [path, sha] of parseLsTreeBlobs(listed.stdout)) {
      headEntries.set(stripScope(path), { before: sha })
    }
  }
  if (headEntries.size === 0) return excluded

  // Case A: neither commit nor merge ran in this turn (bystander session, checkout, switch, pull, reset, rebase).
  // Return before walking commit parents so bystanders skip up to 16 sequential `git cat-file commit` spawns.
  if (!options.ranGitCommit && !options.ranGitMerge) {
    for (const file of changed) {
      const h = headEntries.get(file.path)
      if (h && file.after === h.after) excluded.add(file.path)
    }
    return excluded
  }

  let isMergeHead = false
  let isLinearFromBefore = false
  let afterParents: string[] = []
  if (after.head) {
    const parents = await readCommitParents(before.top, after.head)
    if (parents) {
      afterParents = parents
      isMergeHead = parents.length >= 2
      if (!before.head) {
        isLinearFromBefore = parents.length === 0
      } else if (parents.length === 1) {
        let cursor: string | undefined = parents[0]
        for (let hop = 0; hop < MAX_LINEAGE_HOPS && cursor; hop += 1) {
          if (cursor === before.head) {
            isLinearFromBefore = true
            break
          }
          const nextParents = await readCommitParents(before.top, cursor)
          if (nextParents?.length !== 1) break
          cursor = nextParents[0]
        }
      }
    }
  }

  // Case B: HEAD is a merge commit. Any path whose before/after matches the merge transition and whose final blob
  // equals a merged parent's blob (absent from `diff parent after.headTree`) came cleanly from the merge.
  // Skip parent 0 when it is `before.head` or when this turn committed linearly before merging, so those commits stay owned.
  if (isMergeHead && after.headTree) {
    const parentsToCheck = afterParents[0] === before.head || options.ranGitCommit ? afterParents.slice(1) : afterParents
    const parentDiffs = await Promise.all(
      parentsToCheck.map(async (parent) => {
        const diff = await git(["-C", before.top, "diff", "--raw", "-z", "--no-abbrev", "--no-renames", parent, after.headTree!, ...scope])
        const differing = new Set<string>()
        for (const entry of parseRaw(diff.stdout)) differing.add(stripScope(entry.path))
        return differing
      }),
    )
    for (const file of changed) {
      const h = headEntries.get(file.path)
      if (!h || file.after !== h.after || file.before !== h.before) continue
      if (parentDiffs.some((differing) => !differing.has(file.path))) excluded.add(file.path)
    }
    return excluded
  }

  // Case B2: fast-forward merge (`git merge` / `git merge --ff-only` with no commit in this turn) or failed/aborted
  // merge coinciding with another session's linear commit. Exclude cleanly landed HEAD changes.
  if (options.ranGitMerge && !options.ranGitCommit) {
    for (const file of changed) {
      const h = headEntries.get(file.path)
      if (h && file.after === h.after) excluded.add(file.path)
    }
    return excluded
  }

  // Case C: non-linear jump during a commit turn (e.g. pulled/merged then committed).
  if (options.ranGitCommit && !isLinearFromBefore) {
    for (const file of changed) {
      const h = headEntries.get(file.path)
      if (h && file.before === h.before && file.after === h.after) excluded.add(file.path)
    }
    return excluded
  }

  // Case D: this turn ran a linear commit on top of before.head — keep files for normal write-window ownership.
  return excluded
}
export const headTransitionExcludedPaths = asGitOperation(headTransitionExcludedPathsOnce)

/** The real path, or the real parent plus the name for a file that is gone. */
export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    try {
      return join(await realpath(dirname(path)), basename(path))
    } catch {
      return resolve(path)
    }
  }
}

/**
 * The files of `diffSnapshots` this turn's tools account for (see the header). `named` and `others` are canonical
 * absolute paths: named by this turn's tools / by another session's tools while this turn ran.
 */
export async function ownFiles(
  files: TurnFile[],
  snapshot: TurnSnapshot,
  turn: {
    windows: ToolWindow[]
    otherWindows?: ToolWindow[]
    headExcluded?: ReadonlySet<string>
    named: Set<string>
    others: Set<string>
    shell: boolean
    endedAt: number
  },
): Promise<TurnFile[]> {
  const inWindow = (mtime: number, window: ToolWindow, slack: number) =>
    mtime >= window.start - slack && mtime <= (window.end ?? turn.endedAt) + slack
  const flags = await mapConcurrent(files, 12, async (file) => {
    const path = join(snapshot.top, snapshot.scope, file.path)
    if (turn.named.has(path)) return true
    if (turn.others.has(path)) return false
    if (turn.headExcluded?.has(file.path)) return false
    if (file.status === "D") return turn.shell
    if (turn.windows.length === 0) return false
    const mtime = await lstat(path).then((info) => info.mtimeMs, () => undefined)
    if (mtime === undefined) return false
    if (!turn.windows.some((window) => inWindow(mtime, window, TOOL_WINDOW_SLACK_MS))) return false
    // If another session in the same repo had an active tight write window at `mtime` and this session only
    // matched via the ±2000 ms slack margin, the other session wrote it.
    if (
      turn.otherWindows?.length &&
      turn.otherWindows.some((window) => inWindow(mtime, window, TIGHT_WINDOW_SLACK_MS)) &&
      !turn.windows.some((window) => inWindow(mtime, window, TIGHT_WINDOW_SLACK_MS))
    ) {
      return false
    }
    return true
  })
  return files.filter((_, idx) => flags[idx])
}

export function changesTotals(files: TurnFile[]) {
  let added = 0
  let removed = 0
  for (const file of files) {
    added += file.added
    removed += file.removed
  }
  return { files: files.length, added, removed }
}

/** The first files' base names, in `turn.changes` order: the 本轮改动 card's second line (the phone shows three). */
export function changesNames(files: TurnFile[], limit = 3) {
  return files.slice(0, limit).map((file) => file.path.slice(file.path.lastIndexOf("/") + 1))
}

/** The turn-end file, from the recorded blob. The worktree is not read: it may have moved on. */
async function headBlob(root: string, id: string | undefined, archive?: TurnChanges["archive"]): Promise<string | undefined> {
  if (!id) return undefined
  try {
    const { stdout } = await git(["-C", root, "cat-file", "blob", id], { limit: 256_000, env: archiveEnvironment(archive) })
    return stdout
  } catch {
    return undefined
  }
}

const TURN_LIVE_SNAPSHOT_LIMIT = 256_000

/** Bounded async UTF-8 read of a live worktree file for `turn.diff { live: true }`. */
async function readLiveText(absPath: string, limit: number): Promise<{ text: string; truncated: boolean; binary: boolean }> {
  const handle = await open(absPath, "r")
  try {
    const buf = Buffer.allocUnsafe(limit + 1)
    let total = 0
    while (total < limit + 1) {
      const { bytesRead } = await handle.read(buf, total, limit + 1 - total, total)
      if (bytesRead <= 0) break
      total += bytesRead
    }
    const sample = buf.subarray(0, Math.min(total, limit))
    if (sample.includes(0)) return { text: "", truncated: false, binary: true }
    const truncated = total > limit
    return { text: sample.toString("utf8"), truncated, binary: false }
  } finally {
    await handle.close()
  }
}

/** Unified patch between turn snapshots (or base..live worktree when `live === true`), capped at 64 KB. */
async function snapshotPatchOnce(changes: TurnChanges, path: string, workspace = WORKSPACE_ROOT, live = false) {
  const file = changes.files.find((entry) => entry.path === path)
  if (!file) throw Object.assign(new Error("file not changed in this turn"), { code: "not_found" })
  // Same rule as git.diff: a dot file's name may be listed, its content is not sent.
  const abs = await resolveSafeAsync(resolve(await spelledUnder(changes.root, workspace), path), workspace)
  if (changes.source === "tools") {
    const diffs = changes.diffs?.[path] ?? []
    const bytes = diffs.reduce((sum, diff) => sum + Buffer.byteLength(diff.patch ?? "") + Buffer.byteLength(diff.newText ?? "") + Buffer.byteLength(diff.oldText ?? ""), 0)
    let snapshot: string | undefined
    for (let i = diffs.length - 1; i >= 0; i--) {
      if (typeof diffs[i]?.newText === "string") {
        snapshot = diffs[i]!.newText
        break
      }
    }
    return { turnId: changes.turnId, path, diffs, patch: undefined, truncated: diffs.some((diff) => diff.truncated === true), binary: false, bytes: file.bytes || bytes, ...(snapshot !== undefined ? { snapshot } : {}) }
  }
  if (!(await snapshotAvailable(changes))) throw Object.assign(new Error("turn snapshot bytes are unavailable"), { code: "snapshot_unavailable" })
  if (file.binary) return { turnId: changes.turnId, path, diffs: [], truncated: false, binary: true, bytes: file.bytes }
  if (live) {
    const info = await stat(abs).catch(() => null)
    const liveData = info?.isFile() ? await readLiveText(abs, TURN_LIVE_SNAPSHOT_LIMIT).catch(() => undefined) : undefined
    const liveHash = info?.isFile()
      ? await git(["-C", changes.root, "hash-object", abs], {}, [0, 128]).then((r) => r.stdout.trim() || undefined, () => undefined)
      : undefined
    if (liveData?.binary) {
      return {
        turnId: changes.turnId,
        path,
        diffs: [],
        truncated: false,
        binary: true,
        bytes: info?.size ?? 0,
        live: true,
        ...(liveHash ? { currentHash: liveHash } : {}),
      }
    }
    const { stdout, truncated: patchTruncated } = await git(
      ["-C", changes.root, "diff", "--relative", "--no-renames", changes.archive?.base ?? changes.base ?? "", "--", path],
      { limit: TURN_PATCH_LIMIT, env: archiveEnvironment(changes.archive) },
    )
    let patch = stdout
    let synthTruncated = false
    const capPatchLines = (full: string): string => {
      if (Buffer.byteLength(full, "utf8") <= TURN_PATCH_LIMIT) return full
      synthTruncated = true
      let used = 0
      const kept: string[] = []
      for (const line of full.split("\n")) {
        const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0)
        if (used + lineBytes > TURN_PATCH_LIMIT) break
        kept.push(line)
        used += lineBytes
      }
      return kept.join("\n")
    }
    // Untracked newly-added files aren't in the user's git index; synthesize a uniform addition patch from base absence.
    if (!patch && !file.before && liveData?.text) {
      const lines = liveData.text.split("\n")
      if (lines.at(-1) === "") lines.pop()
      patch = capPatchLines(`--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`)
    } else if (!patch && file.before && !info?.isFile()) {
      const prev = await headBlob(changes.root, file.before, changes.archive)
      if (prev !== undefined) {
        const lines = prev.split("\n")
        if (lines.at(-1) === "") lines.pop()
        patch = capPatchLines(`--- a/${path}\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n${lines.map((line) => `-${line}`).join("\n")}`)
      }
    }
    const truncated = patchTruncated || synthTruncated || liveData?.truncated === true
    const snapshot = liveData?.text ?? ""
    return {
      turnId: changes.turnId,
      path,
      diffs: [{ path, patch, ...(truncated ? { truncated: true } : {}) }],
      patch,
      truncated,
      binary: false,
      bytes: info?.isFile() ? info.size : 0,
      live: true,
      snapshot,
      ...(liveHash ? { currentHash: liveHash } : {}),
    }
  }
  const { stdout, truncated } = await git(
    ["-C", changes.root, "diff", "--relative", "--no-renames", changes.archive?.base ?? changes.base ?? "", changes.archive?.head ?? changes.head ?? "", "--", path],
    { limit: TURN_PATCH_LIMIT, env: archiveEnvironment(changes.archive) },
  )
  const snapshot = await headBlob(changes.root, file.after, changes.archive)
  return {
    turnId: changes.turnId, path, diffs: [{ path, patch: stdout, ...(truncated ? { truncated: true } : {}) }],
    patch: stdout, truncated, binary: false, bytes: file.bytes, ...(snapshot !== undefined ? { snapshot } : {}),
  }
}
export const snapshotPatch = asGitOperation(snapshotPatchOnce)

/**
 * Whether each file still looks the way the turn left it: `same`, `changed` (edited since, with the time), or
 * `reverted` (back to how it was before the turn). Only for git turns; tool-diff turns have no blob ids.
 */
async function currentStatesOnce(
  changes: TurnChanges,
  offset = 0,
): Promise<Map<string, { current: "same" | "changed" | "reverted"; changedAt?: number; currentHash?: string; committed?: true }>> {
  const states = new Map<string, { current: "same" | "changed" | "reverted"; changedAt?: number; currentHash?: string; committed?: true }>()
  if (changes.source !== "git") return states
  const files = changes.files.slice(offset, offset + TURN_FILE_LIMIT)
  const probed = await mapConcurrent(files, 12, async (file) => {
    const abs = resolve(changes.root, file.path)
    const info = await stat(abs).catch(() => null)
    return { file, abs, info }
  })
  const present: { file: TurnFile; abs: string; mtime: number }[] = []
  for (const { file, abs, info } of probed) {
    if (!info?.isFile()) {
      states.set(file.path, file.status === "D" ? { current: "same" } : file.before ? { current: "changed" } : { current: "reverted" })
      continue
    }
    present.push({ file, abs, mtime: info.mtimeMs })
  }
  // In the workspace's repository (review3-1117): without -C, git took the daemon's cwd, which launchd puts inside the
  // rudder checkout, so that repository's attributes and filter drivers hashed (and ran on) the workspace's files.
  // With -C it is a `hardenedGit` command like the snapshot's `git add`: the same attributes and eol rules apply, and
  // the workspace's own filter drivers are neutralized with overrides read right before it.
  const [hashed, lsTree] = await Promise.all([
    present.length > 0
      ? git(["-C", changes.root, "hash-object", "--stdin-paths"], { stdin: `${present.map((entry) => entry.abs).join("\n")}\n` }, [0, 128])
      : Promise.resolve(null),
    files.length > 0
      ? git(["-C", changes.root, "ls-tree", "-z", "HEAD", "--", ...files.map((file) => file.path)], {}, [0, 128])
      : Promise.resolve(null),
  ])
  if (hashed) {
    const ids = hashed.stdout.split("\n")
    present.forEach((entry, index) => {
      const id = ids[index]?.trim()
      if (!id) return
      if (id === entry.file.after) states.set(entry.file.path, { current: "same", currentHash: id })
      else if (id === entry.file.before) states.set(entry.file.path, { current: "reverted", changedAt: Math.round(entry.mtime), currentHash: id })
      else states.set(entry.file.path, { current: "changed", changedAt: Math.round(entry.mtime), currentHash: id })
    })
  }
  if (lsTree && lsTree.code === 0) {
    const headBlobs = new Map<string, string>()
    for (const record of lsTree.stdout.split("\0")) {
      if (!record) continue
      const tab = record.indexOf("\t")
      if (tab < 0) continue
      const [, type, sha] = record.slice(0, tab).split(" ")
      const path = record.slice(tab + 1)
      if (type === "blob" && sha && path) headBlobs.set(path, sha)
    }
    for (const file of files) {
      const entry = states.get(file.path)
      if (!entry) continue
      const headBlob = headBlobs.get(file.path)
      if (headBlob === file.after || (entry.current === "changed" && headBlob !== file.before)) {
        entry.committed = true
      }
    }
  }
  return states
}
export const currentStates = asGitOperation(currentStatesOnce)

/** Which sides of a binary image the phone may fetch (`preview` on a `turn.changes` file); sides past 2 MB only show a size. */
export function previewSides(file: TurnFile): { before?: true; after?: true } | undefined {
  if (!file.binary || !PREVIEW_EXTENSIONS.test(file.path)) return undefined
  const fits = (id: string | undefined, bytes: number | undefined) => !!id && bytes !== undefined && bytes <= TURN_PREVIEW_LIMIT
  const sides = {
    ...(fits(file.before, file.oldBytes) ? { before: true as const } : {}),
    ...(fits(file.after, file.newBytes) ? { after: true as const } : {}),
  }
  return sides.before || sides.after ? sides : undefined
}

/**
 * One side of a binary image as the turn left it: the blob from the start / end snapshot, ≤ 2 MB and PNG / JPEG / GIF /
 * WebP by magic. Null when the turn, file or side is not there (the phone then shows 「没存下」).
 */
export async function snapshotImage(changes: TurnChanges, path: string, side: "before" | "after", workspace = WORKSPACE_ROOT, signal?: AbortSignal): Promise<{ data: Uint8Array; mediaType: string } | null> {
  const file = changes.files.find((entry) => entry.path === path)
  if (!file || changes.source !== "git" || changes.snapshotUnavailable || !previewSides(file)?.[side]) return null
  // Same rule as turn.diff: a dot file's content is not sent.
  await resolveSafeAsync(resolve(await spelledUnder(changes.root, workspace), path), workspace)
  const id = side === "before" ? file.before : file.after
  if (!id) return null
  const argv = await hardenedGit(["-C", changes.root, "cat-file", "blob", id])
  signal?.throwIfAborted()
  const alternative = archiveEnvironment(changes.archive)
  return sharedGitQueue().run(
    async (queueSignal) => {
      const mergedSignal = signal ? AbortSignal.any([signal, queueSignal]) : queueSignal
      mergedSignal.throwIfAborted()
      const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore", signal: mergedSignal,
        env: alternative ? { ...process.env, ...alternative } : undefined })
      // Read one byte past the cap at most: a multi-gigabyte blob is refused without being held in memory.
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of proc.stdout) {
        chunks.push(chunk)
        size += chunk.byteLength
        if (size > TURN_PREVIEW_LIMIT) {
          proc.kill()
          await proc.exited
          return null
        }
      }
      const data = new Uint8Array(Buffer.concat(chunks))
      if ((await proc.exited) !== 0) return null
      const sniffed = sniffImage(data)
      return sniffed ? { data, mediaType: sniffed.mediaType } : null
    },
    { signal },
  )
}

/** What the phone gets for `turn.changes`; blob ids and the snapshot trees stay on the computer. */
export function changesPublic(changes: TurnChanges, states?: Map<string, { current: string; changedAt?: number; currentHash?: string; committed?: true }>, offset = 0) {
  return {
    turnId: changes.turnId,
    sessionId: changes.sessionId,
    // Paths are relative to it; the phone opens a file's current version with it (⑭ 看电脑上现在的版本).
    root: changes.root,
    startedAt: changes.startedAt,
    endedAt: changes.endedAt,
    approx: changes.approx,
    ...(changes.snapshotUnavailable ? { snapshotUnavailable: true } : {}),
    edits: changes.edits ?? 0,
    totals: changesTotals(changes.files),
    files: changes.files.slice(offset, offset + TURN_FILE_LIMIT).map(({ before, after, ...file }) => {
      const preview = changes.snapshotUnavailable ? undefined : previewSides({ ...file, before, after })
      return { ...file, ...(preview ? { preview } : {}), ...(states?.get(file.path) ?? {}) }
    }),
    filesTruncated: changes.files.length > offset + TURN_FILE_LIMIT,
  }
}
