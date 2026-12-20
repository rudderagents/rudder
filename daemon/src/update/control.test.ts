import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DaemonDiagnosticLog } from "../diagnostics-log"
import { parseControlFrame, UPDATE_CONTROL_METHODS as PROTOCOL_METHODS } from "../protocol"
import type { Channel } from "./channels"
import { UpdateControl, UPDATE_CONTROL_METHODS, type ControlCoordinator } from "./control"
import { UpdateCoordinator } from "./coordinator"
import type { DrainGate } from "./drain-gate"
import { Journal } from "./journal"
import type { ReleaseSource } from "./release-source"
import { UpdateStateStore } from "./state"
import type { UpdateStatus } from "./types"

const phone = { deviceId: "dev-phone", kind: "phone" }
let dir: string
let clock = 1_000_000
let log: DaemonDiagnosticLog

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rudder-update-control-"))
  clock = 1_000_000
  log = new DaemonDiagnosticLog()
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function realCoordinator() {
  const channel: Channel = { kind: "homebrew", detect: () => true, canApply: async () => ({ ok: true }), apply: async () => ({ kind: "applied" }), manualCommand: () => "brew upgrade rudder" }
  const source = { current: () => null, cachedWithin: () => null, check: async () => ({ kind: "unchanged" }) } as unknown as ReleaseSource
  const drain = { drain: async () => "drained", release() {}, held: () => false } as unknown as DrainGate
  return new UpdateCoordinator({
    current: "1.0.0",
    state: await UpdateStateStore.open(dir),
    journal: new Journal(dir),
    source,
    channel,
    drain,
    idle: () => ({ runningTurns: 0, pendingApprovals: 0, backgroundTasks: 0, scheduledWithin10Min: 0, lastInterestAt: null }),
    localSchemaEpoch: () => 0,
    envAutoOff: false,
    checkEnabled: false,
    onStatus() {},
    onRestarting: async () => {},
    onRemind() {},
  })
}

function spy() {
  const calls: { fn: string; args: unknown[] }[] = []
  const status = { phase: "idle" } as UpdateStatus
  const co: ControlCoordinator = {
    status: () => status,
    checkNow: async (...args: unknown[]) => (calls.push({ fn: "checkNow", args }), status),
    applyNow: async (...args: unknown[]) => (calls.push({ fn: "applyNow", args }), { accepted: true as const }),
    setAuto: async (...args: unknown[]) => (calls.push({ fn: "setAuto", args }), status),
    cancelManual: async (...args: unknown[]) => (calls.push({ fn: "cancelManual", args }), status),
  } as ControlCoordinator
  return { co, calls }
}

test("update.status shape is frozen", async () => {
  const control = new UpdateControl({ coordinator: await realCoordinator(), log })
  expect(Object.keys((await control.handle("update.status", {}, phone)) as object).sort()).toMatchSnapshot()
})

test("the method set is frozen and shared with the frame parser", () => {
  expect([...UPDATE_CONTROL_METHODS]).toEqual(["update.status", "update.apply", "update.check", "update.setAuto", "update.cancel"])
  expect(PROTOCOL_METHODS).toBe(UPDATE_CONTROL_METHODS)
})

test("apply ignores params: a version or url never reaches the coordinator", async () => {
  const { co, calls } = spy()
  const control = new UpdateControl({ coordinator: co, log })
  await control.handle("update.apply", { version: "9.9.9", url: "https://evil.example/x.tgz", command: "rm -rf /" }, phone)
  expect(calls).toEqual([{ fn: "applyNow", args: [] }])
  await control.handle("update.cancel", { version: "9.9.9" }, phone)
  expect(calls.at(-1)).toEqual({ fn: "cancelManual", args: [] })
})

test("a refused apply or a failed check does not use up the minute", async () => {
  const { co } = spy()
  let accept = false
  co.applyNow = async () => (accept ? { accepted: true as const } : { accepted: false as const, reason: "upToDate" })
  let failCheck = true
  co.checkNow = async () => {
    if (failCheck) throw new Error("offline")
    return { phase: "idle" } as UpdateStatus
  }
  const control = new UpdateControl({ coordinator: co, log, now: () => clock })
  expect(await control.handle("update.apply", {}, phone)).toEqual({ accepted: false, reason: "upToDate" })
  accept = true
  expect(await control.handle("update.apply", {}, phone)).toEqual({ accepted: true })
  await expect(control.handle("update.apply", {}, phone)).rejects.toMatchObject({ code: "rate_limited" })
  await expect(control.handle("update.check", {}, phone)).rejects.toThrow("offline")
  failCheck = false
  await control.handle("update.check", {}, phone)
  await expect(control.handle("update.check", {}, phone)).rejects.toMatchObject({ code: "rate_limited" })
})

test("two simultaneous applies: the second is limited while the first is in flight", async () => {
  const { co } = spy()
  let release!: () => void
  co.applyNow = () => new Promise((res) => (release = () => res({ accepted: true as const })))
  const control = new UpdateControl({ coordinator: co, log, now: () => clock })
  const first = control.handle("update.apply", {}, phone)
  await expect(control.handle("update.apply", {}, phone)).rejects.toMatchObject({ code: "rate_limited" })
  release()
  await first
})

test("apply and check are limited to 1 per minute per computer", async () => {
  const { co } = spy()
  const control = new UpdateControl({ coordinator: co, log, now: () => clock })
  await control.handle("update.apply", {}, phone)
  // Another device on the same computer shares the window.
  await expect(control.handle("update.apply", {}, { deviceId: "dev-mac", kind: "mac" })).rejects.toMatchObject({ code: "rate_limited" })
  await control.handle("update.check", {}, phone)
  await expect(control.handle("update.check", {}, phone)).rejects.toMatchObject({ code: "rate_limited" })
  clock += 59_999
  await expect(control.handle("update.apply", {}, phone)).rejects.toMatchObject({ code: "rate_limited" })
  clock += 1
  await control.handle("update.apply", {}, phone)
  // status, setAuto and cancel are never limited.
  for (let i = 0; i < 5; i++) {
    await control.handle("update.status", {}, phone)
    await control.handle("update.cancel", {}, phone)
    await control.handle("update.setAuto", { enabled: i % 2 === 0 }, phone)
  }
})

test("watch callers are refused", async () => {
  const { co, calls } = spy()
  const control = new UpdateControl({ coordinator: co, log })
  for (const method of UPDATE_CONTROL_METHODS) {
    await expect(control.handle(method, { enabled: true }, { deviceId: "w", kind: "watch" })).rejects.toMatchObject({ code: "forbidden" })
  }
  expect(calls).toEqual([])
})

test("update.cancel is in the frozen method set and takes no params", async () => {
  expect(UPDATE_CONTROL_METHODS).toContain("update.cancel")
  const { co, calls } = spy()
  await new UpdateControl({ coordinator: co, log }).handle("update.cancel", { anything: 1 }, phone)
  expect(calls).toEqual([{ fn: "cancelManual", args: [] }])
})

test("setAuto needs a boolean and unknown methods are refused", async () => {
  const { co } = spy()
  const control = new UpdateControl({ coordinator: co, log })
  await expect(control.handle("update.setAuto", { enabled: "yes" }, phone)).rejects.toMatchObject({ code: "invalid" })
  await expect(control.handle("update.install", {}, phone)).rejects.toMatchObject({ code: "unknown_method" })
})

test("every call writes one diagnostics line", async () => {
  const { co } = spy()
  const control = new UpdateControl({ coordinator: co, log, now: () => clock })
  await control.handle("update.status", {}, phone)
  await control.handle("update.apply", {}, phone)
  await control.handle("update.apply", {}, phone).catch(() => {})
  const lines = log.recent().filter((e) => e.cat === "update")
  expect(lines.length).toBe(3)
  expect(lines[0]!.msg).toContain("update.status by dev-phone")
  expect(lines[1]!.msg).toContain("update.apply by dev-phone -> accepted")
  expect(lines[2]!.msg).toContain("rate_limited")
})

test("parseControlFrame accepts any integer v for the five methods and nothing else", () => {
  const f = (o: object) => JSON.stringify(o)
  for (const v of [0, 1, 2, 99, -1]) expect(parseControlFrame(f({ v, id: "a", type: "invoke", method: "update.status" }))?.method).toBe("update.status")
  expect(parseControlFrame(f({ v: 1.5, id: "a", type: "invoke", method: "update.status" }))).toBeNull()
  expect(parseControlFrame(f({ v: "2", id: "a", type: "invoke", method: "update.status" }))).toBeNull()
  expect(parseControlFrame(f({ v: 2, id: "a", type: "invoke", method: "session.list" }))).toBeNull()
  expect(parseControlFrame(f({ v: 2, id: "a", type: "invoke", method: "update.install" }))).toBeNull()
  expect(parseControlFrame(f({ v: 2, id: "a", type: "event", method: "update.status" }))).toBeNull()
  expect(parseControlFrame(f({ v: 2, id: "", type: "invoke", method: "update.status" }))).toBeNull()
  expect(parseControlFrame("not json update.status")).toBeNull()
})
