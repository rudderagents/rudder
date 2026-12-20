import { mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { binaryFingerprint, cachedCliVersion, compareVersions, firstSemver, probeCliVersion, versionArgv, versionChanged } from "./version"

describe("agent CLI version", () => {
  test("the first semver wins; a line without one is a miss", () => {
    expect(firstSemver("claude 2.1.4 (abc)")).toBe("2.1.4")
    expect(firstSemver("v1.2\nbuild 99")).toBe("1.2")
    expect(firstSemver("no version")).toBeUndefined()
    expect(firstSemver("1.2.3.4")).toBe("1.2.3")
  })

  test("version asks the binary, not the launch subcommand; npx keeps its package", () => {
    expect(versionArgv(["codex", "app-server"])).toEqual(["codex", "--version"])
    expect(versionArgv(["grok", "agent", "stdio"])).toEqual(["grok", "--version"])
    expect(versionArgv(["copilot", "--acp", "--stdio", "--no-auto-update"])).toEqual(["copilot", "--version"])
    expect(versionArgv(["npx", "-y", "pi-acp@0.0.34"])).toEqual(["npx", "-y", "pi-acp@0.0.34", "--version"])
    expect(versionArgv([])).toEqual([])
  })

  test("bun --version returns a semver and is cached", async () => {
    const version = cachedCliVersion(["bun", "--version"])
    const first = await version()
    const second = await version()
    expect(first).toMatch(/^\d+\.\d+\.\d+$/)
    expect(second).toBe(first)
  })

  test("versions compare by number, missing parts as zero", () => {
    expect(compareVersions("0.40.0", "0.52.0")).toBeLessThan(0)
    expect(compareVersions("0.100.0", "0.52.0")).toBeGreaterThan(0)
    expect(compareVersions("0.52", "0.52.0")).toBe(0)
    expect(compareVersions("2.1.312", "2.1.31")).toBeGreaterThan(0)
  })

  test("a replaced binary is probed again; an unchanged one is not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-version-"))
    try {
      const bin = join(dir, "agent")
      const write = (version: string, at: number) => {
        writeFileSync(bin, `#!/bin/sh\necho "agent ${version}"\n`, { mode: 0o755 })
        utimesSync(bin, at, at)
      }
      write("0.40.0", 1_000)
      const version = cachedCliVersion([bin, "--version"])
      const first = version()
      expect(await first).toBe("0.40.0")
      expect(version()).toBe(first)
      write("0.52.1", 2_000)
      expect(await version()).toBe("0.52.1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a command that outlives the timeout is a miss", async () => {
    const started = Date.now()
    const version = await probeCliVersion(["bun", "-e", "await Bun.sleep(5000)"], 200)
    expect(version).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test("binaryFingerprint detects inode, size, and watched extraPaths changes even when mtime is unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-fp-"))
    try {
      const bin = join(dir, "agy")
      const next = join(dir, "agy.next")
      const extra = join(dir, "bundle.json")
      writeFileSync(bin, "#!/bin/sh\necho 'agy 1.5.20'\n", { mode: 0o755 })
      writeFileSync(extra, '{"v":"1.5.20"}')
      utimesSync(bin, 1_000, 1_000)
      utimesSync(extra, 1_000, 1_000)

      const fp1 = binaryFingerprint(bin, [extra])
      expect(fp1).not.toBe("")
      expect(binaryFingerprint(bin, [extra])).toBe(fp1)

      // Replace via rename with exact same content length and preserved mtime -> inode changes.
      writeFileSync(next, "#!/bin/sh\necho 'agy 1.5.22'\n", { mode: 0o755 })
      utimesSync(next, 1_000, 1_000)
      renameSync(next, bin)
      const fp2 = binaryFingerprint(bin, [extra])
      expect(fp2).not.toBe(fp1)

      // In-place overwrite with different size and preserved mtime -> size changes.
      writeFileSync(bin, "#!/bin/sh\necho 'agy 1.5.2200'\n", { mode: 0o755 })
      utimesSync(bin, 1_000, 1_000)
      const fp3 = binaryFingerprint(bin, [extra])
      expect(fp3).not.toBe(fp2)

      // Watched extra path changes -> fingerprint changes.
      writeFileSync(extra, '{"v":"1.5.23"}')
      const fp4 = binaryFingerprint(bin, [extra])
      expect(fp4).not.toBe(fp3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("versionChanged detects semver upgrades while ignoring unknown values", () => {
    expect(versionChanged("1.5.20", "1.5.22")).toBe(true)
    expect(versionChanged("agy 1.5.20 (abc)", "1.5.22")).toBe(true)
    expect(versionChanged("agy 1.5.22", "1.5.22")).toBe(false)
    expect(versionChanged("1.5.22", "1.5.22")).toBe(false)
    expect(versionChanged(undefined, "1.5.22")).toBe(false)
    expect(versionChanged("1.5.20", undefined)).toBe(false)
  })

  test("cachedCliVersion.peek returns settled version while unchanged and drops it on upgrade", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-peek-"))
    try {
      const bin = join(dir, "agent")
      const write = (version: string, at: number) => {
        writeFileSync(bin, `#!/bin/sh\necho "agent ${version}"\n`, { mode: 0o755 })
        utimesSync(bin, at, at)
      }
      write("1.5.20", 1_000)
      const tracker = cachedCliVersion([bin, "--version"])
      expect(tracker.peek()).toBeUndefined()
      expect(await tracker()).toBe("1.5.20")
      expect(tracker.peek()).toBe("1.5.20")

      write("1.5.22", 2_000)
      expect(tracker.peek()).toBeUndefined()
      expect(await tracker()).toBe("1.5.22")
      expect(tracker.peek()).toBe("1.5.22")

      tracker.invalidate()
      expect(tracker.peek()).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
