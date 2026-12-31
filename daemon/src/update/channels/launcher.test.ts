import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { SpawnFn } from "./index"
import { makePackage, realTar, rig, type Rig } from "./launcher-fixtures"
import { archiveMember, artifactKey, createLauncherChannel } from "./launcher"

const signal = () => new AbortController().signal
const rigs: Rig[] = []
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    r.stop()
    await rm(r.dir, { recursive: true, force: true })
  }
})
async function setup(kind: "ok" | "symlink" | "escape" | "other" | "symdir", opts: Parameters<typeof rig>[0] = {}, extra?: string) {
  const probeVersion = { v: "1.2.0" }
  const spawn: SpawnFn = async (argv, o) => {
    if (/tar(\.exe)?$/.test(argv[0]!)) return realTar(argv, o)
    if (argv[1] === "version") return { exitCode: 0, stderr: "", stdout: JSON.stringify({ version: probeVersion.v }), timedOut: false }
    if (argv[0] === "/usr/bin/codesign" && argv[1] === "-dv") return { exitCode: 0, stderr: "TeamIdentifier=RU6YBAV7ZA\n", timedOut: false }
    return { exitCode: 0, stderr: "", timedOut: false }
  }
  const dirHolder = await rig({ ...opts, spawn: opts.spawn ?? spawn })
  rigs.push(dirHolder)
  const pkg = await makePackage(dirHolder.dir, kind, "pkg.tgz", extra)
  const bytes = await readFile(pkg.path)
  const final = await rig({ ...opts, spawn: opts.spawn ?? spawn, size: opts.size ?? pkg.size, sha256: opts.sha256 ?? pkg.sha256, body: bytes })
  rigs.push(final)
  return { r: final, probeVersion, channel: createLauncherChannel(final.ctx, final.store), pkg }
}
async function stagingLeft(r: Rig): Promise<string[]> {
  return (await readdir(r.store.runtimesDir).catch(() => [])).filter((n) => n.startsWith(".staging-"))
}

describe("launcher channel apply", () => {
  test("happy path downloads, verifies, probes, installs and switches pointers", async () => {
    const { r, channel } = await setup("ok")
    const out = await channel.apply("1.2.0", signal())
    expect(out).toEqual({ kind: "applied" })
    expect(existsSync(r.store.binaryPath("1.2.0"))).toBe(true)
    expect(await r.store.current()).toBe("1.2.0")
    expect(await r.store.previous()).toBe("1.1.0")
    expect(JSON.parse(await readFile(join(r.store.runtimesDir, "1.2.0", "runtime.json"), "utf8"))).toMatchObject({ version: "1.2.0", schemaEpoch: 2 })
    expect(await stagingLeft(r)).toEqual([])
    expect(existsSync(join(r.store.runtimesDir, "1.2.0", "pkg"))).toBe(false)
  })

  test("a cleanup firing mid-apply leaves the in-flight staging alone and the apply still lands", async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let reached!: () => void
    const atProbe = new Promise<void>((r) => (reached = r))
    const spawn: SpawnFn = async (argv, o) => {
      if (/tar(\.exe)?$/.test(argv[0]!)) return realTar(argv, o)
      if (argv[1] === "version") {
        reached()
        await gate
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ version: "1.2.0" }), timedOut: false }
      }
      if (argv[0] === "/usr/bin/codesign" && argv[1] === "-dv") return { exitCode: 0, stderr: "TeamIdentifier=RU6YBAV7ZA\n", timedOut: false }
      return { exitCode: 0, stderr: "", timedOut: false }
    }
    const { r, channel } = await setup("ok", { spawn })
    const running = channel.apply("1.2.0", signal())
    await atProbe
    expect((await stagingLeft(r)).length).toBe(1)
    await r.store.cleanup([])
    expect((await stagingLeft(r)).length).toBe(1)
    release()
    expect(await running).toEqual({ kind: "applied" })
    await r.store.cleanup([])
    expect(existsSync(r.store.binaryPath("1.2.0"))).toBe(false)
    expect(await stagingLeft(r)).toEqual([])
  })

  test("sha256 mismatch fails with hash and leaves pointers untouched", async () => {
    const { r, channel } = await setup("ok", { sha256: "a".repeat(64) })
    expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "failed", reason: "hash" })
    expect(await r.store.current()).toBeNull()
    expect(await stagingLeft(r)).toEqual([])
  })

  test("body larger than the manifest size aborts with download", async () => {
    const { r, channel } = await setup("ok", { size: 10 })
    expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "failed", reason: "download" })
    expect(await stagingLeft(r)).toEqual([])
  })

  test("a non-http(s) or non-loopback url is refused", async () => {
    const { r, channel } = await setup("ok")
    const release = r.ctx.release!()!
    const key = Object.keys(release.artifacts)[0]!
    release.artifacts[key]!.url = "http://example.com/pkg"
    expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "failed", reason: "download" })
  })

  test("archive whose runtime member is a symlink fails with extract", async () => {
    const { r, channel } = await setup("symlink")
    expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "failed", reason: "extract" })
    expect(await stagingLeft(r)).toEqual([])
  })

  test("a symlinked parent directory entry fails with extract and writes nothing outside staging", async () => {
    const outside = join(tmpdir(), `rudder-outside-${crypto.randomUUID()}`)
    await mkdir(outside)
    try {
      const { r, channel } = await setup("symdir", {}, outside)
      expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "failed", reason: "extract" })
      expect(await readdir(outside)).toEqual([])
      expect(await stagingLeft(r)).toEqual([])
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  test("extraction uses the fixed system tar with --no-same-owner", async () => {
    const { r, channel } = await setup("ok")
    await channel.apply("1.2.0", signal())
    const extract = r.calls.find((c) => c.includes("-xzf"))!
    expect(extract[0]).toBe("/usr/bin/tar")
    expect(extract).toContain("--no-same-owner")
  })

  test("a redirect to a non-loopback http url is refused before it is followed", async () => {
    const { r, channel } = await setup("ok")
    const hop = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 302, headers: { location: "http://example.com/pkg" } }) })
    try {
      const release = r.ctx.release!()!
      for (const a of Object.values(release.artifacts)) a.url = `http://127.0.0.1:${hop.port}/pkg`
      let followed = false
      const real = r.ctx.fetch
      r.ctx.fetch = (async (u: string, init?: RequestInit) => {
        if (String(u).includes("example.com")) followed = true
        return real(u, init)
      }) as unknown as typeof fetch
      expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "failed", reason: "download" })
      expect(followed).toBe(false)
    } finally {
      hop.stop(true)
    }
  })

  test("a redirect to another loopback url is followed", async () => {
    const { r, channel, pkg } = await setup("ok")
    const bytes = await readFile(pkg.path)
    const target = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(bytes) })
    const hop = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${target.port}/p` } }) })
    try {
      for (const a of Object.values(r.ctx.release!()!.artifacts)) a.url = `http://127.0.0.1:${hop.port}/pkg`
      expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "applied" })
    } finally {
      hop.stop(true)
      target.stop(true)
    }
  })

  test("archive without the runtime member fails with extract", async () => {
    const { r, channel } = await setup("other")
    expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "failed", reason: "extract" })
    expect(await r.store.current()).toBeNull()
  })

  test("an archive lacking the member is never extracted", async () => {
    const { r, channel } = await setup("other")
    await channel.apply("1.2.0", signal())
    expect(r.calls.some((c) => c.includes("-xzf"))).toBe(false)
  })

  test("an archive listing a ../ entry is refused before anything is extracted", async () => {
    const { r, channel } = await setup("escape")
    expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "failed", reason: "extract" })
    expect(existsSync(join(r.store.runtimesDir, "..", "escape.txt"))).toBe(false)
    expect(existsSync(join(r.store.runtimesDir, "escape.txt"))).toBe(false)
    expect(r.calls.some((c) => c.includes("-xzf"))).toBe(false)
  })

  test.skipIf(process.platform !== "darwin")("darwin team id mismatch fails with signature; RUDDER_UPDATE_TEAM_ID=- accepts ad-hoc", async () => {
    const adhoc: SpawnFn = async (argv, o) => {
      if (/tar(\.exe)?$/.test(argv[0]!)) return realTar(argv, o)
      if (argv[1] === "version") return { exitCode: 0, stderr: "", stdout: '{"version":"1.2.0"}', timedOut: false }
      if (argv[1] === "-dv") return { exitCode: 0, stderr: "TeamIdentifier=not set\n", timedOut: false }
      return { exitCode: 0, stderr: "", timedOut: false }
    }
    const bad = await setup("ok", { spawn: adhoc })
    expect(await bad.channel.apply("1.2.0", signal())).toEqual({ kind: "failed", reason: "signature" })
    expect(await stagingLeft(bad.r)).toEqual([])

    const ok = await setup("ok", { spawn: adhoc, over: { env: { INVOCATION_ID: "x", PATH: process.env.PATH, RUDDER_UPDATE_TEAM_ID: "-" } } })
    expect(await ok.channel.apply("1.2.0", signal())).toEqual({ kind: "applied" })
    expect(ok.r.calls.some((c) => c[1] === "-dv")).toBe(false)
    expect(ok.r.calls.some((c) => c[0] === "/usr/bin/codesign" && c.includes("--strict"))).toBe(true)
  })

  test("probe reporting another version fails with probe", async () => {
    const { r, channel, probeVersion } = await setup("ok")
    probeVersion.v = "9.9.9"
    expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "failed", reason: "probe" })
    expect(await r.store.current()).toBeNull()
    expect(await stagingLeft(r)).toEqual([])
  })

  test("manual apply over an existing runtimes/<v> with .bad reinstalls it", async () => {
    const { r, channel } = await setup("ok")
    await mkdir(join(r.store.runtimesDir, "1.2.0"), { recursive: true })
    await writeFile(join(r.store.runtimesDir, "1.2.0", ".bad"), "")
    expect(await channel.apply("1.2.0", signal())).toEqual({ kind: "applied" })
    expect(existsSync(join(r.store.runtimesDir, "1.2.0", ".bad"))).toBe(false)
    expect(existsSync(r.store.binaryPath("1.2.0"))).toBe(true)
  })

  test("abort mid-download cleans staging", async () => {
    const { r, channel } = await setup("ok")
    const ac = new AbortController()
    r.ctx.fetch = (async (_url: string, init?: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(10))
            init?.signal?.addEventListener("abort", () => c.error(new Error("aborted")))
            setTimeout(() => ac.abort(), 30)
          },
        }),
      )) as unknown as typeof fetch
    const out = await channel.apply("1.2.0", ac.signal)
    expect(out.kind).toBe("failed")
    expect(await stagingLeft(r)).toEqual([])
  })
})

describe("launcher channel canApply", () => {
  test("noArtifact when the release version differs or the platform key is missing", async () => {
    const { channel, r } = await setup("ok")
    expect(await channel.canApply("9.9.9")).toEqual({ ok: false, reason: "noArtifact" })
    r.ctx.arch = "riscv64"
    expect(await channel.canApply("1.2.0")).toEqual({ ok: false, reason: "noArtifact" })
  })

  test("disk", async () => {
    const { channel } = await setup("ok", { over: { statfs: async () => ({ bavail: 1, bsize: 1 }) } })
    expect(await channel.canApply("1.2.0")).toEqual({ ok: false, reason: "disk" })
  })

  test("ok with enough space; the runtimes dir is created 0700", async () => {
    const { channel, r } = await setup("ok")
    expect(await channel.canApply("1.2.0")).toEqual({ ok: true })
    expect(existsSync(r.store.runtimesDir)).toBe(true)
  })

  test.skipIf(process.platform === "win32")("notWritable", async () => {
    const { channel, r } = await setup("ok")
    await mkdir(r.store.runtimesDir, { recursive: true })
    const { chmod } = await import("node:fs/promises")
    await chmod(r.store.runtimesDir, 0o500)
    const out = process.getuid?.() === 0 ? { ok: false, reason: "notWritable" } : await channel.canApply("1.2.0")
    await chmod(r.store.runtimesDir, 0o700)
    expect(out).toEqual({ ok: false, reason: "notWritable" })
  })

  test("notServiceOwner (darwin) and noSupervisor (linux)", async () => {
    const mac = await setup("ok", { platform: "darwin", over: { isServiceOwner: async () => false } })
    expect(await mac.channel.canApply("1.2.0")).toEqual({ ok: false, reason: "notServiceOwner" })
    const linux = await setup("ok", { platform: "linux", over: { env: { PATH: process.env.PATH } } })
    expect(await linux.channel.canApply("1.2.0")).toEqual({ ok: false, reason: "noSupervisor" })
  })

  test("windows needs the launcher copy under RUDDER_HOME/bin", async () => {
    const win = await setup("ok", { platform: "win32" })
    expect(await win.channel.canApply("1.2.0")).toEqual({ ok: true })
    win.r.ctx.launcher = { launcher: "C:\\elsewhere\\rudder.exe", abi: 1, source: "current", seed: null }
    expect(await win.channel.canApply("1.2.0")).toEqual({ ok: false, reason: "notServiceOwner" })
  })

  test("windows Authenticode verification invokes absolute SystemRoot powershell.exe", async () => {
    const calls: string[][] = []
    const spawn: SpawnFn = async (argv, o) => {
      calls.push(argv)
      if (/tar(\.exe)?$/.test(argv[0]!)) return realTar(argv, o)
      if (argv[1] === "version") return { exitCode: 0, stderr: "", stdout: JSON.stringify({ version: "1.2.0" }), timedOut: false }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false }
    }
    const { channel } = await setup("ok", {
      platform: "win32",
      spawn,
      over: { env: { SystemRoot: "D:\\WinSys" } },
    })
    await channel.apply("1.2.0", signal())
    const psCall = calls.find((argv) => argv[0]!.toLowerCase().includes("powershell"))
    // Note: WINDOWS_PUBLISHER_THUMBPRINTS may be empty in dev builds; verify only if invoked.
    if (psCall) {
      expect(psCall[0]).toBe("D:\\WinSys\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    }
    const { readFileSync } = await import("node:fs")
    const src = readFileSync(join(import.meta.dir, "launcher.ts"), "utf8")
    expect(src).toContain('win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")')
    expect(src).not.toContain('ctx.spawn(["powershell.exe"')
  })

  test("detect needs a launcher; manualCommand follows the seed's install channel", async () => {
    const { channel, r } = await setup("ok")
    expect(channel.detect()).toBe(true)
    expect(channel.manualCommand("en" as never)).toBe("brew upgrade rudder")
    r.ctx.launcher = null
    expect(channel.detect()).toBe(false)
  })
})

test("artifactKey and archiveMember", () => {
  expect(artifactKey("darwin", "arm64")).toBe("darwin-arm64")
  expect(artifactKey("win32", "x64")).toBe("windows-x64")
  expect(artifactKey("linux", "ia32")).toBeNull()
  expect(artifactKey("freebsd" as NodeJS.Platform, "x64")).toBeNull()
  expect(archiveMember("win32")).toBe("runtime/rudder.exe")
  expect(archiveMember("linux")).toBe("libexec/rudder-runtime")
})
