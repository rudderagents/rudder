import { constants } from "node:fs"
import { access, lstat } from "node:fs/promises"
import { delimiter, join, resolve, relative, sep } from "node:path"
import { BoundedQueue, sharedGitQueue } from "./worker-pool"
import {
  assertSafeRepoConfig,
  escapes,
  git,
  gitCapped,
  gitOperation,
  gitStatus,
  GIT_OUTPUT_LIMIT,
  hardenedGit,
  hardenedGitConfigEnv,
  isProtectedPath,
  realpathDeepAsync,
  repoView,
  resolveSafeAsync,
  spelledUnder,
  WORKSPACE_ROOT,
  type GitFile,
} from "./workspace"

const GIT_NET_STDERR_LIMIT = 64 * 1024
const GIT_COMMIT_MESSAGE_MAX_BYTES = 16_384
const GIT_SUGGEST_PATCH_LIMIT = 64_000
const GIT_PUSH_TIMEOUT_MS = 30_000
const GIT_COMMIT_TIMEOUT_MS = 30_000
const GH_TIMEOUT_MS = 15_000
const GH_AVAILABLE_TTL_MS = 60_000
const GH_MISSING_TTL_MS = 15_000

const SAFE_DOTFILES = new Set([
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".github",
  ".editorconfig",
  ".prettierrc",
  ".prettierignore",
  ".eslintrc",
  ".eslintignore",
  ".nvmrc",
  ".node-version",
  ".python-version",
  ".tool-versions",
  ".clang-format",
  ".dockerignore",
])

let ghCache: { pathEnv: string; available: boolean; expiresAt: number } | null = null

async function resolveGhAvailable(): Promise<boolean> {
  const pathEnv = process.env.PATH ?? ""
  const now = Date.now()
  if (ghCache && ghCache.pathEnv === pathEnv && now < ghCache.expiresAt) return ghCache.available
  const isWin = process.platform === "win32"
  const dirs = pathEnv.split(delimiter).filter(Boolean)
  const names = isWin
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean).map((ext) => `gh${ext.toLowerCase()}`)
    : ["gh"]
  const mode = isWin ? constants.F_OK : constants.X_OK
  let available = false
  for (const dir of dirs) {
    for (const name of names) {
      try {
        await access(join(dir, name), mode)
        available = true
        break
      } catch {
        // Not in this PATH entry.
      }
    }
    if (available) break
  }
  ghCache = { pathEnv, available, expiresAt: now + (available ? GH_AVAILABLE_TTL_MS : GH_MISSING_TTL_MS) }
  return available
}

let gitNetQueueInstance: BoundedQueue | null = null

/** Dedicated network queue so slow pushes or `gh` calls never starve local `turn.changes` / `git.status`. */
export function sharedGitNetQueue(): BoundedQueue {
  if (!gitNetQueueInstance) {
    gitNetQueueInstance = new BoundedQueue({ name: "git-net", maxConcurrency: 2, maxQueue: 16, taskTimeoutMs: GIT_PUSH_TIMEOUT_MS })
  }
  return gitNetQueueInstance
}

function gitError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

export interface GitPrCheckItem {
  name: string
  status: "passed" | "failed" | "pending"
  conclusion?: string
  detailsUrl?: string
}

export interface GitPrChecksSummary {
  total: number
  passed: number
  failed: number
  pending: number
  items: GitPrCheckItem[]
}

export interface GitPrInfo {
  number: number
  title: string
  url: string
  state: string
  isDraft: boolean
  headRefName: string
  baseRefName: string
  checks: GitPrChecksSummary
}

export interface GitPrStatusResult {
  cliAvailable: boolean
  authenticated: boolean
  pr: GitPrInfo | null
}

export interface GitPrRunnerResult {
  code: number
  stdout: string
  stderr: string
}

export interface GitPrRunner {
  isAvailable(): Promise<boolean>
  run(cwd: string, args: string[], options?: { stdin?: string; timeoutMs?: number }): Promise<GitPrRunnerResult>
}

async function readStreamUpToCapped(stream: ReadableStream<Uint8Array>, limit: number): Promise<{ text: string; over: boolean }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let over = false
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remain = limit - total
      if (value.byteLength > remain) {
        if (remain > 0) {
          chunks.push(value.subarray(0, remain))
          total += remain
        }
        over = true
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { text: new TextDecoder().decode(merged), over }
}

async function readStreamUpTo(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  return (await readStreamUpToCapped(stream, limit)).text
}

export const defaultGitPrRunner: GitPrRunner = {
  async isAvailable(): Promise<boolean> {
    return resolveGhAvailable()
  },
  async run(cwd: string, args: string[], options?: { stdin?: string; timeoutMs?: number }): Promise<GitPrRunnerResult> {
    const timeoutMs = options?.timeoutMs ?? GH_TIMEOUT_MS
    return sharedGitNetQueue().run(async (queueSignal) => {
      const combined = AbortSignal.any([queueSignal, AbortSignal.timeout(timeoutMs)])
      combined.throwIfAborted()
      const proc = Bun.spawn(["gh", ...args], {
        cwd,
        stdin: options?.stdin !== undefined ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal: combined,
        env: {
          ...process.env,
          ...hardenedGitConfigEnv(process.env),
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
          GIT_TERMINAL_PROMPT: "0",
          CI: "1",
        },
      })
      if (options?.stdin !== undefined && proc.stdin) {
        proc.stdin.write(options.stdin)
        await proc.stdin.end()
      }
      const [stdout, stderr, code] = await Promise.all([
        readStreamUpTo(proc.stdout, 512 * 1024),
        readStreamUpTo(proc.stderr, GIT_NET_STDERR_LIMIT),
        proc.exited,
      ])
      combined.throwIfAborted()
      return { code, stdout, stderr }
    })
  },
}

function dotSegmentReason(seg: string): "sensitive" | "secret" | "hidden" | null {
  const lower = seg.toLowerCase()
  if (!lower.startsWith(".") || lower === "." || lower === "..") return null
  if (lower === ".git" || lower === ".ssh") return "sensitive"
  if (lower === ".env" || lower.startsWith(".env.")) return "secret"
  return SAFE_DOTFILES.has(lower) ? null : "hidden"
}

/** Validates a file path for staging/unstaging: allows safe dotfiles like `.gitignore`, blocks `.git`, `.ssh`, `.env*`, and directories. */
async function validateStagePath(rawPath: string, view: { top: string; root: string; scope: string }, workspaceRoot: string): Promise<string> {
  if (!rawPath || rawPath.includes("\0") || rawPath.startsWith("-")) {
    throw gitError("invalid", `invalid path: ${rawPath}`)
  }
  const normalized = rawPath.replace(/\\/g, "/")
  if (normalized === "." || normalized.endsWith("/") || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw gitError("invalid", `path must be a relative file path: ${rawPath}`)
  }
  const segments = normalized.split("/").filter(Boolean)
  if (segments.length === 0 || segments.some((seg) => seg === "..") || segments[segments.length - 1] === ".") {
    throw gitError("invalid", `path escapes repository: ${rawPath}`)
  }
  for (const seg of segments) {
    const blocked = dotSegmentReason(seg)
    if (blocked === "sensitive") throw gitError("invalid", `refusing sensitive path: ${rawPath}`)
    if (blocked === "secret") throw gitError("invalid", `refusing secret environment file: ${rawPath}`)
    if (blocked === "hidden") throw gitError("invalid", `refusing hidden path: ${rawPath}`)
  }
  const baseDir = await spelledUnder(view.root, workspaceRoot)
  const candidate = resolve(baseDir, normalized)
  if (escapes(baseDir, candidate) || isProtectedPath(candidate)) {
    throw gitError("invalid", `path outside workspace: ${rawPath}`)
  }
  const info = await lstat(candidate).catch(() => null)
  if (info?.isDirectory()) {
    throw gitError("invalid", `refusing to stage directory: ${rawPath}`)
  }
  const [realBase, realTarget] = await Promise.all([realpathDeepAsync(baseDir), realpathDeepAsync(candidate)])
  if (escapes(realBase, realTarget) || isProtectedPath(realTarget)) {
    throw gitError("invalid", `symlink target outside workspace: ${rawPath}`)
  }
  return view.scope ? `${view.scope}/${relative(baseDir, candidate).split(sep).join("/")}` : relative(baseDir, candidate).split(sep).join("/")
}

function isSafeForBulkStage(file: GitFile): boolean {
  const normalized = file.path.replace(/\\/g, "/")
  if (!normalized || normalized === "." || normalized.endsWith("/")) return false
  const segments = normalized.split("/").filter(Boolean)
  if (segments.length === 0 || segments.some((seg) => seg === "..") || segments[segments.length - 1] === ".") return false
  if (segments.some((seg) => dotSegmentReason(seg) !== null)) return false
  return true
}

async function hasHeadCommit(top: string): Promise<boolean> {
  const out = await git(["-C", top, "rev-parse", "--verify", "--quiet", "HEAD"], [0, 1])
  return out.trim().length > 0
}

async function runGitWithStdin(args: string[], stdinText: string, okCodes = [0]): Promise<{ stdout: string; stderr: string; code: number }> {
  const timeoutSignal = AbortSignal.timeout(GIT_COMMIT_TIMEOUT_MS)
  const argv = await hardenedGit(args, timeoutSignal)
  return sharedGitQueue().run(async (queueSignal) => {
    const combined = AbortSignal.any([queueSignal, timeoutSignal])
    combined.throwIfAborted()
    const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", signal: combined })
    try {
      proc.stdin.write(stdinText)
      await proc.stdin.end()
    } catch {
      // Child may exit before consuming stdin; exit code / stderr below reports why.
    }
    const [out, err] = await Promise.all([
      readStreamUpToCapped(proc.stdout, GIT_OUTPUT_LIMIT),
      readStreamUpToCapped(proc.stderr, GIT_NET_STDERR_LIMIT),
    ])
    if (out.over || err.over) proc.kill()
    const code = await proc.exited
    combined.throwIfAborted()
    if (!okCodes.includes(code)) {
      throw gitError("failed", err.text.trim() || `git exited with code ${code}`)
    }
    return { stdout: out.text, stderr: err.text, code }
  })
}

export async function gitStage(
  input: { cwd: string; paths?: string[]; all?: boolean; staged: boolean },
  workspaceRoot = WORKSPACE_ROOT,
) {
  return gitOperation(async () => {
    const abs = await resolveSafeAsync(input.cwd, workspaceRoot)
    const view = await repoView(abs, workspaceRoot)
    let rawPaths: string[]
    if (input.all) {
      const current = await gitStatus(input.cwd, workspaceRoot)
      rawPaths = current.files
        .filter((f) => (input.staged ? f.worktree !== "." || f.status === "?" : f.index !== "." && f.index !== "?"))
        .filter(isSafeForBulkStage)
        .map((f) => f.path)
    } else {
      rawPaths = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === "string") : []
    }
    if (rawPaths.length === 0) {
      return { status: await gitStatus(input.cwd, workspaceRoot) }
    }
    const topPaths = await Promise.all(rawPaths.map((p) => validateStagePath(p, view, workspaceRoot)))
    if (input.staged) {
      await git(["-C", view.top, "add", "--", ...topPaths])
    } else if (await hasHeadCommit(view.top)) {
      await git(["-C", view.top, "reset", "HEAD", "--", ...topPaths])
    } else {
      await git(["-C", view.top, "rm", "--cached", "-f", "--", ...topPaths])
    }
    return { status: await gitStatus(input.cwd, workspaceRoot) }
  })
}

function inferCommitType(files: GitFile[], patch: string): string {
  const paths = files.map((f) => f.path.toLowerCase())
  if (paths.length > 0 && paths.every((p) => p.endsWith(".md") || p.startsWith("docs/"))) return "docs"
  if (paths.length > 0 && paths.every((p) => p.includes(".test.") || p.includes("_test.") || p.includes("tests/") || p.includes("/test/"))) return "test"
  if (paths.length > 0 && paths.every((p) => p.endsWith(".json") || p.endsWith(".yml") || p.endsWith(".yaml") || p.endsWith(".toml") || p.endsWith(".gradle.kts"))) return "chore"
  const addedLower = patch.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n").toLowerCase()
  if (/\b(fix|guard|validate|reject|prevent|safe|sanitiz|bounds|null check)\b/.test(addedLower)) return "fix"
  if (files.some((f) => f.status === "A" || f.status === "?")) return "feat"
  if (files.every((f) => f.status === "D")) return "refactor"
  return "feat"
}

function inferCommitScope(files: GitFile[]): string {
  if (files.length === 0) return ""
  const dirs = files.map((f) => {
    const parts = f.path.split("/").filter(Boolean)
    if (parts[0] === "src" && parts.length > 2) return parts[1]!
    if (parts.length > 1) return parts[0]!
    return ""
  }).filter(Boolean)
  if (dirs.length === 0) return ""
  const counts = new Map<string, number>()
  for (const d of dirs) counts.set(d, (counts.get(d) ?? 0) + 1)
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ""
  return /^[a-zA-Z0-9_-]{1,20}$/.test(top) ? top.toLowerCase() : ""
}

const ADDED_SYMBOL_RE = /\b(?:async\s+def|def|fn|function|class|struct|enum|interface|protocol|trait|func|fun)\s+([A-Za-z_][A-Za-z0-9_]{2,40})/

function fileBaseName(file: GitFile): string {
  return file.path.split("/").pop() ?? file.path
}

function summarizeFileNames(files: GitFile[]): string {
  const names = files.map(fileBaseName).slice(0, 3)
  if (names.length === 0) return "update workspace files"
  if (names.length === 1) return `update ${names[0]}`
  return `update ${names[0]} and ${files.length - 1} other file${files.length - 1 === 1 ? "" : "s"}`
}

function alternativeFileSummary(files: GitFile[]): string {
  if (files.length === 0) return "refine workspace files"
  if (files.length === 1) return `refine ${fileBaseName(files[0]!)}`
  if (files.length === 2) return `update ${fileBaseName(files[0]!)} and ${fileBaseName(files[1]!)}`
  return `update ${files.slice(0, 2).map(fileBaseName).join(", ")} (+${files.length - 2})`
}

function extractAddedSymbol(patch: string): string | null {
  for (const line of patch.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue
    const match = ADDED_SYMBOL_RE.exec(line)
    if (match?.[1]) return match[1]
  }
  return null
}

/** Deterministic local Conventional Commit synthesizer (zero LLM calls, instant and offline-testable). */
export async function gitSuggestCommit(
  input: { cwd: string; regenerate?: boolean; styleSeed?: number },
  workspaceRoot = WORKSPACE_ROOT,
) {
  return gitOperation(async () => {
    const abs = await resolveSafeAsync(input.cwd, workspaceRoot)
    const view = await repoView(abs, workspaceRoot)
    const status = await gitStatus(input.cwd, workspaceRoot)
    const stagedFiles = status.files.filter((f) => f.index !== "." && f.index !== "?" && f.index !== "!")
    const targetFiles = stagedFiles.length > 0 ? stagedFiles : status.files
    if (targetFiles.length === 0) {
      return { message: "", subject: "", body: "", stagedCount: 0, source: "deterministic" as const }
    }
    const patchArgs = stagedFiles.length > 0
      ? ["-C", view.root, "diff", "--cached", "--relative", "--no-renames"]
      : ["-C", view.root, "diff", "--relative", "--no-renames", (await hasHeadCommit(view.top)) ? "HEAD" : "4b825dc642cb6eb9a060e54bf8d69288fbee4904"]
    const { stdout: patch } = await gitCapped(patchArgs, [0], GIT_SUGGEST_PATCH_LIMIT)
    const type = inferCommitType(targetFiles, patch)
    const scope = inferCommitScope(targetFiles)
    const prefix = scope ? `${type}(${scope}): ` : `${type}: `
    const addedSym = extractAddedSymbol(patch)
    const seed = Math.abs((input.styleSeed ?? 0) + (input.regenerate ? 1 : 0)) % 3
    const primary = addedSym ? `add ${addedSym} handling` : summarizeFileNames(targetFiles)
    let secondary = addedSym ? summarizeFileNames(targetFiles) : alternativeFileSummary(targetFiles)
    if (secondary === primary) secondary = `refine ${primary}`
    const candidates = [
      primary,
      secondary,
      `${targetFiles.length} file change${targetFiles.length === 1 ? "" : "s"} in ${scope || "repository"}`,
    ]
    const rawDesc = candidates[seed] ?? candidates[1]!
    const subject = `${prefix}${rawDesc}`.slice(0, 72)
    const bodyLines = seed === 2
      ? targetFiles.slice(0, 8).map((f) => `- ${f.status} ${f.path}`)
      : []
    const body = bodyLines.join("\n")
    const message = body ? `${subject}\n\n${body}` : subject
    return { message, subject, body, stagedCount: stagedFiles.length, source: "deterministic" as const }
  })
}

export async function gitCommit(
  input: { cwd: string; message: string; paths?: string[]; stageAll?: boolean; allowDefaultBranch?: boolean },
  workspaceRoot = WORKSPACE_ROOT,
) {
  return gitOperation(async () => {
    const message = typeof input.message === "string" ? input.message.trim() : ""
    if (!message) throw gitError("invalid", "commit message is required")
    if (new TextEncoder().encode(message).byteLength > GIT_COMMIT_MESSAGE_MAX_BYTES) {
      throw gitError("invalid", "commit message is too long")
    }
    const abs = await resolveSafeAsync(input.cwd, workspaceRoot)
    const view = await repoView(abs, workspaceRoot)
    if (input.stageAll || (Array.isArray(input.paths) && input.paths.length > 0)) {
      await gitStage({ cwd: input.cwd, paths: input.paths, all: input.stageAll, staged: true }, workspaceRoot)
    }
    const status = await gitStatus(input.cwd, workspaceRoot)
    if (status.conflictedCount > 0) throw gitError("merge_conflict", "resolve merge conflicts before committing")
    if (status.branch === null) throw gitError("detached_head", "cannot commit on detached HEAD")
    if (status.isDefaultBranch && input.allowDefaultBranch !== true) {
      throw gitError("protected_branch", `current branch ${status.branch} is the default branch`)
    }
    if (status.stagedCount === 0) throw gitError("nothing_to_commit", "no staged changes to commit")
    await assertSafeRepoConfig(view.top)

    let result: { stdout: string; stderr: string; code: number }
    try {
      result = await runGitWithStdin(["-C", view.top, "commit", "--file=-"], `${message}\n`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/author identity unknown|please tell me who you are|unable to auto-detect email/i.test(msg)) {
        throw gitError("missing_identity", "git user.name and user.email are not configured")
      }
      throw err
    }
    const oid = (await git(["-C", view.top, "rev-parse", "HEAD"])).trim()
    const nextStatus = await gitStatus(input.cwd, workspaceRoot)
    const summary = result.stdout.split("\n").find((l) => l.trim().length > 0)?.trim() ?? message.split("\n")[0]!
    return { oid, shortOid: oid.slice(0, 7), branch: status.branch, summary, status: nextStatus }
  })
}

export async function gitPush(
  input: { cwd: string; remote?: string; setUpstream?: boolean; allowDefaultBranch?: boolean },
  workspaceRoot = WORKSPACE_ROOT,
) {
  const abs = await resolveSafeAsync(input.cwd, workspaceRoot)
  const view = await repoView(abs, workspaceRoot)
  const status = await gitStatus(input.cwd, workspaceRoot)
  if (status.branch === null) throw gitError("detached_head", "cannot push detached HEAD")
  if (status.isDefaultBranch && input.allowDefaultBranch !== true) {
    throw gitError("protected_branch", `current branch ${status.branch} is the default branch`)
  }
  const remotesRaw = await git(["-C", view.top, "remote"])
  const remotes = remotesRaw.split("\n").map((r) => r.trim()).filter(Boolean)
  if (remotes.length === 0) throw gitError("no_remote", "no git remote is configured")
  const upstreamRemote = status.upstream ? status.upstream.split("/")[0] : undefined
  const requested = typeof input.remote === "string" && input.remote.trim() ? input.remote.trim() : undefined
  const remote = requested ?? upstreamRemote ?? (remotes.includes("origin") ? "origin" : remotes[0]!)
  if (remote.startsWith("-") || !remotes.includes(remote)) {
    throw gitError("no_remote", `remote not found: ${remote}`)
  }
  await assertSafeRepoConfig(view.top, { remote })

  const branch = status.branch
  const pushArgs = status.upstream && input.setUpstream !== true
    ? ["-C", view.top, "-c", "core.askPass=", "push", "--", remote, `refs/heads/${branch}`]
    : ["-C", view.top, "-c", "core.askPass=", "push", "-u", "--", remote, `refs/heads/${branch}`]
  const argv = await hardenedGit(pushArgs)

  await sharedGitNetQueue().run(async (queueSignal) => {
    const combined = AbortSignal.any([queueSignal, AbortSignal.timeout(GIT_PUSH_TIMEOUT_MS)])
    combined.throwIfAborted()
    const proc = Bun.spawn(argv, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      signal: combined,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
    })
    const [stderr, code] = await Promise.all([readStreamUpTo(proc.stderr, GIT_NET_STDERR_LIMIT), proc.exited])
    combined.throwIfAborted()
    if (code !== 0) {
      const text = stderr.trim()
      if (/non-fast-forward|fetch first|updates were rejected/i.test(text)) throw gitError("non_fast_forward", text || "remote rejected non-fast-forward push")
      if (/authentication failed|permission denied|could not read username|repository not found/i.test(text)) throw gitError("auth_failed", text || "git authentication failed")
      if (/could not resolve host|connection refused|timed out|network is unreachable/i.test(text)) throw gitError("network_error", text || "network error during push")
      throw gitError("failed", text || `git push exited with code ${code}`)
    }
  })

  const next = await gitStatus(input.cwd, workspaceRoot)
  return {
    remote,
    branch,
    upstream: next.upstream ?? `${remote}/${branch}`,
    pushed: true,
    ahead: next.ahead,
    behind: next.behind,
  }
}

export async function gitBranchSwitch(input: { cwd: string; branch: string }, workspaceRoot = WORKSPACE_ROOT) {
  return gitOperation(async () => {
    const branch = typeof input.branch === "string" ? input.branch.trim() : ""
    if (!branch || branch.startsWith("-")) throw gitError("invalid_branch", `invalid branch name: ${branch}`)
    const abs = await resolveSafeAsync(input.cwd, workspaceRoot)
    const view = await repoView(abs, workspaceRoot)
    await git(["-C", view.top, "check-ref-format", "--branch", branch])
    const status = await gitStatus(input.cwd, workspaceRoot)
    if (status.files.length > 0) throw gitError("dirty_worktree", "working tree has uncommitted changes")
    await git(["-C", view.top, "switch", "--", branch])
    return { status: await gitStatus(input.cwd, workspaceRoot) }
  })
}

function summarizeChecks(raw: unknown): GitPrChecksSummary {
  const list = Array.isArray(raw) ? raw : []
  const items: GitPrCheckItem[] = list.map((entry) => {
    const obj = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>
    const name = String(obj.name ?? obj.context ?? "check")
    const conclusion = typeof obj.conclusion === "string" ? obj.conclusion.toUpperCase() : ""
    const state = typeof obj.state === "string" ? obj.state.toUpperCase() : ""
    const rawStatus = typeof obj.status === "string" ? obj.status.toUpperCase() : ""
    let status: "passed" | "failed" | "pending" = "pending"
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion) || state === "SUCCESS") status = "passed"
    else if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(conclusion) || ["FAILURE", "ERROR"].includes(state)) status = "failed"
    else if (rawStatus === "COMPLETED" && conclusion && conclusion !== "SUCCESS") status = "failed"
    return {
      name,
      status,
      ...(conclusion ? { conclusion } : {}),
      ...(typeof obj.detailsUrl === "string" && obj.detailsUrl ? { detailsUrl: obj.detailsUrl } : {}),
    }
  })
  return {
    total: items.length,
    passed: items.filter((i) => i.status === "passed").length,
    failed: items.filter((i) => i.status === "failed").length,
    pending: items.filter((i) => i.status === "pending").length,
    items,
  }
}

function parsePrInfo(rawJson: string): GitPrInfo | null {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>
  if (!parsed || typeof parsed.number !== "number" || typeof parsed.url !== "string") return null
  return {
    number: parsed.number,
    title: typeof parsed.title === "string" ? parsed.title : `PR #${parsed.number}`,
    url: parsed.url,
    state: typeof parsed.state === "string" ? parsed.state : "OPEN",
    isDraft: parsed.isDraft === true,
    headRefName: typeof parsed.headRefName === "string" ? parsed.headRefName : "",
    baseRefName: typeof parsed.baseRefName === "string" ? parsed.baseRefName : "",
    checks: summarizeChecks(parsed.statusCheckRollup),
  }
}

function isGhAuthError(stderr: string): boolean {
  return /not logged into|gh auth login|authentication required|bad credentials|no oauth token/i.test(stderr)
}

function isNoPrError(stderr: string): boolean {
  return /no pull requests found|no pull request associated/i.test(stderr)
}

export async function gitPrChecks(
  input: { cwd: string; branch?: string },
  workspaceRoot = WORKSPACE_ROOT,
  runner: GitPrRunner = defaultGitPrRunner,
): Promise<GitPrStatusResult> {
  const abs = await resolveSafeAsync(input.cwd, workspaceRoot)
  const view = await repoView(abs, workspaceRoot)
  await assertSafeRepoConfig(view.top)
  if (!(await runner.isAvailable())) return { cliAvailable: false, authenticated: false, pr: null }
  const args = ["pr", "view"]
  if (typeof input.branch === "string" && input.branch.trim() && !input.branch.trim().startsWith("-")) {
    args.push(input.branch.trim())
  }
  args.push("--json", "number,title,url,state,isDraft,headRefName,baseRefName,statusCheckRollup")
  const res = await runner.run(view.top, args)
  if (res.code !== 0) {
    if (isGhAuthError(res.stderr)) return { cliAvailable: true, authenticated: false, pr: null }
    if (isNoPrError(res.stderr)) return { cliAvailable: true, authenticated: true, pr: null }
    return { cliAvailable: true, authenticated: true, pr: null }
  }
  try {
    return { cliAvailable: true, authenticated: true, pr: parsePrInfo(res.stdout) }
  } catch {
    return { cliAvailable: true, authenticated: true, pr: null }
  }
}

export async function gitPrCreate(
  input: { cwd: string; title?: string; body?: string; base?: string; draft?: boolean; pushIfNeeded?: boolean },
  workspaceRoot = WORKSPACE_ROOT,
  runner: GitPrRunner = defaultGitPrRunner,
) {
  const abs = await resolveSafeAsync(input.cwd, workspaceRoot)
  const view = await repoView(abs, workspaceRoot)
  await assertSafeRepoConfig(view.top)
  if (!(await runner.isAvailable())) throw gitError("gh_not_installed", "gh CLI is not installed")
  const status = await gitStatus(input.cwd, workspaceRoot)
  if (status.branch === null) throw gitError("detached_head", "cannot create PR from detached HEAD")
  const baseBranch = typeof input.base === "string" && input.base.trim() ? input.base.trim() : (status.defaultBranch ?? "main")
  if (baseBranch.startsWith("-")) throw gitError("invalid_branch", `invalid base branch: ${baseBranch}`)
  if (status.branch === baseBranch) throw gitError("same_branch", `current branch ${status.branch} matches base branch ${baseBranch}`)

  const existing = await gitPrChecks({ cwd: input.cwd, branch: status.branch }, workspaceRoot, runner)
  if (!existing.authenticated) throw gitError("gh_not_authenticated", "run gh auth login first")
  if (existing.pr && existing.pr.state.toUpperCase() === "OPEN") {
    return { pr: existing.pr, created: false, pushed: false }
  }

  let pushed = false
  if (input.pushIfNeeded !== false && (!status.upstream || status.ahead > 0)) {
    await gitPush({ cwd: input.cwd, setUpstream: !status.upstream, allowDefaultBranch: false }, workspaceRoot)
    pushed = true
  }

  const headSubject = (await git(["-C", view.top, "log", "-1", "--pretty=%s"], [0, 1])).trim()
  const title = (typeof input.title === "string" && input.title.trim() ? input.title.trim() : headSubject || status.branch).slice(0, 140)
  const body = typeof input.body === "string" && input.body.trim()
    ? input.body.trim()
    : `Created from Rudder on branch \`${status.branch}\`.`
  const args = ["pr", "create", "--title", title, "--body-file", "-", "--base", baseBranch]
  if (input.draft === true) args.push("--draft")

  const created = await runner.run(view.top, args, { stdin: body })
  if (created.code !== 0) {
    if (isGhAuthError(created.stderr)) throw gitError("gh_not_authenticated", created.stderr.trim() || "gh auth login required")
    throw gitError("failed", created.stderr.trim() || `gh pr create exited with code ${created.code}`)
  }

  const refreshed = await gitPrChecks({ cwd: input.cwd, branch: status.branch }, workspaceRoot, runner)
  const urlFromStdout = created.stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("http")) ?? ""
  const fallbackNumber = Number(/\/pull\/(\d+)/.exec(urlFromStdout)?.[1] ?? "0") || 0
  const pr: GitPrInfo = refreshed.pr ?? {
    number: fallbackNumber,
    title,
    url: urlFromStdout,
    state: "OPEN",
    isDraft: input.draft === true,
    headRefName: status.branch,
    baseRefName: baseBranch,
    checks: { total: 0, passed: 0, failed: 0, pending: 0, items: [] },
  }
  return { pr, created: true, pushed }
}
