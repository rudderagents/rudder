import { expect, test } from "bun:test"
import { Store, messagePublic } from "../store"
import { backfillClaudeReplyGroups } from "./claude-reply-backfill"

const nativeId = "native"
const prompt = { type: "user", uuid: "u", sessionId: nativeId, message: { content: "next" } }
const assistant = (uuid: string, parentUuid: string, text: string, extras = {}) => ({
  type: "assistant",
  uuid,
  parentUuid,
  sessionId: nativeId,
  message: { id: `api-${uuid}`, content: [{ type: "text", text }] },
  ...extras,
})
const transcript = [
  prompt,
  assistant("orphan", "u", "Abandoned branch"),
  assistant("dup-orphan", "orphan", "Ambiguous"),
  assistant("a", "u", "Step complete\n\n2026-11-25 21:34:02 CST"),
  assistant("b", "a", "Repeated in Rudder"),
  assistant("c", "b", "Ambiguous"),
  assistant("side", "c", "Subagent", { isSidechain: true }),
  assistant("d", "c", "Original"),
].map((record) => JSON.stringify(record)).join("\n")

test("Claude backfill patches only unique current-branch rows and is safe to repeat", () => {
  const store = new Store(":memory:")
  try {
    const session = store.createSession({ agent: "claude" })
    store.db.query("UPDATE sessions SET native_id = ? WHERE id = ?").run(nativeId, session.id)
    const rows = ["Step complete\n\n2026-11-25 21:34:02 CST", "Repeated in Rudder", "Repeated in Rudder",
      "Ambiguous", "Abandoned branch", "Subagent", "Edited"].map((text, index) =>
      store.insertMessage({ id: `r${index}`, session_id: session.id, kind: "text", role: "assistant", text, created_at: index + 1 }))
    expect(backfillClaudeReplyGroups(store.db, session.id, transcript, false)).toEqual([rows[0]!.seq])
    expect(messagePublic(store.getMessage("r0")!).replyGroupId).toBeUndefined()
    expect(backfillClaudeReplyGroups(store.db, session.id, transcript, true)).toEqual([rows[0]!.seq])
    const first = store.getMessage("r0")!
    expect(messagePublic(first).replyGroupId).toBe("claude:native:api-a")
    expect(first).toMatchObject({ id: "r0", seq: rows[0]!.seq, text: rows[0]!.text, created_at: rows[0]!.created_at })
    expect(first.rev).toBeGreaterThan(rows[0]!.rev!)
    expect(backfillClaudeReplyGroups(store.db, session.id, transcript, true)).toEqual([])
    expect(store.listMessages(session.id).filter((row) => messagePublic(row).replyGroupId).map((row) => row.id)).toEqual(["r0"])
  } finally {
    store.db.close()
  }
})
