import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Journal } from "./journal"
import { UpdateStateStore } from "./state"
import { autoUpdateEnvOff, verifyOnStart } from "./verifier"
import { updateCheckEnabled } from "../update-check"

let dir: string
let journal: Journal
let state: UpdateStateStore
const NOW = 2_000_000_000

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rudder-update-verifier-"))
  journal = new Journal(dir)
  state = await UpdateStateStore.open(dir)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const entry = (stage: "applying" | "restarting", crashes: number[] = []) => ({ target: "1.2.0", from: "1.1.0", stage, startedAt: NOW - 5000, attempt: 1, crashes })
const run = (current: string, now = NOW) => verifyOnStart({ journal, state, current, now, listening: true })

test("no journal means none", async () => {
  expect(await run("1.1.0")).toEqual({ kind: "none" })
})

test("restarting journal with matching version records lastUpdate and clears journal", async () => {
  await journal.write(entry("restarting"))
  expect(await run("1.2.0")).toEqual({ kind: "done", from: "1.1.0", to: "1.2.0" })
  expect(state.get().lastUpdate).toEqual({ from: "1.1.0", to: "1.2.0", at: NOW })
  expect(await journal.read()).toBeNull()
})

test("restarting journal with old version counts a failure", async () => {
  await journal.write(entry("restarting"))
  expect(await run("1.1.0")).toEqual({ kind: "failed", reason: "versionMismatch" })
  expect(state.get().failures).toEqual([{ version: "1.2.0", attempts: 1, reason: "versionMismatch", at: NOW, crashTimes: [NOW] }])
  expect(await journal.read()).toBeNull()
  await journal.write(entry("restarting"))
  await run("1.1.0", NOW + 10 * 60_000)
  expect(state.get().failures[0].attempts).toBe(2)
})

test("two crashes within 2 minutes mark failed (crashLoop)", async () => {
  await journal.write(entry("restarting", [NOW - 30_000]))
  expect(await run("1.1.0")).toEqual({ kind: "failed", reason: "crashLoop" })
  expect(state.get().failures[0].reason).toBe("crashLoop")
  // A crash older than the window does not count.
  await journal.write(entry("restarting", [NOW - 10 * 60_000]))
  expect(await run("1.1.0")).toEqual({ kind: "failed", reason: "versionMismatch" })
})

test("applying journal yields reapply and is kept for the coordinator", async () => {
  await journal.write(entry("applying"))
  expect(await run("1.1.0")).toEqual({ kind: "reapply", target: "1.2.0" })
  expect((await journal.read())?.stage).toBe("applying")
})

test("applying journal whose target is already running is cleared", async () => {
  await journal.write(entry("applying"))
  expect(await run("1.2.0")).toEqual({ kind: "none" })
  expect(await journal.read()).toBeNull()
})

test("power loss: corrupt or truncated journal reads as none and never throws", async () => {
  await mkdir(join(dir, "update"), { recursive: true })
  for (const body of ["", "{", "[]", '{"target":1}', '{"target":"1.2.0","from":"1.1.0","stage":"zzz","startedAt":1,"attempt":1,"crashes":[]}']) {
    await writeFile(join(dir, "update", "journal.json"), body)
    expect(await run("1.1.0")).toEqual({ kind: "none" })
  }
})

test("not listening yet leaves the journal alone", async () => {
  await journal.write(entry("restarting"))
  expect(await verifyOnStart({ journal, state, current: "1.2.0", now: NOW, listening: false })).toEqual({ kind: "none" })
  expect(await journal.read()).not.toBeNull()
})

test("RUDDER_AUTO_UPDATE=off disables auto only; RUDDER_UPDATE_CHECK=off disables checks", () => {
  for (const v of ["off", "0", "false", "no", " OFF "]) expect(autoUpdateEnvOff({ RUDDER_AUTO_UPDATE: v })).toBe(true)
  expect(autoUpdateEnvOff({})).toBe(false)
  expect(autoUpdateEnvOff({ RUDDER_AUTO_UPDATE: "on" })).toBe(false)
  expect(autoUpdateEnvOff({ RUDDER_UPDATE_CHECK: "off" })).toBe(false)
  expect(updateCheckEnabled({ RUDDER_AUTO_UPDATE: "off" })).toBe(true)
  expect(updateCheckEnabled({ RUDDER_UPDATE_CHECK: "off" })).toBe(false)
})

test("restarting journal with a newer version than the target counts as landed, not a failure", async () => {
  await journal.write(entry("restarting"))
  expect(await run("1.3.0")).toEqual({ kind: "done", from: "1.1.0", to: "1.3.0" })
  expect(state.get().failures).toEqual([])
  expect(state.get().lastUpdate).toEqual({ from: "1.1.0", to: "1.3.0", at: NOW })
  expect(await journal.read()).toBeNull()
})

const rollbackOf = (from: string) => ({ from, to: "1.1.0", at: NOW - 1000 })
const runRolledBack = (rollback: { from: string; to: string; at: number }) => verifyOnStart({ journal, state, current: "1.1.0", now: NOW, listening: true, rollback })

test("rollback record marks the bad version failed twice and reports rolledBack", async () => {
  const outcome = await runRolledBack(rollbackOf("1.2.0"))
  expect(outcome).toEqual({ kind: "failed", reason: "rolledBack", from: "1.2.0" })
  expect(state.get().failures).toEqual([{ version: "1.2.0", attempts: 2, reason: "rolledBack", at: NOW }])
  expect(state.get().rolledBack).toEqual({ from: "1.2.0", at: NOW })
  // An earlier single failure is raised to the failedTwice gate, not added up past it.
  await state.update((s) => {
    s.failures = [{ version: "1.4.0", attempts: 1, reason: "versionMismatch", at: 1 }]
  })
  await runRolledBack(rollbackOf("1.4.0"))
  expect(state.get().failures.find((f) => f.version === "1.4.0")).toMatchObject({ attempts: 2, reason: "rolledBack" })
})

test("rollback record wins over a journal already settled as done", async () => {
  // 1.3.0 ran long enough for the earlier process to settle `done` and record lastUpdate, then crash-looped.
  await state.update((s) => {
    s.lastUpdate = { from: "1.2.0", to: "1.3.0", at: NOW - 60_000 }
  })
  const outcome = await runRolledBack({ from: "1.3.0", to: "1.2.0", at: NOW - 1000 })
  expect(outcome).toMatchObject({ kind: "failed", reason: "rolledBack", from: "1.3.0" })
  expect(state.get().lastUpdate).toBeNull()
  expect(state.get().rolledBack?.from).toBe("1.3.0")
  expect(state.get().failures[0]).toMatchObject({ version: "1.3.0", attempts: 2, reason: "rolledBack" })
})

test("rollback record leaves a lastUpdate for another version alone", async () => {
  await state.update((s) => {
    s.lastUpdate = { from: "1.0.0", to: "1.1.0", at: NOW - 60_000 }
  })
  await runRolledBack(rollbackOf("1.2.0"))
  expect(state.get().lastUpdate?.to).toBe("1.1.0")
})

test("rollback clears a restarting journal for the bad version", async () => {
  await journal.write(entry("restarting"))
  expect(await runRolledBack(rollbackOf("1.2.0"))).toMatchObject({ kind: "failed", reason: "rolledBack" })
  expect(await journal.read()).toBeNull()
  // A journal for some other target stays.
  await journal.write({ ...entry("applying"), target: "1.9.0" })
  await runRolledBack(rollbackOf("1.2.0"))
  expect((await journal.read())?.target).toBe("1.9.0")
})

test("done clears rolledBack", async () => {
  await runRolledBack(rollbackOf("1.2.0"))
  expect(state.get().rolledBack).not.toBeNull()
  await journal.write({ ...entry("restarting"), target: "1.4.0" })
  expect(await run("1.4.0")).toMatchObject({ kind: "done", to: "1.4.0" })
  expect(state.get().rolledBack).toBeNull()
})
