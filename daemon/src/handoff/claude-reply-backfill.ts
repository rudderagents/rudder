import type { Database } from "bun:sqlite"
import { arr, isObject, obj, str } from "../adapter/json"
import { currentBranch, isMainClaudeRecord, parseRecords } from "./claude-transcript"
import { claudeReplyGroupId } from "../adapter/claude"

type StoredReply = { id: string; seq: number; text: string; payload: string | null }
type Candidate = { group: string; position: number }

export function backfillClaudeReplyGroups(db: Database, sessionId: string, transcript: string, apply: boolean): number[] {
  const { records, badLines } = parseRecords(transcript.split("\n"))
  if (badLines || !records.length) throw new Error("Expected a complete Claude transcript")
  return db.transaction(() => {
    const session = db.query<{ native_id: string | null; status: string }, [string]>(
      "SELECT native_id, status FROM sessions WHERE id = ? AND agent = 'claude'",
    ).get(sessionId)
    if (!session?.native_id) throw new Error("Session has no Claude native binding")
    if (apply && session.status !== "idle") throw new Error("Claude session must be idle before backfill")
    const branch = currentBranch(records)
    const source = new Map<string, Candidate | null>()
    for (const [position, record] of records.entries()) {
      if (record.type !== "assistant" || !isMainClaudeRecord(record) || record.sessionId !== session.native_id) continue
      const message = obj(record.message)
      const group = claudeReplyGroupId(session.native_id, str(message.id))
      for (const block of arr(message.content).filter(isObject)) {
        if (block.type !== "text" || !str(block.text).trim()) continue
        const text = str(block.text)
        source.set(text, source.has(text) || !group || !branch.has(str(record.uuid)) ? null : { group, position })
      }
    }
    if (!source.size) throw new Error("Transcript contains no matching main-assistant text for this Claude session")
    const rows = db.query<StoredReply, [string]>(
      "SELECT id, seq, text, payload FROM messages WHERE session_id = ? AND kind = 'text' AND role = 'assistant' ORDER BY seq",
    ).all(sessionId)
    const occurrences = new Map<string, number>()
    for (const row of rows) occurrences.set(row.text, (occurrences.get(row.text) ?? 0) + 1)
    const patches: { row: StoredReply; payload: string }[] = []
    let previous = -1
    for (const row of rows) {
      const candidate = source.get(row.text)
      if (!candidate || occurrences.get(row.text) !== 1) continue
      const payload: unknown = row.payload === null ? {} : JSON.parse(row.payload)
      if (!isObject(payload) || payload.notice || payload.nativeTaskId) continue
      if (payload.replyGroupId !== undefined && payload.replyGroupId !== candidate.group) continue
      if (candidate.position < previous) throw new Error("Claude transcript and stored replies differ in order")
      previous = candidate.position
      if (!payload.replyGroupId) patches.push({ row, payload: JSON.stringify({ ...payload, replyGroupId: candidate.group }) })
    }
    if (apply) {
      const patch = db.query("UPDATE messages SET payload = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM stream_quiet WHERE id = ?) RETURNING id")
      for (const { row, payload } of patches) {
        if (!patch.get(payload, row.id, row.id)) throw new Error(`Reply ${row.seq} changed during backfill`)
      }
    }
    return patches.map(({ row }) => row.seq)
  })()
}
