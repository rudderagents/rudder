import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { type MessageRow, Store, messagePublic } from "./store"

test("each original prompt owns its durable outcome and revision", () => {
  const store = new Store(":memory:")
  const session = store.createSession({ agent: "fake" })
  const prompt = store.insertMessage({ id: "p", session_id: session.id, kind: "text", role: "user", text: "merge", created_at: 1 })
  const turn = store.createTurn(session.id, prompt.id)
  const outcome = { phase: "interrupted" as const, endedAt: 2, termination: { cause: "daemon_shutdown" as const, requestedAt: 2 } }
  store.setTurnOutcome(turn.id, outcome)
  const patched = store.getMessage(prompt.id)!
  expect(messagePublic(patched)).toMatchObject({ turnEnd: { id: turn.id, revision: 1, outcome } })
  expect(patched.rev).toBeGreaterThan(prompt.rev ?? 0)
  store.setTurnOutcome(turn.id, outcome)
  expect(store.getMessage(prompt.id)!.rev).toBe(patched.rev)
  store.db.close()
})

test("prompt patch and outcome roll back together", () => {
  const store = new Store(":memory:")
  const session = store.createSession({ agent: "fake" })
  store.insertMessage({ id: "p", session_id: session.id, kind: "text", role: "user", text: "merge", created_at: 1 })
  const turn = store.createTurn(session.id, "p")
  store.db.exec("CREATE TRIGGER reject_prompt BEFORE UPDATE OF payload ON messages BEGIN SELECT RAISE(ABORT, 'injected'); END")
  expect(() => store.setTurnOutcome(turn.id, { phase: "done", endedAt: 2 })).toThrow("injected")
  expect(store.getTurn(turn.id)!.outcome).toBeNull()
  store.db.close()
})

test("historical and newer outcomes remain separate across a reopen", () => {
  const directory = mkdtempSync(join(tmpdir(), "rudder-outcome-"))
  try {
    const path = join(directory, "store.sqlite")
    const first = new Store(path)
    const session = first.createSession({ agent: "fake" })
    first.insertMessage({ id: "old", session_id: session.id, role: "user", kind: "text", text: "old", created_at: 1 })
    const old = first.createTurn(session.id, "old")
    first.advanceTurn(old.id, "done")
    first.db.query("UPDATE session_turns SET outcome = ? WHERE id = ?").run(JSON.stringify({ phase: "interrupted", endedAt: 2 }), old.id)
    first.insertMessage({ id: "new", session_id: session.id, role: "user", kind: "text", text: "new", created_at: 2 })
    const next = first.createTurn(session.id, "new")
    first.advanceTurn(next.id, "done")
    first.setTurnOutcome(next.id, { phase: "done", endedAt: 3 })
    // Simulate a pre-user_version database so reopen exercises one-time outcome backfill.
    first.db.exec("PRAGMA user_version = 0")
    first.db.close()
    const second = new Store(path)
    expect(messagePublic(second.getMessage("old")!)).toMatchObject({ turnEnd: { id: old.id, outcome: { phase: "interrupted", termination: { cause: "unknown" } } } })
    expect(messagePublic(second.getMessage("new")!)).toMatchObject({ turnEnd: { id: next.id, revision: 1, outcome: { phase: "done" } } })
    second.db.close()
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("agent rows written during a turn carry it as inTurn; the prompt, rows after its end and legacy rows do not", () => {
  const store = new Store(":memory:")
  const session = store.createSession({ agent: "fake" })
  const before = store.insertMessage({ id: "old", session_id: session.id, kind: "text", role: "assistant", text: "legacy", created_at: 1 })
  const prompt = store.insertMessage({ id: "p", session_id: session.id, kind: "text", role: "user", text: "go", created_at: 2 })
  const turn = store.createTurn(session.id, prompt.id)
  store.advanceTurn(turn.id, "running")
  const tool = store.insertMessage({ id: "t", session_id: session.id, kind: "tool", role: "assistant", text: "", payload: JSON.stringify({ id: "t", tool: "Bash", title: "sh", status: "running" }), created_at: 3 })
  const reply = store.insertMessage({ id: "r", session_id: session.id, kind: "text", role: "assistant", text: "done", created_at: 4 })
  store.advanceTurn(turn.id, "done")
  // A later write of the same row keeps the turn it was written in.
  store.insertMessage({ id: "r", session_id: session.id, kind: "text", role: "assistant", text: "done!", created_at: 5 })
  const after = store.insertMessage({ id: "late", session_id: session.id, kind: "text", role: "assistant", text: "late", created_at: 6 })
  expect(messagePublic(tool).inTurn).toBe(turn.id)
  expect(messagePublic(reply).inTurn).toBe(turn.id)
  expect(messagePublic(store.getMessage("r")!).inTurn).toBe(turn.id)
  expect(messagePublic(store.getMessage("p")!).inTurn).toBeUndefined()
  expect(messagePublic(before).inTurn).toBeUndefined()
  expect(messagePublic(after).inTurn).toBeUndefined()
  store.db.close()
})

test("an agent row takes only the newest turn, and only while it runs", () => {
  const store = new Store(":memory:")
  const session = store.createSession({ agent: "fake" })
  const first = store.createTurn(session.id, store.insertMessage({ id: "p1", session_id: session.id, kind: "text", role: "user", text: "a", created_at: 1 }).id)
  store.advanceTurn(first.id, "running")
  const second = store.createTurn(session.id, store.insertMessage({ id: "p2", session_id: session.id, kind: "text", role: "user", text: "b", created_at: 2 }).id)
  store.advanceTurn(second.id, "done")
  // The older turn was never closed (a crash): a row now is outside any turn, not the older one's.
  const row = store.insertMessage({ id: "r", session_id: session.id, kind: "text", role: "assistant", text: "x", created_at: 3 })
  expect(messagePublic(row).inTurn).toBeUndefined()
  store.db.close()
})

test("a copied session's rows name no turn of the source", async () => {
  const store = new Store(":memory:")
  const session = store.createSession({ agent: "fake" })
  const turn = store.createTurn(session.id, store.insertMessage({ id: "p", session_id: session.id, kind: "text", role: "user", text: "go", created_at: 1 }).id)
  store.advanceTurn(turn.id, "running")
  store.insertMessage({ id: "r", session_id: session.id, kind: "text", role: "assistant", text: "done", created_at: 2 })
  store.advanceTurn(turn.id, "done")
  const copy = (await store.forkSession(session.id, "Copy", { yieldControl: async () => {} }))!
  const rows = store.db.query("SELECT * FROM messages WHERE session_id = ? AND role = 'assistant'").all(copy.id) as MessageRow[]
  expect(rows.length).toBe(1)
  expect(messagePublic(rows[0]!).inTurn).toBeUndefined()
  store.db.close()
})
