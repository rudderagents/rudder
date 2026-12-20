import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { UpdateStateStore } from "./state"

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rudder-update-state-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test("first open creates installId and defaults to auto on", async () => {
  const s = await UpdateStateStore.open(dir)
  expect(s.get().installId).toMatch(/^[0-9a-f-]{36}$/)
  expect(s.get().auto).toBe(true)
  expect(s.get().control.autoUpdateEnabled).toBe(true)
  expect((await stat(join(dir, "update/state.json"))).mode & 0o777).toBe(0o600)
  expect((await stat(join(dir, "update"))).mode & 0o777).toBe(0o700)
})

test("installId and changes survive reopen", async () => {
  const a = await UpdateStateStore.open(dir)
  await a.update((s) => {
    s.auto = false
    s.maxSerial = 7
  })
  const b = await UpdateStateStore.open(dir)
  expect(b.get().installId).toBe(a.get().installId)
  expect(b.get().auto).toBe(false)
  expect(b.get().maxSerial).toBe(7)
})

test("corrupt state file reads as defaults without throwing", async () => {
  await mkdir(join(dir, "update"), { recursive: true })
  await writeFile(join(dir, "update/state.json"), "{not json")
  const s = await UpdateStateStore.open(dir)
  expect(s.get().auto).toBe(true)
  expect(JSON.parse(await readFile(join(dir, "update/state.json"), "utf8")).installId).toBe(s.get().installId)
})

test("keeps only the last 10 push records", async () => {
  const s = await UpdateStateStore.open(dir)
  await s.update((st) => {
    for (let i = 0; i < 15; i++) st.pushes.push({ version: `1.0.${i}`, sent: 1, firstAt: i })
  })
  expect(s.get().pushes.length).toBe(10)
  expect(s.get().pushes[0]?.version).toBe("1.0.5")
  expect((await UpdateStateStore.open(dir)).get().pushes.length).toBe(10)
})

test("concurrent updates are serialized (last write contains both changes)", async () => {
  const s = await UpdateStateStore.open(dir)
  await Promise.all([
    s.update((st) => {
      st.maxSerial = 3
    }),
    s.update((st) => {
      st.backoffStep = 2
    }),
  ])
  const onDisk = JSON.parse(await readFile(join(dir, "update/state.json"), "utf8"))
  expect(onDisk.maxSerial).toBe(3)
  expect(onDisk.backoffStep).toBe(2)
})

test("a throwing patch leaves state unchanged and later updates still work", async () => {
  const s = await UpdateStateStore.open(dir)
  await expect(
    s.update((st) => {
      st.maxSerial = 9
      throw new Error("boom")
    }),
  ).rejects.toThrow("boom")
  expect(s.get().maxSerial).toBe(0)
  await s.update((st) => {
    st.maxSerial = 1
  })
  expect(s.get().maxSerial).toBe(1)
})

test("available round-trips and a malformed one reads as null", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rudder-update-available-"))
  try {
    const store = await UpdateStateStore.open(dir)
    expect(store.get().available).toBeNull()
    await store.update((s) => {
      s.available = { version: "1.2.0", level: "critical" }
    })
    expect((await UpdateStateStore.open(dir)).get().available).toEqual({ version: "1.2.0", level: "critical" })
    await Bun.write(join(dir, "update", "state.json"), JSON.stringify({ ...store.get(), available: { version: 3, level: "x" } }))
    expect((await UpdateStateStore.open(dir)).get().available).toBeNull()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("rolledBack round-trips and a malformed one reads as null", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rudder-update-rolledback-"))
  try {
    const store = await UpdateStateStore.open(dir)
    expect(store.get().rolledBack).toBeNull()
    await store.update((s) => {
      s.rolledBack = { from: "1.3.0", at: 5 }
    })
    expect((await UpdateStateStore.open(dir)).get().rolledBack).toEqual({ from: "1.3.0", at: 5 })
    await Bun.write(join(dir, "update", "state.json"), JSON.stringify({ ...store.get(), rolledBack: { from: 3 } }))
    expect((await UpdateStateStore.open(dir)).get().rolledBack).toBeNull()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
