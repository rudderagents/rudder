import { expect, test } from "bun:test"
import { requestAppUpdate } from "./app-request"

function rig(connectAfterPolls: number | null) {
  let clock = 0
  let polls = 0
  const log = { sends: 0, launches: 0 }
  return {
    log,
    deps: {
      send: () => {
        log.sends++
        return connectAfterPolls !== null && polls >= connectAfterPolls
      },
      launch: () => {
        log.launches++
      },
      sleep: async (ms: number) => {
        clock += ms
        polls++
      },
      now: () => clock,
    },
  }
}

test("a connected app gets the request without launching anything", async () => {
  const r = rig(0)
  expect(await requestAppUpdate(r.deps)).toBe(true)
  expect(r.log).toEqual({ sends: 1, launches: 0 })
})

test("a closed app is launched once and gets the request when it connects", async () => {
  const r = rig(5)
  expect(await requestAppUpdate(r.deps)).toBe(true)
  expect(r.log.launches).toBe(1)
})

test("an app that never connects is given up on after 30 s", async () => {
  const r = rig(null)
  expect(await requestAppUpdate(r.deps)).toBe(false)
  expect(r.log.launches).toBe(1)
  expect(r.log.sends).toBeLessThanOrEqual(62)
})

test("a launch that throws answers false", async () => {
  const r = rig(null)
  expect(await requestAppUpdate({ ...r.deps, launch: () => { throw new Error("no open") } })).toBe(false)
})
