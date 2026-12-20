import { createHash } from "node:crypto"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { RudderdRelease } from "../manifest"
import { RuntimeStore } from "../runtime-store"
import type { ChannelContext, SpawnFn } from "./index"
import { archiveMember } from "./launcher"

const PY = `
import sys, tarfile, io
out, kind, member = sys.argv[1], sys.argv[2], sys.argv[3]
payload = sys.argv[4].encode() if len(sys.argv) > 4 else b"#!/bin/sh\\necho runtime\\n"
with tarfile.open(out, "w:gz") as t:
    if kind in ("ok", "escape"):
        info = tarfile.TarInfo(member); info.size = len(payload); info.mode = 0o755
        t.addfile(info, io.BytesIO(payload))
    if kind == "symlink":
        info = tarfile.TarInfo(member); info.type = tarfile.SYMTYPE; info.linkname = "/bin/sh"
        t.addfile(info)
    if kind == "escape":
        info = tarfile.TarInfo("../escape.txt"); info.size = 1
        t.addfile(info, io.BytesIO(b"x"))
    if kind == "symdir":
        info = tarfile.TarInfo(member.split("/")[0]); info.type = tarfile.SYMTYPE; info.linkname = sys.argv[4]
        t.addfile(info)
        info = tarfile.TarInfo(member); info.size = 1; info.mode = 0o755
        t.addfile(info, io.BytesIO(b"x"))
    if kind == "other":
        info = tarfile.TarInfo("bin/rudder"); info.size = 1
        t.addfile(info, io.BytesIO(b"x"))
`

export async function makePackage(dir: string, kind: "ok" | "symlink" | "escape" | "other" | "symdir", name = "pkg.tgz", extra?: string): Promise<{ path: string; sha256: string; size: number }> {
  const script = join(dir, "mk.py")
  await writeFile(script, PY)
  const path = join(dir, name)
  const proc = Bun.spawn(["python3", "-I", script, path, kind, archiveMember(process.platform), ...(extra ? [extra] : [])], { stdout: "ignore", stderr: "inherit" })
  if ((await proc.exited) !== 0) throw new Error("fixture tar failed")
  const bytes = await readFile(path)
  return { path, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.byteLength }
}

/** Serves the body in 64 KB views so the in-process server adds no second copy of a large fixture. */
function sliced(data: Uint8Array | ArrayBuffer): ReadableStream<Uint8Array> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) return controller.close()
      controller.enqueue(bytes.subarray(offset, offset + 65536))
      offset += 65536
    },
  })
}

export const realTar: SpawnFn = async (argv, opts) => {
  const proc = Bun.spawn(argv, { env: opts.env, stdout: opts.captureStdout ? "pipe" : "ignore", stderr: "pipe", stdin: "ignore" })
  const [stderr, stdout, exitCode] = await Promise.all([
    new Response(proc.stderr).text(),
    opts.captureStdout ? new Response(proc.stdout as ReadableStream).text() : Promise.resolve(undefined),
    proc.exited,
  ])
  return { exitCode, stderr, stdout, timedOut: false }
}

export type Rig = {
  dir: string
  home: string
  store: RuntimeStore
  calls: string[][]
  ctx: ChannelContext
  stop: () => void
}

export async function rig(opts: { platform?: NodeJS.Platform; size?: number; sha256?: string; version?: string; spawn?: SpawnFn; over?: Partial<ChannelContext>; body?: Uint8Array; headerSize?: number } = {}): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "rudder-launcher-"))
  const home = join(dir, "home")
  const store = new RuntimeStore(home, { platform: opts.platform ?? process.platform })
  const calls: string[][] = []
  const body: Uint8Array | ArrayBuffer | null = opts.body ?? null
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (body ? new Response(sliced(body)) : new Response("nope", { status: 404 })) })
  const version = opts.version ?? "1.2.0"
  const platform = opts.platform ?? process.platform
  const key = platform === "darwin" ? "darwin-arm64" : platform === "linux" ? "linux-arm64" : "windows-arm64"
  const release: RudderdRelease = {
    version,
    protocol: 1,
    protocolMin: 1,
    artifacts: { [key]: { url: `http://127.0.0.1:${server.port}/pkg`, sha256: opts.sha256 ?? "0".repeat(64), size: opts.size ?? 1 } },
    schemaEpoch: 2,
    level: "normal",
    summary: {},
    notes: {},
    rollout: { percent: 100, halted: false },
  }
  const baseSpawn = opts.spawn ?? realTar
  const ctx: ChannelContext = {
    execPath: "/opt/homebrew/Cellar/rudder/1.1.0/bin/rudder",
    platform,
    env: { INVOCATION_ID: "x", PATH: process.env.PATH },
    spawn: async (argv, o) => {
      calls.push(argv)
      return baseSpawn(argv, o)
    },
    fetch,
    isServiceOwner: async () => true,
    requestAppUpdate: async () => true,
    arch: "arm64",
    dataDir: home,
    current: "1.1.0",
    release: () => release,
    launcher: { launcher: join(home, "bin", "rudder-launcher.exe"), abi: 1, source: "current", seed: "/opt/homebrew/Cellar/rudder/1.1.0/libexec/rudder-runtime" },
    statfs: async () => ({ bavail: 1e9, bsize: 4096 }),
    ...opts.over,
  }
  return { dir, home, store, calls, ctx, stop: () => void server.stop(true) }
}
