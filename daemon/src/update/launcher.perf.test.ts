import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { EventLoopMonitor } from "../event-loop-monitor"
import type { SpawnFn } from "./channels"
import { rig } from "./channels/launcher-fixtures"
import { archiveMember, createLauncherChannel } from "./channels/launcher"

const SIZE = 30 * 1024 * 1024
const SERVER = `
const size = ${SIZE}
const chunk = new Uint8Array(65536).map((_, i) => i % 251)
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => {
  let sent = 0
  return new Response(new ReadableStream({ pull(c) {
    if (sent >= size) return c.close()
    c.enqueue(chunk.slice(0, Math.min(65536, size - sent))); sent += 65536
  } }), { headers: { "content-length": String(size) } })
} })
console.log(server.port)
await new Promise(() => {})
`

function expectedSha(): string {
  const chunk = new Uint8Array(65536).map((_, i) => i % 251)
  const hash = createHash("sha256")
  for (let sent = 0; sent < SIZE; sent += 65536) hash.update(chunk.subarray(0, Math.min(65536, SIZE - sent)))
  return hash.digest("hex")
}

const spawn: SpawnFn = async (argv) => {
  if (/tar(\.exe)?$/.test(argv[0]!) && argv.some((a) => a.startsWith("-t"))) {
    return { exitCode: 0, stderr: "", stdout: `${archiveMember(process.platform)}\n`, timedOut: false }
  }
  if (/tar(\.exe)?$/.test(argv[0]!)) {
    const staging = argv[argv.indexOf("-C") + 1]!
    const member = join(staging, ...archiveMember(process.platform).split("/"))
    await mkdir(dirname(member), { recursive: true })
    await writeFile(member, "#!/bin/sh\n")
    return { exitCode: 0, stderr: "", timedOut: false }
  }
  if (argv[1] === "version") return { exitCode: 0, stderr: "", stdout: '{"version":"1.2.0"}', timedOut: false }
  if (argv[1] === "-dv") return { exitCode: 0, stderr: "TeamIdentifier=RU6YBAV7ZA\n", timedOut: false }
  return { exitCode: 0, stderr: "", timedOut: false }
}

/** The package comes from a separate process so the server's own buffers never count against the daemon. */
async function run(onSample: () => void): Promise<{ out: unknown; maxLagMs: number }> {
  const r = await rig({ size: SIZE, sha256: expectedSha(), body: new Uint8Array(1), spawn })
  const dir = r.dir
  await writeFile(join(dir, "serve.ts"), SERVER)
  const proc = Bun.spawn(["bun", join(dir, "serve.ts")], { stdout: "pipe", stderr: "inherit" })
  try {
    const reader = proc.stdout.getReader()
    const port = Number(new TextDecoder().decode((await reader.read()).value).trim())
    const release = r.ctx.release!()!
    for (const a of Object.values(release.artifacts)) a.url = `http://127.0.0.1:${port}/pkg`
    const channel = createLauncherChannel(r.ctx, r.store)
    Bun.gc(true)
    const baseline = process.memoryUsage().arrayBuffers
    let peak = 0
    const sampler = setInterval(() => {
      onSample()
      peak = Math.max(peak, process.memoryUsage().arrayBuffers - baseline)
    }, 1)
    const monitor = new EventLoopMonitor({ intervalMs: 5 })
    const out = await channel.apply("1.2.0", new AbortController().signal)
    const maxLagMs = monitor.snapshot().maxMs
    clearInterval(sampler)
    return { out: { result: out, peak }, maxLagMs }
  } finally {
    proc.kill()
    r.stop()
    await rm(dir, { recursive: true, force: true })
  }
}

test("a 30 MB launcher apply blocks the event loop < 5 ms", async () => {
  const { out, maxLagMs } = await run(() => {})
  expect((out as { result: unknown }).result).toEqual({ kind: "applied" })
  expect(maxLagMs).toBeLessThan(process.env.CI ? 25 : 5)
})

test("a 30 MB launcher apply adds < 8 MB of live buffers", async () => {
  // Collect while sampling so unreferenced chunks do not count; only what the download keeps alive does.
  const { out } = await run(() => void Bun.gc(true))
  const { result, peak } = out as { result: unknown; peak: number }
  expect(result).toEqual({ kind: "applied" })
  expect(peak).toBeLessThan(8 * 1024 * 1024)
})
