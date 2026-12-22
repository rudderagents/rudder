import { normalizePlanEntries } from "../../cards/process-normalizer"
import { obj, str } from "../json"
import type { HistoryEntry } from "../types"
import { DEFAULT_ACP_DIALECT, type AcpDialect } from "./dialect"
import {
  chunkText,
  isOpen,
  mergeTool,
  toolEvent,
  type ReplayFrame,
  type ToolEntry,
} from "./types"

/**
 * Session handoff (P3): convert a `session/load` replay frame sequence into history entries using the same rules
 * as a live turn (join chunks per message, keep latest tool card state, drop dialect-hidden noise/subagent streams),
 * plus user messages. Deterministic ids `<agent>:<session>:<n>` preserve stable rows across imports.
 */
export function acpReplayEntries(
  agentId: string,
  nativeId: string,
  frames: ReplayFrame[],
  dialect: AcpDialect = DEFAULT_ACP_DIALECT,
): HistoryEntry[] {
  const entries: HistoryEntry[] = []
  let next = 0
  const nextId = () => `${agentId}:${nativeId}:${next++}`
  let open: { index: number; type: "user" | "text" | "reasoning"; messageId: string; chunks: string[] } | undefined
  let tools = new Map<string, { index: number; entry: ToolEntry }>()
  let planIndex: number | undefined
  const hidden = new Set<string>()
  const flushOpen = () => {
    if (!open || open.chunks.length === 0) return
    const current = entries[open.index] as { text: string }
    entries[open.index] = { ...current, text: current.text + open.chunks.join("") } as HistoryEntry
    open.chunks.length = 0
  }
  const endTurn = () => {
    flushOpen()
    open = undefined
    planIndex = undefined
    for (const { index, entry } of tools.values()) {
      if (isOpen(entry.raw, dialect)) entries[index] = { ...entries[index]!, status: "cancelled" } as HistoryEntry
    }
    tools = new Map()
  }
  for (const { update, meta } of frames) {
    const kind = str(update.sessionUpdate)
    const marks = obj(update._meta)
    if (dialect.isSubagentMeta?.(marks)) continue
    const at = typeof meta.agentTimestampMs === "number" ? { at: meta.agentTimestampMs } : {}
    if (kind === "user_message_chunk" || kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const text = chunkText(update)
      if (!text) continue
      if (kind === "agent_message_chunk") {
        const chunkClass = dialect.classifyMessageChunk?.(update, text) ?? "normal"
        if (chunkClass === "ignore") continue
        if (chunkClass === "notice") {
          flushOpen()
          open = undefined
          entries.push({ type: "text", id: nextId(), text, notice: true, ...at })
          continue
        }
      }
      const type = kind === "user_message_chunk" ? "user" : kind === "agent_message_chunk" ? "text" : "reasoning"
      if (type === "user" && open?.type !== "user") endTurn()
      const messageId = str(update.messageId)
      if (open && open.type === type && (open.messageId === messageId || !open.messageId || !messageId)) {
        open.chunks.push(text)
        continue
      }
      flushOpen()
      open = { index: entries.length, type, messageId, chunks: [text] }
      if (type === "user") entries.push({ type: "user", id: nextId(), text: "", ...at })
      else if (type === "text") entries.push({ type: "text", id: nextId(), text: "", ...at })
      else entries.push({ type: "reasoning", id: nextId(), text: "", done: true, ...at })
      continue
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = str(update.toolCallId)
      if (!callId) continue
      if (dialect.shouldHideToolCall?.(kind, update)) hidden.add(callId)
      if (hidden.has(callId)) continue
      flushOpen()
      open = undefined
      let slot = tools.get(callId)
      if (!slot) {
        slot = { index: entries.length, entry: { id: nextId(), raw: {} } }
        tools.set(callId, slot)
      }
      mergeTool(slot.entry.raw, update, dialect)
      entries[slot.index] = { ...toolEvent(slot.entry, false, dialect), ...at }
      continue
    }
    if (kind === "plan") {
      flushOpen()
      open = undefined
      const plan = normalizePlanEntries(update.entries)
      if (plan.length === 0 && planIndex === undefined) continue
      if (planIndex === undefined) {
        planIndex = entries.length
        entries.push({ type: "plan", id: nextId(), entries: plan, ...at })
      } else entries[planIndex] = { ...(entries[planIndex] as Extract<HistoryEntry, { type: "plan" }>), entries: plan }
      continue
    }
    if (kind === "turn_completed") endTurn()
  }
  endTurn()
  return entries
}
