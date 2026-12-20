import { expect, test } from "bun:test"
import { decideTurnHealth, type TurnHealthSnapshot } from "./turn-health"

const base: TurnHealthSnapshot = {
  identity: { sessionId: "s", turnId: "t", generation: 0, agentId: "codex" },
  lastCheckAt: 0, waiting: false, openTools: 0, openBackground: 0, pendingFinalization: false, transport: "unknown",
}

test("a turn without terminal evidence goes on", () => {
  for (const patch of [{}, { waiting: true }, { openTools: 1 }, { openBackground: 1 }, { pendingFinalization: true }]) {
    expect(decideTurnHealth({ ...base, ...patch })).toBe("continue")
  }
})

test("confirmed terminal can finish, confirmed closed transport can fail", () => {
  expect(decideTurnHealth({ ...base, transport: "closed" })).toBe("fail_transport")
  expect(decideTurnHealth({ ...base, terminalStatus: "completed", transport: "closed" })).toBe("finish_terminal")
})

test("known terminal keeps local drain alive after pipe closure", () => {
  expect(decideTurnHealth({ ...base, terminalStatus: "completed", pendingFinalization: true, transport: "closed" })).toBe("continue")
})

test("open background work never vetoes a closed transport", () => {
  expect(decideTurnHealth({ ...base, openBackground: 1, transport: "closed" })).toBe("fail_transport")
  expect(decideTurnHealth({ ...base, openBackground: 1, openTools: 1, waiting: true, transport: "closed" })).toBe("fail_transport")
})
