import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  ancestorDirs,
  antigravityCatalogueStamp,
  antigravityLocalCommands,
  classifyPathSource,
  claudeCatalogueStamp,
  claudeCommands,
  claudeLocalMetadata,
  codexCommands,
  COMMAND_LIMITS,
  commandNamesIn,
  directoryStamp,
  frontmatter,
  mergeAgentCommands,
  nativeClaudeCommands,
  projectDirs,
} from "./commands"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rudder-commands-"))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const skill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`

describe("frontmatter", () => {
  test("plain, quoted and block values", () => {
    expect(frontmatter(skill("graphify", "Turns input into a graph"))).toEqual({ name: "graphify", description: "Turns input into a graph" })
    expect(frontmatter('---\nname: x\ndescription: "Use for \\"any\\" question: really"\n---\n')).toEqual({
      name: "x",
      description: 'Use for "any" question: really',
    })
    expect(frontmatter("---\ndescription: 'it''s fine'\n---\n").description).toBe("it's fine")
    expect(frontmatter("---\ndescription: >\n  Two folded\n  lines\nother: 1\n---\n").description).toBe("Two folded lines")
    expect(frontmatter("# no frontmatter\n")).toEqual({})
  })
})

describe("claudeCommands", () => {
  test("project, user and enabled plugin skills and commands, with descriptions", async () => {
    const on = tree({ "skills/review/SKILL.md": skill("caveman-review", "Terse review"), "commands/stats.md": "no frontmatter" })
    const off = tree({ "skills/hidden/SKILL.md": skill("hidden", "never listed") })
    const home = tree({
      ".claude/skills/graphify/SKILL.md": skill("graphify", "Knowledge graph"),
      ".claude/skills/shared/SKILL.md": skill("shared", "user copy"),
      ".claude/commands/git/commit.md": "---\ndescription: Commit staged changes\n---\nbody",
      ".claude/plugins/installed_plugins.json": JSON.stringify({
        plugins: {
          "caveman@caveman": [{ scope: "user", installPath: on }],
          "off@market": [{ scope: "user", installPath: off }],
        },
      }),
      ".claude/settings.json": JSON.stringify({ enabledPlugins: { "caveman@caveman": true, "off@market": false } }),
    })
    const cwd = tree({ ".claude/skills/shared/SKILL.md": skill("shared", "project copy") })

    const list = await claudeCommands(cwd, [], home)
    expect(list.map((c) => c.name)).toEqual(["caveman:caveman-review", "caveman:stats", "git:commit", "graphify", "shared"])
    expect(list.find((c) => c.name === "graphify")).toEqual({
      name: "graphify",
      insert: "/graphify",
      kind: "skill",
      description: "Knowledge graph",
      source: "user",
    })
    expect(list.find((c) => c.name === "shared")?.description).toBe("project copy")
    expect(list.find((c) => c.name === "git:commit")).toMatchObject({ kind: "command", insert: "/git:commit", description: "Commit staged changes" })
    expect(list.find((c) => c.name === "caveman:caveman-review")?.source).toBe("plugin:caveman")
    expect(list.find((c) => c.name === "caveman:stats")?.description).toBeUndefined()
  })

  test("a symlinked skill folder counts; names only init reported are added without a description", async () => {
    const real = tree({ "SKILL.md": skill("linked", "Lives elsewhere") })
    const home = tree({})
    mkdirSync(join(home, ".claude/skills"), { recursive: true })
    symlinkSync(real, join(home, ".claude/skills/linked"))
    const list = await claudeCommands(tree({}), ["linked", "compact"], home)
    expect(list).toEqual([
      { name: "compact", insert: "/compact", kind: "command", source: "agent" },
      { name: "linked", insert: "/linked", kind: "skill", description: "Lives elsewhere", source: "user" },
    ])
  })

  test("nothing installed is an empty list, not an error", async () => {
    expect(await claudeCommands(tree({}), [], tree({}))).toEqual([])
  })

  test("device files, FIFOs and directory loops are skipped instead of blocking the daemon", async () => {
    const cwd = tree({ ".claude/commands/ok.md": "---\ndescription: fine\n---\n" })
    symlinkSync("/dev/zero", join(cwd, ".claude/commands/zero.md"))
    execFileSync("mkfifo", [join(cwd, ".claude/commands/pipe.md")])
    symlinkSync(join(cwd, ".claude/commands"), join(cwd, ".claude/commands/loop"))
    mkdirSync(join(cwd, ".claude/skills/dev"), { recursive: true })
    symlinkSync("/dev/zero", join(cwd, ".claude/skills/dev/SKILL.md"))
    const list = await claudeCommands(cwd, [], tree({}))
    expect(list.map((c) => c.name)).toEqual(["ok"])
  })

  test("a huge file is read only up to the per-file cap; the walk stops at the entry cap", async () => {
    const big = `---\ndescription: big one\n---\n${"x".repeat(COMMAND_LIMITS.fileBytes * 4)}`
    const files: Record<string, string> = { ".claude/commands/big.md": big }
    for (let i = 0; i < COMMAND_LIMITS.entries + 50; i++) files[`.claude/commands/many/c${i}.md`] = "body"
    const list = await claudeCommands(tree(files), [], tree({}))
    expect(list.length).toBeLessThanOrEqual(COMMAND_LIMITS.entries)
    const cwd = tree({ ".claude/commands/big.md": big })
    expect((await claudeCommands(cwd, [], tree({}))).find((c) => c.name === "big")?.description).toBe("big one")
  })
})

describe("codexCommands", () => {
  test("Codex skills are inserted as $name", async () => {
    const home = tree({ ".codex/skills/graphify/SKILL.md": skill("graphify", "Knowledge graph") })
    expect(await codexCommands(home)).toEqual([{ name: "graphify", insert: "$graphify", kind: "skill", description: "Knowledge graph", source: "user" }])
  })

  test("with cwd, discovers project ancestors (.agents/skills and .codex/skills) ahead of user skills", async () => {
    const home = tree({
      ".codex/skills/shared/SKILL.md": skill("shared", "User copy"),
      ".agents/skills/user-agents/SKILL.md": skill("user-agents", "User agents skill"),
    })
    const repo = tree({
      ".git/HEAD": "ref: refs/heads/main\n",
      ".agents/skills/shared/SKILL.md": skill("shared", "Project copy"),
      "sub/.codex/skills/local/SKILL.md": skill("local", "Subdir skill"),
    })
    const list = await codexCommands(home, join(repo, "sub"))
    expect(list).toEqual([
      { name: "local", insert: "$local", kind: "skill", description: "Subdir skill", source: "project" },
      { name: "shared", insert: "$shared", kind: "skill", description: "Project copy", source: "project" },
      { name: "user-agents", insert: "$user-agents", kind: "skill", description: "User agents skill", source: "user" },
    ])
  })
})

describe("async catalogue helpers", () => {
  test("ancestorDirs stops at git root and respects maxDepth", async () => {
    const repo = tree({ ".git/HEAD": "ref: refs/heads/main\n", "a/b/c/file.txt": "ok" })
    const dirs = await ancestorDirs(join(repo, "a/b/c"), { stopAtGitRoot: true, maxDepth: 8 })
    expect(dirs).toEqual([join(repo, "a/b/c"), join(repo, "a/b"), join(repo, "a"), repo])
    const capped = await ancestorDirs(join(repo, "a/b/c"), { stopAtGitRoot: false, maxDepth: 1 })
    expect(capped).toEqual([join(repo, "a/b/c"), join(repo, "a/b")])
  })

  test("directoryStamp and claudeCatalogueStamp detect project skill additions immediately and cap entries", async () => {
    const home = tree({})
    const cwd = tree({})
    const before = await claudeCatalogueStamp(cwd, home)
    mkdirSync(join(cwd, ".claude/skills/new-skill"), { recursive: true })
    writeFileSync(join(cwd, ".claude/skills/new-skill/SKILL.md"), skill("new-skill", "Fresh"))
    const after = await claudeCatalogueStamp(cwd, home)
    expect(after).not.toBe(before)

    const crowded = tree({})
    for (let i = 0; i < 270; i++) writeFileSync(join(crowded, `f-${String(i).padStart(3, "0")}`), "")
    const stamp1 = await directoryStamp([crowded], [], 256)
    const dirWithCap = tree({ "a.md": "1", "zzz-beyond-cap": "v1" })
    const b = join(dirWithCap, "zzz-beyond-cap")
    const beforeCap = await directoryStamp([dirWithCap], [], 1)
    writeFileSync(b, "v2-much-longer-content")
    const afterCap = await directoryStamp([dirWithCap], [], 1)
    expect(stamp1).toMatch(/^[0-9a-f]{64}$/)
    expect(afterCap).toBe(beforeCap)

    // Nested SKILL.md edit and nested command creation inside pre-existing dirs invalidate immediately.
    const skillDir = tree({ ".claude/skills/existing/SKILL.md": skill("existing", "v1") })
    const s1 = await claudeCatalogueStamp(skillDir, home)
    writeFileSync(join(skillDir, ".claude/skills/existing/SKILL.md"), skill("existing", "v2 longer desc"))
    const s2 = await claudeCatalogueStamp(skillDir, home)
    expect(s2).not.toBe(s1)

    const cmdDir = tree({ ".claude/commands/git/a.md": "a" })
    const c1 = await claudeCatalogueStamp(cmdDir, home)
    writeFileSync(join(cmdDir, ".claude/commands/git/b.md"), "b")
    const c2 = await claudeCatalogueStamp(cmdDir, home)
    expect(c2).not.toBe(c1)

    // Non-git cwd returns only [cwd]; classifyPathSource never labels external paths "project".
    const nonGit = tree({ "file.txt": "x" })
    const external = tree({ "SKILL.md": skill("ext", "External") })
    expect(await projectDirs(nonGit, { maxDepth: 8, home })).toEqual([nonGit])
    expect(await classifyPathSource(join(external, "SKILL.md"), nonGit, [], home)).toBe("agent")

    // commandNamesIn ignores symlinked subdirectories.
    const outside = tree({ "escape.md": "nope" })
    symlinkSync(outside, join(cmdDir, ".claude/commands/ext"))
    expect([...(await commandNamesIn(join(cmdDir, ".claude/commands")))].sort()).toEqual(["git:a", "git:b"])
  })

  test("claudeLocalMetadata excludes home directory from project ancestors", async () => {
    const home = tree({ ".claude/skills/home-skill/SKILL.md": skill("home-skill", "Home copy") })
    const list = await claudeLocalMetadata(home, home)
    expect(list).toEqual([{ name: "home-skill", insert: "/home-skill", kind: "skill", description: "Home copy", source: "user" }])
  })

  test("classifyPathSource handles project, ancestors, symlinks, user roots, home cwd, cwd inside userRoot, and macOS realpath", async () => {
    const home = tree({})
    const userConfig = join(home, ".config/opencode")
    const repo = tree({ ".git/HEAD": "ref: refs/heads/main\n", "sub/file.txt": "" })
    const externalSkill = tree({ "SKILL.md": skill("ext", "External") })
    mkdirSync(join(repo, ".opencode/skills/linked"), { recursive: true })
    symlinkSync(join(externalSkill, "SKILL.md"), join(repo, ".opencode/skills/linked/SKILL.md"))
    mkdirSync(join(userConfig, "skills/u"), { recursive: true })
    writeFileSync(join(userConfig, "skills/u/SKILL.md"), skill("u", "User"))
    mkdirSync(join(userConfig, "my-plugin"), { recursive: true })

    const userRoots = [userConfig, join(home, ".claude"), join(home, ".agents")]
    expect(await classifyPathSource(join(repo, ".opencode/skills/a/SKILL.md"), join(repo, "sub"), userRoots, home)).toBe("project")
    expect(await classifyPathSource(join(repo, ".opencode/skills/linked/SKILL.md"), join(repo, "sub"), userRoots, home)).toBe("project")
    expect(await classifyPathSource(join(userConfig, "skills/u/SKILL.md"), join(repo, "sub"), userRoots, home)).toBe("user")
    expect(await classifyPathSource(join(userConfig, "skills/u/SKILL.md"), home, userRoots, home)).toBe("user")
    expect(await classifyPathSource(join(userConfig, "skills/u/SKILL.md"), join(userConfig, "my-plugin"), userRoots, home)).toBe("user")
    expect(await classifyPathSource(join(externalSkill, "SKILL.md"), join(repo, "sub"), userRoots, home)).toBe("agent")

    const realRepo = realpathSync(repo)
    expect(await classifyPathSource(join(realRepo, ".opencode/skills/a/SKILL.md"), repo, userRoots, home)).toBe("project")
  })
})

describe("native Claude catalogue", () => {
  test("native names control eligibility; local metadata cannot add hidden skills", () => {
    const result = nativeClaudeCommands([{ name: "parent-skill", description: "Native description" }], [
      { name: "hidden-skill", insert: "/hidden-skill", kind: "skill", source: "project" },
      { name: "parent-skill", insert: "/parent-skill", kind: "skill", source: "project" },
    ])
    expect(result).toEqual([{ name: "parent-skill", insert: "/parent-skill", kind: "skill", source: "project", description: "Native description" }])
  })
  test("native source wins over metadata and strips descriptionEnding only for project/user", () => {
    const result = nativeClaudeCommands(
      [
        { name: "proj-sk", description: "Run checks (project)", source: "project", descriptionEnding: " (project)" },
        { name: "user-sk", description: "Personal helper (user)", source: "user", descriptionEnding: " (user)" },
        { name: "deep-research", description: "Research flow (dynamic workflow)", source: "workflow", builtin: true, descriptionEnding: " (dynamic workflow)" },
        { name: "synced-sk", description: "Synced skill (claude.ai sync)", source: "synced", descriptionEnding: " (claude.ai sync)" },
        { name: "ns:builtin", description: "Built-in with colon", builtin: true },
        { name: ":leading", description: "Leading colon" },
      ],
      [
        { name: "proj-sk", insert: "/proj-sk", kind: "skill", source: "user" },
        { name: "ns:builtin", insert: "/ns:builtin", kind: "skill", source: "project" },
      ],
    )
    expect(result).toEqual([
      { name: "proj-sk", insert: "/proj-sk", kind: "command", source: "project", description: "Run checks" },
      { name: "user-sk", insert: "/user-sk", kind: "command", source: "user", description: "Personal helper" },
      { name: "deep-research", insert: "/deep-research", kind: "command", source: "agent", description: "Research flow (dynamic workflow)" },
      { name: "synced-sk", insert: "/synced-sk", kind: "command", source: "agent", description: "Synced skill (claude.ai sync)" },
      { name: "ns:builtin", insert: "/ns:builtin", kind: "command", source: "agent", description: "Built-in with colon" },
      { name: ":leading", insert: "/:leading", kind: "command", source: "agent", description: "Leading colon" },
    ])
  })
  test("preserves plugin namespaces, nested project command metadata, and unique native aliases", () => {
    expect(
      nativeClaudeCommands(
        [
          { name: "plugin:skill", description: "x" },
          { name: "plugin:skill", description: "x" },
          { name: "git:commit", description: "Commit staged changes" },
        ],
        [{ name: "git:commit", insert: "/git:commit", kind: "command", source: "project" }],
      ),
    ).toEqual([
      { name: "plugin:skill", insert: "/plugin:skill", kind: "command", source: "plugin:plugin", description: "x" },
      { name: "git:commit", insert: "/git:commit", kind: "command", source: "project", description: "Commit staged changes" },
    ])
  })
})

describe("Antigravity local skill discovery", () => {
  test("discovers project, user, plugin, and built-in skills with precedence and config overrides", async () => {
    const home = tree({})
    const agyHome = join(home, ".gemini", "antigravity-cli")
    const configDir = join(home, ".gemini", "config")
    const repo = tree({
      ".git/HEAD": "ref: refs/heads/main\n",
      ".agents/skills/shared/SKILL.md": skill("shared", "Project agents"),
      ".agent/skills/dot-agent/SKILL.md": skill("dot-agent", "Dot agent"),
      "_agents/skills/under-agents/SKILL.md": skill("under-agents", "Under agents"),
      "_agent/skills/under-agent/SKILL.md": skill("under-agent", "Under agent"),
      ".agents/plugins/local-pack/plugin.json": JSON.stringify({ name: "local-pack" }),
      ".agents/plugins/local-pack/skills/local-plug/SKILL.md": skill("local-plug", "Local plugin"),
      "sub/file.txt": "",
    })
    mkdirSync(join(agyHome, "skills", "shared"), { recursive: true })
    writeFileSync(join(agyHome, "skills", "shared", "SKILL.md"), skill("shared", "User shadow"))
    mkdirSync(join(agyHome, "skills", "user-agy"), { recursive: true })
    writeFileSync(join(agyHome, "skills", "user-agy", "SKILL.md"), skill("user-agy", "User agy"))
    mkdirSync(join(configDir, "skills", "user-cfg"), { recursive: true })
    writeFileSync(join(configDir, "skills", "user-cfg", "SKILL.md"), skill("user-cfg", "User cfg"))
    mkdirSync(join(agyHome, "builtin", "skills", "built"), { recursive: true })
    writeFileSync(join(agyHome, "builtin", "skills", "built", "SKILL.md"), skill("built", "Built-in"))

    // Enabled plugin with display name override.
    mkdirSync(join(configDir, "plugins", "kit-dir", "skills", "kit-skill"), { recursive: true })
    writeFileSync(join(configDir, "plugins", "kit-dir", "plugin.json"), JSON.stringify({ name: "kit" }))
    writeFileSync(join(configDir, "plugins", "kit-dir", "skills", "kit-skill", "SKILL.md"), skill("kit-skill", "Kit"))
    // Disabled by manifest.
    mkdirSync(join(configDir, "plugins", "off-default", "skills", "hidden"), { recursive: true })
    writeFileSync(join(configDir, "plugins", "off-default", "plugin.json"), JSON.stringify({ disabled: true }))
    writeFileSync(join(configDir, "plugins", "off-default", "skills", "hidden", "SKILL.md"), skill("hidden", "Hidden"))
    // Disabled by manifest, re-enabled by config.json override.
    mkdirSync(join(configDir, "plugins", "re-enabled", ".antigravity-plugin"), { recursive: true })
    mkdirSync(join(configDir, "plugins", "re-enabled", "skills", "on-again"), { recursive: true })
    writeFileSync(join(configDir, "plugins", "re-enabled", ".antigravity-plugin", "plugin.json"), JSON.stringify({ disabled: true }))
    writeFileSync(join(configDir, "plugins", "re-enabled", "skills", "on-again", "SKILL.md"), skill("on-again", "On"))
    // Enabled by default, disabled by config.json override.
    mkdirSync(join(configDir, "plugins", "turned-off", ".gemini-plugin"), { recursive: true })
    mkdirSync(join(configDir, "plugins", "turned-off", "skills", "nope"), { recursive: true })
    writeFileSync(join(configDir, "plugins", "turned-off", ".gemini-plugin", "plugin.json"), JSON.stringify({}))
    writeFileSync(join(configDir, "plugins", "turned-off", "skills", "nope", "SKILL.md"), skill("nope", "Nope"))
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({ plugins: { "re-enabled": { enabled: true }, "turned-off": { enabled: false } } }),
    )

    const list = await antigravityLocalCommands(join(repo, "sub"), { home, agyHome, configDir })
    expect(list).toEqual([
      { name: "built", insert: "/built", kind: "skill", description: "Built-in", source: "agent" },
      { name: "dot-agent", insert: "/dot-agent", kind: "skill", description: "Dot agent", source: "project" },
      { name: "kit-skill", insert: "/kit-skill", kind: "skill", description: "Kit", source: "plugin:kit" },
      { name: "local-plug", insert: "/local-plug", kind: "skill", description: "Local plugin", source: "project" },
      { name: "on-again", insert: "/on-again", kind: "skill", description: "On", source: "plugin:re-enabled" },
      { name: "shared", insert: "/shared", kind: "skill", description: "Project agents", source: "project" },
      { name: "under-agent", insert: "/under-agent", kind: "skill", description: "Under agent", source: "project" },
      { name: "under-agents", insert: "/under-agents", kind: "skill", description: "Under agents", source: "project" },
      { name: "user-agy", insert: "/user-agy", kind: "skill", description: "User agy", source: "user" },
      { name: "user-cfg", insert: "/user-cfg", kind: "skill", description: "User cfg", source: "user" },
    ])

    // Stamp invalidates when a project skill is added or removed, or a global plugin skill changes.
    const s1 = await antigravityCatalogueStamp(join(repo, "sub"), { home, agyHome, configDir })
    mkdirSync(join(repo, ".agents", "skills", "added"), { recursive: true })
    writeFileSync(join(repo, ".agents", "skills", "added", "SKILL.md"), skill("added", "Added"))
    const s2 = await antigravityCatalogueStamp(join(repo, "sub"), { home, agyHome, configDir })
    expect(s2).not.toBe(s1)
    mkdirSync(join(configDir, "plugins", "kit-dir", "skills", "kit-two"), { recursive: true })
    writeFileSync(join(configDir, "plugins", "kit-dir", "skills", "kit-two", "SKILL.md"), skill("kit-two", "Two"))
    const s3 = await antigravityCatalogueStamp(join(repo, "sub"), { home, agyHome, configDir })
    expect(s3).not.toBe(s2)

    // Symlink loop inside project skills terminates without stalling.
    symlinkSync(join(repo, ".agents", "skills"), join(repo, ".agents", "skills", "loop"))
    const withLoop = await antigravityLocalCommands(join(repo, "sub"), { home, agyHome, configDir })
    expect(withLoop.some((c) => c.name === "added")).toBe(true)
  })

  test("mergeAgentCommands prefers primary, fills missing descriptions, and optionally drops secondary project items", () => {
    const merged = mergeAgentCommands(
      [
        { name: "alpha", insert: "/alpha", kind: "skill", source: "project" },
        { name: "beta", insert: "/beta", kind: "skill", source: "user", description: "Mine" },
      ],
      [
        { name: "alpha", insert: "/alpha", kind: "command", source: "agent", description: "From saved" },
        { name: "beta", insert: "/beta", kind: "command", source: "agent", description: "Old" },
        { name: "other-proj", insert: "/other-proj", kind: "skill", source: "project", description: "Drop" },
        { name: "goal", insert: "/goal", kind: "command", source: "agent", description: "Built-in" },
      ],
      { dropSecondaryProject: true },
    )
    expect(merged).toEqual([
      { name: "alpha", insert: "/alpha", kind: "skill", source: "project", description: "From saved" },
      { name: "beta", insert: "/beta", kind: "skill", source: "user", description: "Mine" },
      { name: "goal", insert: "/goal", kind: "command", source: "agent", description: "Built-in" },
    ])
  })
})
