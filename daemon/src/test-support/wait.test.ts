import { expect, test } from "bun:test"
import { timingScale } from "./wait"

test("waitForScalesItsTimeoutOnCI", () => {
  expect(timingScale({})).toBe(1)
  expect(timingScale({ CI: "true" })).toBe(3)
  expect(timingScale({ CI: "true", RUDDER_TEST_TIMING_SCALE: "2" })).toBe(2)
  expect(timingScale({ RUDDER_TEST_TIMING_SCALE: "nope" })).toBe(1)
})
