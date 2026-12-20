import { lstat, stat } from "node:fs/promises"
import { basename, dirname, join, relative, resolve } from "node:path"
import {
  asGitOperation,
  escapes,
  GIT_OUTPUT_LIMIT,
  git,
  gitCapped,
  hardenedGit,
  outsideWorkspace,
  realpathDeepAsync,
  resolveSafeAsync,
  spawnCapped,
  WORKSPACE_ROOT,
} from "./workspace"

export interface GitWorktreeItem {
  path: string
  branch: string | null
  oid: string | null
  isMain: boolean
  dirty: boolean
  locked: boolean
}

export interface GitWorktreeListResult {
  root: string
  currentPath: string
  defaultBranch: string | null
  branches: string[]
  items: GitWorktreeItem[]
}

export interface GitWorktreeCreateInput {
  cwd: string
  branch: string
  prompt?: string
  baseBranch?: string
  path?: string
}

export interface GitWorktreeRemoveInput {
  cwd: string
  path: string
}

function worktreeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** Normalizes a Git branch name into a filesystem-safe suffix aligned with Apple client previews. */
export function slugifyBranch(branch: string): string {
  const slug = branch
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "")
  return slug || "worktree"
}

const BRANCH_STOP_WORDS = new Set(["the", "a", "an", "in", "on", "of", "to", "for", "all", "with", "and", "or", "is", "are"])
const FIX_PROMPT_PATTERN = /\b(fix|bug|error|crash|race|fail|failed|broken|issue)\b|修复|排查|报错|故障|崩溃/i

/** Derives a safe git branch slug (e.g. `fix/auth-redirect`) from a draft prompt when no branch is typed. */
export function suggestWorktreeBranch(prompt: string, fallbackSeed = "work"): string {
  const trimmed = prompt.trim()
  const isFix = FIX_PROMPT_PATTERN.test(trimmed)
  const prefix = isFix ? "fix" : "feat"
  const words = trimmed
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0 && !BRANCH_STOP_WORDS.has(word) && !(isFix && word === "fix"))
    .slice(0, 4)
  if (words.length === 0) {
    const seed = slugifyBranch(fallbackSeed)
    return `task/${seed || "work"}`
  }
  return `${prefix}/${slugifyBranch(words.join("-"))}`
}

/** Default sibling worktree folder `<parent>/<repo>-wt-<slug>` next to `mainRoot`. */
export function defaultWorktreePath(mainRoot: string, branch: string): string {
  return join(dirname(mainRoot), `${basename(mainRoot)}-wt-${slugifyBranch(branch)}`)
}

interface ParsedWorktreeRecord {
  path: string
  branch: string | null
  oid: string | null
  isMain: boolean
  locked: boolean
}

function parseWorktreePorcelain(stdout: string): ParsedWorktreeRecord[] {
  const records: ParsedWorktreeRecord[] = []
  let seenNonBare = false
  for (const block of stdout.split("\0\0")) {
    if (!block) continue
    const lines = block.split("\0").filter(Boolean)
    const header = lines.find((line) => line.startsWith("worktree "))
    if (!header) continue
    const path = header.slice("worktree ".length)
    const bare = lines.includes("bare")
    const prunable = lines.some((line) => line === "prunable" || line.startsWith("prunable "))
    if (bare || prunable) continue
    let oid: string | null = null
    let branch: string | null = null
    let locked = false
    for (const line of lines) {
      if (line.startsWith("HEAD ")) {
        const value = line.slice("HEAD ".length).trim()
        oid = value || null
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim()
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref || null
      } else if (line === "locked" || line.startsWith("locked ")) {
        locked = true
      }
    }
    records.push({
      path,
      branch,
      oid,
      isMain: !seenNonBare,
      locked,
    })
    seenNonBare = true
  }
  return records
}

async function spellWithinWorkspace(targetPath: string, root: string, realRoot: string): Promise<string> {
  const realTarget = await realpathDeepAsync(resolve(targetPath))
  if (escapes(realRoot, realTarget)) throw outsideWorkspace()
  const spelled = resolve(root, relative(realRoot, realTarget))
  return resolveSafeAsync(spelled, root)
}

async function resolveRepoWorktrees(cwd: string, root: string) {
  const abs = await resolveSafeAsync(cwd, root)
  const dirStat = await stat(abs).catch(() => null)
  if (!dirStat?.isDirectory()) throw worktreeError("not_git_repo", "Not a git repository")

  let rawTop: string
  try {
    rawTop = (await git(["-C", abs, "rev-parse", "--show-toplevel"])).trim()
  } catch {
    throw worktreeError("not_git_repo", "Not a git repository")
  }
  if (!rawTop) throw worktreeError("not_git_repo", "Not a git repository")

  const resolvedRoot = resolve(root)
  const realRoot = await realpathDeepAsync(resolvedRoot)
  const currentPath = await spellWithinWorkspace(rawTop, resolvedRoot, realRoot)

  const { stdout, truncated } = await gitCapped(["-C", currentPath, "worktree", "list", "--porcelain", "-z"], [0], GIT_OUTPUT_LIMIT)
  if (truncated) throw worktreeError("failed", "Worktree list exceeded size limit")

  const rawEntries = parseWorktreePorcelain(stdout)
  if (rawEntries.length === 0) throw worktreeError("not_git_repo", "Not a git repository")

  const mainRaw = rawEntries.find((entry) => entry.isMain) ?? rawEntries[0]!
  const mainRoot = await spellWithinWorkspace(mainRaw.path, resolvedRoot, realRoot)

  const entries: Array<ParsedWorktreeRecord & { path: string }> = []
  for (const raw of rawEntries) {
    try {
      const safePath = await spellWithinWorkspace(raw.path, resolvedRoot, realRoot)
      entries.push({ ...raw, path: safePath })
    } catch {
      // Worktrees outside WORKSPACE_ROOT or inside hidden/protected paths are never exposed to clients.
    }
  }

  return {
    resolvedRoot,
    realRoot,
    mainRoot,
    currentPath,
    entries,
  }
}

async function isWorktreeDirty(worktreePath: string): Promise<boolean> {
  const out = await git(["-C", worktreePath, "status", "--porcelain=v1", "-z", "--ignore-submodules=all"])
  return out.length > 0
}

/** Lists repository worktrees inside `WORKSPACE_ROOT` together with local branches and dirty flags. */
export const gitWorktreeList = asGitOperation(async (cwd: string, root: string = WORKSPACE_ROOT): Promise<GitWorktreeListResult> => {
  const { mainRoot, currentPath, entries } = await resolveRepoWorktrees(cwd, root)
  const items: GitWorktreeItem[] = await Promise.all(
    entries.map(async (entry) => ({
      path: entry.path,
      branch: entry.branch,
      oid: entry.oid,
      isMain: entry.isMain,
      dirty: await isWorktreeDirty(entry.path).catch(() => false),
      locked: entry.locked,
    }))
  )
  const branchesOut = await git(["-C", mainRoot, "for-each-ref", "--format=%(refname:short)", "refs/heads"])
  const branches = [...new Set(branchesOut.split("\n").map((line) => line.trim()).filter(Boolean))]
  const mainItem = items.find((item) => item.isMain)
  const currentItem = items.find((item) => item.path === currentPath)
  const defaultBranch = mainItem?.branch ?? currentItem?.branch ?? branches[0] ?? null
  return {
    root: mainRoot,
    currentPath,
    defaultBranch,
    branches,
    items,
  }
})

/** Creates a sibling git worktree on a new branch while enforcing `WORKSPACE_ROOT` and conflict checks. */
export const gitWorktreeCreate = asGitOperation(async (input: GitWorktreeCreateInput, root: string = WORKSPACE_ROOT): Promise<{ worktree: GitWorktreeItem }> => {
  const { resolvedRoot, mainRoot } = await resolveRepoWorktrees(input.cwd, root)
  const branch = input.branch.trim() || (input.prompt?.trim() ? suggestWorktreeBranch(input.prompt) : "")
  if (!branch || branch.startsWith("-")) throw worktreeError("invalid_branch", "Invalid branch name")

  const refCheck = await spawnCapped(await hardenedGit(["-C", mainRoot, "check-ref-format", "--branch", branch]), 4096)
  if (refCheck.code !== 0) throw worktreeError("invalid_branch", "Invalid branch name")

  const baseBranch = input.baseBranch?.trim()
  if (baseBranch !== undefined && baseBranch.length > 0) {
    if (baseBranch.startsWith("-")) throw worktreeError("invalid_base_branch", "Invalid base branch")
    const baseCheck = await spawnCapped(await hardenedGit(["-C", mainRoot, "rev-parse", "--verify", "--quiet", `${baseBranch}^{commit}`]), 4096)
    if (baseCheck.code !== 0) throw worktreeError("invalid_base_branch", "Base branch not found")
  }

  const branchExists = await spawnCapped(await hardenedGit(["-C", mainRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]), 4096)
  if (branchExists.code === 0) throw worktreeError("branch_exists", `Branch '${branch}' already exists`)

  const rawTarget = input.path?.trim() || defaultWorktreePath(mainRoot, branch)
  const targetPath = await resolveSafeAsync(rawTarget, resolvedRoot)

  const parentStat = await stat(dirname(targetPath)).catch(() => null)
  if (!parentStat?.isDirectory()) throw worktreeError("invalid_path", "Parent directory does not exist")

  const targetExists = await lstat(targetPath).then(() => true, () => false)
  if (targetExists) throw worktreeError("path_exists", "Target directory already exists")

  const addArgs = ["-C", mainRoot, "worktree", "add", "-b", branch, "--", targetPath]
  if (baseBranch) addArgs.push(baseBranch)

  const added = await spawnCapped(await hardenedGit(addArgs), 64 * 1024)
  if (added.code !== 0) {
    const stderr = added.stderr.trim()
    if (/already exists/i.test(stderr) && /branch/i.test(stderr)) {
      throw worktreeError("branch_exists", `Branch '${branch}' already exists`)
    }
    if (/already exists|already registered/i.test(stderr)) {
      throw worktreeError("path_exists", "Target directory already exists")
    }
    if (/not a valid object name|invalid reference/i.test(stderr)) {
      throw worktreeError("invalid_base_branch", "Base branch not found")
    }
    throw worktreeError("failed", stderr || "Failed to create worktree")
  }

  const oid = (await git(["-C", targetPath, "rev-parse", "HEAD"], [0, 128]).catch(() => "")).trim() || null
  return {
    worktree: {
      path: targetPath,
      branch,
      oid,
      isMain: false,
      dirty: false,
      locked: false,
    },
  }
})

/** Safely removes a clean non-main git worktree without ever passing `--force`. */
export const gitWorktreeRemove = asGitOperation(async (input: GitWorktreeRemoveInput, root: string = WORKSPACE_ROOT): Promise<{ removed: boolean; path: string }> => {
  const { resolvedRoot, mainRoot, entries } = await resolveRepoWorktrees(input.cwd, root)
  const rawPath = input.path.trim()
  if (!rawPath) throw worktreeError("not_found", "Worktree path is required")

  const safeTarget = await resolveSafeAsync(rawPath, resolvedRoot)
  const realTarget = await realpathDeepAsync(safeTarget)

  let matched: (ParsedWorktreeRecord & { path: string }) | undefined
  for (const entry of entries) {
    if ((await realpathDeepAsync(entry.path)) === realTarget) {
      matched = entry
      break
    }
  }
  if (!matched) throw worktreeError("not_found", "Worktree not found in repository")
  if (matched.isMain) throw worktreeError("main_worktree", "Cannot remove main worktree")
  if (matched.locked) throw worktreeError("locked_worktree", "Worktree is locked")

  if (await isWorktreeDirty(matched.path)) {
    throw worktreeError("dirty_worktree", "Worktree has uncommitted changes")
  }

  const removed = await spawnCapped(await hardenedGit(["-C", mainRoot, "worktree", "remove", "--", matched.path]), 64 * 1024)
  if (removed.code !== 0) {
    const stderr = removed.stderr.trim()
    if (/contains modified or untracked files|use --force/i.test(stderr)) {
      throw worktreeError("dirty_worktree", "Worktree has uncommitted changes")
    }
    if (/locked/i.test(stderr)) {
      throw worktreeError("locked_worktree", "Worktree is locked")
    }
    throw worktreeError("failed", stderr || "Failed to remove worktree")
  }

  return { removed: true, path: matched.path }
})
