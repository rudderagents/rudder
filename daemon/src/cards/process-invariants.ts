import { expect } from "bun:test"
import type { AgentEvent } from "../adapter/types"
import type { PublicMessage } from "../store"
import { isPlaceholderToolName } from "./process-normalizer"

const VALID_KINDS = new Set(["read", "edit", "execute", "search", "fetch", "think", "other"])
const VALID_STATUSES = new Set(["pending", "running", "completed", "failed", "declined", "cancelled"])
const VALID_PLAN_STATUSES = new Set(["pending", "in_progress", "completed"])

export type ProcessCardInvariantOptions = {
  /** Phrases emitted strictly inside subagent streams that must stay absent from parent replies and any replyCard. */
  forbiddenSubagentPhrases?: readonly string[]
  /** When true, assert no persisted assistant text message carries a replyCard. */
  forbidReplyCard?: boolean
  /** When true, assert an `agent_silent_turn` error row is persisted with zero assistant text bubbles. */
  expectSilentTurn?: boolean
}

function isUnresolvedLabel(value: string, kind: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return true
  if (trimmed === "Tool") return kind !== "other"
  return isPlaceholderToolName(trimmed)
}

/** Shared invariant assertions across adapter event streams and persisted SessionService public messages. */
export function assertProcessCardInvariants(
  events: readonly AgentEvent[],
  publicMessages: readonly PublicMessage[],
  options: ProcessCardInvariantOptions = {},
) {
  for (const event of events) {
    if (event.type === "tool") {
      expect(VALID_KINDS.has(event.kind)).toBe(true)
      expect(VALID_STATUSES.has(event.status)).toBe(true)
      expect(isUnresolvedLabel(event.title, event.kind)).toBe(false)
      expect(isUnresolvedLabel(event.tool, event.kind)).toBe(false)
      if (event.diffs) {
        for (const diff of event.diffs) expect(diff.path.trim().length).toBeGreaterThan(0)
      }
    } else if (event.type === "plan") {
      for (const entry of event.entries) {
        expect(VALID_PLAN_STATUSES.has(entry.status)).toBe(true)
        expect(typeof entry.content).toBe("string")
        expect(entry.content.trim().length).toBeGreaterThan(0)
      }
    } else if (event.type === "text" && !event.notice && options.forbiddenSubagentPhrases?.length) {
      for (const phrase of options.forbiddenSubagentPhrases) {
        expect(event.text).not.toContain(phrase)
      }
    }
  }

  const hasBackgroundTask = events.some((event) => event.type === "background")

  for (const msg of publicMessages) {
    if (msg.kind === "tool" && msg.tool) {
      const kind = msg.tool.kind ?? "other"
      expect(VALID_KINDS.has(kind)).toBe(true)
      expect(VALID_STATUSES.has(msg.tool.status)).toBe(true)
      expect(isUnresolvedLabel(msg.tool.title, kind)).toBe(false)
      expect(isUnresolvedLabel(msg.tool.tool, kind)).toBe(false)
      if (msg.tool.diffs) {
        for (const diff of msg.tool.diffs) expect(diff.path.trim().length).toBeGreaterThan(0)
      }
    } else if (msg.kind === "plan" && msg.plan) {
      for (const entry of msg.plan.entries) {
        expect(VALID_PLAN_STATUSES.has(entry.status)).toBe(true)
        expect(typeof entry.content).toBe("string")
        expect(entry.content.trim().length).toBeGreaterThan(0)
      }
    } else if (msg.kind === "text" && msg.role === "assistant") {
      // Unpatched late-agent-events background anchors sit as exact empty text with a turnId; all other assistant bubbles must be non-blank.
      const isBackgroundAnchor = hasBackgroundTask && msg.text === "" && !msg.replyCard && Boolean(msg.turnId)
      if (options.expectSilentTurn || !isBackgroundAnchor) {
        expect(msg.text.trim().length).toBeGreaterThan(0)
      }
      if (options.forbidReplyCard) {
        expect(msg.replyCard).toBeUndefined()
      }
      if (options.forbiddenSubagentPhrases?.length) {
        for (const phrase of options.forbiddenSubagentPhrases) {
          expect(msg.text).not.toContain(phrase)
        }
        if (msg.replyCard) {
          for (const item of msg.replyCard.items) {
            for (const phrase of options.forbiddenSubagentPhrases) {
              if (item.question) expect(item.question).not.toContain(phrase)
              for (const opt of item.options) {
                expect(opt.label).not.toContain(phrase)
                if (opt.detail) expect(opt.detail).not.toContain(phrase)
              }
            }
          }
        }
      }
    }
  }

  if (options.expectSilentTurn) {
    const assistantTexts = publicMessages.filter((m) => m.kind === "text" && m.role === "assistant")
    expect(assistantTexts).toHaveLength(0)
    const silentError = publicMessages.find((m) => m.kind === "error" && m.copy?.code === "agent_silent_turn")
    expect(silentError).toBeDefined()
    expect(silentError?.text.trim().length).toBeGreaterThan(0)
  }
}
