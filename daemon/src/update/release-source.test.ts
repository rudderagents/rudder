import { afterEach, beforeEach, expect, test } from "bun:test"
import { ed25519 } from "@noble/curves/ed25519.js"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ReleaseSource } from "./release-source"
import { UpdateStateStore } from "./state"

const k1 = ed25519.keygen()
const k2 = ed25519.keygen()
let dir: string
let state: UpdateStateStore
let logs: string[]
let served: { body: string; sig: string } | "down"
let calls: { url: string; init: RequestInit | undefined }[]

function manifest(o: { serial?: number; halted?: boolean; enabled?: boolean } = {}) {
  return JSON.stringify({
    schema: 1,
    serial: o.serial ?? 7,
    components: { rudderd: { version: "1.2.0", protocol: 1, level: "normal", summary: {}, rollout: { percent: 100, halted: o.halted ?? false } } },
    control: { autoUpdate: { enabled: o.enabled ?? true } },
  })
}
function serve(body: string, secret = k1.secretKey) {
  served = { body, sig: Buffer.from(ed25519.sign(new TextEncoder().encode(body), secret)).toString("base64") }
}
const fakeFetch = (async (url: string, init?: RequestInit) => {
  calls.push({ url, init })
  if (served === "down") throw new Error("ECONNREFUSED")
  return new Response(url.endsWith(".sig") ? served.sig : served.body)
}) as unknown as typeof fetch
const make = (extra: Partial<ConstructorParameters<typeof ReleaseSource>[0]> = {}) =>
  new ReleaseSource({ state, fetch: fakeFetch, url: "https://x.test/manifest.json", keys: [k1.publicKey, k2.publicKey], log: (l) => logs.push(l), ...extra })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rudder-release-src-"))
  state = await UpdateStateStore.open(dir)
  logs = []
  calls = []
  serve(manifest())
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test("valid signature with second pinned key is accepted", async () => {
  serve(manifest(), k2.secretKey)
  const res = await make().check()
  expect(res.kind).toBe("ok")
  expect(state.get().maxSerial).toBe(7)
  expect(calls.map((c) => c.url)).toContain("https://x.test/manifest.json.sig")
})

test("bad signature is dropped and logged once; state.maxSerial unchanged", async () => {
  serve(manifest(), ed25519.keygen().secretKey)
  const src = make()
  expect(await src.check()).toEqual({ kind: "failed", reason: "signature" })
  expect(await src.check()).toEqual({ kind: "failed", reason: "signature" })
  expect(state.get().maxSerial).toBe(0)
  expect(src.current()).toBeNull()
  expect(logs.filter((l) => l.includes("signature"))).toHaveLength(1)
})

test("lower serial is rejected as replay; equal serial accepted", async () => {
  const src = make()
  await src.check()
  serve(manifest({ serial: 6 }))
  expect(await src.check()).toEqual({ kind: "failed", reason: "replay" })
  serve(manifest({ serial: 7 }))
  expect((await src.check()).kind).toBe("ok")
})

test("halted stays halted when the next fetch fails (network, signature, replay)", async () => {
  const src = make()
  serve(manifest({ halted: true }))
  await src.check()
  expect(state.get().halted["1.2.0"]).toBe(true)
  served = "down"
  expect(await src.check()).toEqual({ kind: "failed", reason: "network" })
  serve(manifest({ halted: false }), ed25519.keygen().secretKey)
  expect(await src.check()).toEqual({ kind: "failed", reason: "signature" })
  serve(manifest({ serial: 3, halted: false }))
  expect(await src.check()).toEqual({ kind: "failed", reason: "replay" })
  expect(state.get().halted["1.2.0"]).toBe(true)
})

test("control.autoUpdate.enabled=false persists across reopen", async () => {
  serve(manifest({ enabled: false }))
  await make().check()
  const again = await UpdateStateStore.open(dir)
  expect(again.get().control.autoUpdateEnabled).toBe(false)
})

test("timeout reads as failed network", async () => {
  const hang = (() => new Promise(() => {})) as unknown as typeof fetch
  const t0 = Date.now()
  const res = await make({ fetch: hang, timeoutMs: 30 }).check()
  expect(res).toEqual({ kind: "failed", reason: "network" })
  expect(Date.now() - t0).toBeLessThan(1000)
})

test("fetch is called without a custom dispatcher so HTTPS_PROXY applies", async () => {
  await make().check()
  for (const c of calls) expect(Object.keys(c.init ?? {}).sort()).toEqual(["headers", "signal"])
  expect((calls[0]!.init!.headers as Record<string, string>)["User-Agent"]).toMatch(/^rudderd\/\S+ update$/)
})

test("backoff step grows on failure (capped) and resets on success; cachedWithin honours ttl", async () => {
  let t = 1_000
  const src = make({ now: () => t })
  served = "down"
  for (let i = 0; i < 5; i++) await src.check()
  expect(state.get().backoffStep).toBe(2)
  serve(manifest())
  await src.check()
  expect(state.get().backoffStep).toBe(0)
  t += 5 * 60_000
  expect(src.cachedWithin(10 * 60_000)).not.toBeNull()
  t += 6 * 60_000
  expect(src.cachedWithin(10 * 60_000)).toBeNull()
})

test("a body that never completes times out as network failure and later checks still work", async () => {
  const stall = (async (url: string) => {
    if (url.endsWith(".sig")) return new Response(served === "down" ? "" : served.sig)
    return new Response(new ReadableStream({ start() {} }))
  }) as unknown as typeof fetch
  const src = make({ fetch: stall, timeoutMs: 30 })
  expect(await src.check()).toEqual({ kind: "failed", reason: "network" })
  const src2 = make()
  expect((await src2.check()).kind).toBe("ok")
  // same instance recovers too
  const flaky = make({ fetch: fakeFetch })
  expect((await flaky.check()).kind).toBe("ok")
})

test("oversized body is a network failure", async () => {
  const big = (async () => new Response("x".repeat(300 * 1024))) as unknown as typeof fetch
  expect(await make({ fetch: big }).check()).toEqual({ kind: "failed", reason: "network" })
})

test("304 with If-None-Match returns unchanged and keeps the manifest", async () => {
  const seen: (string | undefined)[] = []
  const f = (async (url: string, init?: RequestInit) => {
    const h = init?.headers as Record<string, string>
    if (url.endsWith(".sig")) return new Response(served === "down" ? "" : served.sig)
    seen.push(h["If-None-Match"])
    if (h["If-None-Match"]) return new Response(null, { status: 304 })
    return new Response((served as { body: string }).body, { headers: { etag: '"a"' } })
  }) as unknown as typeof fetch
  const src = make({ fetch: f })
  expect((await src.check()).kind).toBe("ok")
  expect(await src.check()).toEqual({ kind: "unchanged" })
  expect(seen).toEqual([undefined, '"a"'])
  expect(src.current()?.serial).toBe(7)
})

test("signed body that is not a valid manifest fails as parse", async () => {
  serve("not json at all")
  expect(await make().check()).toEqual({ kind: "failed", reason: "parse" })
  expect(state.get().maxSerial).toBe(0)
})

test("signed halted=false clears halted; manifest without control keeps control", async () => {
  const src = make()
  serve(manifest({ halted: true, enabled: false }))
  await src.check()
  expect(state.get().halted["1.2.0"]).toBe(true)
  serve(JSON.stringify({ schema: 1, serial: 8, components: { rudderd: { version: "1.2.0", rollout: { percent: 100, halted: false } } } }))
  await src.check()
  expect(state.get().halted["1.2.0"]).toBeUndefined()
  expect(state.get().control.autoUpdateEnabled).toBe(false)
})
