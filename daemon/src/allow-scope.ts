/**
 * How wide session-level "always allow" reaches, measured on Claude Code 2.1.332's own
 * "don't ask again" suggestions: a command of a tool with subcommands is kept by its first two words (`npm test` →
 * `npm test *`, `bun run test` → `bun run *`), any other command only as the exact command (`rm -f c.txt`,
 * `python3 -c …`, `FOO=1 npm test`); a file edit inside the session's working directory lets every later edit inside
 * it through, one outside still asks. Pure: no process, no socket; paths are resolved through symlinks on disk.
 */
import { lstat, readlink, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"

export type AllowScope = "prefix" | "directory"

// Tools whose second word names what runs (Claude Code suggested `npm test *` and `bun run *`).
const SUBCOMMAND_TOOLS = new Set(["npm", "pnpm", "yarn", "bun", "cargo", "go", "git", "uv", "deno", "swift"])
// Anything that chains, redirects, substitutes or escapes: such a command is never covered by a prefix.
const SHELL_SYNTAX = /[;&|<>`$()\\\n\r{}*?!'"]/
const SUBCOMMAND = /^[a-z][\w:.-]*$/i

function words(command: string): string[] {
  return command.trim().split(/[ \t]+/).filter(Boolean)
}

/** The prefix an allowed command is kept by, or undefined when only the exact command may be kept. */
export function commandPrefix(command: string): string | undefined {
  if (SHELL_SYNTAX.test(command)) return undefined
  const [tool, sub] = words(command)
  if (!tool || !sub || !SUBCOMMAND_TOOLS.has(tool) || !SUBCOMMAND.test(sub)) return undefined
  return `${tool} ${sub}`
}

/** Whether a prefix rule lets this command through: the same two words first, nothing the shell would chain. */
export function prefixCovers(prefix: string, command: string): boolean {
  if (SHELL_SYNTAX.test(command)) return false
  const [tool, sub] = words(command)
  return `${tool} ${sub}` === prefix
}

// The real path of `path`, or of its nearest existing parent with the rest appended (a file not written yet).
// Resolves dangling symlinks step by step and fails closed (null) on symlink loops (`depth > 40`).
async function onDisk(path: string, depth = 0): Promise<string | null> {
  if (depth > 40) return null
  try {
    return await realpath(path)
  } catch {
    let isLink = false
    try {
      isLink = (await lstat(path)).isSymbolicLink()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") return null
    }
    if (isLink) {
      try {
        return await onDisk(resolve(dirname(path), await readlink(path)), depth + 1)
      } catch {
        return null
      }
    }
    const parent = dirname(path)
    if (parent === path) return path
    const resolvedParent = await onDisk(parent, depth)
    return resolvedParent === null ? null : join(resolvedParent, basename(path))
  }
}

const MAX_SYMLINK_HOPS = 40
const SEGMENT_SPLIT = process.platform === "win32" ? /[\\/]+/ : /\/+/

// Resolves `rawPath` relative to already-resolved `baseDir` segment by segment, following POSIX symlink semantics:
// every symlink encountered is expanded before any following `..` is evaluated, preventing `<symlink>/..` escapes.
async function resolveTargetOnDisk(baseDir: string, rawPath: string): Promise<string | null> {
  let current = baseDir
  let rest = rawPath
  if (isAbsolute(rawPath)) {
    const rootPart = parse(rawPath).root
    current = rootPart
    rest = rawPath.slice(rootPart.length)
  }
  const queue = rest.split(SEGMENT_SPLIT).filter(Boolean)
  let hops = 0
  while (queue.length > 0) {
    const segment = queue.shift()!
    if (segment === ".") continue
    if (segment === "..") {
      current = dirname(current)
      continue
    }
    const next = join(current, segment)
    let isLink = false
    try {
      const info = await lstat(next)
      isLink = info.isSymbolicLink()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        current = next
        continue
      }
      return null
    }
    if (!isLink) {
      current = next
      continue
    }
    hops += 1
    if (hops > MAX_SYMLINK_HOPS) return null
    let linkTarget: string
    try {
      linkTarget = await readlink(next)
    } catch {
      return null
    }
    let expanded = linkTarget
    if (isAbsolute(linkTarget)) {
      const targetRoot = parse(linkTarget).root
      current = targetRoot
      expanded = linkTarget.slice(targetRoot.length)
    }
    const targetSegments = expanded.split(SEGMENT_SPLIT).filter(Boolean)
    queue.unshift(...targetSegments)
  }
  return current
}

/** Every path (relative ones from `cwd`) lies inside `directory`, symlinks resolved. An empty list is not inside. */
export async function insideDirectory(directory: string, paths: readonly string[], cwd: string): Promise<boolean> {
  if (!paths.length) return false
  const root = await onDisk(resolve(directory))
  if (!root) return false
  const resolvedCwd = await onDisk(resolve(cwd))
  for (const path of paths) {
    if (!isAbsolute(path) && !resolvedCwd) return false
    const target = await resolveTargetOnDisk(resolvedCwd ?? root, path)
    if (!target) return false
    const rel = relative(root, target)
    if (rel !== "" && (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))) return false
  }
  return true
}

export type ScopedRequest = { kind?: string; command?: string; paths?: readonly string[] }

/** The wider rule an allow-always on this request records, or undefined for the exact-call rule. */
export async function scopeFor(request: ScopedRequest, cwd: string): Promise<{ scope: AllowScope; command: string } | undefined> {
  if (request.kind === "edit" && request.paths && (await insideDirectory(cwd, request.paths, cwd))) {
    const root = await onDisk(resolve(cwd))
    if (root) return { scope: "directory", command: `${root}/**` }
  }
  if (request.kind === "execute" && request.command) {
    const prefix = commandPrefix(request.command)
    if (prefix) return { scope: "prefix", command: `${prefix} *` }
  }
  return undefined
}

/** Whether a scoped rule (its `command` as `scopeFor` wrote it) covers this request. */
export async function scopeCovers(rule: { scope: AllowScope; command: string }, request: ScopedRequest, cwd: string): Promise<boolean> {
  if (rule.scope === "directory") {
    return request.kind === "edit" && !!request.paths && insideDirectory(rule.command.slice(0, -"/**".length), request.paths, cwd)
  }
  return request.kind === "execute" && !!request.command && prefixCovers(rule.command.slice(0, -" *".length), request.command)
}
