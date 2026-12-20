import { expect, test } from "bun:test"
import { PairEvents } from "./pair-events"
import { PAIR_WINDOW_MS, PairWindow } from "./pair-window"

function make() {
  let now = 1_000
  let fire: (() => void) | null = null
  const events = new PairEvents()
  const window = new PairWindow({
    events,
    now: () => now,
    schedule: (fn) => {
      fire = fn
      return () => {
        if (fire === fn) fire = null
      }
    },
  })
  return { events, window, advance: (ms: number) => (now += ms), expire: () => fire?.() }
}

test("openingTwiceExtendsAndKeepsTheTxtId", () => {
  const { events, window, advance } = make()
  const first = window.open("terminal")
  const id = window.txtId
  expect(id).toMatch(/^[0-9a-f]{8}$/)
  advance(60_000)
  const second = window.open("menubar")
  expect(second.expiresAt).toBe(61_000 + PAIR_WINDOW_MS)
  expect(window.txtId).toBe(id)
  expect(window.generation).toBe(1)
  expect(events.after(0).filter((e) => e.kind === "window").map((e) => e.open)).toEqual([true, true])
  expect(first.opener).toBe("terminal")
})

test("windowExpiresOnItsOwnAndSaysSo", () => {
  const { events, window, expire } = make()
  const heard: boolean[] = []
  window.onChange((state) => heard.push(state.open))
  window.open("onboarding")
  expire()
  expect(window.state()).toEqual({ open: false, expiresAt: null, opener: null })
  expect(window.txtId).toBeNull()
  expect(events.after(0).at(-1)).toMatchObject({ kind: "window", open: false, expiresAt: null, reason: "expired" })
  expect(heard).toEqual([true, false])
})

test("aFreshOpenWhileOpenIsANewWindow", () => {
  const { events, window, advance } = make()
  const closing: string[] = []
  window.onClosing((reason) => closing.push(reason))
  window.open("menubar")
  const id = window.txtId
  advance(60_000)
  const fresh = window.open("terminal", { fresh: true })
  expect(window.txtId).toMatch(/^[0-9a-f]{8}$/)
  expect(window.txtId).not.toBe(id)
  expect(window.generation).toBe(2)
  expect(closing).toEqual(["renewed"])
  expect(fresh).toEqual({ open: true, expiresAt: 61_000 + PAIR_WINDOW_MS, opener: "terminal" })
  expect(events.after(0).filter((e) => e.kind === "window").map((e) => e.open)).toEqual([true, true])
})

test("aFreshOpenOnAClosedWindowIsAnOrdinaryOpening", () => {
  const { window } = make()
  const closing: string[] = []
  window.onClosing((reason) => closing.push(reason))
  window.open("terminal", { fresh: true })
  expect(window.generation).toBe(1)
  expect(closing).toEqual([])
})

test("reopeningAfterCloseIsANewGeneration", () => {
  const { window } = make()
  window.open("terminal")
  const id = window.txtId
  window.close("manual")
  window.open("terminal")
  expect(window.generation).toBe(2)
  expect(window.txtId).not.toBe(id)
})

test("closingAClosedWindowSaysNothing", () => {
  const { events, window } = make()
  window.close("manual")
  expect(events.after(0)).toEqual([])
})
