import { describe, expect, test } from "bun:test"
import { appVersion, crashOnStartRequested, RELEASE_VERSION } from "./config"

describe("test-only version switches", () => {
  test("baked test version only applies with RUDDER_TLS=0", () => {
    expect(appVersion({}, "9.9.9")).toBe(RELEASE_VERSION)
    expect(appVersion({ RUDDER_TLS: "0" }, "9.9.9")).toBe("9.9.9")
    expect(appVersion({ RUDDER_TLS: "0" }, "bad")).toBe(RELEASE_VERSION)
  })
  test("env override beats the baked version", () => {
    expect(appVersion({ RUDDER_TLS: "0", RUDDER_TEST_VERSION: "2.0.0" }, "9.9.9")).toBe("2.0.0")
    expect(appVersion({ RUDDER_TEST_VERSION: "2.0.0" }, undefined)).toBe(RELEASE_VERSION)
  })
  test("release version is bumped past 1.1.0", () => {
    expect(RELEASE_VERSION).toBe("1.1.3")
  })
  test("crash switch matches only its own version", () => {
    expect(crashOnStartRequested({ RUDDER_TLS: "0", RUDDER_TEST_CRASH_ON_START: "1.3.0" }, "1.3.0")).toBe(true)
    expect(crashOnStartRequested({ RUDDER_TLS: "0", RUDDER_TEST_CRASH_ON_START: "1.3.0" }, "1.2.0")).toBe(false)
    expect(crashOnStartRequested({ RUDDER_TEST_CRASH_ON_START: "1.3.0" }, "1.3.0")).toBe(false)
    expect(crashOnStartRequested({ RUDDER_TLS: "0" }, "1.3.0")).toBe(false)
  })
})
