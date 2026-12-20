import { Database } from "bun:sqlite"
import { backfillClaudeReplyGroups } from "../src/handoff/claude-reply-backfill"

const [databasePath, sessionId, transcriptPath, mode, ...extra] = Bun.argv.slice(2)
if (!databasePath || !sessionId || !transcriptPath || (mode !== undefined && mode !== "--apply") || extra.length) {
  throw new Error("Usage: bun scripts/backfill-claude-reply-groups.ts DATABASE SESSION_ID TRANSCRIPT [--apply]")
}
const apply = mode === "--apply"
const db = new Database(databasePath, apply ? { readwrite: true, create: false } : { readonly: true })
try {
  const seqs = backfillClaudeReplyGroups(db, sessionId, await Bun.file(transcriptPath).text(), apply)
  console.log(JSON.stringify({ mode: apply ? "applied" : "dry-run", count: seqs.length, seqs }))
} finally {
  db.close()
}
