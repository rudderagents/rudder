import { expect, test } from "bun:test"
import { ed25519 } from "@noble/curves/ed25519.js"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventLoopMonitor } from "../event-loop-monitor"
import type { Channel } from "./channels"
import { UpdateCoordinator } from "./coordinator"
import type { DrainGate } from "./drain-gate"
import { Journal } from "./journal"
import { ReleaseSource } from "./release-source"
import { UpdateStateStore } from "./state"

test("a full check-verify-decide-persist pass blocks the event loop < 5 ms", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rudder-coordinator-perf-"))
  const key = ed25519.keygen()
  const body = JSON.stringify({
    schema: 1,
    serial: 3,
    components: { rudderd: { version: "9.9.9", protocol: 1, level: "critical", summary: { en: "x" }, rollout: { percent: 100, halted: false } } },
    control: { autoUpdate: { enabled: true } },
  })
  const sig = Buffer.from(ed25519.sign(new TextEncoder().encode(body), key.secretKey)).toString("base64")
  // Warm up ed25519 verification JIT before measuring steady-state event-loop lag.
  ed25519.verify(ed25519.sign(new Uint8Array(1), key.secretKey), new Uint8Array(1), key.publicKey)
  const memFetch = (async (url: string) => new Response(String(url).endsWith(".sig") ? sig : body)) as unknown as typeof fetch
  const state = await UpdateStateStore.open(dir)
  const source = new ReleaseSource({ state, fetch: memFetch, url: "https://x.test/manifest.json", keys: [key.publicKey], log: () => {} })
  const channel: Channel = {
    kind: "homebrew",
    detect: () => true,
    canApply: async () => ({ ok: true }),
    apply: async () => ({ kind: "failed", reason: "unused" }),
    manualCommand: () => "brew upgrade rudderagents/tap/rudder",
  }
  const coordinator = new UpdateCoordinator({
    current: "1.0.0",
    state,
    journal: new Journal(dir),
    source,
    channel,
    drain: { drain: async () => "leaseHeld", release() {}, abandon() {}, held: () => false } as unknown as DrainGate,
    idle: () => ({ runningTurns: 1, pendingApprovals: 0, backgroundTasks: 0, scheduledWithin10Min: 0, lastInterestAt: null }),
    localSchemaEpoch: () => 0,
    envAutoOff: false,
    checkEnabled: true,
    onStatus: () => {},
    onRestarting: async () => {},
    onRemind: () => {},
  })
  const monitor = new EventLoopMonitor({ intervalMs: 5 })
  try {
    const status = await coordinator.checkNow()
    await Bun.sleep(30)
    expect(status.target).toBe("9.9.9")
    expect(monitor.snapshot().samples).toBeGreaterThan(0)
    expect(monitor.snapshot().maxMs).toBeLessThan(process.env.CI ? 25 : 5)
  } finally {
    coordinator.stop()
    monitor.close()
    await rm(dir, { recursive: true, force: true })
  }
})
