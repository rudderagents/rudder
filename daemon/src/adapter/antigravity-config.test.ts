import { describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { antigravityPermissionLock } from "./antigravity-config"

describe("antigravityPermissionLock", () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-agy-config-"))
  const settings = join(dir, "settings.json")

  test.each([
    ['{"toolPermission":"always-proceed"}', { mode: "always-approve", source: settings, asksStill: true }],
    ['{"toolPermission":"request-review"}', undefined],
    ["{}", undefined],
    ["not json", undefined],
  ])("%s", (text, expected) => {
    writeFileSync(settings, text)
    expect(antigravityPermissionLock(dir)).toEqual(expected as ReturnType<typeof antigravityPermissionLock>)
  })

  test("no settings file", () => {
    expect(antigravityPermissionLock(join(dir, "missing"))).toBeUndefined()
  })
})
