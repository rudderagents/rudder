import { expect, test } from "bun:test"
import { launcherEnv } from "./launcher-env"

test("launcherEnv is null without RUDDER_LAUNCHER or with an unsupported ABI", () => {
  expect(launcherEnv({})).toBeNull()
  expect(launcherEnv({ RUDDER_LAUNCHER: "rudder", RUDDER_LAUNCHER_ABI: "1" })).toBeNull()
  expect(launcherEnv({ RUDDER_LAUNCHER: "/opt/rudder", RUDDER_LAUNCHER_ABI: "2" })).toBeNull()
  expect(launcherEnv({ RUDDER_LAUNCHER: "/opt/rudder" })).toBeNull()
})

test("launcherEnv reads source and seed", () => {
  expect(launcherEnv({ RUDDER_LAUNCHER: "/opt/rudder", RUDDER_LAUNCHER_ABI: "1", RUDDER_RUNTIME_SOURCE: "current", RUDDER_LAUNCHER_SEED: "/opt/seed" })).toEqual({
    launcher: "/opt/rudder",
    abi: 1,
    source: "current",
    seed: "/opt/seed",
  })
  expect(launcherEnv({ RUDDER_LAUNCHER: "/opt/rudder", RUDDER_LAUNCHER_ABI: "1", RUDDER_RUNTIME_SOURCE: "seed", RUDDER_LAUNCHER_SEED: "rel" })).toEqual({
    launcher: "/opt/rudder",
    abi: 1,
    source: "seed",
    seed: null,
  })
})
