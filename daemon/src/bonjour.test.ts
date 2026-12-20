import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Advertiser, type BonjourAd, bonjourCommand, createAdvertiser, instanceName } from "./bonjour"
import { Store } from "./store"
import { ensureTlsMaterial } from "./tls"
import { startServer } from "./server"

const ad: BonjourAd = { name: "box", port: 7749, txtId: "0a1b2c3d" }

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(check: () => boolean, ms: number) {
  const end = Date.now() + ms
  while (Date.now() < end && !check()) await Bun.sleep(25)
}

test("macCommandRegistersTheServiceWithOnlyVersionAndWindowId", () => {
  expect(bonjourCommand("darwin", { name: "Mac Studio", port: 7749, txtId: "0a1b2c3d" })).toEqual([
    "/usr/bin/dns-sd",
    "-R",
    "Mac Studio",
    "_rudder._tcp",
    "local",
    "7749",
    "v=1",
    "w=0a1b2c3d",
  ])
})

test("linuxUsesAvahiOnlyWhenInstalled", () => {
  expect(bonjourCommand("linux", ad, () => "/usr/bin/avahi-publish-service")).toEqual([
    "/usr/bin/avahi-publish-service",
    "--",
    "box",
    "_rudder._tcp",
    "7749",
    "v=1",
    "w=0a1b2c3d",
  ])
  expect(bonjourCommand("linux", { ...ad, name: "--evil" }, () => "/usr/bin/avahi-publish-service")).toEqual([
    "/usr/bin/avahi-publish-service",
    "--",
    "--evil",
    "_rudder._tcp",
    "7749",
    "v=1",
    "w=0a1b2c3d",
  ])
  expect(bonjourCommand("linux", ad, () => null)).toBeNull()
  expect(bonjourCommand("win32", ad)).toBeNull()
})

test("instanceNameFitsSixtyThreeBytes", () => {
  const name = instanceName("舵".repeat(30))
  expect(new TextEncoder().encode(name).byteLength).toBeLessThanOrEqual(63)
  expect(name).toBe("舵".repeat(21))
  expect(instanceName("Mac Studio")).toBe("Mac Studio")
})

test("advertiserChildDiesWithItsParent", async () => {
  const parent = Bun.spawn(["bun", join(import.meta.dir, "fixtures", "bonjour-parent.ts")], { stdout: "pipe", stderr: "inherit" })
  const reader = parent.stdout.getReader()
  let text = ""
  while (!text.includes("\n")) {
    const { value, done } = await reader.read()
    if (done) break
    text += new TextDecoder().decode(value)
  }
  const pid = Number.parseInt(text, 10)
  expect(Number.isInteger(pid)).toBe(true)
  expect(alive(pid)).toBe(true)
  parent.kill("SIGKILL")
  await until(() => !alive(pid), 2000)
  if (alive(pid)) process.kill(pid, "SIGKILL")
  expect(alive(pid)).toBe(false)
})

test("stopEndsTheAdvertisement", async () => {
  const spawned: ReturnType<typeof Bun.spawn>[] = []
  const advertiser = createAdvertiser({
    platform: "linux",
    which: () => "/bin/sleep",
    // Swap the real registration tool for a long sleep; the guard itself is the real one.
    spawn: ((cmd: string[], opts: object) => {
      const proc = Bun.spawn([...cmd.slice(0, 4), "sleep", "37"], opts as never)
      spawned.push(proc)
      return proc
    }) as typeof Bun.spawn,
  })
  advertiser.start(ad)
  expect(spawned.length).toBe(1)
  let pid = Number.NaN
  await until(() => {
    pid = Number.parseInt(Bun.spawnSync(["pgrep", "-P", String(spawned[0].pid)]).stdout.toString(), 10)
    return Number.isInteger(pid)
  }, 2000)
  expect(alive(pid)).toBe(true)
  advertiser.stop()
  await Promise.race([spawned[0].exited, Bun.sleep(3000)])
  expect(spawned[0].exitCode).not.toBeNull()
  await until(() => !alive(pid), 2000)
  expect(alive(pid)).toBe(false)
})

test("windowOpensAndClosesTheAdvertisementOnlyWithTls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-bonjour-"))
  const calls: string[] = []
  const fake: Advertiser = {
    start: (a) => calls.push(`start ${a.name} ${a.port} ${a.txtId}`),
    stop: () => calls.push("stop"),
  }
  const store = new Store(":memory:")
  try {
    const withTls = startServer({
      store,
      host: "127.0.0.1",
      port: 0,
      tls: ensureTlsMaterial(dir, { generator: "builtin" }),
      advertise: fake,
    })
    try {
      withTls.pairWindow.open("terminal")
      expect(calls).toEqual([`start ${withTls.service.machine().name} ${withTls.server.port} ${withTls.pairWindow.txtId}`])
      withTls.pairWindow.close("manual")
      expect(calls[1]).toBe("stop")
    } finally {
      withTls.server.stop(true)
    }

    calls.length = 0
    const plain = startServer({ store: new Store(":memory:"), host: "127.0.0.1", port: 0, advertise: fake })
    try {
      plain.pairWindow.open("terminal")
      expect(calls.some((c) => c.startsWith("start"))).toBe(false)
    } finally {
      plain.server.stop(true)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
