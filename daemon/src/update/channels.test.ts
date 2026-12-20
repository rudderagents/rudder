import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { type ChannelContext, pickChannel, type SpawnFn } from "./channels"
import { RuntimeStore } from "./runtime-store"

const dir = mkdtempSync(join(tmpdir(), "rudder-chan-"))
const brew = join(dir, "brew")
writeFileSync(brew, "#!/bin/sh\n")
chmodSync(brew, 0o755)
const formula = (v: string) => `class Rudder < Formula\n  version "${v}"\nend\n`
const signal = new AbortController().signal

function setup(over: Partial<ChannelContext> = {}, spawnOut: Partial<Awaited<ReturnType<SpawnFn>>> = {}, formulaV = "1.2.0") {
  const calls: { argv: string[]; env: Record<string, string>; timeoutMs: number }[] = []
  const ctx: ChannelContext = {
    execPath: "/opt/homebrew/Cellar/rudder/1.1.0/bin/rudder",
    platform: "darwin",
    env: { PATH: `/nonexistent:${dir}` },
    spawn: async (argv, opts) => {
      calls.push({ argv, env: opts.env, timeoutMs: opts.timeoutMs })
      return { exitCode: 0, stderr: "", timedOut: false, ...spawnOut }
    },
    fetch: (async () => new Response(formula(formulaV))) as unknown as typeof fetch,
    isServiceOwner: async () => true,
    requestAppUpdate: async () => true,
    ...over,
  }
  return { ctx, calls, ch: pickChannel(ctx) }
}

describe("channels", () => {
  test("homebrew apply runs exact argv without a shell and with the three HOMEBREW_ env vars", async () => {
    const { ch, calls } = setup()
    expect(ch.kind).toBe("homebrew")
    expect(await ch.apply("1.2.0", signal)).toEqual({ kind: "applied" })
    expect(calls[0].argv).toEqual([brew, "update", "--quiet"])
    expect(calls[1].argv).toEqual([brew, "upgrade", "rudderagents/tap/rudder"])
    expect(calls[1].env).toMatchObject({ HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_ENV_HINTS: "1" })
    expect(calls[1].timeoutMs).toBe(10 * 60_000)
  })
  test("formula behind target is retryLater/notPublished, not failed", async () => {
    const { ch, calls } = setup({}, {}, "1.1.0")
    const r = await ch.apply("1.2.0", signal)
    expect(r.kind).toBe("retryLater")
    expect(r).toMatchObject({ reason: "notPublished" })
    expect(calls.length).toBe(0)
  })
  test("a formula already past the target counts as published", async () => {
    const { ch, calls } = setup({}, {}, "1.3.0")
    expect(await ch.apply("1.2.0", signal)).toEqual({ kind: "applied" })
    expect(calls.length).toBe(2)
  })
  test("brew lock stderr is retryLater after 30 minutes", async () => {
    const { ch } = setup({}, { exitCode: 1, stderr: "Error: A `brew update` process has already locked x" })
    expect(await ch.apply("1.2.0", signal)).toEqual({ kind: "retryLater", afterMs: 30 * 60_000, reason: "brewLocked" })
  })
  test("timeout is failed", async () => {
    const { ch } = setup({}, { exitCode: null, timedOut: true })
    expect(await ch.apply("1.2.0", signal)).toEqual({ kind: "failed", reason: "timeout" })
  })
  test("non-zero exit reports the last stderr line capped at 200 chars", async () => {
    const { ch } = setup({}, { exitCode: 1, stderr: `a\n${"x".repeat(300)}\n` })
    const r = await ch.apply("1.2.0", signal)
    expect(r.kind === "failed" && r.reason.length).toBe(200)
  })
  test("no brew on PATH -> canApply noBrew", async () => {
    const { ch } = setup({ env: { PATH: "/nonexistent" } })
    expect(await ch.canApply("1.2.0")).toEqual({ ok: false, reason: "noBrew" })
  })
  test("not the service owner (Homebrew + App on one Mac) -> canApply notServiceOwner", async () => {
    const { ch } = setup({ isServiceOwner: async () => false })
    expect(await ch.canApply("1.2.0")).toEqual({ ok: false, reason: "notServiceOwner" })
  })
  test("linux without INVOCATION_ID -> noSupervisor, with it -> ok", async () => {
    const env = { PATH: dir }
    expect(await setup({ platform: "linux", env }).ch.canApply("1.2.0")).toEqual({ ok: false, reason: "noSupervisor" })
    expect(await setup({ platform: "linux", env: { ...env, INVOCATION_ID: "x" } }).ch.canApply("1.2.0")).toEqual({ ok: true })
  })
  test("pickChannel prefers app-managed for a binary inside Rudder.app", async () => {
    const { ch } = setup({ execPath: "/Applications/Rudder.app/Contents/MacOS/rudderd" })
    expect(ch.kind).toBe("app-managed")
    expect(await ch.canApply("1.2.0")).toEqual({ ok: true })
    expect(await ch.apply("1.2.0", signal)).toEqual({ kind: "handedOff" })
  })
  test("pickChannel picks launcher when RUDDER_LAUNCHER is set, before homebrew", () => {
    const store = new RuntimeStore(join(dir, "home"))
    const launcher = { launcher: "/opt/homebrew/bin/rudder", abi: 1, source: "current" as const, seed: "/opt/homebrew/Cellar/rudder/1.1.0/libexec/rudder-runtime" }
    const { ctx } = setup({ launcher, arch: "arm64", dataDir: join(dir, "home") })
    expect(pickChannel(ctx, store).kind).toBe("launcher")
    // Without the launcher environment (or without a store) the Homebrew path stays as it was.
    expect(pickChannel({ ...ctx, launcher: null }, store).kind).toBe("homebrew")
    expect(pickChannel(ctx).kind).toBe("homebrew")
    // The Mac app still wins inside Rudder.app.
    expect(pickChannel({ ...ctx, execPath: "/Applications/Rudder.app/Contents/MacOS/rudderd" }, store).kind).toBe("app-managed")
  })
  test("unmanaged cannot apply and apply throws", async () => {
    const { ch } = setup({ execPath: "/tmp/rudder" })
    expect(ch.kind).toBe("unmanaged")
    expect(await ch.canApply("1.2.0")).toEqual({ ok: false, reason: "unmanaged" })
    await expect(ch.apply("1.2.0", signal)).rejects.toThrow()
  })
})
