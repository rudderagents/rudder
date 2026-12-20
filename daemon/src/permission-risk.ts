import { readFile, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import type { PermissionRequest } from "./adapter/types"

export type PermissionRisk = "normal" | "modifies" | "irreversible"
export type RiskInput = Pick<PermissionRequest, "tool" | "kind" | "title" | "detail"> &
  Partial<Pick<PermissionRequest, "command" | "diffs">>

const SHELL_TOOLS = new Set(["Bash", "shell", "exec_command", "run_shell_command"])
const SAFE_KINDS = new Set(["read", "search", "fetch", "think"])
const WRAPPERS = new Set(["sudo", "doas", "env", "command", "time", "nohup", "xargs", "nice", "ionice", "timeout", "exec", "watch", "stdbuf", "builtin"])
const KEYWORDS = new Set(["{", "}", "!", "if", "then", "else", "elif", "fi", "do", "done", "while", "until"])
const SHELLS = new Set(["bash", "sh", "zsh", "dash"])
const MAIN_BRANCHES = new Set(["main", "master"])
const RANK: Record<PermissionRisk, number> = { normal: 0, modifies: 1, irreversible: 2 }

const MAX_SHELL_DEPTH = 16
const DEPTH_OVERFLOW_SENTINEL = ["__rudder_depth_overflow__"]

/**
 * Conservative, not exact: quotes group words, `$(` `` ` `` `(` `)` `&&` `||` `;` `&` `|` and newlines end a segment, and an
 * unquoted `>` leaves a ">" / ">>" / ">&" marker word followed by its target. Leading wrappers are dropped and
 * `bash|sh|zsh -c <rest>` is replaced by the segments of `<rest>`.
 */
export function shellSegments(command: string): string[][] {
  return parseShellSegments(command, 0).segments
}

function parseShellSegments(command: string, depth: number): { segments: string[][]; overflow: boolean } {
  if (depth > MAX_SHELL_DEPTH) return { segments: [], overflow: true }
  const raw: string[][] = []
  const extra: string[][] = []
  let overflow = false
  let words: string[] = []
  let cur = ""
  let has = false
  const flush = () => {
    if (has) words.push(cur)
    cur = ""
    has = false
  }
  const endSegment = () => {
    flush()
    if (words.length) raw.push(words)
    words = []
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string
    const next = command[i + 1]
    if (c === "\\") {
      if (next !== undefined) cur += next
      has = true
      i++
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1)
      const stop = end < 0 ? command.length : end
      cur += command.slice(i + 1, stop)
      has = true
      i = stop
    } else if (c === '"') {
      has = true
      for (i++; i < command.length && command[i] !== '"'; i++) {
        if (command[i] === "\\" && i + 1 < command.length) i++
        else if (command[i] === "`") {
          const end = command.indexOf("`", i + 1)
          const stop = end < 0 ? command.length : end
          const inner = parseShellSegments(command.slice(i + 1, stop), depth + 1)
          if (inner.overflow) overflow = true
          extra.push(...inner.segments)
          i = stop
          continue
        } else if (command[i] === "$" && command[i + 1] === "(") {
          let parenDepth = 1
          let j = i + 2
          for (; j < command.length && parenDepth > 0; j++) parenDepth += command[j] === "(" ? 1 : command[j] === ")" ? -1 : 0
          const inner = parseShellSegments(command.slice(i + 2, parenDepth === 0 ? j - 1 : j), depth + 1)
          if (inner.overflow) overflow = true
          extra.push(...inner.segments)
          i = j - 1
          continue
        }
        cur += command[i]
      }
    } else if (c === " " || c === "\t" || c === "\r") flush()
    else if (c === "\n" || c === ";" || c === "(" || c === ")" || c === "`") endSegment()
    else if (c === "$" && next === "(") {
      endSegment()
      i++
    } else if (c === "&") {
      if (next === "&") i++
      if (next !== ">") endSegment()
    } else if (c === "|") {
      if (next === "|") i++
      endSegment()
    } else if (c === ">") {
      if (/^\d+$/.test(cur)) {
        cur = ""
        has = false
      } else flush()
      let marker = ">"
      if (next === ">") {
        marker = ">>"
        i++
      }
      if (command[i + 1] === "&") {
        marker = ">&"
        i++
      }
      words.push(marker)
    } else {
      cur += c
      has = true
    }
  }
  endSegment()
  const unwrapped: string[][] = []
  for (const segment of raw) {
    const res = unwrap(segment, depth)
    if (res.overflow) overflow = true
    unwrapped.push(...res.segments)
  }
  return { segments: [...unwrapped, ...extra], overflow }
}

const WRAPPER_FLAGS: Record<string, { short: string; long: readonly string[] }> = {
  sudo: { short: "ughprtUCTDR", long: ["--user", "--group", "--host", "--prompt", "--role", "--type", "--other-user", "--close-from", "--command-timeout", "--chdir", "--chroot"] },
  doas: { short: "Cu", long: [] },
  env: { short: "uCP", long: ["--unset", "--chdir", "--block-signal", "--default-signal", "--ignore-signal"] },
  nice: { short: "n", long: ["--adjustment"] },
  ionice: { short: "cnpPu", long: ["--class", "--classdata"] },
  xargs: { short: "adEIJLnPRSs", long: ["--arg-file", "--delimiter", "--eof", "--replace", "--max-lines", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"] },
  stdbuf: { short: "ioe", long: ["--input", "--output", "--error"] },
  timeout: { short: "ks", long: ["--kill-after", "--signal"] },
  watch: { short: "n", long: ["--interval"] },
  exec: { short: "a", long: [] },
  time: { short: "fo", long: ["--format", "--output"] },
}

function skipWrapper(wrapper: string, words: string[]): string[] {
  let w = words.slice(1)
  const spec = WRAPPER_FLAGS[wrapper]
  while (w[0]?.startsWith("-")) {
    const flag = w[0] as string
    w = w.slice(1)
    if (flag === "--") break
    if (flag.startsWith("--")) {
      if (!flag.includes("=") && spec?.long.includes(flag) && w.length > 0) w = w.slice(1)
      continue
    }
    if (!spec) continue
    for (let i = 1; i < flag.length; i++) {
      if (!spec.short.includes(flag[i] as string)) continue
      if (i === flag.length - 1 && w.length > 0) w = w.slice(1)
      break
    }
  }
  if (wrapper === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/i.test(w[0] ?? "")) w = w.slice(1)
  return w
}

const SHELL_VALUE_FLAGS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"])
const SHELL_KNOWN_LONG_FLAGS = new Set([
  "--norc", "--noprofile", "--login", "--posix", "--restricted", "--noediting",
  "--verbose", "--debug", "--dump-strings", "--dump-po-strings", "--help", "--version",
])

function unwrap(segment: string[], depth: number): { segments: string[][]; overflow: boolean } {
  let w = segment
  for (;;) {
    const head = w[0]
    if (head === undefined) return { segments: [], overflow: false }
    const wrapper = baseName(head).toLowerCase()
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) w = w.slice(1)
    else if (KEYWORDS.has(head)) w = w.slice(1)
    else if (WRAPPERS.has(wrapper)) w = skipWrapper(wrapper, w)
    else break
  }
  if (w.length === 0) return { segments: [], overflow: false }
  const head = baseName(w[0] as string).toLowerCase()
  if (SHELLS.has(head)) {
    let sawUnknownFlag = false
    for (let i = 1; i < w.length; i++) {
      const a = w[i] as string
      if (a === "--") break
      if (/^-[a-z]*c[a-z]*$/.test(a)) {
        const script = w[i + 1] === "--" ? w[i + 2] : w[i + 1]
        if (script === undefined) return { segments: [w], overflow: false }
        return parseShellSegments(script, depth + 1)
      }
      if (SHELL_VALUE_FLAGS.has(a)) {
        i++
        continue
      }
      if (a.startsWith("--")) {
        if (!a.includes("=") && !SHELL_KNOWN_LONG_FLAGS.has(a)) sawUnknownFlag = true
        continue
      }
      if (!/^[-+]/.test(a)) {
        // Fail closed when an unknown option precedes a non-flag token and a later `-c` appears (e.g. `--unknown val -c ...`).
        if (sawUnknownFlag && w.slice(i + 1).some((tok) => /^-[a-z]*c[a-z]*$/.test(tok))) {
          return { segments: [DEPTH_OVERFLOW_SENTINEL], overflow: true }
        }
        break
      }
    }
  }
  return { segments: [w], overflow: false }
}

const baseName = (word: string) => word.slice(word.lastIndexOf("/") + 1)

/** The words with redirects removed, and whether any of them writes to something other than /dev/null. */
function splitRedirects(words: string[]): { args: string[]; writes: boolean } {
  const args: string[] = []
  let writes = false
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string
    if (w === ">" || w === ">>" || w === ">&") {
      const target = words[++i]
      const dupOrDevNull = target === "/dev/null" || (w === ">&" && target !== undefined && (/^\d+-?$/.test(target) || target === "-"))
      if (!dupOrDevNull) writes = true
    } else args.push(w)
  }
  return { args, writes }
}

type Seg = { cmd: string; args: string[]; sub?: string; rest: string[]; onMain: boolean; gitConfig?: boolean }
type Rule = { test: (s: Seg) => boolean }

const flagged = (rest: string[], long: string[], short: string) =>
  rest.some((a) => long.includes(a) || (/^-[a-zA-Z]+$/.test(a) && [...short].some((ch) => a.includes(ch))))
const positional = (rest: string[]) => rest.filter((a) => !a.startsWith("-"))
const git = (f: (sub: string, rest: string[], s: Seg) => boolean): Rule => ({
  test: (s) => s.cmd === "git" && s.sub !== undefined && f(s.sub, s.rest, s),
})
const cmd = (names: string[], f?: (s: Seg) => boolean): Rule => ({ test: (s) => names.includes(s.cmd) && (f?.(s) ?? true) })
const pair = (name: string, subs: string[]): Rule => cmd([name], (s) => subs.includes(s.args[0] ?? ""))
const landsOnMain = (arg: string) => MAIN_BRANCHES.has((arg.split(":").pop() as string).replace(/^refs\/heads\//, ""))

const EXEC_FLAGS = ["-exec", "-execdir", "-ok", "-okdir"]
const SHELL_STDIN: Rule = {
  test: (s) => SHELLS.has(s.cmd) && !s.args.some((a, i) => !/^[-+]/.test(a) && !["-o", "+o"].includes(s.args[i - 1] ?? "")),
}
const IRREVERSIBLE: Rule[] = [
  SHELL_STDIN,
  cmd(["eval"]),
  cmd(["rm", "shred", "unlink"]),
  cmd(["dd"], (s) => s.args.some((a) => a.startsWith("of="))),
  { test: (s) => s.cmd.startsWith("mkfs") },
  cmd(["diskutil"], (s) => (s.args[0] ?? "").startsWith("erase")),
  cmd(["find"], (s) => s.args.includes("-delete") || s.args.some((a, i) => EXEC_FLAGS.includes(a) && ["rm", "shred", "unlink"].includes(baseName(s.args[i + 1] ?? "").toLowerCase()))),
  git((sub, rest) => sub === "branch" && flagged(rest, ["--delete"], "dD")),
  git((sub, rest) => sub === "push" && (flagged(rest, ["--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror"], "fd") || rest.some((a) => a.startsWith("--force-with-lease=")))),
  git((sub, rest) => {
    if (sub !== "push") return false
    const pos = positional(rest)
    const refs = rest.some((a) => a.startsWith("--repo=")) ? pos : pos.slice(1)
    return refs.some((a) => a.startsWith("+") || a.startsWith(":") || landsOnMain(a)) || pos.some((a) => a.startsWith("+") || a.startsWith(":"))
  }),
  git((sub, rest) => sub === "reset" && rest.includes("--hard")),
  git((sub, rest) => (sub === "checkout" && flagged(rest, ["--force"], "f")) || (sub === "switch" && (flagged(rest, ["--force", "--discard-changes"], "f")))),
  git((sub, rest) => sub === "update-ref" && flagged(rest, ["--delete"], "d")),
  git((sub, rest) => sub === "tag" && flagged(rest, ["--delete"], "d")),
  git((sub, rest) => sub === "reflog" && rest[0] === "expire"),
  git((sub, rest) => sub === "gc" && rest.some((a) => a.startsWith("--prune=") && a !== "--prune=never")),
  git((sub, rest) => sub === "worktree" && rest[0] === "remove" && flagged(rest, ["--force"], "f")),
  git((sub, rest) => sub === "rm" && !rest.includes("--cached")),
  git((sub, rest) => sub === "clean" && !flagged(rest, ["--dry-run"], "n") && flagged(rest, ["--force"], "f")),
  git((sub, rest) => sub === "checkout" && (rest.includes("--") || rest.includes("."))),
  git((sub, rest) => sub === "restore" && (!flagged(rest, ["--staged"], "S") || flagged(rest, ["--worktree"], "W"))),
  git((sub, rest) => sub === "stash" && ["drop", "clear"].includes(rest[0] ?? "")),
  git((sub, rest) => {
    if (sub !== "fetch") return false
    if (flagged(rest, ["--force", "--mirror"], "f")) return true
    return positional(rest).some((a) => a.startsWith("+") || (!a.includes("://") && a.includes(":") && landsOnMain(a)))
  }),
  git((sub, _rest, s) => sub === "merge" && s.onMain),
  cmd(["gh"], (s) => s.args[0] === "pr" && s.args[1] === "merge"),
  pair("kubectl", ["delete"]),
  pair("terraform", ["destroy"]),
  cmd(["docker"], (s) => ["rm", "rmi"].includes(s.args[0] ?? "") || (s.args[0] === "volume" && s.args[1] === "rm") || (s.args[0] === "system" && s.args[1] === "prune")),
  cmd(["npm", "pnpm", "yarn", "bun", "cargo"], (s) => s.args[0] === "publish"),
]

const READS = ["ls", "pwd", "cat", "head", "tail", "wc", "grep", "rg", "fd", "which", "stat", "file", "tree", "du", "df", "echo"]
const READ_ONLY_BRANCH_FLAGS = ["-a", "-r", "-l", "-v", "-vv", "--list", "--all", "--remotes", "--verbose", "--show-current"]
const NORMAL: Rule[] = [
  cmd(READS),
  cmd(["find"], (s) => !s.args.some((a) => a === "-delete" || EXEC_FLAGS.includes(a) || /^-f(print|printf|print0|ls)$/.test(a))),
  git((sub, rest, s) =>
    !s.gitConfig &&
    ["status", "log", "diff", "show", "rev-parse", "blame"].includes(sub) &&
    !(["log", "diff", "show"].includes(sub) && rest.some((a) => a === "--output" || a.startsWith("--output=")))
  ),
  git((sub, rest, s) => {
    if (s.gitConfig || sub !== "fetch") return false
    if (flagged(rest, ["--force", "--prune", "--prune-tags", "--update-head-ok", "--mirror"], "fpPu")) return false
    return !positional(rest).some((a) => a.startsWith("+") || a.includes(":"))
  }),
  git((sub, rest, s) => !s.gitConfig && sub === "branch" && rest.every((a) => READ_ONLY_BRANCH_FLAGS.includes(a))),
  git((sub, rest, s) => !s.gitConfig && sub === "remote" && rest.every((a) => a === "-v" || a === "--verbose")),
  git((sub, rest, s) => !s.gitConfig && sub === "clean" && flagged(rest, ["--dry-run"], "n")),
  cmd(["npm", "pnpm", "yarn"], (s) => s.args[0] === "test" || (s.args[0] === "run" && TEST_SCRIPTS.includes(s.args[1] ?? ""))),
  cmd(["bun"], (s) => s.args[0] === "test" || (s.args[0] === "run" && TEST_SCRIPTS.includes(s.args[1] ?? ""))),
  cmd(["pytest"]),
  cmd(["python", "python3"], (s) => s.args[0] === "-m" && s.args[1] === "pytest"),
  pair("go", ["test", "vet"]),
  pair("cargo", ["test", "check", "clippy"]),
  pair("swift", ["test"]),
  pair("xcodebuild", ["test"]),
  pair("make", ["test", "check"]),
  cmd(["tsc"], (s) => s.args.includes("--noEmit")),
]
const TEST_SCRIPTS = ["test", "lint", "typecheck", "check"]

const SAFE_GIT_GLOBAL_VALUE_FLAGS = new Set(["-C"])
const SAFE_GIT_GLOBAL_BOOL_FLAGS = new Set([
  "--no-pager", "-P", "--no-optional-locks", "--literal-pathspecs",
  "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs",
])
const GIT_GLOBAL_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--config-env", "--namespace", "--exec-path"])

function segmentOf(words: string[], onMain: boolean): { seg: Seg; writes: boolean } {
  const { args: all, writes } = splitRedirects(words)
  const name = baseName(all[0] ?? "").toLowerCase()
  const args = all.slice(1)
  let sub: string | undefined
  let rest = args
  let gitConfig = false
  if (name === "git") {
    let i = 0
    while (i < args.length && (args[i] as string).startsWith("-")) {
      const flag = args[i] as string
      if (flag === "--") {
        i += 1
        break
      }
      if (SAFE_GIT_GLOBAL_VALUE_FLAGS.has(flag)) {
        i += 2
        continue
      }
      if (SAFE_GIT_GLOBAL_BOOL_FLAGS.has(flag)) {
        i += 1
        continue
      }
      // Any other global option (e.g. -c, --config-env, --exec-path, --git-dir, --work-tree) is non-normal.
      gitConfig = true
      i += GIT_GLOBAL_VALUE_FLAGS.has(flag) ? 2 : 1
    }
    sub = args[i]
    rest = args.slice(i + 1)
  }
  return { seg: { cmd: name, args, sub, rest, onMain, gitConfig }, writes }
}

const IRREVERSIBLE_WORDS = new Set(["rm", "shred", "unlink", "dd", "eval", "-delete"])
const GIT_PATTERNS = [
  /\breset\b[^;&|\n]*--hard/,
  /\bpush\b[^;&|\n]*(\s-[a-z]*f|--force|--mirror|\s\+\S|\b(main|master)\b)/,
  /\bbranch\b[^;&|\n]*(\s-[a-z]*d|--delete)/,
  /\bclean\b[^;&|\n]*(\s-[a-z]*f|--force)/,
  /\bcheckout\b[^;&|\n]*(\s-[a-z]*f|--force|\s--(\s|$)|\shead\s+\.)/,
  /\bswitch\b[^;&|\n]*(\s-[a-z]*f|--force|--discard-changes)/,
  /\b(sh|bash|zsh|dash)\b[^;&|\n]*<<?<?/,
  /\|\s*(\w+\s+)?(sh|bash|zsh|dash)\b/,
]
/** Script one-liners that delete (`python3 -c "shutil.rmtree(…)"`, `node -e "fs.rmSync(…)"`, `npx rimraf`). */
const DELETE_CALLS = /\b(rmtree|rmsync|unlinksync|rimraf)\b/
/** The `-m <msg>` / `--message <msg>` argument of git commit and tag is prose, the one text the backstop does not read. */
const MESSAGE_ARG = /(\s(?:-m|-am|--message))(=|\s+)('[^']*'|"(?:\\.|[^"\\])*"|\S+)/g
const COMMIT_SEGMENT = /\bgit\b[^;&|\n]*\b(?:commit|tag)\b[^;&|\n]*/g

/** Over-cautious backstop over the raw text, quoted strings included: names an irreversible command or git pattern anywhere. */
function suspicious(text: string): boolean {
  const lower = text.toLowerCase()
  const bare = lower.replace(COMMIT_SEGMENT, (segment) => segment.replace(MESSAGE_ARG, " "))
  // `!` and `=` split too: `git -c alias.zz='!rm -rf y' zz` runs its alias text as shell.
  const words = bare.split(/[\s'"`;&|(){}<>$,!=]+/).map(baseName)
  if (words.some((w) => IRREVERSIBLE_WORDS.has(w) || w.startsWith("mkfs"))) return true
  if (DELETE_CALLS.test(bare)) return true
  return GIT_PATTERNS.some((re) => re.test(bare))
}

export function classifyRisk(req: RiskInput, context?: { branch?: string | null }): PermissionRisk {
  const isShell = req.kind === "execute" || SHELL_TOOLS.has(req.tool)
  if (!isShell) return SAFE_KINDS.has(req.kind) ? "normal" : "modifies"
  const text = req.command ?? req.detail
  if (/\b(drop\s+(table|database)|truncate\s+table)\b/i.test(text)) return "irreversible"
  if (suspicious(text)) return "irreversible"
  const tainted = /\$\(|`|<\(|\beval\b/.test(text)
  const parsed = parseShellSegments(text, 0)
  if (parsed.overflow) return "irreversible"
  const segments = parsed.segments
  if (!segments.length) return "modifies"
  let onMain = MAIN_BRANCHES.has(context?.branch ?? "")
  let worst: PermissionRisk = "normal"
  for (const words of segments) {
    const { seg, writes } = segmentOf(words, onMain)
    let risk: PermissionRisk = "modifies"
    if (IRREVERSIBLE.some((r) => r.test(seg))) risk = "irreversible"
    else if (!writes && !tainted && NORMAL.some((r) => r.test(seg))) risk = "normal"
    if (RANK[risk] > RANK[worst]) worst = risk
    if (seg.cmd === "git" && (seg.sub === "checkout" || seg.sub === "switch") && positional(seg.rest).some((a) => MAIN_BRANCHES.has(a))) onMain = true
  }
  return worst
}

/** `refs/heads/<name>` from `<dir>/.git/HEAD` walking ancestors up from `cwd`, following a worktree's `gitdir:` file. */
export async function gitHeadBranch(cwd: string): Promise<string | null> {
  let current = resolve(cwd)
  for (;;) {
    try {
      const dotGit = join(current, ".git")
      const info = await stat(dotGit).catch(() => null)
      if (info) {
        let gitDir = dotGit
        if (info.isFile()) {
          const target = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, "utf8"))?.[1]?.trim()
          if (!target) return null
          gitDir = isAbsolute(target) ? target : resolve(dirname(dotGit), target)
        }
        const head = /^ref:\s*refs\/heads\/(.+)$/m.exec(await readFile(join(gitDir, "HEAD"), "utf8"))
        return head?.[1]?.trim() ?? null
      }
    } catch {
      return null
    }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}
