import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { classifyRisk, gitHeadBranch, type PermissionRisk, shellSegments } from "./permission-risk"

const exec = (command: string, branch?: string) =>
  classifyRisk({ tool: "Bash", kind: "execute", title: "Run", detail: command }, { branch })

test.each<[string, PermissionRisk]>([
  ["rm -rf build", "irreversible"], ["rm notes.txt", "irreversible"], ["sudo rm -r /tmp/x", "irreversible"],
  ["git branch -D feat/x", "irreversible"], ["git branch -d feat/x", "irreversible"], ["git branch --delete feat/x", "irreversible"],
  ["git push --force", "irreversible"], ["git push -f origin feat", "irreversible"], ["git push --force-with-lease", "irreversible"],
  ["git push origin +feat:feat", "irreversible"], ["git push origin --delete feat", "irreversible"], ["git push origin :feat", "irreversible"],
  ["git push origin main", "irreversible"], ["git push origin HEAD:master", "irreversible"],
  ["git reset --hard HEAD~1", "irreversible"], ["git clean -fd", "irreversible"], ["git clean -xdf", "irreversible"],
  ["git checkout -- .", "irreversible"], ["git checkout .", "irreversible"], ["git restore src/a.ts", "irreversible"],
  ["git stash drop", "irreversible"], ["git checkout main && git merge feat/x", "irreversible"], ["gh pr merge 12 --squash", "irreversible"],
  ["find . -name '*.log' -delete", "irreversible"], ["bash -c \"rm -rf dist\"", "irreversible"], ["echo $(rm -f a)", "irreversible"],
  ["psql -c 'DROP TABLE users'", "irreversible"], ["npm publish", "irreversible"], ["ls | xargs rm", "irreversible"],
  ["git branch", "normal"], ["git branch -a", "normal"], ["git status", "normal"], ["git log --oneline -5", "normal"],
  ["ls -la", "normal"], ["cat a.txt | grep foo", "normal"], ["bun test", "normal"], ["bun run check", "normal"], ["npm test", "normal"],
  ["pytest -q", "normal"], ["git clean -n", "normal"], ["find . -name x", "normal"],
  ["git push", "modifies"], ["git push origin feat/x", "modifies"], ["git commit -m 'rm stuff'", "modifies"], ["git restore --staged a.ts", "modifies"],
  ["git merge feat/x", "modifies"], ["rmdir empty", "modifies"], ["echo hi > out.txt", "modifies"], ["make install", "modifies"],
  ["some-unknown-tool --flag", "modifies"], ["git reset HEAD~1", "modifies"],
  ["bun test 2>&1 | tail -5", "normal"], ["ls > /dev/null", "normal"], ["FOO=1 rm x", "irreversible"], ["git -C /tmp push -f", "irreversible"],
])("%s → %s", (command, risk) => expect(exec(command)).toBe(risk))

test("a merge on main is irreversible, on a feature branch it modifies", () => {
  expect(exec("git merge feat/x", "main")).toBe("irreversible")
  expect(exec("git merge feat/x", "feat/y")).toBe("modifies")
})

test("tool kinds", () => {
  const base = { tool: "Read", title: "Read", detail: "a.ts" }
  expect(classifyRisk({ ...base, kind: "read" })).toBe("normal")
  expect(classifyRisk({ ...base, kind: "search" })).toBe("normal")
  expect(classifyRisk({ ...base, tool: "Edit", kind: "edit" })).toBe("modifies")
  expect(classifyRisk({ ...base, tool: "mcp__x", kind: "other" })).toBe("modifies")
  // A full command wins over a cut detail.
  expect(classifyRisk({ tool: "Bash", kind: "execute", title: "Run", detail: "git push …", command: "git push --force" })).toBe("irreversible")
  // A shell tool name is a shell command whatever the kind.
  expect(classifyRisk({ tool: "Bash", kind: "other", title: "Run", detail: "rm -rf x" })).toBe("irreversible")
})

test("shellSegments drops wrappers and splits on separators", () => {
  expect(shellSegments("sudo rm -rf x && ls | grep a")).toEqual([["rm", "-rf", "x"], ["ls"], ["grep", "a"]])
  expect(shellSegments("FOO=1 env nohup bash -c 'git status; ls'")).toEqual([["git", "status"], ["ls"]])
  expect(shellSegments("git commit -m 'rm stuff'")).toEqual([["git", "commit", "-m", "rm stuff"]])
})

test("gitHeadBranch reads a repo and a worktree without spawning git", async () => {
  const root = mkdtempSync(join(tmpdir(), "risk-head-"))
  try {
    const repo = join(root, "repo")
    mkdirSync(join(repo, ".git"), { recursive: true })
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n")
    expect(await gitHeadBranch(repo)).toBe("main")

    const gitdir = join(repo, ".git", "worktrees", "wt")
    mkdirSync(gitdir, { recursive: true })
    writeFileSync(join(gitdir, "HEAD"), "ref: refs/heads/feat/x\n")
    const wt = join(root, "wt")
    mkdirSync(wt)
    writeFileSync(join(wt, ".git"), `gitdir: ${gitdir}\n`)
    expect(await gitHeadBranch(wt)).toBe("feat/x")

    writeFileSync(join(repo, ".git", "HEAD"), "0123456789abcdef0123456789abcdef01234567\n")
    expect(await gitHeadBranch(repo)).toBeNull()
    expect(await gitHeadBranch(join(root, "missing"))).toBeNull()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.each<string>([
  // substitution inside double quotes
  `echo "$(rm x)"`, 'echo "`rm -rf x`"', `cat "$(git push --force)"`, `grep "$(git reset --hard)" a`,
  // wrappers, keywords, shell options, stdin shells, case, find -exec path
  "sudo -u bob rm x", "env -u FOO rm x", "xargs -n 1 rm", "nice rm x", "timeout 5 rm x", "exec rm x", "eval rm x", "eval 'rm -rf x'",
  "doas rm x", "watch rm x", "stdbuf -o0 rm x", "nohup rm x", "{ rm x; }", "if true; then rm x; fi", "for f in a; do rm $f; done", "! rm x",
  "bash -o pipefail -c 'rm x'", "bash -e -c 'rm x'", "echo rm x | sh", "bash <<< 'rm x'", "echo 'rm x' | bash", "sh", "bash -s",
  "find . -exec /bin/rm {} +", "RM x", "Rm -rf x", "/bin/rm x",
  // git
  "git checkout -f", "git switch -f main", "git switch --discard-changes", "git push --mirror", "git update-ref -d refs/heads/x",
  "git tag -d v1", "git reflog expire --all", "git gc --prune=now", "git worktree remove --force wt", "git rm a.ts", "git checkout HEAD .",
])("backstop: %s → irreversible", (command) => expect(exec(command)).toBe("irreversible"))

test.each<string>(["find . -fprint x", "find . -fls x", "echo $(ls)", "cat `which ls`", "git rm --cached a.ts"])(
  "not normal: %s",
  (command) => expect(exec(command)).not.toBe("normal"),
)

test("the unnamed rmdir and quoted-text cases keep the brief's table", () => {
  expect(exec("rmdir empty")).toBe("modifies")
  expect(exec("git commit -m 'rm stuff'")).toBe("modifies")
  expect(exec("cat file")).toBe("normal")
})

test.each<string>([
  "sudo -u bob bash -c 'rm x'", "timeout 5 sh -c 'rm -rf x'", "nice -n 10 bash -c 'git push --force'", "env -u FOO sh -c 'rm x'",
  "xargs -n 1 sh -c 'rm $0'", "sudo -u bob find . -delete", "ssh host 'rm -rf x'", "echo 'rm'",
  // a git alias runs its `!` text as shell; `=` must split the word
  "git -c alias.zz='!rm -rf y' zz", "git -c alias.zz=!rm zz", "git config alias.zz '!rm -rf y'",
  // script one-liners that delete
  `python3 -c "import shutil; shutil.rmtree('y')"`, `node -e "require('fs').rmSync('y', { recursive: true })"`,
  `node -e "fs.unlinkSync('y')"`, "npx rimraf dist", "bunx rimraf dist",
])("quoted backstop: %s → irreversible", (command) => expect(exec(command)).toBe("irreversible"))

test.each<[string, PermissionRisk]>([
  ["git commit -m 'rm stuff'", "modifies"], ["git commit -am 'rm -rf x'", "modifies"], ['git commit --message="git push --force"', "modifies"],
  ["git commit --message 'rm x'", "modifies"], ["git tag -m 'rm x' v1", "modifies"],
])("message argument is exempt: %s → %s", (command, risk) => expect(exec(command)).toBe(risk))

test.each<string>([
  "git commit -m x && sudo -u bob bash -cm 'rm y'",
  "git tag -m x v1 && timeout 5 bash -cm 'git push --force'",
  "git commit -m 'x' && env -u FOO sh -cm 'shred y'",
])("message exemption stays inside the commit segment: %s → irreversible", (command) => expect(exec(command)).toBe("irreversible"))

test.each<[string, PermissionRisk]>([
  // (1) git -c / --config-env and diff/log/show --output are excluded from normal
  ["git -c core.fsmonitor=evil status", "modifies"],
  ["git -cdiff.external=evil diff", "modifies"],
  ["git --config-env=core.pager=PAGER log", "modifies"],
  ["git --config-env core.pager=PAGER status", "modifies"],
  ["git -c user.name=x branch", "modifies"],
  ["git diff --output=out.patch", "modifies"],
  ["git log --output out.txt -5", "modifies"],
  ["git show --output=commit.txt HEAD", "modifies"],
  ["git show -c HEAD", "normal"],
  // (2) >& file writes unless dup/close fd or /dev/null
  ["ls >& out.txt", "modifies"],
  ["ls >&/tmp/pwn", "modifies"],
  ["ls 2>&1", "normal"],
  ["ls 2>&-", "normal"],
  ["ls 3>&2-", "normal"],
  ["ls >& /dev/null", "normal"],
  // (3) wrapper flag values and sh -c --
  ["sudo -u bob git push origin :feat", "irreversible"],
  ["doas -u root git push origin :feat", "irreversible"],
  ["env -u FOO git push origin :feat", "irreversible"],
  ["nice -n 10 git push origin :feat", "irreversible"],
  ["xargs -n 1 git push origin :feat", "irreversible"],
  ["xargs -I {} git push origin :feat", "irreversible"],
  ["stdbuf -o 0 git push origin :feat", "irreversible"],
  ["timeout 5 git push origin :feat", "irreversible"],
  ["timeout -s KILL 5s git push origin :feat", "irreversible"],
  ["watch -n 1 git push origin :feat", "irreversible"],
  ["sh -c -- 'git push origin :feat'", "irreversible"],
  ["bash -c -- 'git push --repo=origin :feat'", "irreversible"],
  ["sudo -u bob ls", "normal"],
  ["timeout 5 ls", "normal"],
  // (4) git push --repo= positional refspecs and leading :/+ refspecs
  ["git push --repo=origin main", "irreversible"],
  ["git push --repo=origin +feat:feat", "irreversible"],
  ["git push --repo=origin :feat", "irreversible"],
  ["git push --repo=origin feat/x", "modifies"],
  ["git push :feat", "irreversible"],
  ["git push +feat:feat", "irreversible"],
])("audit #031 bypass hardening: %s → %s", (command, risk) => expect(exec(command)).toBe(risk))

test("S5-08 bypass hardening: gitHeadBranch subdirectory, git global flags, fetch refspecs, shell flag arity, depth cap", async () => {
  // Subdirectory gitHeadBranch
  const root = mkdtempSync(join(tmpdir(), "risk-head-sub-"))
  try {
    mkdirSync(join(root, ".git"), { recursive: true })
    mkdirSync(join(root, "apps", "web"), { recursive: true })
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n")
    expect(await gitHeadBranch(join(root, "apps", "web"))).toBe("main")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  // Git global flags outside safe allowlist are non-normal
  expect(exec("git -C /tmp status")).toBe("normal")
  expect(exec("git --exec-path=/tmp/evil status")).toBe("modifies")
  expect(exec("git --exec-path /tmp/evil status")).toBe("modifies")
  expect(exec("git --git-dir=/tmp/evil diff")).toBe("modifies")
  expect(exec("git --work-tree=/tmp/evil status")).toBe("modifies")

  // Safe vs destructive git fetch
  expect(exec("git fetch")).toBe("normal")
  expect(exec("git fetch origin")).toBe("normal")
  expect(exec("git fetch origin feat/x")).toBe("normal")
  expect(exec("git fetch origin +feat:main")).toBe("irreversible")
  expect(exec("git fetch +feat:main")).toBe("irreversible")
  expect(exec("git fetch --force origin foo:main")).toBe("irreversible")
  expect(exec("git fetch --prune")).toBe("modifies")
  expect(exec("git fetch origin foo:bar")).toBe("modifies")

  // Shell flag arity & unknown flag before -c
  expect(exec('bash --rcfile /tmp/x -c "terraform destroy"')).toBe("irreversible")
  expect(exec('bash --unknown /tmp/x -c "terraform destroy"')).toBe("irreversible")

  // Deeply nested shell substitutions fail closed instead of throwing RangeError
  let deep = "ls"
  for (let i = 0; i < 25; i++) deep = `echo "$(${deep})"`
  expect(exec(deep)).toBe("irreversible")
})
