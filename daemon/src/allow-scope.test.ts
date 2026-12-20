import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commandPrefix, insideDirectory, prefixCovers, scopeCovers, scopeFor } from "./allow-scope"

const root = realpathSync(mkdtempSync(join(tmpdir(), "rudder-allow-scope-")))
const work = join(root, "work")
mkdirSync(join(work, "src"), { recursive: true })
mkdirSync(join(root, "elsewhere"))
symlinkSync(join(root, "elsewhere"), join(work, "escape"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("commands (Claude Code 2.1.332 suggestions)", () => {
  test("a tool with subcommands is kept by its first two words", () => {
    expect(commandPrefix("npm test")).toBe("npm test")
    expect(commandPrefix("npm test -- --watch=false")).toBe("npm test")
    expect(commandPrefix("bun run test")).toBe("bun run")
  })

  test("any other command is kept only as itself", () => {
    for (const command of ["touch c.txt", "rm -f c.txt", "mkdir -p d/e", 'python3 -c "print(1)"', "FOO=1 npm test", "npm", "npm -v"]) {
      expect(commandPrefix(command)).toBeUndefined()
    }
  })

  test("a prefix covers the same two words, never a chained, redirected or substituted command", () => {
    expect(prefixCovers("npm test", "npm test")).toBe(true)
    expect(prefixCovers("npm test", "npm  test --watch")).toBe(true)
    expect(prefixCovers("npm test", "npm testx")).toBe(false)
    expect(prefixCovers("npm test", "npm install")).toBe(false)
    for (const command of ["npm test && rm -rf ~", "npm test; rm x", "npm test | sh", "npm test > /etc/x", "npm test $(rm x)", "npm test `rm x`", "npm test\nrm x"]) {
      expect(prefixCovers("npm test", command)).toBe(false)
    }
  })
})

describe("edits by working directory", () => {
  test("inside the directory, relative or absolute, a file not written yet included", async () => {
    expect(await insideDirectory(work, [join(work, "README.md"), "src/new/b.txt"], work)).toBe(true)
  })

  test("outside, through .., or through a symlink out of it asks", async () => {
    expect(await insideDirectory(work, [join(root, "outside.txt")], work)).toBe(false)
    expect(await insideDirectory(work, ["../outside.txt"], work)).toBe(false)
    expect(await insideDirectory(work, ["escape/x.txt"], work)).toBe(false)
    expect(await insideDirectory(work, ["src/a.txt", "/etc/hosts"], work)).toBe(false)
    expect(await insideDirectory(work, [], work)).toBe(false)
  })

  test("dangling symlinks resolve target on disk and symlink loops fail closed", async () => {
    symlinkSync(join(root, "elsewhere", "missing"), join(work, "dangling-abs"))
    symlinkSync("../elsewhere/missing", join(work, "dangling-rel"))
    symlinkSync("src/missing.txt", join(work, "dangling-inside"))
    symlinkSync("loop-b", join(work, "loop-a"))
    symlinkSync("loop-a", join(work, "loop-b"))

    expect(await insideDirectory(work, ["dangling-abs"], work)).toBe(false)
    expect(await insideDirectory(work, ["dangling-abs/sub/file.txt"], work)).toBe(false)
    expect(await insideDirectory(work, ["dangling-rel"], work)).toBe(false)
    expect(await insideDirectory(work, ["dangling-rel/file.txt"], work)).toBe(false)
    expect(await scopeFor({ kind: "edit", paths: ["dangling-rel/file.txt"] }, work)).toBeUndefined()
    expect(await insideDirectory(work, ["dangling-inside"], work)).toBe(true)
    expect(await insideDirectory(work, ["loop-a"], work)).toBe(false)
    expect(await insideDirectory(work, ["loop-a/sub/file.txt"], work)).toBe(false)
    expect(await insideDirectory(join(work, "loop-a"), ["src/a.txt"], work)).toBe(false)
  })

  test("symlink followed by .. resolves POSIX-style and ..env sibling inside cwd is allowed", async () => {
    expect(await insideDirectory(work, ["escape/../elsewhere/missing.txt"], work)).toBe(false)
    expect(await insideDirectory(work, ["escape/../outside.txt"], work)).toBe(false)
    expect(await insideDirectory(work, ["..env"], work)).toBe(true)
    expect(await insideDirectory(work, ["src/..config"], work)).toBe(true)
    expect(await insideDirectory(work, ["../work/..env"], work)).toBe(true)
    expect(await insideDirectory(work, ["../work-sibling/file.txt"], work)).toBe(false)
  })
})

describe("scopeFor / scopeCovers", () => {
  test("an edit inside the cwd records the directory; it covers other edits there only", async () => {
    const rule = (await scopeFor({ kind: "edit", paths: ["README.md"] }, work))!
    expect(rule).toEqual({ scope: "directory", command: `${work}/**` })
    expect(await scopeCovers(rule, { kind: "edit", paths: ["src/b.txt"] }, work)).toBe(true)
    expect(await scopeCovers(rule, { kind: "edit", paths: [join(root, "o.txt")] }, work)).toBe(false)
    expect(await scopeCovers(rule, { kind: "edit" }, work)).toBe(false)
    expect(await scopeCovers(rule, { kind: "execute", command: "rm x", paths: ["src/b.txt"] }, work)).toBe(false)
  })

  test("an edit outside the cwd or without paths keeps the exact-call rule", async () => {
    expect(await scopeFor({ kind: "edit", paths: [join(root, "o.txt")] }, work)).toBeUndefined()
    expect(await scopeFor({ kind: "edit" }, work)).toBeUndefined()
  })

  test("npm test records `npm test *`; rm stays exact", async () => {
    const rule = (await scopeFor({ kind: "execute", command: "npm test" }, work))!
    expect(rule).toEqual({ scope: "prefix", command: "npm test *" })
    expect(await scopeCovers(rule, { kind: "execute", command: "npm test -- --watch" }, work)).toBe(true)
    expect(await scopeCovers(rule, { kind: "execute", command: "rm x" }, work)).toBe(false)
    expect(await scopeCovers(rule, { kind: "edit", paths: ["a"] }, work)).toBe(false)
    expect(await scopeFor({ kind: "execute", command: "rm x" }, work)).toBeUndefined()
  })
})
