import { expect, test } from "bun:test"
import { createIsServiceOwner } from "./service-owner"

const base = { env: {}, execPath: "/opt/homebrew/Cellar/rudder/1.2.0/bin/rudder", realpath: async (p: string) => (p === "/opt/homebrew/bin/rudder" ? "/opt/homebrew/Cellar/rudder/1.2.0/bin/rudder" : p) }

test("macOS: owner when a plist argument resolves to this executable", async () => {
  const own = createIsServiceOwner({ ...base, platform: "darwin", readServiceArguments: async () => ["/bin/zsh", "-lic", 'exec "$@"', "rudder-service", "/opt/homebrew/bin/rudder"] })
  expect(await own()).toBe(true)
  const other = createIsServiceOwner({ ...base, platform: "darwin", readServiceArguments: async () => ["/Applications/Rudder.app/Contents/MacOS/rudder"] })
  expect(await other()).toBe(false)
  expect(await createIsServiceOwner({ ...base, platform: "darwin", readServiceArguments: async () => null })()).toBe(false)
  expect(await createIsServiceOwner({ ...base, platform: "darwin", readServiceArguments: async () => { throw new Error("x") } })()).toBe(false)
})

test("Linux needs INVOCATION_ID, Windows is always the owner", async () => {
  const read = async () => null
  expect(await createIsServiceOwner({ ...base, platform: "linux", readServiceArguments: read })()).toBe(false)
  expect(await createIsServiceOwner({ ...base, platform: "linux", env: { INVOCATION_ID: "abc" }, readServiceArguments: read })()).toBe(true)
  expect(await createIsServiceOwner({ ...base, platform: "win32", readServiceArguments: read })()).toBe(true)
})
