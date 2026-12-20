import { errorMessage, flattenAnswers, obj, parseQuestions, str, type Json } from "../../json"
import type { PermissionOption } from "../../types"
import { adoptCarried, carryOpen, dropCarried, holdTurn, pauseTurn } from "../background-hold"
import type { AcpDialect, AcpDialectHost } from "../dialect"
import { CANCELLED_PERMISSION, type Connection, type LiveSession, toolOutput, type Turn } from "../types"

// Qwen Code 0.26.3 answers the prompt while a background agent runs on, then reports its end (`background_task_completed`)
// and opens a turn of its own to read the result, from `_qwencode/start_turn` to `_qwencode/end_turn`. start_turn is a
// request; -32601 is an answer Qwen expects ("no host turn queue") and it goes on.
const TASK_COMPLETED = "background_task_completed"
// The same end again, as the first line of that turn.
const TASK_NOTICES = new Set([TASK_COMPLETED, "background_notification"])
// The follow-up turn opens within milliseconds. Past this the turn closes; a later one becomes a continuation turn.
const FOLLOWUP_MS = 5_000
const LAUNCHED_TASK = /^task_id: (\S+)/m
const CANCEL_TASK = "qwen/control/session/task/cancel"

type QwenSessionState = {
  // Qwen's own turns heard running, and those already ended (kept frames replay them).
  running: Set<string>
  ended: Set<string>
  // Finished tasks whose follow-up turn has not opened yet.
  owed: Set<string>
  owedTimer?: ReturnType<typeof setTimeout>
}

function createQwenBackground(host: AcpDialectHost) {
  const states = new WeakMap<LiveSession, QwenSessionState>()
  const stateOf = (session: LiveSession) => {
    let state = states.get(session)
    if (!state) {
      state = { running: new Set(), ended: new Set(), owed: new Set() }
      states.set(session, state)
    }
    return state
  }
  const waiting = (session: LiveSession, turn: Turn) => {
    const { running, owed } = stateOf(session)
    return turn.background.open > 0 || running.size > 0 || owed.size > 0
  }

  function settle(session: LiveSession) {
    const { turn } = session
    if (!turn?.yieldHold) return
    const state = stateOf(session)
    clearTimeout(state.owedTimer)
    if (!waiting(session, turn)) turn.releaseHold?.()
    else if (state.running.size > 0) return
    else if (turn.background.open > 0) pauseTurn(turn)
    else {
      state.owedTimer = setTimeout(() => {
        state.owed.clear()
        settle(session)
      }, FOLLOWUP_MS)
    }
  }

  return {
    onPromptStart(session: LiveSession) {
      const state = stateOf(session)
      state.running.clear()
      state.owed.clear()
      if (session.turn) adoptCarried(session, session.turn)
    },
    onSessionUpdate(session: LiveSession, update: Json) {
      const meta = obj(update._meta)
      const state = stateOf(session)
      const followup = obj(meta.backgroundTurn)
      const turnId = str(followup.turnId)
      if (turnId && !state.ended.has(turnId)) {
        state.running.add(turnId)
        state.owed.delete(str(followup.taskId))
      }
      if (meta.source !== TASK_COMPLETED) return
      const task = obj(meta.backgroundTask)
      const id = str(task.taskId)
      const status = str(task.status)
      dropCarried(session, id)
      if (!session.turn?.background.end(id, status === "completed" ? "done" : status === "failed" ? "failed" : "cancelled")) return
      state.owed.add(id)
      settle(session)
    },
    onNotification(sessions: Map<string, LiveSession>, method: string, params: Json) {
      const session = method === "_qwencode/end_turn" ? sessions.get(str(params.sessionId)) : undefined
      if (!session) return
      const state = stateOf(session)
      state.running.delete(str(params.turnId))
      state.ended.add(str(params.turnId))
      settle(session)
    },
    afterToolUpdate(_session: LiveSession, turn: Turn, _kind: unknown, update: Json) {
      const entry = turn.tools.get(str(update.toolCallId))
      const launched = obj(update.rawOutput)
      if (!entry || update.status !== "completed" || launched.type !== "task_execution" || launched.status !== "background") return
      const id = LAUNCHED_TASK.exec(toolOutput(entry.raw) ?? "")?.[1]
      if (id) turn.background.start(id, { kind: "subagent", title: str(launched.taskDescription), toolId: entry.id })
    },
    async afterPromptReturn(conn: Connection, session: LiveSession, turn: Turn) {
      if (turn.ctx.signal.aborted) return carryOpen(session, turn)
      if (turn.closed || !waiting(session, turn)) return
      const held = holdTurn(session, turn, host.continuationDeadlineMs)
      settle(session)
      await held
      clearTimeout(stateOf(session).owedTimer)
      if (!turn.ctx.signal.aborted || conn.rpc.closed) return
      // Only the agents are left to stop, and session/cancel does not reach them.
      carryOpen(session, turn)
      for (const taskId of turn.background.running()) {
        conn.rpc.request(CANCEL_TASK, { sessionId: session.id, taskId, taskKind: "agent" }, 5_000).then(
          () => dropCarried(session, taskId),
          (error: unknown) => console.warn(`rudderd: Qwen Code background agent ${taskId} was not stopped: ${errorMessage(error)}`),
        )
      }
    },
  }
}

// Qwen Code ask_user_question (0.26.3 probe 2026-11-28): a permission request whose Submit option carries the answers
// beside the outcome, keyed by question index, multi-select comma-joined (qwen's own TUI sends the same). Cancel
// declines. Undefined when the request holds no question or no Submit, so it stays an approval card.
async function qwenQuestion(turn: Turn, toolCall: Json, options: PermissionOption[]) {
  const questions = parseQuestions(obj(toolCall._meta).qwenQuestions ?? obj(toolCall.rawInput).questions, true)
  const submit = options.find((option) => option.kind === "allow_once")
  if (!questions.length || !submit) return undefined
  const answers = await turn.ctx.askQuestion({ questions }, turn.withdraw.signal)
  if (!answers) {
    const cancel = options.find((option) => option.kind === "reject_once")
    return cancel ? { outcome: { outcome: "selected", optionId: cancel.id } } : CANCELLED_PERMISSION
  }
  const flat = flattenAnswers(answers)
  return {
    outcome: { outcome: "selected", optionId: submit.id },
    answers: Object.fromEntries(questions.flatMap((item, index) => (flat[item.question] === undefined ? [] : [[String(index), flat[item.question]]]))),
  }
}

/** Qwen Code ACP dialect: `parentToolCallId` subagent scoping, `toolName` mapping, and interactive question permissions. */
export const qwenDialect: AcpDialect = {
  name: "qwen",
  nativeToolKinds: {
    shell: "execute",
    run_shell_command: "execute",
    write: "edit",
    write_file: "edit",
    edit: "edit",
    read: "read",
    read_file: "read",
  },
  subagentTools: new Set(["agent"]),
  isSubagentMeta(meta) {
    return Boolean(meta.parentToolCallId)
  },
  nativeToolName(meta) {
    return str(meta.toolName)
  },
  classifyMessageChunk(update) {
    return TASK_NOTICES.has(str(obj(update._meta).source)) ? "ignore" : "normal"
  },
  isSilentBannerChunk(_session, _text, update) {
    return TASK_NOTICES.has(str(obj(update._meta).source))
  },
  nonPoisoningRpcMethods: [CANCEL_TASK],
  createInstance(host) {
    return {
      ...createQwenBackground(host),
      absorbSubagentUpdate(turn: Turn, update: Json) {
        const callId = str(update.toolCallId)
        if (callId && turn.childCalls.has(callId)) return true
        const parent = str(obj(update._meta).parentToolCallId)
        if (!parent || !turn.tools.has(parent)) return false
        if (callId) turn.childCalls.add(callId)
        return true
      },
      async interceptPermission(turn: Turn, toolCall: Json, options: PermissionOption[]) {
        if (obj(toolCall._meta).qwenInteractionKind === "user_question") {
          return qwenQuestion(turn, toolCall, options)
        }
        return undefined
      },
    }
  },
}
