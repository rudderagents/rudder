import { activityField } from "./activity"
import {
  DEFAULT_TITLES, LIVE_TAIL_THROTTLE_MS, RESUME_PROMPT, STREAM_FLUSH_MS, STREAM_RETRY_BUDGET_BYTES, type SessionServiceHost, type SessionStream, type StreamBlock, endsInHighSurrogate, persistInterval, stepFor, streamPayload,
} from "./service-types"

function maybePushLiveTail(host: SessionServiceHost, sessionId: string) {
  if (!host.hooks.isWatched?.(sessionId)) return
  const now = Date.now()
  const prev = host.lastLiveTailAt.get(sessionId) ?? 0
  if (now - prev < LIVE_TAIL_THROTTLE_MS) return
  host.lastLiveTailAt.set(sessionId, now)
  host.pushTail(sessionId, { compact: true })
}
import { AgentError, type AgentErrorInfo, classifyAgentFailure } from "../adapter/agent-error"
import type { PhoneCopy } from "../phone-copy"
import type {
  QuestionItem,
  ToolDiff,
  ToolKind,
  ToolStatus,
} from "../adapter/types"
import { eventFrame, type Frame } from "../protocol"
import type { LiveActivityNotifier, LiveTurnEnd } from "../live-activity"
import { firstSentence } from "../push"
import type { DomainEventInput } from "../events/domain-bus"
import {
  AUTO_TITLE_AGENT,
  AUTO_TITLE_COMMAND,
  AUTO_TITLE_MESSAGE,
  AUTO_TITLE_PLACEHOLDER,
  AUTO_TITLE_REPLY,
  agentMayRetitle,
  commandName,
  commandTitle,
  commandWords,
  shortTitle,
  titleFromMessage,
  typedText,
} from "../session-title"
import {
  messagePublic,
  parseSteer,
  parseReasoning,
  PREVIEW_SOURCE_CHARS,
  previewText,
  type MessageRow,
  type SessionStep,
  type SessionRow,
  type TurnOutcome,
  recoveryFromPayload,
  type TurnLimitUpdate,
  type TurnPhase,
  turnPublic,
} from "../store"

export function stream(this: SessionServiceHost, sessionId: string): SessionStream {
  let stream = this.streams.get(sessionId)
  if (!stream) {
    stream = {
      generation: this.store.getSession(sessionId)?.generation ?? 0,
      blocks: new Map(), lastFlush: 0, lastPersist: Date.now(), timer: null, persistTimer: null,
    }
    this.streams.set(sessionId, stream)
  }
  return stream
}

export function requireStreamBudget(this: SessionServiceHost, stream: SessionStream, block: StreamBlock | undefined, text: string) {
  if (!stream.retryCount || text.length <= (block?.text.length ?? 0)) return
  // Three bytes per UTF-16 unit bounds UTF-8 and avoids rescanning large strings while storage is unavailable.
  let bytes = (text.length - (block?.text.length ?? 0)) * 3
  for (const pending of this.streams.values()) {
    if (!pending.retryCount) continue
    for (const entry of pending.blocks.values()) if (!entry.dropped) bytes += entry.text.length * 3
    if (bytes > STREAM_RETRY_BUDGET_BYTES) {
      throw Object.assign(new Error("stream storage is unavailable and the pending output budget is full"), { code: "busy" })
    }
  }
}

export function streamText(this: SessionServiceHost, sessionId: string, id: string, text: string, notice: boolean, copy?: PhoneCopy, replyChoices?: string[], phase?: "commentary" | "final", replyGroupId?: string, replyItem?: QuestionItem, replyItems?: QuestionItem[]) {
  const stream = this.stream(sessionId)
  const block = stream.blocks.get(id)
  if (!block?.dropped) this.requireStreamBudget(stream, block, text)
  const cardItems = replyItems ?? (replyItem ? [replyItem] : undefined)
  if (!block && !text.trim() && !replyChoices && !cardItems?.length && !copy) return
  if ((replyChoices || cardItems?.length) && !block?.replyChoices && !block?.replyCard && !block?.dropped) this.openAsks.add(sessionId)
  const replyQuestion = block?.replyQuestion ?? (replyItem ? this.replyQuestionFor(sessionId, id, replyItem) : undefined)
  const replyCard = block?.replyCard ?? (cardItems?.length ? this.replyCardFor(sessionId, id, cardItems) : undefined)
  if (block) {
    if (block.dropped || (block.replyCard === replyCard && block.replyQuestion === replyQuestion && block.text === text && (!replyGroupId || block.replyGroupId === replyGroupId) && (!phase || block.phase === phase) && (!replyChoices || block.replyChoices?.join("\u0000") === replyChoices.join("\u0000")))) return
    if (block.previewSettled && (text.length < PREVIEW_SOURCE_CHARS || !text.startsWith(block.text.slice(0, PREVIEW_SOURCE_CHARS)))) {
      block.previewSettled = false
    }
    block.text = text
    if (phase) block.phase = phase
    if (replyChoices) block.replyChoices = replyChoices
    if (replyQuestion) block.replyQuestion = replyQuestion
    if (replyCard) block.replyCard = replyCard
    if (replyGroupId) block.replyGroupId = replyGroupId
    block.dirty = true
  } else {
    stream.blocks.set(id, { id, kind: "text", text, notice, replyGroupId, ...(phase ? { phase } : {}), ...(copy ? { copy } : {}), ...(replyChoices ? { replyChoices } : {}), ...(replyQuestion ? { replyQuestion } : {}), ...(replyCard ? { replyCard } : {}), createdAt: Date.now(), dirty: true })
  }
  this.scheduleFlush(sessionId)
}

// Empty text never creates a block. startedAt is set once; endedAt on the first done.
// The stored row is read once per block, never per delta. `began` is the adapter's start signal
// (earlier than the first text); a value ahead of our clock is clamped to now.
export function streamReasoning(this: SessionServiceHost, sessionId: string, id: string, text: string, done: boolean, began?: number): StreamBlock | undefined {
  const stream = this.stream(sessionId)
  const now = Date.now()
  let block = stream.blocks.get(id)
  if (block?.dropped) return undefined
  this.requireStreamBudget(stream, block, text)
  if (!block) {
    const existing = this.store.getMessage(id)
    const prior = existing?.kind === "reasoning" && existing.session_id === sessionId ? existing : null
    const previous = parseReasoning(prior?.payload ?? null)
    const body = text || prior?.text || ""
    if (!body) return undefined
    block = {
      id,
      kind: "reasoning",
      text: body,
      createdAt: prior?.created_at ?? now,
      startedAt: previous?.startedAt ?? Math.min(began ?? now, now),
      endedAt: previous?.endedAt,
      dirty: true,
    }
    stream.blocks.set(id, block)
  } else if (text && text !== block.text) {
    if (block.previewSettled && (text.length < PREVIEW_SOURCE_CHARS || !text.startsWith(block.text.slice(0, PREVIEW_SOURCE_CHARS)))) {
      block.previewSettled = false
    }
    block.text = text
    block.dirty = true
  }
  if (done && block.endedAt === undefined) {
    block.endedAt = now
    block.dirty = true
  }
  if (done) this.flushStream(sessionId)
  else this.scheduleFlush(sessionId)
  return block
}

// Leading edge: a delta after a quiet period goes out at once; the rest wait for the timer.
export function scheduleFlush(this: SessionServiceHost, sessionId: string) {
  const stream = this.streams.get(sessionId)
  if (!stream) return
  if (stream.retryAt !== undefined) return
  const wait = stream.lastFlush + STREAM_FLUSH_MS - Date.now()
  if (wait <= 0) return this.flushStream(sessionId, "tick")
  if (stream.timer) return
  stream.timer = setTimeout(() => {
    stream.timer = null
    if (this.streams.get(sessionId) === stream) this.timedStreamFlush(sessionId, "tick")
  }, wait)
}

/** Writes back every block that was broadcast but not stored yet, or stored without its rev, in every session. */
export function persistStreams(this: SessionServiceHost) {
  for (const sessionId of this.streams.keys()) this.timedStreamFlush(sessionId, "settle")
}

/** Writes back what one session's stream broadcast but has not stored yet (or stored without its rev). */
export function persistStream(this: SessionServiceHost, sessionId: string) {
  const stream = this.streams.get(sessionId)
  if (stream && [...stream.blocks.values()].some((block) => block.dirty || block.unsaved || block.quiet) && !this.flushStream(sessionId)) {
    throw Object.assign(new Error("session output is waiting for storage; retry the read"), { code: "busy" })
  }
}

// Runs before anything else is written or broadcast for the session, so clients see blocks in order.
// `tick` is the streaming flush: it broadcasts, and writes back only what is new, moves the preview, or is a write-back
// interval old. `timer` writes back whatever is still unsaved. Both write quietly (no rev, no session version): the
// sockets already have the text. `settle` (the default: a block ending, the turn ending, any request, shutdown)
// writes everything and gives every quietly written block its one rev, sent in a frame like any other.
const PREVIEW_PERSIST_THROTTLE_MS = 1_500

export function flushStream(this: SessionServiceHost, sessionId: string, mode: "tick" | "timer" | "settle" = "settle"): boolean {
  const stream = this.streams.get(sessionId)
  if (!stream) return true
  const now = Date.now()
  if (!this.shuttingDown && stream.retryAt !== undefined && now < stream.retryAt) return false
  if (stream.retryCount) {
    const current = this.store.getSession(sessionId)
    if (!current || (current.generation ?? 0) !== stream.generation) {
      this.writeBatcher.discardSession(sessionId)
      this.discardStream(sessionId, stream)
      return true
    }
    mode = "settle"
  }
  if (mode === "settle") {
    const prevRetry = stream.retryCount ?? 0
    this.writeBatcher.flush(sessionId)
    if ((stream.retryCount ?? 0) !== prevRetry && !this.shuttingDown) {
      if (stream.timer) {
        clearTimeout(stream.timer)
        stream.timer = null
      }
      return false
    }
  }
  if (stream.timer) {
    clearTimeout(stream.timer)
    stream.timer = null
  }
  if (stream.persistTimer) {
    clearTimeout(stream.persistTimer)
    stream.persistTimer = null
  }
  const blocks = [...stream.blocks.values()].filter((block) => !block.dropped)
  const dirty = blocks.filter((block) => block.dirty)
  const quiet = mode !== "settle"
  const interval = persistInterval(blocks)
  const due = mode !== "tick" || now - stream.lastPersist >= interval
  const blockPreviews = new Map<StreamBlock, string>()
  const nextPreviewOf = (block: StreamBlock): string => {
    if (block.kind !== "text" || block.notice) return ""
    if (block.previewSettled && block.text.length >= PREVIEW_SOURCE_CHARS) return block.preview ?? ""
    let cached = blockPreviews.get(block)
    if (cached === undefined) {
      cached = previewText(block.text)
      blockPreviews.set(block, cached)
    }
    return cached
  }
  const previewDue =
    !quiet ||
    blocks.some((block) => block.kind === "text" && !block.notice && !block.preview && Boolean(nextPreviewOf(block))) ||
    now - (stream.lastPreviewPersist ?? 0) >= PREVIEW_PERSIST_THROTTLE_MS
  const saving = blocks.filter(
    (block) =>
      (block.dirty || block.unsaved) &&
      (due || !block.row || (block.kind === "text" &&
        (streamPayload(block) !== block.row.payload || (previewDue && !block.notice && !block.previewSettled && nextPreviewOf(block) !== block.preview)))),
  )
  // Stored quietly and unchanged since: only the rev is owed.
  const settling = quiet ? [] : blocks.filter((block) => block.quiet && !block.dirty && !block.unsaved)
  if (dirty.length === 0 && saving.length === 0 && settling.length === 0) {
    if (stream.closing) this.discardStream(sessionId, stream)
    return true
  }
  const saved = new Map<StreamBlock, MessageRow>()
  const settled = new Map<StreamBlock, number | null>()
  const conflicts = new Map<StreamBlock, unknown>()
  const previewWouldMove = previewDue && saving.some((block) => {
    if (block.kind !== "text" || block.notice || block.previewSettled) return false
    const next = nextPreviewOf(block)
    return Boolean(next && next !== block.preview)
  })
  const freshThoughtsWouldCount = dirty.some((block) => block.kind === "reasoning" && !block.counted)
  const freshReplyCardsWouldAnnounce = dirty.some((block) => Boolean(block.replyCard && !block.replyCardAnnounced))
  const canBatchQuiet =
    quiet &&
    !this.shuttingDown &&
    this.writeBatcher.isEnabled() &&
    saving.length > 0 &&
    settling.length === 0 &&
    !previewWouldMove &&
    !freshThoughtsWouldCount &&
    !freshReplyCardsWouldAnnounce &&
    saving.every((block) => block.row !== undefined)
  let retryBumped = false
  let beforeVersion: number | undefined
  if (canBatchQuiet) {
    let inSyncQueue = true
    for (const block of saving) {
      const nextPayload = streamPayload(block)
      const optimistic: MessageRow = { ...block.row!, text: block.text, payload: nextPayload }
      saved.set(block, optimistic)
      this.writeBatcher.queueQuietMessage(
        sessionId,
        {
          id: block.id,
          session_id: sessionId,
          kind: block.kind,
          role: "assistant",
          text: block.text,
          payload: nextPayload,
          created_at: block.createdAt,
        },
        {
          onSaved: (row) => {
            if (!block.dropped && !block.dirty && !block.unsaved && this.streams.get(sessionId) === stream) {
              block.row = row
            }
          },
          onConflict: (error) => {
            block.dropped = true
            console.error(`rudderd: dropped conflicting streamed block ${block.id} for session ${sessionId}: ${String(error)}`)
          },
          onError: (error) => {
            if (inSyncQueue) retryBumped = true
            if (!block.dropped && this.streams.get(sessionId) === stream) {
              block.unsaved = true
              this.retryStream(sessionId, stream, error)
            }
          },
        },
      )
      if (retryBumped) break
    }
    inSyncQueue = false
    if (retryBumped) return false
  } else {
    const prevRetry = stream.retryCount ?? 0
    try {
      this.writeBatcher.flush(sessionId)
      if ((stream.retryCount ?? 0) !== prevRetry && !this.shuttingDown) {
        return false
      }
      beforeVersion = this.store.getSession(sessionId)?.version
      this.store.transaction(() => {
        for (const block of saving) {
          try {
            saved.set(block, this.store.insertMessage(
              {
                id: block.id, session_id: sessionId, kind: block.kind, role: "assistant",
                text: block.text, payload: streamPayload(block), created_at: block.createdAt,
              },
              {
                quiet,
                preview: block.kind === "text" && !block.notice ? nextPreviewOf(block) : undefined,
              },
            ))
          } catch (error) {
            if ((error as { code?: string }).code !== "conflict") throw error
            conflicts.set(block, error)
          }
        }
        for (const block of settling) settled.set(block, this.store.settleMessage(block.id))
      })
    } catch (error) {
      this.retryStream(sessionId, stream, error)
      return false
    }
    retryBumped = (stream.retryCount ?? 0) !== prevRetry
  }
  if (!retryBumped) {
    stream.retryAt = undefined
    stream.retryCount = undefined
  }
  if (dirty.length > 0) stream.lastFlush = now
  if (due) stream.lastPersist = now
  if (previewWouldMove) stream.lastPreviewPersist = now
  const revOnly: StreamBlock[] = []
  for (const [block, error] of conflicts) {
    block.dropped = true
    console.error(`rudderd: dropped conflicting streamed block ${block.id} for session ${sessionId}: ${String(error)}`)
  }
  for (const [block, row] of saved) {
    const before = block.row?.rev
    block.row = row
    block.unsaved = false
    block.quiet = quiet
    if (!block.dirty && before !== undefined && row.rev !== before) revOnly.push(block)
  }
  for (const [block, rev] of settled) {
    block.quiet = false
    if (rev === null || !block.row) continue
    block.row = { ...block.row, rev }
    revOnly.push(block)
  }
  const written: { block: StreamBlock; row: MessageRow }[] = []
  for (const block of dirty) {
    block.dirty = false
    if (block.dropped || !block.row) continue
    if (!saved.has(block)) {
      block.row = { ...block.row, text: block.text, payload: streamPayload(block) }
      block.unsaved = true
    }
    written.push({ block, row: block.row })
  }
  if (!retryBumped && blocks.some((block) => block.unsaved && !block.dropped)) {
    if (stream.persistTimer) clearTimeout(stream.persistTimer)
    stream.persistTimer = setTimeout(
      () => {
        stream.persistTimer = null
        if (this.streams.get(sessionId) === stream) this.timedStreamFlush(sessionId, "timer")
      },
      Math.max(0, stream.lastPersist + interval - now),
    )
    stream.persistTimer.unref?.()
  }
  for (const block of revOnly) {
    if (!block.dropped && block.row && !block.dirty) this.broadcastBlock(block, block.row)
  }
  let previewMoved = false
  const dirtySet = new Set<StreamBlock>()
  for (const { block, row } of written) {
    dirtySet.add(block)
    this.broadcastBlock(block, row)
    if (block.kind !== "text" || block.notice) continue
    if (!previewDue && block.preview) continue
    const preview = row.text === block.text ? nextPreviewOf(block) : previewText(row.text)
    if (row.text === block.text && block.text.length >= PREVIEW_SOURCE_CHARS) {
      block.previewSettled = true
    }
    if (preview && preview !== block.preview) {
      block.preview = preview
      previewMoved = true
      stream.lastPreviewPersist = now
    }
  }
  if (previewDue) {
    for (const [block, row] of saved) {
      if (dirtySet.has(block) || block.dropped || block.kind !== "text" || block.notice) continue
      const preview = row.text === block.text ? nextPreviewOf(block) : previewText(row.text)
      if (row.text === block.text && block.text.length >= PREVIEW_SOURCE_CHARS) {
        block.previewSettled = true
      }
      if (preview && preview !== block.preview) {
        block.preview = preview
        previewMoved = true
        stream.lastPreviewPersist = now
      }
    }
  }
  // The list shows the reply's opening words as they stream in. A thinking block is not a preview,
  // but it is still a bubble the unread count has to include, once.
  const freshThoughts = written.filter((item) => item.block.kind === "reasoning" && !item.block.counted)
  for (const item of freshThoughts) item.block.counted = true
  const freshReplyCards = written.filter((item) => item.block.replyCard && !item.block.replyCardAnnounced)
  for (const item of freshReplyCards) item.block.replyCardAnnounced = true
  if (previewMoved || freshThoughts.length > 0 || freshReplyCards.length > 0) {
    this.notifySession(sessionId, beforeVersion !== undefined ? { afterVersion: beforeVersion } : undefined)
  }
  // A streamed row is a new assistant row too, the same signal appendMessage uses for steer reads.
  const freshRows = written.filter((item) => !item.block.notice && !item.block.steerChecked)
  for (const item of freshRows) item.block.steerChecked = true
  if (freshRows.length > 0) this.markSteerRead(sessionId)
  if ((saved.size > 0 || settled.size > 0) && this.generating.has(sessionId)) {
    maybePushLiveTail(this, sessionId)
  }
  if (stream.closing && !retryBumped && !blocks.some((block) => block.unsaved && !block.dropped)) {
    this.discardStream(sessionId, stream)
  }
  return !retryBumped
}

// Every socket gets the full row; delta sockets get only the appended text when the block grew at its end. Nothing
// re-sends the whole text on a schedule (2026-11-12, plan perf-1112 R4): the phone checks each delta's offset against
// the text it holds and reads the chat again on a mismatch, so a periodic full frame corrected nothing and cost a
// 1 MB reply 57 MB per phone. A full frame still goes out when the block did not grow at its end (a rewrite, a
// reasoning block ending, a split surrogate), since a delta carries only text and rev.
export function broadcastBlock(this: SessionServiceHost, block: StreamBlock, row: MessageRow) {
  const full = eventFrame("message.append", messagePublic(row))
  const sent = block.sentText
  const appended =
    sent !== undefined &&
    row.payload === block.sentPayload &&
    // Equal length is a write that only took a rev: an empty delta carries it.
    row.text.length >= sent.length &&
    row.text.startsWith(sent) &&
    !endsInHighSurrogate(sent)
  block.sentText = row.text
  block.sentPayload = row.payload
  if (!appended) return this.broadcast(full)
  const delta = eventFrame("message.delta", {
    sessionId: row.session_id,
    id: row.id,
    seq: row.seq,
    rev: row.rev ?? 0,
    // UTF-16 code units, the unit of both JS and Swift's utf16 view.
    offset: sent.length,
    append: row.text.slice(sent.length),
  })
  this.broadcast(full, delta)
}

export function timedStreamFlush(this: SessionServiceHost, sessionId: string, mode: "tick" | "timer" | "settle") {
  try {
    this.flushStream(sessionId, mode)
  } catch (error) {
    const stream = this.streams.get(sessionId)
    if (stream) this.retryStream(sessionId, stream, error)
  }
}

export function retryStream(this: SessionServiceHost, sessionId: string, stream: SessionStream, error: unknown) {
  if (!stream.retryCount) console.warn(`rudderd: pending stream writes for ${sessionId} will be retried:`, error)
  stream.retryCount = (stream.retryCount ?? 0) + 1
  const delay = Math.min(250 * 2 ** Math.min(stream.retryCount - 1, 5), 5_000)
  stream.retryAt = Date.now() + delay
  this.armStreamRetry(sessionId, stream)
}

export function armStreamRetry(this: SessionServiceHost, sessionId: string, stream: SessionStream) {
  if (stream.persistTimer) clearTimeout(stream.persistTimer)
  if (this.shuttingDown) return
  stream.persistTimer = setTimeout(() => {
    if (this.streams.get(sessionId) !== stream) return
    stream.persistTimer = null
    if (!this.shuttingDown && (stream.retryAt ?? 0) > Date.now()) this.armStreamRetry(sessionId, stream)
    else this.timedStreamFlush(sessionId, "settle")
  }, Math.max(1, (stream.retryAt ?? 0) - Date.now()))
  stream.persistTimer.unref?.()
}

export function dropStream(this: SessionServiceHost, sessionId: string) {
  const stream = this.streams.get(sessionId)
  if (!stream) return
  stream.closing = true
  this.flushStream(sessionId)
}

export function publishDomainEvent(this: SessionServiceHost, event: DomainEventInput) {
  return this.domainBus.publish(event)
}

export function discardStream(this: SessionServiceHost, sessionId: string, stream: SessionStream) {
  if (stream.timer) clearTimeout(stream.timer)
  if (stream.persistTimer) clearTimeout(stream.persistTimer)
  this.streams.delete(sessionId)
  if (stream.closing && !this.shuttingDown) queueMicrotask(() => this.flushOutbound(sessionId))
}

export function appendMessage(this: SessionServiceHost, row: Omit<MessageRow, "seq" | "payload"> & { seq?: number; payload?: string | null }) {
  this.flushStream(row.session_id)
  const beforeVersion = this.store.getSession(row.session_id)?.version
  const stored = this.store.insertMessage(row)
  this.broadcast(eventFrame("message.append", messagePublic(stored)))
  // Every new row counts, not only the final prose. Updates of an existing row do not move last_seq;
  // the extra upsert just keeps the badge in step.
  this.notifySession(stored.session_id, beforeVersion !== undefined ? { afterVersion: beforeVersion } : undefined)
  if (stored.role === "assistant" && stored.kind !== "error") this.markSteerRead(stored.session_id)
  if (stored.kind === "text" && (stored.role === "user" || stored.role === "assistant")) {
    maybePushLiveTail(this, stored.session_id)
  }
  return stored
}

/** The next assistant row means the live turn has read the newest steered line still marked sent. */
export function markSteerRead(this: SessionServiceHost, sessionId: string) {
  const pendingId = this.pendingSteer.has(sessionId)
    ? (this.pendingSteer.get(sessionId) ?? null)
    : this.store.latestSentSteer(sessionId)
  if (!pendingId) {
    this.pendingSteer.set(sessionId, null)
    return
  }
  const pending = this.store.getMessage(pendingId)
  if (!pending || pending.session_id !== sessionId || parseSteer(pending.payload)?.state !== "sent") {
    const next = this.store.latestSentSteer(sessionId)
    this.pendingSteer.set(sessionId, next)
    if (!next || next === pendingId) return
    this.markSteerRead(sessionId)
    return
  }
  const stored = this.store.insertMessage({
    ...pending,
    payload: JSON.stringify({ ...JSON.parse(pending.payload ?? "{}"), steer: "read", readAt: Date.now() }),
  })
  this.broadcast(eventFrame("message.append", messagePublic(stored)))
  this.pendingSteer.set(sessionId, this.store.latestSentSteer(sessionId))
}

// copy: the text as a code the phone words in its own language; `text` is what older phones show.
export function observeTurnLimit(this: SessionServiceHost, sessionId: string, turnId: string, resetsAt?: number, proof?: "rejected_before_send"): void {
  const health = this.health.get(sessionId)
  const execution = health?.identity.turnId === turnId && !health.worked ? proof : undefined
  this.publishTurnLimit(sessionId, turnId, { resetsAt, execution })
  if (resetsAt !== undefined && health?.identity.turnId === turnId) this.scheduleLimitResume(sessionId, turnId, resetsAt)
}

export function publishTurnLimit(this: SessionServiceHost, sessionId: string, turnId: string, update: TurnLimitUpdate) {
  this.flushStream(sessionId)
  const row = this.store.writeTurnLimit(sessionId, turnId, update)
  if (!row) return
  const health = this.health.get(sessionId)
  if (health?.identity.turnId === turnId) health.resendOnLimit = recoveryFromPayload(row.payload)?.action === "resend"
  const current = this.latestTurns.get(sessionId)
  if (current?.id === turnId) this.latestTurns.set(sessionId, { ...current, limit_message_id: row.id })
  this.broadcast(eventFrame("message.append", messagePublic(row)))
  this.notifySession(sessionId)
}

export function appendError(this: SessionServiceHost, sessionId: string, text: string, info?: AgentErrorInfo, copy?: PhoneCopy) {
  this.appendMessage({
    id: crypto.randomUUID(),
    session_id: sessionId,
    kind: "error",
    role: "assistant",
    text,
    payload: info || copy ? JSON.stringify({ ...(info ? { error: info } : {}), ...(copy ? { copy } : {}) }) : null,
    created_at: Date.now(),
  })
}

/** r48: the card a failed turn gets. A usage limit without its reset time takes the agent's rejected window. */
export async function agentErrorInfo(this: SessionServiceHost, sessionId: string, error: unknown, detail: string): Promise<AgentErrorInfo | undefined> {
  const agent = this.store.getSession(sessionId)?.agent ?? ""
  const info = error instanceof AgentError ? error.info : classifyAgentFailure(agent, detail)
  if (info?.code !== "usage_limit" || info.resetsAt !== undefined) return info
  const quota = await this.adapters
    .get(agent)
    ?.limits?.()
    .catch(() => undefined)
  const now = Date.now()
  const resets = (quota?.windows ?? [])
    .filter((window) => window.status === "rejected" || (window.usedPercent ?? 0) >= 100)
    .flatMap((window) => (window.resetsAt !== undefined && window.resetsAt > now ? [window.resetsAt] : []))
  return resets.length > 0 ? { code: "usage_limit", resetsAt: Math.min(...resets) } : info
}

/**
 * v112 fallbacks ②–③: the first message names a session still under the phone's placeholder. A slash command names
 * it after the command (each phone words it, `title_command`) and leaves it open, so the first ordinary message
 * names it after all; a later command does not. The agent's own title (①, `retitleFromAgent`) may still replace
 * either; a user's name is never replaced. Photos and files do not name a session: one opened with nothing else
 * waits for the reply (`nameFromReply`), then for the first message with words.
 */
export function nameFromMessage(this: SessionServiceHost, session: SessionRow, text: string) {
  const placeholder = session.auto_title === AUTO_TITLE_PLACEHOLDER || DEFAULT_TITLES.has(session.title) || session.title.startsWith("Demo")
  const open = placeholder || session.auto_title === AUTO_TITLE_REPLY
  const typed = typedText(text)
  if (!typed || text === RESUME_PROMPT) return
  const words = open ? commandWords(typed) : undefined
  const name = words ? undefined : commandName(typed)
  let renamed: SessionRow | null = null
  if (name && placeholder) renamed = this.store.setAutoTitle(session.id, commandTitle(name), AUTO_TITLE_COMMAND, name)
  else if (!name && (open || session.auto_title === AUTO_TITLE_COMMAND)) renamed = this.store.setAutoTitle(session.id, titleFromMessage(words ?? typed), AUTO_TITLE_MESSAGE)
  if (renamed) this.broadcast(eventFrame("session.upsert", this.publicSession(renamed.id)))
}

/** Words sent into the running turn name the session like any other message. */
export function nameFromSteer(this: SessionServiceHost, sessionId: string, text: string) {
  const session = this.store.getSession(sessionId)
  if (session) this.nameFromMessage(session, text)
}

/** A first message of only photos or files left the placeholder: the reply's first sentence names the session. */
export function nameFromReply(this: SessionServiceHost, sessionId: string, reply: string | undefined) {
  const title = reply && titleFromMessage(firstSentence(reply))
  if (!title || this.store.getSession(sessionId)?.auto_title !== AUTO_TITLE_PLACEHOLDER) return
  const renamed = this.store.setAutoTitle(sessionId, title, AUTO_TITLE_REPLY)
  if (renamed) this.broadcast(eventFrame("session.upsert", this.publicSession(renamed.id)))
}

/** v112 ①: the agent named the session (an ACP `session_info_update`, a Codex thread name). */
export function retitleFromAgent(this: SessionServiceHost, sessionId: string, title: string) {
  const session = this.store.getSession(sessionId)
  // Some agents report the prompt itself, attachment lines included.
  const short = shortTitle(typedText(title))
  if (!session || !short || !agentMayRetitle(session.auto_title) || session.title === short) return
  const renamed = this.store.setAutoTitle(sessionId, short, AUTO_TITLE_AGENT)
  if (renamed) this.broadcast(eventFrame("session.upsert", this.publicSession(renamed.id)))
}

/** A tool that starts becomes the step (edit and execute say what; other kinds clear it); its end clears it. */
export function toolStep(this: SessionServiceHost, sessionId: string, event: { id: string; kind: ToolKind; status: ToolStatus; detail: string; diffs?: ToolDiff[] }) {
  if (event.status !== "pending" && event.status !== "running") {
    this.endStep(sessionId, event.id)
    return
  }
  if (this.steps.get(sessionId)?.id === event.id) return
  const step = stepFor(event)
  if (step) this.setStep(sessionId, event.id, step)
  else if (this.steps.delete(sessionId)) this.notifySession(sessionId)
}

export function setStep(this: SessionServiceHost, sessionId: string, id: string, step: SessionStep) {
  const current = this.steps.get(sessionId)
  if (current?.id === id && current.step.kind === step.kind && current.step.text === step.text) return
  this.steps.set(sessionId, { id, step })
  this.notifySession(sessionId)
}

export function endStep(this: SessionServiceHost, sessionId: string, id: string) {
  if (this.steps.get(sessionId)?.id !== id) return
  this.steps.delete(sessionId)
  this.notifySession(sessionId)
}

export function emitStatus(this: SessionServiceHost, sessionId: string, status: "running" | "idle" | "waiting", options?: { holdLive?: boolean }) {
  this.noteVolatile(sessionId)
  if (status === "waiting") this.emitTurn(sessionId, "waiting")
  else if (status === "running" && this.latestTurns.get(sessionId)?.phase === "waiting") this.emitTurn(sessionId, "running")
  // The phone hears the status even when the db write fails; a stored status is only read back after a restart.
  try {
    this.flushStream(sessionId)
    const updated = this.store.patchSession(sessionId, { status })
    if (updated) this.broadcast(eventFrame("session.upsert", this.publicSession(updated.id)))
  } catch (error) {
    console.warn(`rudderd: storing ${sessionId}'s status ${status} failed:`, error)
  }
  this.broadcast(eventFrame("agent.status", { sessionId, status }))
  if (options?.holdLive) return
  this.liveStatus(sessionId, status)
}

/** The per-computer card; a turn's end carries its outcome and changes. */
export function liveStatus(this: SessionServiceHost, sessionId: string, status: "running" | "idle" | "waiting", end?: LiveTurnEnd, changes?: TurnOutcome["changes"]) {
  this.publishDomainEvent({ type: "turn.status", sessionId, status, end, changes })
}

export function emitTurn(this: SessionServiceHost, sessionId: string, phase: TurnPhase) {
  this.noteVolatile(sessionId)
  const current = this.latestTurns.get(sessionId)
  if (!current || current.phase === phase) return
  const next = this.store.advanceTurn(current.id, phase)
  if (!next || next.revision === current.revision) return
  this.latestTurns.set(sessionId, next)
  this.broadcast(eventFrame("turn.state", { sessionId, turn: { ...turnPublic(next), ...activityField(this, sessionId) } }))
}

export function requireLive(this: SessionServiceHost): LiveActivityNotifier {
  if (!this.hooks.live) throw Object.assign(new Error("live activities are off"), { code: "failed" })
  return this.hooks.live
}

/**
 * The newest assistant reply, for a turn's done outcome and push. Called while a turn ends: a failed db read is
 * logged and answers nothing, or the session would stay generating, busy to every send.
 */
export function assistantSentence(this: SessionServiceHost, sessionId: string): string | undefined {
  let before: number | undefined
  try {
    for (;;) {
      const rows = this.store.assistantTexts(sessionId, before, 32)
      if (rows.length === 0) return undefined
      for (const row of rows) {
        const sentence = row.text.trim()
        if (sentence) return sentence
      }
      const oldest = rows[rows.length - 1]
      if (!oldest || rows.length < 32) return undefined
      before = oldest.seq
    }
  } catch (error) {
    console.warn(`rudderd: reading ${sessionId}'s last reply failed:`, error)
    return undefined
  }
}

export function noteVolatile(this: SessionServiceHost, sessionId: string, version?: number) {
  if (!this.directorySync) return
  this.volatileAtVersion.set(sessionId, version ?? this.store.sessionVersion())
  if (this.volatileAtVersion.size > 5000) {
    const entries = [...this.volatileAtVersion.entries()].sort((a, b) => a[1] - b[1])
    const drop = entries.length - 2500
    for (let i = 0; i < drop; i += 1) {
      const [oldId, oldVer] = entries[i]!
      this.volatilePrunedVersion = Math.max(this.volatilePrunedVersion, oldVer)
      this.volatileAtVersion.delete(oldId)
    }
  }
}

const PRE_TOUCHED_SESSION_UPSERTS = new WeakSet<Frame>()

export function isPreTouchedSessionUpsert(frame: Frame): boolean {
  return PRE_TOUCHED_SESSION_UPSERTS.has(frame)
}

export function notifySession(this: SessionServiceHost, sessionId: string, options?: { afterVersion?: number }) {
  this.noteVolatile(sessionId)
  const session = this.publicSession(sessionId)
  if (!session) return
  const frame = eventFrame("session.upsert", session)
  if (options?.afterVersion !== undefined && session.version > options.afterVersion) {
    PRE_TOUCHED_SESSION_UPSERTS.add(frame)
  }
  this.broadcast(frame)
}
