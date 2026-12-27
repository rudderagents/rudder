import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  gitBranchSwitch,
  gitCommit,
  gitPrChecks,
  gitPrCreate,
  gitPush,
  gitStage,
  gitSuggestCommit,
  type GitPrRunner,
} from "./git-actions"
import { buildGitGuideTour, buildTurnGuideTour, clearGuideTourCache } from "./guide-tour"
import { currentStates, type TurnChanges } from "./turn-changes"
import { gitStatus, hardenedGitConfigEnv } from "./workspace"

async function runCmd(cwd: string, argv: string[]) {
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`${argv.join(" ")} failed (${code}): ${stderr || stdout}`)
  return stdout.trim()
}

async function makeTempRepo() {
  const root = await mkdtemp(join(tmpdir(), "rudder-v263-"))
  const repo = join(root, "repo")
  await mkdir(repo, { recursive: true })
  await runCmd(repo, ["git", "init", "-b", "main"])
  await runCmd(repo, ["git", "config", "user.name", "Test User"])
  await runCmd(repo, ["git", "config", "user.email", "test@example.com"])
  return { root, repo, cleanup: () => rm(root, { recursive: true, force: true }) }
}

describe("v263 lightweight Git actions & security guards", () => {
  test("stage/unstage works on unborn HEAD, allows .gitignore, and blocks .env / .git", async () => {
    const { root, repo, cleanup } = await makeTempRepo()
    try {
      await writeFile(join(repo, "app.ts"), "export const v = 1\n")
      await writeFile(join(repo, ".gitignore"), "node_modules/\n")
      await writeFile(join(repo, ".env"), "SECRET=123\n")

      await expect(gitStage({ cwd: repo, paths: [".env"], staged: true }, root)).rejects.toThrow(/secret/i)
      await expect(gitStage({ cwd: repo, paths: [".git/config"], staged: true }, root)).rejects.toThrow(/sensitive/i)

      const staged = await gitStage({ cwd: repo, paths: ["app.ts", ".gitignore"], staged: true }, root)
      expect(staged.status.stagedCount).toBe(2)
      expect(staged.status.files.find((f) => f.path === "app.ts")?.staged).toBe(true)
      expect(staged.status.files.find((f) => f.path === ".gitignore")?.staged).toBe(true)

      const unstaged = await gitStage({ cwd: repo, paths: ["app.ts"], staged: false }, root)
      expect(unstaged.status.stagedCount).toBe(1)
      expect(unstaged.status.files.find((f) => f.path === "app.ts")?.staged).toBe(false)
    } finally {
      await cleanup()
    }
  })

  test("commit message synthesis, default branch guard, dirty switch block, and clean push to bare remote", async () => {
    const { root, repo, cleanup } = await makeTempRepo()
    try {
      const bare = join(root, "origin.git")
      await mkdir(bare, { recursive: true })
      await runCmd(bare, ["git", "init", "--bare", "-b", "main"])

      await writeFile(join(repo, "README.md"), "# demo\n")
      await runCmd(repo, ["git", "add", "README.md"])
      await runCmd(repo, ["git", "commit", "-m", "chore: init"])
      await runCmd(repo, ["git", "remote", "add", "origin", bare])

      // Default branch commit is blocked unless explicitly allowed.
      await writeFile(join(repo, "README.md"), "# demo v2\n")
      await gitStage({ cwd: repo, all: true, staged: true }, root)
      await expect(gitCommit({ cwd: repo, message: "docs: update readme" }, root)).rejects.toThrow(/default branch/i)

      // Dirty worktree refuses branch switch.
      await expect(gitBranchSwitch({ cwd: repo, branch: "feat/demo" }, root)).rejects.toThrow(/uncommitted/i)

      // Create feature branch with existing staged edit.
      await runCmd(repo, ["git", "checkout", "-b", "feat/redirect"])
      await writeFile(join(repo, "redirect.ts"), "export function validateTarget(u: string) {\n  if (!u.startsWith('/')) throw new Error('bad')\n  return u\n}\n")
      await gitStage({ cwd: repo, paths: ["redirect.ts"], staged: true }, root)

      const suggestion0 = await gitSuggestCommit({ cwd: repo, styleSeed: 0 }, root)
      const suggestion2 = await gitSuggestCommit({ cwd: repo, styleSeed: 2 }, root)
      expect(suggestion0.source).toBe("deterministic")
      expect(suggestion0.message.length).toBeGreaterThan(5)
      expect(suggestion2.message).not.toBe(suggestion0.message)

      const committed = await gitCommit({ cwd: repo, message: suggestion0.message }, root)
      expect(committed.shortOid.length).toBe(7)
      expect(committed.status.stagedCount).toBe(0)

      // Block unsafe local git config override before push.
      await runCmd(repo, ["git", "config", "--local", "core.sshCommand", "echo pwn"])
      await expect(gitPush({ cwd: repo }, root)).rejects.toThrow(/local config/i)
      await runCmd(repo, ["git", "config", "--local", "--unset", "core.sshCommand"])

      // Block ext:: remote URL before push.
      await runCmd(repo, ["git", "remote", "set-url", "origin", "ext::sh -c echo"])
      await expect(gitPush({ cwd: repo }, root)).rejects.toThrow(/ext::/i)
      await runCmd(repo, ["git", "remote", "set-url", "origin", bare])

      const pushed = await gitPush({ cwd: repo, setUpstream: true }, root)
      expect(pushed.pushed).toBe(true)
      expect(pushed.upstream).toBe("origin/feat/redirect")

      const status = await gitStatus(repo, root)
      expect(status.isDefaultBranch).toBe(false)
      expect(status.ahead).toBe(0)
      expect(status.behind).toBe(0)
    } finally {
      await cleanup()
    }
  })

  test("PR checks & creation degrade cleanly and are idempotent with injected GitPrRunner", async () => {
    const { root, repo, cleanup } = await makeTempRepo()
    try {
      await writeFile(join(repo, "a.ts"), "export const a = 1\n")
      await runCmd(repo, ["git", "add", "a.ts"])
      await runCmd(repo, ["git", "commit", "-m", "init"])
      await runCmd(repo, ["git", "checkout", "-b", "feat/pr"])
      const bare = join(root, "origin.git")
      await mkdir(bare, { recursive: true })
      await runCmd(bare, ["git", "init", "--bare", "-b", "main"])
      await runCmd(repo, ["git", "remote", "add", "origin", bare])

      const missingRunner: GitPrRunner = {
        isAvailable: async () => false,
        run: async () => ({ code: 127, stdout: "", stderr: "" }),
      }
      expect(await gitPrChecks({ cwd: repo }, root, missingRunner)).toEqual({
        cliAvailable: false,
        authenticated: false,
        pr: null,
      })
      await expect(gitPrCreate({ cwd: repo }, root, missingRunner)).rejects.toThrow(/not installed/i)

      const unauthRunner: GitPrRunner = {
        isAvailable: async () => true,
        run: async () => ({ code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run: gh auth login" }),
      }
      expect((await gitPrChecks({ cwd: repo }, root, unauthRunner)).authenticated).toBe(false)
      await expect(gitPrCreate({ cwd: repo }, root, unauthRunner)).rejects.toThrow(/gh auth login/i)

      let prExists = false
      const liveRunner: GitPrRunner = {
        isAvailable: async () => true,
        run: async (_cwd, args) => {
          if (args[1] === "view") {
            if (!prExists) return { code: 1, stdout: "", stderr: "no pull requests found for branch" }
            return {
              code: 0,
              stdout: JSON.stringify({
                number: 142,
                title: "Fix login redirect",
                url: "https://github.com/org/repo/pull/142",
                state: "OPEN",
                isDraft: false,
                headRefName: "feat/pr",
                baseRefName: "main",
                statusCheckRollup: [
                  { name: "build", conclusion: "SUCCESS" },
                  { name: "unit", conclusion: "SUCCESS" },
                  { name: "lint", state: "SUCCESS" },
                ],
              }),
              stderr: "",
            }
          }
          if (args[1] === "create") {
            prExists = true
            return { code: 0, stdout: "https://github.com/org/repo/pull/142\n", stderr: "" }
          }
          return { code: 1, stdout: "", stderr: "unexpected" }
        },
      }

      const first = await gitPrCreate({ cwd: repo, title: "Fix login redirect" }, root, liveRunner)
      expect(first.created).toBe(true)
      expect(first.pushed).toBe(true)
      expect(first.pr.number).toBe(142)
      expect(first.pr.checks.passed).toBe(3)
      expect(first.pr.checks.total).toBe(3)

      const second = await gitPrCreate({ cwd: repo, title: "Fix login redirect" }, root, liveRunner)
      expect(second.created).toBe(false)
      expect(second.pr.number).toBe(142)
    } finally {
      await cleanup()
    }
  })

  test("GuideTour clusters intents with accurate line numbers and caches by fingerprint", async () => {
    clearGuideTourCache()
    const { root, repo, cleanup } = await makeTempRepo()
    try {
      await mkdir(join(repo, "src/auth"), { recursive: true })
      await writeFile(join(repo, "src/auth/redirect.ts"), "export function go(to: string) {\n  return to\n}\n")
      await runCmd(repo, ["git", "add", "."])
      await runCmd(repo, ["git", "commit", "-m", "init"])

      await writeFile(join(repo, "src/auth/redirect.ts"), "export function go(to: string) {\n  if (!to.startsWith('/')) throw new Error('external')\n  return to\n}\n")
      await writeFile(join(repo, "src/auth/redirect.test.ts"), "test('blocks external', () => {\n  expect(true).toBe(true)\n})\n")

      const first = await buildGitGuideTour({ cwd: repo, locale: "zh-Hans" }, root)
      expect(first.cached).toBe(false)
      expect(first.steps.length).toBeGreaterThanOrEqual(2)
      expect(first.steps[0]!.intent).toBe("guard")
      expect(first.steps[0]!.snippet.lines.some((l) => l.kind === "add" && l.newLine === 2)).toBe(true)
      expect(first.steps[first.steps.length - 1]!.intent).toBe("test")

      const second = await buildGitGuideTour({ cwd: repo, locale: "zh-Hans" }, root)
      expect(second.cached).toBe(true)
      expect(second.fingerprint).toBe(first.fingerprint)

      const toolChanges: TurnChanges = {
        turnId: "t-tools-1",
        sessionId: "s-1",
        source: "tools",
        root: repo,
        startedAt: 1,
        endedAt: 2,
        approx: false,
        files: [{ path: "src/auth/redirect.ts", status: "M", added: 1, removed: 0, binary: false, bytes: 42 }],
        diffs: {
          "src/auth/redirect.ts": [{ path: "src/auth/redirect.ts", oldText: "return to", newText: "if (!to.startsWith('/')) throw new Error('bad')\nreturn to" }],
        },
      }
      const turnTour = await buildTurnGuideTour(toolChanges, { locale: "en-US", workspaceRoot: root })
      expect(turnTour.locale).toBe("en")
      expect(turnTour.steps.length).toBe(1)
      expect((await buildTurnGuideTour(toolChanges, { locale: "en-US", workspaceRoot: root })).cached).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("S4-02 and S4-05 harden stage dotfiles/directories, local git config keys, multi-URL push, and gh env", async () => {
    const { root, repo, cleanup } = await makeTempRepo()
    try {
      const bare = join(root, "origin.git")
      await mkdir(bare, { recursive: true })
      await runCmd(bare, ["git", "init", "--bare", "-b", "main"])

      await mkdir(join(repo, "sub"), { recursive: true })
      await writeFile(join(repo, "sub", "file.ts"), "export const x = 1\n")
      await writeFile(join(repo, ".ENV"), "SECRET=1\n")
      await writeFile(join(repo, ".Env.local"), "SECRET=2\n")
      await writeFile(join(repo, ".npmrc"), "//token=abc\n")
      await runCmd(repo, ["git", "add", "sub/file.ts"])
      await runCmd(repo, ["git", "commit", "-m", "init"])
      await runCmd(repo, ["git", "checkout", "-b", "feat/sec"])
      await runCmd(repo, ["git", "remote", "add", "origin", bare])

      // Case-folded secrets, non-allowlisted dotfiles, and directories are refused.
      await expect(gitStage({ cwd: repo, paths: [".ENV"], staged: true }, root)).rejects.toThrow(/secret/i)
      await expect(gitStage({ cwd: repo, paths: [".Env.local"], staged: true }, root)).rejects.toThrow(/secret/i)
      await expect(gitStage({ cwd: repo, paths: [".npmrc"], staged: true }, root)).rejects.toThrow(/hidden/i)
      await expect(gitStage({ cwd: repo, paths: ["."], staged: true }, root)).rejects.toThrow(/relative file path/i)
      await expect(gitStage({ cwd: repo, paths: ["sub/"], staged: true }, root)).rejects.toThrow(/relative file path/i)
      await expect(gitStage({ cwd: repo, paths: ["sub"], staged: true }, root)).rejects.toThrow(/directory/i)

      // Local dangerous config keys are blocked for push and commit.
      await writeFile(join(repo, "ok.ts"), "export const ok = true\n")
      await gitStage({ cwd: repo, paths: ["ok.ts"], staged: true }, root)

      for (const [key, value] of [
        ["remote.origin.receivepack", "/bin/true"],
        ["url.ext::sh -c echo .pushInsteadOf", bare],
        ["core.gitProxy", "/bin/true"],
        ["gpg.program", "/bin/true"],
      ] as const) {
        await runCmd(repo, ["git", "config", "--local", key, value])
        await expect(gitPush({ cwd: repo }, root)).rejects.toMatchObject({ code: "unsafe_git_config" })
        if (key === "gpg.program") {
          await expect(gitCommit({ cwd: repo, message: "feat: test" }, root)).rejects.toMatchObject({ code: "unsafe_git_config" })
        }
        await runCmd(repo, ["git", "config", "--local", "--unset", key])
      }

      // Multiple push URLs where the second is ext:: or fd:: are rejected.
      await runCmd(repo, ["git", "config", "--local", "--add", "remote.origin.pushurl", bare])
      await runCmd(repo, ["git", "config", "--local", "--add", "remote.origin.pushurl", "fd::3"])
      await expect(gitPush({ cwd: repo }, root)).rejects.toMatchObject({ code: "unsafe_git_config" })
      await runCmd(repo, ["git", "config", "--local", "--unset-all", "remote.origin.pushurl"])

      // hardenedGitConfigEnv sets GIT_CONFIG_COUNT and disables dangerous hooks.
      const env = hardenedGitConfigEnv({})
      expect(Number(env.GIT_CONFIG_COUNT)).toBeGreaterThanOrEqual(6)
      expect(Object.values(env)).toContain("submodule.recurse")
      expect(Object.values(env)).toContain("protocol.ext.allow")
      expect(Object.values(env)).toContain("protocol.fd.allow")
    } finally {
      await cleanup()
    }
  })

  test("gitSuggestCommit extracts Python symbols, deduplicates candidates, and returns empty when clean", async () => {
    const { root, repo, cleanup } = await makeTempRepo()
    try {
      await mkdir(join(repo, "storyforge"), { recursive: true })
      await mkdir(join(repo, "packs/style/martin-anime"), { recursive: true })
      await mkdir(join(repo, "tests"), { recursive: true })
      await writeFile(join(repo, "storyforge/draw.py"), "def old():\n    return 1\n")
      await writeFile(join(repo, "packs/style/martin-anime/style.json"), '{"v": 1}\n')
      await writeFile(join(repo, "tests/test_packs_and_fingerprints.py"), "def test_ok():\n    assert True\n")
      await runCmd(repo, ["git", "add", "."])
      await runCmd(repo, ["git", "commit", "-m", "chore: init"])

      // Clean tree returns empty message.
      const clean = await gitSuggestCommit({ cwd: repo, styleSeed: 0 }, root)
      expect(clean.message).toBe("")
      expect(clean.stagedCount).toBe(0)

      // Python `def` added symbol is extracted and all 3 seeds are pairwise distinct.
      await writeFile(join(repo, "storyforge/draw.py"), "def render_panel():\n    return 2\n")
      await writeFile(join(repo, "packs/style/martin-anime/style.json"), '{"v": 2}\n')
      await writeFile(join(repo, "tests/test_packs_and_fingerprints.py"), "def test_ok():\n    assert 2 == 2\n")
      const py0 = await gitSuggestCommit({ cwd: repo, styleSeed: 0 }, root)
      const py1 = await gitSuggestCommit({ cwd: repo, styleSeed: 1 }, root)
      const py2 = await gitSuggestCommit({ cwd: repo, styleSeed: 2 }, root)
      expect(py0.subject).toContain("render_panel")
      expect(new Set([py0.message, py1.message, py2.message]).size).toBe(3)

      // Without an added symbol (JSON/config-only change), all 3 seeds remain pairwise distinct.
      await runCmd(repo, ["git", "checkout", "--", "storyforge/draw.py", "tests/test_packs_and_fingerprints.py"])
      const json0 = await gitSuggestCommit({ cwd: repo, styleSeed: 0 }, root)
      const json1 = await gitSuggestCommit({ cwd: repo, styleSeed: 1 }, root)
      const json2 = await gitSuggestCommit({ cwd: repo, styleSeed: 2 }, root)
      expect(new Set([json0.message, json1.message, json2.message]).size).toBe(3)
    } finally {
      await cleanup()
    }
  })

  test("gitStatus reports hasRemote/aheadOfDefault and currentStates marks committed files across later edits and subdirs", async () => {
    const { root, repo, cleanup } = await makeTempRepo()
    try {
      const sub = join(repo, "sub")
      await mkdir(sub, { recursive: true })
      const modPath = join(sub, "doc.md")
      const delPath = join(sub, "old.txt")

      // Unborn HEAD: committed stays undefined.
      await writeFile(modPath, "v1\n")
      const unbornHash = await runCmd(repo, ["git", "hash-object", modPath])
      const unbornChanges: TurnChanges = {
        turnId: "t-unborn",
        sessionId: "s1",
        source: "git",
        root: sub,
        startedAt: 1,
        endedAt: 2,
        approx: false,
        files: [{ path: "doc.md", status: "A", added: 1, removed: 0, binary: false, bytes: 3, after: unbornHash }],
      }
      expect((await currentStates(unbornChanges)).get("doc.md")?.committed).toBeUndefined()

      // Commit initial state (no remote yet).
      await writeFile(delPath, "remove me\n")
      await runCmd(repo, ["git", "add", "."])
      await runCmd(repo, ["git", "commit", "-m", "chore: initial"])
      const localStatus = await gitStatus(repo, root)
      expect(localStatus.hasRemote).toBe(false)
      expect(localStatus.aheadOfDefault).toBe(0)

      const beforeMod = await runCmd(repo, ["git", "hash-object", modPath])
      const beforeDel = await runCmd(repo, ["git", "hash-object", delPath])

      // Simulate an uncommitted turn editing doc.md and deleting old.txt.
      await writeFile(modPath, "v2\n")
      const afterMod = await runCmd(repo, ["git", "hash-object", modPath])
      await rm(delPath)
      const turn: TurnChanges = {
        turnId: "t-mod",
        sessionId: "s1",
        source: "git",
        root: sub,
        startedAt: 1,
        endedAt: 2,
        approx: false,
        files: [
          { path: "doc.md", status: "M", added: 1, removed: 1, binary: false, bytes: 3, before: beforeMod, after: afterMod },
          { path: "old.txt", status: "D", added: 0, removed: 1, binary: false, bytes: 10, before: beforeDel },
        ],
      }
      const uncommitted = await currentStates(turn)
      expect(uncommitted.get("doc.md")?.committed).toBeUndefined()
      expect(uncommitted.get("old.txt")?.committed).toBeUndefined()

      // Even after an extra dirty tweak before committing, doc.md stays uncommitted.
      await writeFile(modPath, "v2-dirty\n")
      expect((await currentStates(turn)).get("doc.md")?.committed).toBeUndefined()

      // Commit the turn on a feature branch with a bare remote -> hasRemote=true, aheadOfDefault=1, committed=true.
      const bare = join(root, "origin.git")
      await mkdir(bare, { recursive: true })
      await runCmd(bare, ["git", "init", "--bare", "-b", "main"])
      await runCmd(repo, ["git", "remote", "add", "origin", bare])
      await runCmd(repo, ["git", "checkout", "-b", "feat/turn"])
      await writeFile(modPath, "v2\n")
      await runCmd(repo, ["git", "add", "-A"])
      await runCmd(repo, ["git", "commit", "-m", "feat: turn"])

      const featStatus = await gitStatus(repo, root)
      expect(featStatus.hasRemote).toBe(true)
      expect(featStatus.aheadOfDefault).toBe(1)

      const committed = await currentStates(turn)
      expect(committed.get("doc.md")?.committed).toBe(true)
      expect(committed.get("old.txt")?.committed).toBe(true)

      // Second commit + later dirty edit (like docs/delivery-log.md): current="changed" and HEAD != before -> still committed=true.
      await writeFile(modPath, "v3\n")
      await runCmd(repo, ["git", "add", "sub/doc.md"])
      await runCmd(repo, ["git", "commit", "-m", "docs: later update"])
      await writeFile(modPath, "v3-wip\n")
      const reEdited = await currentStates(turn)
      expect(reEdited.get("doc.md")?.current).toBe("changed")
      expect(reEdited.get("doc.md")?.committed).toBe(true)
    } finally {
      await cleanup()
    }
  })
})
