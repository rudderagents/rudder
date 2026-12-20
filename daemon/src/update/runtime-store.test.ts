import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { armHealthyMarker, healthyDelayMs, RuntimeStore } from "./runtime-store"

let home: string
let store: RuntimeStore
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "rudder-runtime-store-"))
  store = new RuntimeStore(home)
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const info = (version: string) => ({ version, schemaEpoch: 1, sha256: "ab", installedAt: 5 })
const exists = (path: string) => stat(path).then(() => true, () => false)

async function stage(version: string, body = "bin"): Promise<string> {
  const dir = await store.makeStaging()
  await writeFile(join(dir, "rudder"), body)
  await store.install(dir, info(version))
  store.releaseStaging(dir)
  return dir
}

test("install renames staging into runtimes/<v> with runtime.json, replacing an old dir (manual retry over .bad)", async () => {
  await stage("1.2.0", "old")
  await writeFile(join(store.runtimesDir, "1.2.0", ".bad"), "")
  const dir = await stage("1.2.0", "new")
  expect(await exists(dir)).toBe(false)
  expect(await readFile(store.binaryPath("1.2.0"), "utf8")).toBe("new")
  expect(await exists(join(store.runtimesDir, "1.2.0", ".bad"))).toBe(false)
  expect(JSON.parse(await readFile(join(store.runtimesDir, "1.2.0", "runtime.json"), "utf8"))).toEqual(info("1.2.0"))
})

test("switchTo writes previous before current and leaves no tmp files", async () => {
  await store.switchTo("1.3.0", "1.2.0")
  expect(await store.current()).toBe("1.3.0")
  expect(await store.previous()).toBe("1.2.0")
  expect(await readFile(join(store.runtimesDir, "current"), "utf8")).toBe("1.3.0\n")
  expect((await readdir(store.runtimesDir)).filter((n) => n.endsWith(".tmp"))).toEqual([])
})

test("current() returns null for a torn or invalid pointer", async () => {
  await mkdir(store.runtimesDir, { recursive: true })
  expect(await store.current()).toBeNull()
  await writeFile(join(store.runtimesDir, "current"), "1.2.")
  expect(await store.current()).toBeNull()
  await writeFile(join(store.runtimesDir, "current"), "../x\n")
  expect(await store.current()).toBeNull()
})

test("cleanup keeps only current and previous and removes stale staging dirs", async () => {
  for (const v of ["1.0.0", "1.1.0", "1.2.0"]) await stage(v)
  // An orphan from a previous process is not registered in this one.
  await mkdir(join(store.runtimesDir, ".staging-orphan"))
  await store.switchTo("1.2.0", "1.1.0")
  await writeFile(join(store.runtimesDir, "boots.json"), "{}")
  await writeFile(join(store.runtimesDir, "rollback.json"), "{}")
  await store.cleanup(["1.2.0", "1.1.0"])
  expect((await readdir(store.runtimesDir)).sort()).toEqual(["1.1.0", "1.2.0", "boots.json", "current", "previous", "rollback.json"])
})

test("takeRollback reads once then the file is gone", async () => {
  await mkdir(store.runtimesDir, { recursive: true })
  const path = join(store.runtimesDir, "rollback.json")
  await writeFile(path, JSON.stringify({ from: "1.3.0", to: "1.2.0", at: 7 }))
  expect(await store.peekRollback()).toEqual({ from: "1.3.0", to: "1.2.0", at: 7 })
  expect(await exists(path)).toBe(true)
  await store.clearRollback()
  expect(await exists(path)).toBe(false)
  await writeFile(path, JSON.stringify({ from: "1.3.0", to: "1.2.0", at: 7 }))
  expect(await store.takeRollback()).toEqual({ from: "1.3.0", to: "1.2.0", at: 7 })
  expect(await exists(path)).toBe(false)
  expect(await store.takeRollback()).toBeNull()
  await writeFile(path, "{nope")
  expect(await store.takeRollback()).toBeNull()
  expect(await exists(path)).toBe(false)
})

test("binaryPath rejects versions with path segments", () => {
  expect(() => store.binaryPath("../x")).toThrow()
  expect(() => store.binaryPath("1.2")).toThrow()
  expect(store.binaryPath("1.2.3-rc.1")).toBe(join(store.runtimesDir, "1.2.3-rc.1", "rudder"))
  expect(new RuntimeStore(home, { platform: "win32" }).binaryPath("1.2.3")).toEndWith("rudder.exe")
})

test("writeDbEpoch writes one integer line", async () => {
  await store.writeDbEpoch(3)
  expect(await readFile(join(home, "update", "db-epoch"), "utf8")).toBe("3\n")
})

test("armHealthyMarker writes .healthy after the delay and cleans up; cancel stops it", async () => {
  await stage("1.2.0")
  await stage("1.0.0")
  let fire: (() => void) | undefined
  const setTimer = ((fn: () => void) => {
    fire = fn
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>
  }) as unknown as typeof setTimeout
  let healthy!: () => void
  const done = new Promise<void>((r) => (healthy = r))
  armHealthyMarker({ store, version: "1.2.0", keep: async () => ["1.2.0"], setTimer, log: () => {}, onHealthy: healthy })
  expect(await exists(join(store.runtimesDir, "1.2.0", ".healthy"))).toBe(false)
  fire?.()
  await done
  expect(await exists(join(store.runtimesDir, "1.2.0", ".healthy"))).toBe(true)
  expect(await exists(join(store.runtimesDir, "1.0.0"))).toBe(false)

  await stage("1.4.0")
  const cancel = armHealthyMarker({ store, version: "1.4.0", keep: async () => ["1.4.0"], setTimer, log: () => {} })
  cancel()
  fire?.()
  await Bun.sleep(20)
  expect(await exists(join(store.runtimesDir, "1.4.0", ".healthy"))).toBe(false)
})

test("cleanup skips in-flight staging and the installed-but-unswitched version until released", async () => {
  await stage("1.0.0")
  const inFlight = await store.makeStaging()
  const installing = await store.makeStaging()
  await writeFile(join(installing, "rudder"), "bin")
  await store.install(installing, info("1.5.0"))
  await store.cleanup([])
  expect(await exists(inFlight)).toBe(true)
  expect(await exists(join(store.runtimesDir, "1.5.0"))).toBe(true)
  expect(await exists(join(store.runtimesDir, "1.0.0"))).toBe(false)
  store.releaseStaging(inFlight)
  store.releaseStaging(installing)
  await store.cleanup([])
  expect(await exists(inFlight)).toBe(false)
  expect(await exists(join(store.runtimesDir, "1.5.0"))).toBe(false)
})

test("healthy delay override only applies with RUDDER_TLS=0", () => {
  expect(healthyDelayMs({})).toBe(120_000)
  expect(healthyDelayMs({ RUDDER_TEST_HEALTHY_MS: "50" })).toBe(120_000)
  expect(healthyDelayMs({ RUDDER_TLS: "0", RUDDER_TEST_HEALTHY_MS: "50" })).toBe(50)
  expect(healthyDelayMs({ RUDDER_TLS: "0", RUDDER_TEST_HEALTHY_MS: "0" })).toBe(120_000)
})
