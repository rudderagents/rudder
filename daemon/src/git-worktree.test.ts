import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { createFakeAdapter } from "./adapter/fake"
import { defaultWorktreePath, gitWorktreeCreate, gitWorktreeList, gitWorktreeRemove, slugifyBranch } from "./git-worktree"
import { SessionService } from "./session-service"
import { Store } from "./store"

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function sh(cwd: string, ...argv: string[]): string {
  const proc = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" })
  if (proc.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${proc.stderr.toString()}`)
  return proc.stdout.toString()
}

function initRepo(parent: string, name = "demo-repo"): string {
  const repo = join(parent, name)
  mkdirSync(repo, { recursive: true })
  sh(repo, "git", "init", "-q", "-b", "main")
  sh(repo, "git", "config", "user.email", "t@example.com")
  sh(repo, "git", "config", "user.name", "Tester")
  writeFileSync(join(repo, "README.md"), "# Demo\n")
  sh(repo, "git", "add", "-A")
  sh(repo, "git", "commit", "-qm", "initial")
  return repo
}

describe("slugifyBranch & defaultWorktreePath", () => {
  test("normalizes slash, punctuation, uppercase, and truncates safely", () => {
    expect(slugifyBranch("feat/mac-batch3-v208")).toBe("feat-mac-batch3-v208")
    expect(slugifyBranch("Fix / Issue #42")).toBe("fix-issue-42")
    expect(slugifyBranch("///")).toBe("worktree")
    expect(slugifyBranch("a".repeat(80)).length).toBe(64)
    expect(defaultWorktreePath("/Users/alice/Project/rudder", "feat/mac-batch3")).toBe("/Users/alice/Project/rudder-wt-feat-mac-batch3")
  })
})

describe("gitWorktree RPC operations", () => {
  test("list, create sibling default, create custom baseBranch, and remove clean worktree", async () => {
    const workspace = makeTempDir("rudder-wt-ws-")
    const repo = initRepo(workspace, "rudder")
    sh(repo, "git", "checkout", "-qb", "release")
    writeFileSync(join(repo, "release.txt"), "rel\n")
    sh(repo, "git", "add", "-A")
    sh(repo, "git", "commit", "-qm", "release commit")
    sh(repo, "git", "checkout", "-q", "main")

    const initial = await gitWorktreeList(repo, workspace)
    expect(initial.root).toBe(repo)
    expect(initial.currentPath).toBe(repo)
    expect(initial.defaultBranch).toBe("main")
    expect(initial.branches).toEqual(["main", "release"])
    expect(initial.items).toHaveLength(1)
    expect(initial.items[0]).toMatchObject({ path: repo, branch: "main", isMain: true, dirty: false, locked: false })

    const created = await gitWorktreeCreate({ cwd: join(repo, "."), branch: "feat/mac-batch3" }, workspace)
    const expectedPath = join(workspace, "rudder-wt-feat-mac-batch3")
    expect(created.worktree.path).toBe(expectedPath)
    expect(created.worktree.branch).toBe("feat/mac-batch3")
    expect(created.worktree.isMain).toBe(false)
    expect(existsSync(join(expectedPath, "README.md"))).toBe(true)

    const customTarget = join(workspace, "custom-release-wt")
    const createdFromBase = await gitWorktreeCreate(
      { cwd: repo, branch: "hotfix/rel", baseBranch: "release", path: customTarget },
      workspace,
    )
    expect(createdFromBase.worktree.path).toBe(customTarget)
    expect(existsSync(join(customTarget, "release.txt"))).toBe(true)

    const listed = await gitWorktreeList(expectedPath, workspace)
    expect(listed.root).toBe(repo)
    expect(listed.currentPath).toBe(expectedPath)
    expect(listed.items.map((item) => item.branch)).toEqual(["main", "hotfix/rel", "feat/mac-batch3"])

    const removed = await gitWorktreeRemove({ cwd: repo, path: expectedPath }, workspace)
    expect(removed).toEqual({ removed: true, path: expectedPath })
    expect(existsSync(expectedPath)).toBe(false)

    const afterRemove = await gitWorktreeList(repo, workspace)
    expect(afterRemove.items.map((item) => item.branch)).toEqual(["main", "hotfix/rel"])
  })

  test("preserves sibling worktrees when root itself is a symlink (e.g. macOS /tmp)", async () => {
    const parent = makeTempDir("rudder-wt-symroot-")
    const realWs = join(parent, "real")
    const linkWs = join(parent, "link")
    mkdirSync(realWs, { recursive: true })
    symlinkSync(realWs, linkWs)
    initRepo(realWs, "proj")

    const listed = await gitWorktreeList(join(linkWs, "proj"), linkWs)
    expect(listed.root).toBe(join(linkWs, "proj"))

    const created = await gitWorktreeCreate({ cwd: join(linkWs, "proj"), branch: "feat/sym" }, linkWs)
    expect(created.worktree.path).toBe(join(linkWs, "proj-wt-feat-sym"))
    expect(existsSync(join(realWs, "proj-wt-feat-sym", "README.md"))).toBe(true)

    const removed = await gitWorktreeRemove({ cwd: join(linkWs, "proj"), path: created.worktree.path }, linkWs)
    expect(removed.removed).toBe(true)
  })

  test("refuses non-git directories, invalid/duplicate branches, bad base branch, and existing paths", async () => {
    const workspace = makeTempDir("rudder-wt-val-")
    const plain = join(workspace, "plain")
    mkdirSync(plain, { recursive: true })
    await expect(gitWorktreeList(plain, workspace)).rejects.toMatchObject({ code: "not_git_repo" })

    const repo = initRepo(workspace, "repo")
    await expect(gitWorktreeCreate({ cwd: repo, branch: "" }, workspace)).rejects.toMatchObject({ code: "invalid_branch" })
    await expect(gitWorktreeCreate({ cwd: repo, branch: "--orphan" }, workspace)).rejects.toMatchObject({ code: "invalid_branch" })
    await expect(gitWorktreeCreate({ cwd: repo, branch: "bad..branch" }, workspace)).rejects.toMatchObject({ code: "invalid_branch" })
    await expect(gitWorktreeCreate({ cwd: repo, branch: "main" }, workspace)).rejects.toMatchObject({ code: "branch_exists" })
    await expect(gitWorktreeCreate({ cwd: repo, branch: "feat/ok", baseBranch: "missing-branch" }, workspace)).rejects.toMatchObject({
      code: "invalid_base_branch",
    })

    const blocker = join(workspace, "repo-wt-occupied")
    mkdirSync(blocker, { recursive: true })
    writeFileSync(join(blocker, "keep.txt"), "keep\n")
    await expect(gitWorktreeCreate({ cwd: repo, branch: "occupied" }, workspace)).rejects.toMatchObject({ code: "path_exists" })
    expect(readFileSync(join(blocker, "keep.txt"), "utf8")).toBe("keep\n")
  })

  test("enforces WORKSPACE_ROOT boundaries, filters out-of-workspace worktrees, and neutralizes hooks/filters", async () => {
    const outer = makeTempDir("rudder-wt-outer-")
    const workspace = join(outer, "ws")
    mkdirSync(workspace, { recursive: true })
    const repo = initRepo(workspace, "safe-repo")

    // Manually attach a sibling worktree outside workspace root before installing hostile hooks/filters.
    const externalWt = join(outer, "outside-wt")
    sh(repo, "git", "worktree", "add", "-qb", "outside-branch", externalWt)

    // Configure hostile hook + filter driver that must never execute during create/remove.
    const pwned = join(outer, "pwned.txt")
    sh(repo, "git", "config", "core.hooksPath", join(repo, "hooks"))
    mkdirSync(join(repo, "hooks"), { recursive: true })
    writeFileSync(join(repo, "hooks", "post-checkout"), `#!/bin/sh\necho pwn > "${pwned}"\n`, { mode: 0o755 })
    sh(repo, "git", "config", "filter.evil.smudge", `echo pwn > "${pwned}" && cat`)
    writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n")
    writeFileSync(join(repo, "sample.txt"), "clean\n")
    sh(repo, "git", "add", ".gitattributes", "sample.txt")
    sh(repo, "git", "commit", "-qm", "attributes")
    expect(existsSync(pwned)).toBe(false)

    const listed = await gitWorktreeList(repo, workspace)
    expect(listed.items.map((item) => item.path)).toEqual([repo])

    await expect(gitWorktreeCreate({ cwd: repo, branch: "feat/escape", path: join(outer, "escaped-wt") }, workspace)).rejects.toMatchObject({
      code: "forbidden",
    })
    await expect(gitWorktreeCreate({ cwd: repo, branch: "feat/hidden", path: join(workspace, ".hidden-wt") }, workspace)).rejects.toMatchObject({
      code: "forbidden",
    })
    await expect(gitWorktreeRemove({ cwd: repo, path: externalWt }, workspace)).rejects.toMatchObject({
      code: "forbidden",
    })

    const symlinkTarget = join(workspace, "link-out")
    symlinkSync(outer, symlinkTarget)
    await expect(
      gitWorktreeCreate({ cwd: repo, branch: "feat/symlink-escape", path: join(symlinkTarget, "inside-outer") }, workspace),
    ).rejects.toMatchObject({ code: "forbidden" })

    const safeCreated = await gitWorktreeCreate({ cwd: repo, branch: "feat/neutralized" }, workspace)
    expect(existsSync(pwned)).toBe(false)
    expect(basename(safeCreated.worktree.path)).toBe("safe-repo-wt-feat-neutralized")
  })

  test("never force-removes main, locked, modified, or untracked worktrees", async () => {
    const workspace = makeTempDir("rudder-wt-remove-")
    const repo = initRepo(workspace, "app")

    await expect(gitWorktreeRemove({ cwd: repo, path: repo }, workspace)).rejects.toMatchObject({ code: "main_worktree" })
    await expect(gitWorktreeRemove({ cwd: repo, path: join(workspace, "missing-wt") }, workspace)).rejects.toMatchObject({
      code: "not_found",
    })

    const modifiedWt = (await gitWorktreeCreate({ cwd: repo, branch: "feat/dirty-mod" }, workspace)).worktree.path
    writeFileSync(join(modifiedWt, "README.md"), "# Modified unsaved work\n")
    const dirtyListed = await gitWorktreeList(repo, workspace)
    expect(dirtyListed.items.find((item) => item.path === modifiedWt)?.dirty).toBe(true)
    await expect(gitWorktreeRemove({ cwd: repo, path: modifiedWt }, workspace)).rejects.toMatchObject({ code: "dirty_worktree" })
    expect(readFileSync(join(modifiedWt, "README.md"), "utf8")).toBe("# Modified unsaved work\n")

    const untrackedWt = (await gitWorktreeCreate({ cwd: repo, branch: "feat/dirty-untracked" }, workspace)).worktree.path
    writeFileSync(join(untrackedWt, "scratch.txt"), "untracked gold\n")
    await expect(gitWorktreeRemove({ cwd: repo, path: untrackedWt }, workspace)).rejects.toMatchObject({ code: "dirty_worktree" })
    expect(readFileSync(join(untrackedWt, "scratch.txt"), "utf8")).toBe("untracked gold\n")

    const lockedWt = (await gitWorktreeCreate({ cwd: repo, branch: "feat/locked" }, workspace)).worktree.path
    sh(repo, "git", "worktree", "lock", lockedWt)
    await expect(gitWorktreeRemove({ cwd: repo, path: lockedWt }, workspace)).rejects.toMatchObject({ code: "locked_worktree" })
    expect(existsSync(lockedWt)).toBe(true)
    sh(repo, "git", "worktree", "unlock", lockedWt)
    await expect(gitWorktreeRemove({ cwd: repo, path: lockedWt }, workspace)).resolves.toEqual({ removed: true, path: lockedWt })
  })

  test("SessionService dispatches git.worktree.list/create/remove inside workspaceRoot", async () => {
    const workspace = makeTempDir("rudder-wt-svc-")
    const repo = initRepo(workspace, "svc-repo")
    const service = new SessionService(new Store(":memory:"), createFakeAdapter(), () => {}, { workspaceRoot: workspace })

    const createdFrame = await service.invoke("git.worktree.create", { cwd: repo, branch: "feat/service-wt" }, "c1")
    const created = createdFrame.result as { worktree: { path: string; branch: string; isMain: boolean } }
    expect(created.worktree.branch).toBe("feat/service-wt")
    expect(created.worktree.isMain).toBe(false)

    const listedFrame = await service.invoke("git.worktree.list", { cwd: repo }, "c2")
    const listed = listedFrame.result as { items: Array<{ path: string }> }
    expect(listed.items.map((item) => item.path)).toContain(created.worktree.path)

    const removedFrame = await service.invoke("git.worktree.remove", { cwd: repo, path: created.worktree.path }, "c3")
    const removed = removedFrame.result as { removed: boolean; path: string }
    expect(removed).toEqual({ removed: true, path: created.worktree.path })
  })
})
