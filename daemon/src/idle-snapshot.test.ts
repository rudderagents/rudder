import { expect, test } from "bun:test"
import { FAKE_SPEC } from "./adapter/fake"
import type { AgentAdapter, BackgroundTask } from "./adapter/types"
import { SessionService } from "./session-service"
import { Store } from "./store"
import { isIdle, isQuiet } from "./update/idle"

const MIN = 60_000

function make() {
  const store = new Store(":memory:")
  const adapter: AgentAdapter = {
    spec: { id: "claude", label: "Claude Code", transport: "fake", experimental: false, capabilities: FAKE_SPEC.capabilities },
    reply: async () => {},
  }
  const service = new SessionService(store, adapter, () => {}, {})
  const row = store.createSession({})
  const tasks = (list: BackgroundTask[]) =>
    (service as unknown as { ctx: { backgroundTasks: Map<string, BackgroundTask[]> } }).ctx.backgroundTasks.set(row.id, list)
  return { store, service, row, tasks }
}
const task = (id: string, status: BackgroundTask["status"]): BackgroundTask => ({ id, kind: "command", title: id, startedAt: 1, status })

test("idleSnapshot counts running background tasks and a schedule due in 9 minutes", () => {
  const { store, service, row, tasks } = make()
  const now = 1_000_000_000
  tasks([task("a", "running"), task("b", "running"), task("c", "done")])
  store.insertScheduled({ id: "s1", session_id: row.id, text: "x", fire_at: now + 9 * MIN })
  const snap = service.idleSnapshot(now)
  expect(snap).toEqual({ runningTurns: 0, pendingApprovals: 0, backgroundTasks: 2, scheduledWithin10Min: 1, lastInterestAt: null })
  expect(isIdle(snap)).toBe(false)
})

test("a schedule due in 11 minutes does not count", () => {
  const { store, service, row } = make()
  const now = 1_000_000_000
  store.insertScheduled({ id: "s1", session_id: row.id, text: "x", fire_at: now + 11 * MIN })
  const snap = service.idleSnapshot(now)
  expect(snap.scheduledWithin10Min).toBe(0)
  expect(isIdle(snap)).toBe(true)
})

test("isQuiet false when interest.set arrived 14 minutes ago, true at 15", () => {
  const { service } = make()
  const now = 1_000_000_000
  expect(isQuiet(service.idleSnapshot(now), now)).toBe(true)
  service.noteInterest(now - 14 * MIN)
  expect(isQuiet(service.idleSnapshot(now), now)).toBe(false)
  service.noteInterest(now - 15 * MIN)
  expect(isQuiet(service.idleSnapshot(now), now)).toBe(true)
})
