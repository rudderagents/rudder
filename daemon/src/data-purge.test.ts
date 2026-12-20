import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, posix } from "node:path"
import { purgeDataDirectory } from "./data-purge"

test("purge of a custom RUDDER_HOME removes runtimes, bin, thumbs, and update", () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-purge-"))
  const defaultDir = join(dir, "never-the-default")
  const home = join(dir, "custom")
  try {
    mkdirSync(join(home, "runtimes", "1.2.0"), { recursive: true })
    mkdirSync(join(home, "bin"), { recursive: true })
    mkdirSync(join(home, "thumbs"), { recursive: true })
    mkdirSync(join(home, "update"), { recursive: true })
    writeFileSync(join(home, "runtimes", "1.2.0", "rudder"), "x")
    writeFileSync(join(home, "bin", "rudder-launcher.exe"), "x")
    writeFileSync(join(home, "thumbs", "abc.jpg"), "x")
    writeFileSync(join(home, "update", "state.json"), "{}")
    writeFileSync(join(home, "rudder.sqlite"), "x")
    writeFileSync(join(home, "keep.txt"), "mine")
    purgeDataDirectory(home, defaultDir, posix)
    expect(existsSync(join(home, "runtimes"))).toBe(false)
    expect(existsSync(join(home, "bin"))).toBe(false)
    expect(existsSync(join(home, "thumbs"))).toBe(false)
    expect(existsSync(join(home, "update"))).toBe(false)
    expect(existsSync(join(home, "rudder.sqlite"))).toBe(false)
    expect(existsSync(join(home, "keep.txt"))).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("purge removes a canonicalized symlink match to defaultDir as a tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-purge-sym-"))
  const defaultDir = join(dir, "default")
  const linkDir = join(dir, "link-to-default")
  try {
    mkdirSync(defaultDir, { recursive: true })
    writeFileSync(join(defaultDir, "extra.txt"), "x")
    symlinkSync(defaultDir, linkDir)
    purgeDataDirectory(defaultDir, linkDir, posix)
    expect(existsSync(defaultDir)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
