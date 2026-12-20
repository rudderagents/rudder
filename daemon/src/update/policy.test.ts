import { describe, expect, test } from "bun:test"
import type { RudderdRelease } from "./manifest"
import { decide, manualGate, rolloutBucket, type PolicyInput } from "./policy"

const rel = (over: Partial<RudderdRelease> = {}): RudderdRelease => ({
  version: "1.2.0",
  protocol: 1,
  protocolMin: 1,
  artifacts: {},
  schemaEpoch: 0,
  level: "normal",
  summary: {},
  notes: {},
  rollout: { percent: 100, halted: false },
  ...over,
})
const base: PolicyInput = {
  current: "1.1.0",
  release: rel(),
  control: { autoUpdateEnabled: true },
  auto: true,
  envAutoOff: false,
  channel: "app-managed",
  installId: "install-1",
  failures: [],
  localSchemaEpoch: 0,
  platform: "darwin",
  windowsEnabled: false,
}

describe("decide", () => {
  const rows: Array<[string, Partial<PolicyInput>, object]> = [
    ["no release", { release: null }, { action: "none" }],
    ["same version", { release: rel({ version: "1.1.0" }) }, { action: "none" }],
    ["older version never downgrades", { release: rel({ version: "1.0.9" }) }, { action: "none" }],
    ["schema epoch behind", { release: rel({ schemaEpoch: -1 }), localSchemaEpoch: 0 }, { action: "remind", blockedBy: "schemaEpoch" }],
    ["halted", { release: rel({ rollout: { percent: 100, halted: true } }) }, { action: "remind", blockedBy: "halted" }],
    ["control off", { control: { autoUpdateEnabled: false } }, { action: "remind", blockedBy: "control" }],
    ["user auto off", { auto: false }, { action: "remind", blockedBy: "autoOff" }],
    ["env auto off", { envAutoOff: true }, { action: "remind", blockedBy: "autoOff" }],
    ["unmanaged", { channel: "unmanaged" }, { action: "remind", blockedBy: "unmanaged" }],
    ["failed twice", { failures: [{ version: "1.2.0", attempts: 2, reason: "x", at: 1 }] }, { action: "remind", blockedBy: "failedTwice" }],
    ["failed once still auto", { failures: [{ version: "1.2.0", attempts: 1, reason: "x", at: 1 }] }, { action: "auto" }],
    ["failure on other version ignored", { failures: [{ version: "1.1.5", attempts: 3, reason: "x", at: 1 }] }, { action: "auto" }],
    ["windows without windows.enabled", { platform: "win32", channel: "launcher" }, { action: "remind", blockedBy: "windowsOff" }],
    ["windows with windows.enabled", { platform: "win32", channel: "launcher", windowsEnabled: true }, { action: "auto" }],
    ["windowsOff ranks before failedTwice", { platform: "win32", failures: [{ version: "1.2.0", attempts: 2, reason: "x", at: 1 }] }, { action: "remind", blockedBy: "windowsOff" }],
    ["not in rollout", { release: rel({ rollout: { percent: 0, halted: false } }) }, { action: "remind", blockedBy: "notInRollout" }],
    ["normal auto needs quiet", {}, { action: "auto", level: "normal", needsQuiet: true }],
    ["important auto needs quiet", { release: rel({ level: "important" }) }, { action: "auto", needsQuiet: true }],
    ["critical auto skips quiet", { release: rel({ level: "critical" }) }, { action: "auto", needsQuiet: false }],
  ]
  for (const [name, over, expected] of rows) {
    test(name, () => expect(decide({ ...base, ...over })).toMatchObject(expected))
  }

  test("critical is never auto-applied when the user turned auto off", () => {
    expect(decide({ ...base, auto: false, release: rel({ level: "critical" }) })).toMatchObject({ action: "remind", blockedBy: "autoOff" })
  })
  test("important and critical ignore rollout percent 0", () => {
    for (const level of ["important", "critical"] as const) {
      expect(decide({ ...base, release: rel({ level, rollout: { percent: 0, halted: false } }) })).toMatchObject({ action: "auto" })
    }
  })
})

describe("manualGate", () => {
  test("halted blocks manual too; control=false does not", () => {
    expect(manualGate({ ...base, release: rel({ rollout: { percent: 100, halted: true } }) })).toEqual({ ok: false, reason: "halted" })
    expect(manualGate({ ...base, control: { autoUpdateEnabled: false } }).ok).toBe(true)
  })
  test("windows without windows.enabled stays manually updatable (D11)", () => {
    expect(manualGate({ ...base, platform: "win32", windowsEnabled: false })).toEqual({ ok: true, target: "1.2.0" })
  })
  test("schema epoch, unmanaged and up-to-date are refused; failedTwice and rollout are allowed", () => {
    expect(manualGate({ ...base, release: rel({ schemaEpoch: 0 }), localSchemaEpoch: 1 })).toEqual({ ok: false, reason: "schemaEpoch" })
    expect(manualGate({ ...base, channel: "unmanaged" })).toEqual({ ok: false, reason: "unmanaged" })
    expect(manualGate({ ...base, release: null })).toEqual({ ok: false, reason: "upToDate" })
    expect(
      manualGate({ ...base, failures: [{ version: "1.2.0", attempts: 2, reason: "x", at: 1 }], release: rel({ rollout: { percent: 0, halted: false } }) }),
    ).toEqual({ ok: true, target: "1.2.0" })
  })
})

describe("rolloutBucket", () => {
  test("is stable and spreads (1000 ids, each decile 60..140)", () => {
    expect(rolloutBucket("a", "1.2.0")).toBe(rolloutBucket("a", "1.2.0"))
    const deciles = new Array(10).fill(0)
    for (let i = 0; i < 1000; i++) {
      const bucket = rolloutBucket(`id-${i}`, "1.2.0")
      expect(bucket).toBeGreaterThanOrEqual(0)
      expect(bucket).toBeLessThan(100)
      deciles[Math.floor(bucket / 10)]++
    }
    for (const count of deciles) {
      expect(count).toBeGreaterThanOrEqual(60)
      expect(count).toBeLessThanOrEqual(140)
    }
  })
})
