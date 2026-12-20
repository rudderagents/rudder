import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { createInterface } from "node:readline"

const [log, authorized, mismatch] = process.argv.slice(2)
let sessionId = ""
let promptId = ""
let resolution: string | undefined
const send = (frame: object) => console.log(JSON.stringify(frame))
const respond = (id: number, result: object) => send({ id, result })
const topic = () => `conversation/${sessionId}`
const subscriptionId = "sub-zcode-fixture"
const frame = (payload: object) => send({
  method: "v4/conversation/frame",
  params: { wireVersion: 3, kind: "complete", subscriptionId, topic: topic(), frame: { subscriptionId, topic: topic(), payload } },
})
const finish = (state = "completedSuccess") => {
  frame({ kind: "deltas", deltas: [
    { op: "row.upserted", row: { rowId: 1, kind: "turnHeader", turnId: promptId, sourceCommandId: promptId, state } },
    { op: "state.updated", patch: { control: { phase: state, activeWorks: [] } } },
  ] })
}

for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync(log, `${process.pid} ${line}\n`)
  const { id, method, params, result } = JSON.parse(line)
  if (method === "runtime/capabilities") {
    respond(id, mismatch === "version" ? {} : { sessionWorkspaceRouting: true, historyFirst: true })
  } else if (method === "session/list") {
    respond(id, { sessions: [{ sessionId: "sess_external", sessionKind: "interactive", title: "External ZCode conversation",
      titleSource: "first_input", updatedAt: Date.now(), workspace: { workspacePath: dirname(log) } }] })
  } else if (method === "v4/conversation/rowsRange") {
    const older = params.beforeRowId === 4
    const rows = older
      ? [{ rowId: 2, visibility: "visible", kind: "userInput", text: "From the computer", createdAt: 1000 },
         { rowId: 3, visibility: "hidden", kind: "assistantText", text: "Internal text", createdAt: 1010 }]
      : [{ rowId: 4, visibility: "visible", kind: "assistantText", text: "First answer", createdAt: 2000 }]
    respond(id, { rows, hasMore: !older, atLogEpoch: "fixture", atRevision: older && mismatch === "history-revision" ? 2 : 1 })
  } else if (method === "session/create") {
    const available = existsSync(authorized) ? [{ label: "Fixture", ref: { providerId: "local", modelId: "fixture" } }] : []
    respond(id, { protocol: { name: "ZCode Protocol", version: 1 }, settings: { model: { available } } })
  } else if (method === "v4/conversation/subscribe") {
    sessionId = params.topic.split("/")[1]
    respond(id, { ack: { subscriptionId, mode: "snapshot" } })
    frame({ kind: "snapshot", snapshot: { protocolVersion: 1, sessionId: mismatch === "resume" ? "sess_wrong" : sessionId, control: { phase: "draft" }, rows: { window: [{ kind: "assistantText", text: "previous reply" }] } } })
  } else if (method === "v4/command") {
    const { commandId, type, payload } = params
    if (type === "createSession") {
      sessionId = payload.sessionId
      respond(id, { commandId, status: "accepted", result: { type, sessionId } })
    } else if (type === "sendText") {
      promptId = commandId
      respond(id, { commandId, status: "accepted", result: { type: "inputAccepted", delivery: "startNow" } })
      frame({ kind: "deltas", deltas: [
        { op: "row.appended", row: { rowId: 1, kind: "turnHeader", turnId: promptId, sourceCommandId: promptId, state: "running" } },
        { op: "state.updated", patch: { control: { phase: "running", activeWorks: [{ foregroundExecutionId: "run", sourceCommandId: promptId }] } } },
      ] })
      if (payload.text === "native-interruption") {
        finish("completedInterrupted")
      } else if (payload.text === "native-failure") {
        frame({ kind: "deltas", deltas: [
          { op: "state.updated", patch: { control: { phase: "error", lastError: { message: "stale failure" } } } },
          { op: "row.upserted", row: { rowId: 1, kind: "turnHeader", turnId: promptId, sourceCommandId: promptId, state: "failed" } },
        ] })
      } else if (["ask", "ask-free", "plan"].includes(payload.text)) {
        const plan = payload.text === "plan"
        const questions = plan
          ? [{ header: "Plan", question: "Review this implementation plan.", multiSelect: false, options: [{ label: "Approve", description: "Approve", value: "approve" }] }]
          : [{ header: "Color", question: payload.text === "ask" ? "Pick a color" : "Name it", multiSelect: false,
              options: payload.text === "ask" ? [{ label: "Red", description: "warm", value: "red" }, { label: "Blue", description: "cold", value: "blue" }] : [] }]
        send({ id: "server-1", method: "interaction/requestUserInput", params: {
          sessionId, requestId: "ask-1", toolCallId: "q1", toolName: plan ? "ExitPlanMode" : "AskUserQuestion", turnId: promptId, prompt: "",
          input: plan ? { plan: "# Plan\n1. step" } : { questions }, questions,
          schema: plan ? { toolName: "ExitPlanMode", interaction: "plan_approval" } : { toolName: "AskUserQuestion" },
        } })
        frame({ kind: "deltas", deltas: [{ op: "state.updated", patch: { pendingInteractions: [{
          kind: "userInput", interactionId: "ask-1", payload: { kind: "userInput", freeText: true, toolName: "AskUserQuestion" },
        }] } }] })
      } else if (payload.text === "edit") {
        send({ id: "server-1", method: "interaction/requestPermission", params: {
          sessionId, requestId: "perm", toolCallId: "write", toolName: "Write",
          input: { file_path: "test.txt", content: "test" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once", response: { decision: "allow" } },
            { optionId: "deny", name: "Deny", kind: "reject_once", response: { decision: "deny" } },
          ],
        } })
        frame({ kind: "deltas", deltas: [
          { op: "row.upserted", row: { rowId: 3, kind: "toolCall", turnId: promptId, entityId: "write", toolCallId: "write", toolName: "Write", status: "pendingApproval" } },
          { op: "state.updated", patch: { pendingInteractions: [{
          kind: "permission", interactionId: "perm", anchorRowId: 3, payload: { kind: "permission", toolCallId: "write", toolName: "Write", detail: { file_path: "test.txt" }, options: [
            { optionId: "allowOnce", label: "Allow once", kind: "allowOnce" },
            { optionId: "deny", label: "Deny", kind: "deny" },
          ] },
        }] } }] })
      } else {
        frame({ kind: "deltas", deltas: [
          { op: "row.appended", row: { rowId: 2, kind: "assistantText", turnId: promptId, entityId: `${promptId}-speech`, state: "streaming", text: "" } },
          { op: "row.delta", rowId: 2, path: "text", append: "fixture reply" },
          { op: "row.upserted", row: { rowId: 2, kind: "assistantText", turnId: promptId, entityId: `${promptId}-speech`, state: "complete", text: "fixture reply" } },
          { op: "state.updated", patch: { usage: { contextWindow: { usedTokens: 9443, maxTokens: 1000000 } } } },
        ] })
        finish()
      }
    } else if (type === "resolveInteraction") {
      resolution = payload.answer.optionId
      if (resolution === "allowOnce") writeFileSync("test.txt", "test")
      respond(id, { commandId, status: "accepted" })
      finish()
    } else if (type === "stop") {
      respond(id, { commandId, status: "accepted" })
      if (mismatch === "no-stop-frame") continue
      frame({ kind: "deltas", deltas: [{ op: "row.appended", row: {
        rowId: 2, kind: "assistantText", turnId: promptId, entityId: "late", state: "complete", text: "late reply",
      } }] })
      finish("completedInterrupted")
    }
  } else if (id === "server-1" && result && !resolution) {
    if (result.decision === "allow") writeFileSync("test.txt", "test")
    finish()
  }
}
