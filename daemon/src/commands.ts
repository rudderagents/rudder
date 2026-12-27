// Native command eligibility and bounded legacy filesystem metadata for the composer.
// Field sources: the agent protocol notes (commands.list).
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { type FileHandle, lstat, open, readdir, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import type { AgentCommand } from "./adapter/types"

/**
 * A checked-out repo controls `.claude/commands` and `.claude/skills`, so a symlink to /dev/zero, a FIFO or a huge file
 * must not stall the daemon: only regular files are read (opened non-blocking, checked with fstat), each up to
 * `fileBytes` (frontmatter sits at the top); one listing reads at most `entries` files, walks at most `depth` folders
 * deep, and walks a folder reached twice through symlinks once. Symlinked skill folders still count — that is how most
 * are installed.
 */
export const COMMAND_LIMITS = { fileBytes: 16 * 1024, entries: 2000, depth: 8, settingsBytes: 8 * 1024 * 1024 }

type Frontmatter = { name?: string; description?: string }

/** `name` and `description` from YAML frontmatter: plain, quoted, or a `|` / `>` block folded into one line. */
export function frontmatter(text: string): Frontmatter {
  if (!text.startsWith("---")) return {}
  const end = text.indexOf("\n---", 3)
  if (end === -1) return {}
  const lines = text.slice(text.indexOf("\n") + 1, end).split("\n")
  const out: Frontmatter = {}
  for (let i = 0; i < lines.length; i++) {
    const match = /^(name|description):\s*(.*)$/.exec(lines[i])
    if (!match) continue
    const key = match[1] as keyof Frontmatter
    let value = match[2].trim()
    if (/^[|>][+-]?$/.test(value)) {
      const block: string[] = []
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || lines[i + 1] === "")) block.push(lines[++i].trim())
      value = block.filter(Boolean).join(" ")
    } else if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value[0] === '"' ? value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\") : value.slice(1, -1).replace(/''/g, "'")
    }
    if (value) out[key] = value
  }
  return out
}

/** Files read and entries visited so far in one listing, shared by every root it walks. */
type Budget = { entries: number; visited?: number }
const MAX_VISITED_MULTIPLIER = 4

function visitAllowed(budget: Budget): boolean {
  const next = (budget.visited ?? 0) + 1
  budget.visited = next
  return budget.entries < COMMAND_LIMITS.entries && next <= COMMAND_LIMITS.entries * MAX_VISITED_MULTIPLIER
}

async function entries(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort()
  } catch {
    return []
  }
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    return info.isDirectory()
  } catch {
    return false
  }
}

/** Up to `limit` bytes of a regular file (`whole` refuses one larger than `limit`); device, FIFO, socket or missing is undefined. */
async function readRegular(path: string, limit: number, whole = false): Promise<string | undefined> {
  let handle: FileHandle | undefined
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile() || (whole && info.size > limit)) return undefined
    const buffer = Buffer.alloc(Math.min(limit, info.size))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead).toString("utf8")
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** `<dir>/<skill>/SKILL.md`; symlinked skill folders count. */
export async function skillsIn(dir: string, source: string, prefix: string, sigil: string, budget: Budget = { entries: 0 }): Promise<AgentCommand[]> {
  const out: AgentCommand[] = []
  for (const entry of await entries(dir)) {
    if (!visitAllowed(budget)) break
    if (entry.startsWith(".")) continue
    const text = await readRegular(join(dir, entry, "SKILL.md"), COMMAND_LIMITS.fileBytes)
    if (text === undefined) continue
    budget.entries++
    const meta = frontmatter(text)
    const name = prefix + (meta.name ?? entry)
    out.push({ name, insert: sigil + name, kind: "skill", description: meta.description, source })
  }
  return out
}

/** Every `.md` file under `dir`; a non-symlink subfolder becomes a `folder:` namespace, as Claude Code names them. */
export async function commandsIn(dir: string, source: string, prefix: string, budget: Budget = { entries: 0 }): Promise<AgentCommand[]> {
  const out: AgentCommand[] = []
  const walked = new Set<string>()
  const walk = async (folder: string, depth: number) => {
    const real = await realpath(folder).catch(() => undefined)
    if (real === undefined || walked.has(real) || depth > COMMAND_LIMITS.depth) return
    walked.add(real)
    for (const entry of await entries(folder)) {
      if (!visitAllowed(budget)) return
      if (entry.startsWith(".")) continue
      const path = join(folder, entry)
      if (await isRealDirectory(path)) await walk(path, depth + 1)
      else if (entry.endsWith(".md")) {
        const text = await readRegular(path, COMMAND_LIMITS.fileBytes)
        if (text === undefined) continue
        budget.entries++
        const name = prefix + relative(dir, path).slice(0, -3).split(sep).join(":")
        out.push({ name, insert: `/${name}`, kind: "command", description: frontmatter(text).description, source })
      }
    }
  }
  await walk(dir, 0)
  return out
}

type InstallRecord = { installPath?: unknown; scope?: unknown; projectPath?: unknown }

const CASE_FOLD_PATHS = process.platform === "darwin" || process.platform === "win32"
const MAX_STAMP_ENTRIES_PER_DIR = 256
const MAX_STAMP_SUBDIR_ENTRIES = 64

function foldPath(path: string): string {
  return CASE_FOLD_PATHS ? path.toLowerCase() : path
}

function samePath(a: string, b: string): boolean {
  return foldPath(a) === foldPath(b)
}

function isFilesystemRoot(dir: string): boolean {
  return dirname(dir) === dir
}

function isInside(target: string, base: string): boolean {
  const foldedTarget = foldPath(target)
  const foldedBase = foldPath(base)
  if (foldedTarget === foldedBase) return true
  const prefix = foldedBase.endsWith(sep) ? foldedBase : `${foldedBase}${sep}`
  return foldedTarget.startsWith(prefix)
}

async function normalizePath(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path))
}

/** Walks `cwd` up parent directories, bounded by `maxDepth` (and optionally stopping after the enclosing `.git` root). */
export async function ancestorDirs(
  cwd: string,
  options: { maxDepth?: number; stopAtGitRoot?: boolean; stopAt?: string } = {},
): Promise<string[]> {
  const maxDepth = options.maxDepth ?? COMMAND_LIMITS.depth
  const stopAt = options.stopAt ? resolve(options.stopAt) : undefined
  const out: string[] = []
  let dir = resolve(cwd)
  for (let depth = 0; depth <= maxDepth; depth++) {
    out.push(dir)
    if (stopAt && samePath(dir, stopAt)) break
    if (options.stopAtGitRoot) {
      const hasGit = await stat(join(dir, ".git")).then(
        () => true,
        () => false,
      )
      if (hasGit) break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return out
}

/**
 * Project directories for `cwd`: `[cwd..gitRoot]` when an enclosing `.git` exists (excluding `home` and `/`),
 * or `[cwd]` alone when no `.git` root is found so non-git folders never treat the whole disk as a project.
 */
export async function projectDirs(
  cwd: string,
  options: { maxDepth?: number; home?: string } = {},
): Promise<string[]> {
  const maxDepth = options.maxDepth ?? COMMAND_LIMITS.depth
  const resolvedHome = options.home ?? homedir()
  const [realHome, start] = await Promise.all([normalizePath(resolvedHome), Promise.resolve(resolve(cwd))])
  const chain: string[] = []
  let foundGit = false
  let dir = start
  for (let depth = 0; depth <= maxDepth; depth++) {
    const realDir = await normalizePath(dir)
    if (samePath(realDir, realHome) || isFilesystemRoot(dir)) break
    chain.push(dir)
    const hasGit = await stat(join(dir, ".git")).then(
      () => true,
      () => false,
    )
    if (hasGit) {
      foundGit = true
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (foundGit) return chain
  return chain.length > 0 ? [chain[0]!] : []
}

/** User Claude config directory (`CLAUDE_CONFIG_DIR` when using default home, else `<home>/.claude`). */
export function claudeConfigDir(home?: string): string {
  if (home !== undefined) return join(home, ".claude")
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
}

/** Enabled plugins (`settings.json` enabledPlugins) from `<configDir>/plugins/installed_plugins.json`. */
async function pluginCommands(cwd: string, configDir: string, budget: Budget): Promise<AgentCommand[]> {
  const json = async (path: string) => (await readRegular(path, COMMAND_LIMITS.settingsBytes, true)) || "{}"
  let installed: Record<string, InstallRecord[]> = {}
  let enabled: Record<string, unknown> = {}
  try {
    installed = JSON.parse(await json(join(configDir, "plugins", "installed_plugins.json"))).plugins ?? {}
    enabled = JSON.parse(await json(join(configDir, "settings.json"))).enabledPlugins ?? {}
  } catch {
    return []
  }
  const realCwd = await normalizePath(cwd)
  const out: AgentCommand[] = []
  for (const [key, records] of Object.entries(installed)) {
    if (enabled[key] !== true || !Array.isArray(records)) continue
    let record: InstallRecord | undefined
    for (const candidate of records) {
      if (candidate.scope !== "project") {
        record = candidate
        break
      }
      if (typeof candidate.projectPath === "string") {
        const realProject = await normalizePath(candidate.projectPath)
        if (isInside(cwd, resolve(candidate.projectPath)) || isInside(realCwd, realProject)) {
          record = candidate
          break
        }
      }
    }
    if (typeof record?.installPath !== "string") continue
    const plugin = key.split("@")[0]
    if (!plugin) continue
    const source = `plugin:${plugin}`
    out.push(...(await skillsIn(join(record.installPath, "skills"), source, `${plugin}:`, "/", budget)))
    out.push(...(await commandsIn(join(record.installPath, "commands"), source, `${plugin}:`, budget)))
  }
  return out
}

/** First one wins (project over user over plugin), sorted by name. */
function unique(list: AgentCommand[]): AgentCommand[] {
  const seen = new Map<string, AgentCommand>()
  for (const command of list) if (!seen.has(command.name)) seen.set(command.name, command)
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Bounded async fingerprint of watched directories and files, hashed with SHA-256 to keep cache keys compact.
 * Inspects immediate child metadata (plus `SKILL.md` inside skill subfolders and immediate `.md` files inside
 * `commands` subfolders) so in-place edits and nested additions invalidate caches without deep recursion.
 */
export async function directoryStamp(
  dirs: readonly string[],
  files: readonly string[],
  maxEntriesPerDir = MAX_STAMP_ENTRIES_PER_DIR,
): Promise<string> {
  const uniqueDirs = [...new Set(dirs.map((dir) => resolve(dir)))].sort()
  const uniqueFiles = [...new Set(files.map((file) => resolve(file)))].sort()
  const [dirParts, fileParts] = await Promise.all([
    Promise.all(
      uniqueDirs.map(async (dir) => {
        try {
          const info = await stat(dir)
          if (!info.isDirectory()) return `d:${dir}:-`
          const names = (await readdir(dir)).sort().slice(0, maxEntriesPerDir)
          const base = basename(dir)
          const isCommandsDir = base === "commands" || base === "command"
          const children = await Promise.all(
            names.map(async (name) => {
              const childPath = join(dir, name)
              try {
                const child = await stat(childPath)
                let extra = ""
                if (child.isDirectory()) {
                  if (isCommandsDir) {
                    const subNames = (await readdir(childPath).catch(() => [] as string[]))
                      .filter((sub) => sub.endsWith(".md"))
                      .sort()
                      .slice(0, MAX_STAMP_SUBDIR_ENTRIES)
                    const subStats = await Promise.all(
                      subNames.map(async (sub) => {
                        const subInfo = await stat(join(childPath, sub)).catch(() => undefined)
                        return subInfo ? `${sub}:${subInfo.ino}:${subInfo.mtimeMs}:${subInfo.size}` : `${sub}:-`
                      }),
                    )
                    extra = subStats.length ? `[${subStats.join(";")}]` : ""
                  } else {
                    const skillFile = await stat(join(childPath, "SKILL.md")).catch(() => undefined)
                    extra = skillFile ? `{${skillFile.ino}:${skillFile.mtimeMs}:${skillFile.size}}` : ""
                  }
                }
                return `${name}:${child.ino}:${child.mtimeMs}:${child.size}${extra}`
              } catch {
                return `${name}:-`
              }
            }),
          )
          return `d:${dir}:${info.ino}:${info.mtimeMs}:${info.size}:${children.join(",")}`
        } catch {
          return `d:${dir}:-`
        }
      }),
    ),
    Promise.all(
      uniqueFiles.map(async (file) => {
        try {
          const info = await stat(file)
          return `f:${file}:${info.ino}:${info.mtimeMs}:${info.size}`
        } catch {
          return `f:${file}:-`
        }
      }),
    ),
  ])
  return createHash("sha256").update([...dirParts, ...fileParts].join("\n")).digest("hex")
}

/** Local skill/command metadata for `cwd` (closest project ancestor -> user -> enabled plugins). */
export async function claudeLocalMetadata(cwd: string, home?: string): Promise<AgentCommand[]> {
  const resolvedHome = home ?? homedir()
  const configDir = claudeConfigDir(home)
  const [realHome, ancestors] = await Promise.all([
    normalizePath(resolvedHome),
    ancestorDirs(cwd, { maxDepth: COMMAND_LIMITS.depth, stopAtGitRoot: false }),
  ])
  const projectAncestors: string[] = []
  for (const dir of ancestors) {
    if (isFilesystemRoot(dir)) continue
    const realDir = await normalizePath(dir)
    if (samePath(realDir, realHome)) continue
    projectAncestors.push(dir)
  }
  const budget: Budget = { entries: 0 }
  const found: AgentCommand[] = []
  for (const dir of projectAncestors) {
    found.push(...(await skillsIn(join(dir, ".claude", "skills"), "project", "", "/", budget)))
    found.push(...(await commandsIn(join(dir, ".claude", "commands"), "project", "", budget)))
  }
  found.push(...(await skillsIn(join(configDir, "skills"), "user", "", "/", budget)))
  found.push(...(await commandsIn(join(configDir, "commands"), "user", "", budget)))
  found.push(...(await pluginCommands(cwd, configDir, budget)))
  return unique(found)
}

/** Bounded async fingerprint covering Claude's project ancestor, user, and plugin catalogue sources for `cwd`. */
export async function claudeCatalogueStamp(cwd: string, home?: string): Promise<string> {
  const configDir = claudeConfigDir(home)
  const ancestors = (await ancestorDirs(cwd, { maxDepth: COMMAND_LIMITS.depth, stopAtGitRoot: false })).filter(
    (dir) => !isFilesystemRoot(dir),
  )
  const dirs = [
    ...ancestors.flatMap((dir) => [join(dir, ".claude", "skills"), join(dir, ".claude", "commands")]),
    join(configDir, "skills"),
    join(configDir, "commands"),
  ]
  const files = [
    ...ancestors.flatMap((dir) => [join(dir, ".claude", "settings.json"), join(dir, ".claude", "settings.local.json")]),
    join(configDir, "settings.json"),
    join(configDir, "plugins", "installed_plugins.json"),
  ]
  return directoryStamp(dirs, files)
}

/** Command names present under `dir` using metadata-only traversal (no file reads). */
export async function commandNamesIn(dir: string, budget: Budget = { entries: 0 }): Promise<Set<string>> {
  const names = new Set<string>()
  const walked = new Set<string>()
  const walk = async (folder: string, depth: number) => {
    const real = await realpath(folder).catch(() => undefined)
    if (real === undefined || walked.has(real) || depth > COMMAND_LIMITS.depth) return
    walked.add(real)
    for (const entry of await entries(folder)) {
      if (!visitAllowed(budget)) return
      if (entry.startsWith(".")) continue
      const path = join(folder, entry)
      if (await isRealDirectory(path)) await walk(path, depth + 1)
      else if (entry.endsWith(".md")) {
        budget.entries++
        names.add(relative(dir, path).slice(0, -3).split(sep).join(":"))
      }
    }
  }
  await walk(dir, 0)
  return names
}

/** Classifies a discovered skill/command file path as `project`, `user`, or `agent`. */
export async function classifyPathSource(
  filePath: string,
  cwd: string,
  userRoots: readonly string[],
  home = homedir(),
): Promise<"project" | "user" | "agent"> {
  const lexicalFile = resolve(filePath)
  const lexicalCwd = resolve(cwd)
  const lexicalUserRoots = userRoots.map((root) => resolve(root))
  const explicitUserDirs = lexicalUserRoots.flatMap((root) => [
    join(root, "skills"),
    join(root, "commands"),
    join(root, "command"),
  ])
  if (explicitUserDirs.some((dir) => isInside(lexicalFile, dir))) return "user"
  if (lexicalUserRoots.some((root) => isInside(lexicalFile, root) && !isInside(lexicalCwd, root))) return "user"

  const [lexicalProjectDirs, realFile, realCwd, realUserRoots] = await Promise.all([
    projectDirs(lexicalCwd, { maxDepth: COMMAND_LIMITS.depth, home }),
    normalizePath(lexicalFile),
    normalizePath(lexicalCwd),
    Promise.all(lexicalUserRoots.map((root) => normalizePath(root))),
  ])
  if (lexicalProjectDirs.some((dir) => isInside(lexicalFile, dir))) return "project"

  const realExplicitUserDirs = realUserRoots.flatMap((root) => [
    join(root, "skills"),
    join(root, "commands"),
    join(root, "command"),
  ])
  if (realExplicitUserDirs.some((dir) => isInside(realFile, dir))) return "user"
  if (realUserRoots.some((root) => isInside(realFile, root) && !isInside(realCwd, root))) return "user"

  const realProjectDirs = await projectDirs(realCwd, { maxDepth: COMMAND_LIMITS.depth, home })
  if (realProjectDirs.some((dir) => isInside(realFile, dir))) return "project"
  return "agent"
}

/**
 * Claude Code's skills and custom commands for a session in `cwd`. `reported` is the last `system/init` slash_commands:
 * names in it that no file describes (built-ins such as compact) are added without a description.
 */
export async function claudeCommands(cwd: string, reported: string[] = [], home?: string): Promise<AgentCommand[]> {
  const found = await claudeLocalMetadata(cwd, home)
  const known = new Set(found.map((command) => command.name))
  const builtIn = reported
    .filter((name) => !known.has(name))
    .map((name) => ({ name, insert: `/${name}`, kind: "command" as const, source: "agent" }))
  return unique([...found, ...builtIn])
}

/** Codex invokes a skill as `$name`. Keeps `home` first for caller compatibility; `cwd` adds project ancestors. */
export async function codexCommands(home?: string, cwd?: string, codexHomeOverride?: string): Promise<AgentCommand[]> {
  const resolvedHome = home ?? homedir()
  const codexHome = codexHomeOverride ?? (home !== undefined ? join(home, ".codex") : process.env.CODEX_HOME || join(resolvedHome, ".codex"))
  const budget: Budget = { entries: 0 }
  const found: AgentCommand[] = []
  if (cwd) {
    const dirs = await projectDirs(cwd, { maxDepth: COMMAND_LIMITS.depth, home: resolvedHome })
    for (const dir of dirs) {
      found.push(...(await skillsIn(join(dir, ".agents", "skills"), "project", "", "$", budget)))
      found.push(...(await skillsIn(join(dir, ".codex", "skills"), "project", "", "$", budget)))
    }
  }
  found.push(...(await skillsIn(join(codexHome, "skills"), "user", "", "$", budget)))
  found.push(...(await skillsIn(join(resolvedHome, ".agents", "skills"), "user", "", "$", budget)))
  return unique(found)
}

export type ClaudeNativeCommand = {
  name: string
  description?: string
  source?: string
  builtin?: boolean
  descriptionEnding?: string
}

/** Native eligibility is authoritative; filesystem metadata never adds commands. */
export function nativeClaudeCommands(commands: readonly ClaudeNativeCommand[], metadata: readonly AgentCommand[] = []): AgentCommand[] {
  const local = new Map(metadata.map((command) => [command.name, command]))
  const result = new Map<string, AgentCommand>()
  for (const command of commands) {
    if (result.has(command.name)) continue
    const rawMeta = local.get(command.name)
    const meta =
      command.builtin !== true && (command.source === undefined || command.source === rawMeta?.source) ? rawMeta : undefined
    const colon = command.name.indexOf(":")
    const pluginPrefix = colon > 0 ? command.name.slice(0, colon) : undefined
    let source: string
    if (command.source === "project") source = "project"
    else if (command.source === "user") source = "user"
    else if (command.source === undefined && command.builtin !== true && meta?.source) source = meta.source
    else if (command.builtin !== true && pluginPrefix) source = `plugin:${pluginPrefix}`
    else source = "agent"

    let description = command.description || meta?.description
    if ((source === "project" || source === "user") && description && command.descriptionEnding && description.endsWith(command.descriptionEnding)) {
      description = description.slice(0, -command.descriptionEnding.length).trimEnd()
    }
    result.set(command.name, {
      name: command.name,
      insert: `/${command.name}`,
      kind: meta?.kind ?? "command",
      source,
      ...(description ? { description } : {}),
    })
  }
  return [...result.values()]
}

export type AntigravityPaths = { agyHome?: string; configDir?: string; home?: string }

const MAX_ANTIGRAVITY_PLUGINS = 64
const ANTIGRAVITY_PLUGIN_MANIFESTS = [
  ["plugin.json"],
  [".antigravity-plugin", "plugin.json"],
  [".gemini-plugin", "plugin.json"],
] as const

function resolveAntigravityPaths(paths: AntigravityPaths = {}) {
  const resolvedHome = paths.home ?? homedir()
  return {
    resolvedHome,
    agyHome: paths.agyHome ?? join(resolvedHome, ".gemini", "antigravity-cli"),
    configDir: paths.configDir ?? join(resolvedHome, ".gemini", "config"),
  }
}

async function antigravityPluginConfigOverrides(configDir: string): Promise<Record<string, { enabled?: boolean }>> {
  try {
    const raw = await readRegular(join(configDir, "config.json"), COMMAND_LIMITS.settingsBytes, true)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as { plugins?: unknown }
    if (!parsed?.plugins || typeof parsed.plugins !== "object" || Array.isArray(parsed.plugins)) return {}
    return parsed.plugins as Record<string, { enabled?: boolean }>
  } catch {
    return {}
  }
}

async function readAntigravityPluginManifest(pluginDir: string): Promise<{ name?: string; disabled?: boolean } | undefined> {
  for (const parts of ANTIGRAVITY_PLUGIN_MANIFESTS) {
    const raw = await readRegular(join(pluginDir, ...parts), COMMAND_LIMITS.fileBytes, true)
    if (raw === undefined) continue
    try {
      const parsed = JSON.parse(raw) as { name?: unknown; disabled?: unknown }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
      return {
        name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : undefined,
        disabled: parsed.disabled === true,
      }
    } catch {
      return {}
    }
  }
  return undefined
}

async function antigravityPluginsIn(
  pluginsDir: string,
  sourcePrefix: boolean,
  configOverrides: Record<string, { enabled?: boolean }>,
  budget: Budget,
): Promise<AgentCommand[]> {
  const out: AgentCommand[] = []
  const names = (await entries(pluginsDir)).slice(0, MAX_ANTIGRAVITY_PLUGINS)
  for (const entry of names) {
    if (!visitAllowed(budget)) break
    if (entry.startsWith(".")) continue
    const pluginDir = join(pluginsDir, entry)
    const manifest = await readAntigravityPluginManifest(pluginDir)
    if (!manifest) continue
    const override = configOverrides[entry]?.enabled
    if (override === false || (override === undefined && manifest.disabled)) continue
    const pluginLabel = manifest.name || entry
    const source = sourcePrefix ? `plugin:${pluginLabel}` : "project"
    out.push(...(await skillsIn(join(pluginDir, "skills"), source, "", "/", budget)))
  }
  return out
}

/** Local skill metadata for Antigravity (`agy-customizations` precedence: project -> user -> global plugins -> built-in). */
export async function antigravityLocalCommands(cwd: string, paths: AntigravityPaths = {}): Promise<AgentCommand[]> {
  const { resolvedHome, agyHome, configDir } = resolveAntigravityPaths(paths)
  const [configOverrides, projDirs] = await Promise.all([
    antigravityPluginConfigOverrides(configDir),
    projectDirs(cwd, { maxDepth: COMMAND_LIMITS.depth, home: resolvedHome }),
  ])
  const budget: Budget = { entries: 0 }
  const found: AgentCommand[] = []
  for (const dir of projDirs) {
    found.push(...(await skillsIn(join(dir, ".agents", "skills"), "project", "", "/", budget)))
    found.push(...(await skillsIn(join(dir, ".agent", "skills"), "project", "", "/", budget)))
    found.push(...(await skillsIn(join(dir, "_agents", "skills"), "project", "", "/", budget)))
    found.push(...(await skillsIn(join(dir, "_agent", "skills"), "project", "", "/", budget)))
    found.push(...(await antigravityPluginsIn(join(dir, ".agents", "plugins"), false, configOverrides, budget)))
    found.push(...(await antigravityPluginsIn(join(dir, ".agent", "plugins"), false, configOverrides, budget)))
  }
  found.push(...(await skillsIn(join(agyHome, "skills"), "user", "", "/", budget)))
  found.push(...(await skillsIn(join(configDir, "skills"), "user", "", "/", budget)))
  found.push(...(await antigravityPluginsIn(join(configDir, "plugins"), true, configOverrides, budget)))
  found.push(...(await skillsIn(join(agyHome, "builtin", "skills"), "agent", "", "/", budget)))
  return unique(found)
}

/** Bounded async fingerprint covering Antigravity project, user, global plugin, and built-in skill directories. */
export async function antigravityCatalogueStamp(cwd: string, paths: AntigravityPaths = {}): Promise<string> {
  const { resolvedHome, agyHome, configDir } = resolveAntigravityPaths(paths)
  const [projDirs, globalPlugins] = await Promise.all([
    projectDirs(cwd, { maxDepth: COMMAND_LIMITS.depth, home: resolvedHome }),
    entries(join(configDir, "plugins")),
  ])
  const pluginSkillDirs = globalPlugins
    .filter((entry) => !entry.startsWith("."))
    .slice(0, MAX_ANTIGRAVITY_PLUGINS)
    .map((entry) => join(configDir, "plugins", entry, "skills"))
  const dirs = [
    ...projDirs.flatMap((dir) => [
      join(dir, ".agents", "skills"),
      join(dir, ".agent", "skills"),
      join(dir, "_agents", "skills"),
      join(dir, "_agent", "skills"),
      join(dir, ".agents", "plugins"),
      join(dir, ".agent", "plugins"),
    ]),
    join(agyHome, "skills"),
    join(configDir, "skills"),
    join(configDir, "plugins"),
    join(agyHome, "builtin", "skills"),
    ...pluginSkillDirs,
  ]
  const files = [join(configDir, "config.json")]
  return directoryStamp(dirs, files)
}

/** Merges `primary` with `secondary`: `primary` wins per command name while filling missing descriptions from `secondary`. */
export function mergeAgentCommands(
  primary: readonly AgentCommand[],
  secondary: readonly AgentCommand[],
  options?: { dropSecondaryProject?: boolean },
): AgentCommand[] {
  const dropProject = options?.dropSecondaryProject === true
  const secondaryByName = new Map<string, AgentCommand>()
  for (const command of secondary) {
    if (dropProject && command.source === "project") continue
    if (!secondaryByName.has(command.name)) secondaryByName.set(command.name, command)
  }
  const merged = new Map<string, AgentCommand>()
  for (const command of primary) {
    if (merged.has(command.name)) continue
    const fallback = secondaryByName.get(command.name)
    merged.set(
      command.name,
      command.description || !fallback?.description ? command : { ...command, description: fallback.description },
    )
  }
  for (const [name, command] of secondaryByName) {
    if (!merged.has(name)) merged.set(name, command)
  }
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name))
}
