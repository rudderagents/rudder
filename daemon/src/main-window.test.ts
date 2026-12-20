import { expect, test } from "bun:test"
import { shouldOpenWindowAtStart } from "./cli"

test("backgroundDaemonOpensNoWindow", () => {
  expect(shouldOpenWindowAtStart(false)).toBe(false)
  expect(shouldOpenWindowAtStart(true)).toBe(true)
})
