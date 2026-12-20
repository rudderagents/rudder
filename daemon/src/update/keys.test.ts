import { expect, test } from "bun:test"
import { updateOverrideWarnings } from "./keys"

test("no override, no warning", () => {
  expect(updateOverrideWarnings({})).toEqual([])
  expect(updateOverrideWarnings({ RUDDER_UPDATE_PUBKEYS: "  " })).toEqual([])
})

test("each active override is named once", () => {
  const warnings = updateOverrideWarnings({
    RUDDER_UPDATE_PUBKEYS: "abc",
    RUDDER_UPDATE_MANIFEST_URL: "http://127.0.0.1:1/manifest.json",
    RUDDER_UPDATE_FORMULA_URL: "http://127.0.0.1:1/rudder.rb",
  })
  expect(warnings).toHaveLength(3)
  expect(warnings[0]).toContain("RUDDER_UPDATE_PUBKEYS")
  expect(warnings[1]).toContain("RUDDER_UPDATE_MANIFEST_URL")
  expect(warnings[2]).toContain("RUDDER_UPDATE_FORMULA_URL")
})

test("RUDDER_UPDATE_TEAM_ID is an override and expectedTeamId falls back to the pinned team", async () => {
  const { expectedTeamId, APPLE_TEAM_ID, WINDOWS_PUBLISHER_THUMBPRINTS } = await import("./keys")
  expect(APPLE_TEAM_ID).toBe("RU6YBAV7ZA")
  expect(expectedTeamId({})).toBe("RU6YBAV7ZA")
  expect(expectedTeamId({ RUDDER_UPDATE_TEAM_ID: "  " })).toBe("RU6YBAV7ZA")
  expect(expectedTeamId({ RUDDER_UPDATE_TEAM_ID: "-" })).toBe("-")
  expect(updateOverrideWarnings({ RUDDER_UPDATE_TEAM_ID: "-" })).toHaveLength(1)
  expect(WINDOWS_PUBLISHER_THUMBPRINTS).toEqual([])
})
