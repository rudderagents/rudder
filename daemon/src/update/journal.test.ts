import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Journal } from "./journal"

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rudder-update-journal-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test("journal round-trips and corrupt journal reads as null", async () => {
  const j = new Journal(dir)
  expect(await j.read()).toBeNull()
  const e = { target: "1.2.0", from: "1.1.0", stage: "applying" as const, startedAt: 5, attempt: 1, crashes: [] }
  await j.write(e)
  expect(await j.read()).toEqual(e)
  await j.clear()
  expect(await j.read()).toBeNull()
  await mkdir(join(dir, "update"), { recursive: true })
  await writeFile(join(dir, "update/journal.json"), "garbage")
  expect(await j.read()).toBeNull()
  await writeFile(join(dir, "update/journal.json"), '{"target":1}')
  expect(await j.read()).toBeNull()
})
