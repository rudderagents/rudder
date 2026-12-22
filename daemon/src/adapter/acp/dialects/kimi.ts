import { open, readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { obj, str, type Json } from "../../json"
import { adoptCarried, carryOpen, holdTurn, pauseTurn } from "../background-hold"
import type { AcpDialect, AcpDialectHost } from "../dialect"
import type { Connection, LiveSession, Turn } from "../types"

// Kimi Code 2.8.1 says nothing on ACP when a background agent ends, and never completes the Agent call that launched it.
// Its session journal does: task.started, subagent.completed, task.terminated. Read only for a session with such a task
// open, from where the launch found the file.
const POLL_BACKOFF_MS = [1_000, 3_000, 5_000]
const JOURNAL_MAP_MAX = 256
// The journal holds no start for a launched agent, or cannot be read: the answered turn stops waiting for it.
const UNCONFIRMED_MS = 10_000
const READ_BYTES = 4 * 1024 * 1024
// A launch is announced just before its task.started; the tail covers one written first.
const LOOKBACK_BYTES = 256 * 1024

type Journal = {
  path?: string
  offset?: number
  reading?: Promise<boolean>
  // By the launching call's id.
  started: Set<string>
  ended: Map<string, { status: "done" | "failed" | "cancelled"; output?: string }>
  // Last words by subagent id; they come just before the task's own end.
  results: Map<string, string>
}

async function journalPath(sessionId: string): Promise<string | undefined> {
  if (!/^[\w-]+$/.test(sessionId)) return undefined
  const sessions = join(process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code"), "sessions")
  for (const workspace of await readdir(sessions)) {
    const path = join(sessions, workspace, sessionId, "agents", "main", "wire.jsonl")
    if (await stat(path).then((found) => found.isFile(), () => false)) return path
  }
  return undefined
}

/** Takes in the journal's new whole lines. False when there is no journal to read. */
async function readJournal(journal: Journal, sessionId: string): Promise<boolean> {
  try {
    journal.path ??= await journalPath(sessionId)
    if (!journal.path) return false
    const file = await open(journal.path)
    try {
      const { size } = await file.stat()
      journal.offset ??= Math.max(0, size - LOOKBACK_BYTES)
      if (size === journal.offset) return true
      if (size < journal.offset) journal.offset = 0
      const want = Math.min(size - journal.offset, READ_BYTES)
      const buf = Buffer.allocUnsafe(want)
      const { buffer, bytesRead } = await file.read(buf, 0, want, journal.offset)
      const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1
      // A line longer than the window is no task record.
      journal.offset += end || (bytesRead === READ_BYTES ? bytesRead : 0)
      if (end > 0) {
        for (const line of buffer.toString("utf8", 0, end).split("\n")) note(journal, line)
      }
      return true
    } finally {
      await file.close()
    }
  } catch {
    // Moved or removed: looked up again at the next poll.
    journal.path = undefined
    return false
  }
}

function note(journal: Journal, line: string) {
  if (!line.includes('"task.') && !line.includes('"subagent.completed"')) return
  let record: Json
  try {
    record = obj(JSON.parse(line))
  } catch {
    // The lookback cut this line.
    return
  }
  const info = obj(record.info)
  const id = str(info.parentToolCallId)
  if (record.type === "subagent.completed") {
    const key = str(record.subagentId)
    journal.results.delete(key)
    journal.results.set(key, str(record.resultSummary))
    if (journal.results.size > JOURNAL_MAP_MAX) journal.results.delete(journal.results.keys().next().value!)
  } else if (record.type === "task.started") {
    journal.started.add(id)
    if (journal.started.size > JOURNAL_MAP_MAX) journal.started.delete(journal.started.values().next().value!)
  } else if (record.type === "task.terminated") {
    const status = info.status === "completed" ? "done" : info.status === "killed" ? "cancelled" : "failed"
    journal.ended.delete(id)
    journal.ended.set(id, { status, output: journal.results.get(str(info.agentId)) })
    if (journal.ended.size > JOURNAL_MAP_MAX) journal.ended.delete(journal.ended.keys().next().value!)
  }
}

function createKimiInstance(host: AcpDialectHost) {
  const unconfirmedMs = Math.min(UNCONFIRMED_MS, host.continuationDeadlineMs)
  const journals = new WeakMap<LiveSession, Journal>()
  const watches = new WeakMap<Turn, { timer?: ReturnType<typeof setTimeout>; confirmedAt: number }>()

  /** The Agent call is over once its agent runs on its own; a failure or the result is added when that ends. */
  function settleCard(turn: Turn, id: string, status: "completed" | "failed", output?: string) {
    for (const [callId, entry] of turn.tools) {
      if (nativeCallId(callId) !== id) continue
      entry.raw.status = status
      if (output) entry.raw.content = [{ type: "content", content: { type: "text", text: output } }]
      host.emitTool(turn, entry, callId)
    }
  }

  function watch(session: LiveSession, turn: Turn) {
    if (watches.has(turn)) return
    const journal: Journal = journals.get(session) ?? { started: new Set(), ended: new Map(), results: new Map() }
    journals.set(session, journal)
    const state: { timer?: ReturnType<typeof setTimeout>; confirmedAt: number; attempt: number } = { confirmedAt: Date.now(), attempt: 0 }
    watches.set(turn, state)
    const poll = async () => {
      const prevOffset = journal.offset
      journal.reading ??= readJournal(journal, session.id).finally(() => {
        journal.reading = undefined
      })
      const readable = await journal.reading
      if (session.turn !== turn) return
      let settledAny = false
      for (const id of turn.background.running()) {
        const end = journal.ended.get(id)
        if (!end) continue
        settledAny = true
        settleCard(turn, id, end.status === "failed" ? "failed" : "completed", end.output)
        turn.background.end(id, end.status)
      }
      if (turn.background.open === 0) {
        watches.delete(turn)
        if (turn.yieldHold) turn.releaseHold?.()
        return
      }
      if (readable && turn.background.running().every((id) => journal.started.has(id))) state.confirmedAt = Date.now()
      else if (turn.yieldHold && turn.asking === 0 && Date.now() - state.confirmedAt > unconfirmedMs) {
        turn.inferred = { trigger: "long" }
        turn.releaseHold?.()
        return
      }
      const maxPollMs = Math.min(POLL_BACKOFF_MS.at(-1)!, Math.max(250, Math.floor(host.continuationDeadlineMs / 3)))
      state.attempt = settledAny || journal.offset !== prevOffset ? 0 : Math.min(state.attempt + 1, POLL_BACKOFF_MS.length - 1)
      state.timer = setTimeout(poll, Math.min(POLL_BACKOFF_MS[state.attempt]!, maxPollMs))
      state.timer.unref?.()
    }
    void poll()
  }

  return {
    onPromptStart(session: LiveSession) {
      if (!session.turn) return
      adoptCarried(session, session.turn)
      if (session.turn.background.open > 0) watch(session, session.turn)
    },
    afterToolUpdate(session: LiveSession, turn: Turn, _kind: unknown, update: Json) {
      const callId = str(update.toolCallId)
      const id = nativeCallId(callId)
      if (update.status === "failed") turn.background.end(id, "failed")
      const input = obj(update.rawInput)
      if (update.status === "failed" || input.run_in_background !== true || !str(update.title).startsWith("Launching background")) return
      turn.background.start(id, { kind: "subagent", title: str(input.description), toolId: turn.tools.get(callId)?.id })
      watch(session, turn)
    },
    async afterPromptReturn(_conn: Connection, session: LiveSession, turn: Turn) {
      if (turn.background.open === 0 || turn.closed) return
      if (turn.ctx.signal.aborted) return carryOpen(session, turn)
      for (const id of turn.background.running()) settleCard(turn, id, "completed")
      const held = holdTurn(session, turn, host.continuationDeadlineMs)
      pauseTurn(turn)
      await held
      // Kimi has no ACP request for one background agent, and session/cancel does not reach it.
      turn.closeSession = turn.ctx.signal.aborted
    },
    cleanupTurn(turn: Turn) {
      clearTimeout(watches.get(turn)?.timer)
    },
  }
}

/** ACP ids carry the turn's number in front ("0:call_…"); the journal's do not. */
function nativeCallId(callId: string): string {
  return callId.replace(/^\d+:/, "")
}

/** Kimi Code ACP dialect: background agents, whose end only the session journal reports. */
export const kimiDialect: AcpDialect = {
  name: "kimi",
  createInstance: createKimiInstance,
}
