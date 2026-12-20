import type { PlanEntry, QuestionItem, ToolKind, ToolStatus } from "../adapter/types"
import type { PushPayload, PushQuestion, PushReason } from "../cards/projector"
import type { LiveTurnEnd } from "../live-activity"
import type { PermissionRisk } from "../permission-risk"
import type { PhoneCopy } from "../phone-copy"
import type { TurnOutcome } from "../store/types"

export type TurnFinishedPushData = {
  sessionTitle: string
  machine: string
  agent?: string
  body: string
  eventId: string
  outcome: "done" | "failed"
  firstPrompt?: string
  changes: { added: number; removed: number; files: number }
  reason?: PushReason
  copy?: PhoneCopy
}

export type DomainEventInput =
  | { type: "session.deleted"; sessionId: string; traceId?: string }
  | { type: "turn.started"; sessionId: string; promptText: string; continuation: boolean; traceId?: string }
  | {
      type: "turn.status"
      sessionId: string
      status: "running" | "idle" | "waiting"
      end?: LiveTurnEnd
      changes?: TurnOutcome["changes"]
      traceId?: string
    }
  | {
      type: "turn.tool"
      sessionId: string
      tool: { id: string; tool: string; title: string; kind: ToolKind; status: ToolStatus }
      traceId?: string
    }
  | { type: "turn.plan"; sessionId: string; entries: PlanEntry[]; traceId?: string }
  | { type: "turn.background"; sessionId: string; open: number; traceId?: string }
  | { type: "turn.stalled"; sessionId: string; stalled: boolean; traceId?: string }
  | { type: "turn.limit_resumed"; sessionId: string; title: string; machine: string; agent?: string; traceId?: string }
  | {
      type: "permission.requested"
      sessionId: string
      requestId: string
      tool: string
      title: string
      detail: string
      kind: ToolKind
      risk: PermissionRisk
      cardMayCarry: boolean
      pushPayload: PushPayload
      traceId?: string
    }
  | {
      type: "question.requested"
      sessionId: string
      requestId: string
      questions: QuestionItem[]
      pushQuestion: PushQuestion
      pushPayload: PushPayload
      traceId?: string
    }
  | { type: "interaction.settled"; sessionId: string; requestId: string; traceId?: string }
  | {
      type: "turn.finished"
      sessionId: string
      turnId?: string
      agent?: string
      ownsCard: boolean
      emitLiveIdle: boolean
      cardEnd?: LiveTurnEnd
      changes?: TurnOutcome["changes"]
      push?: TurnFinishedPushData
      traceId?: string
    }
  | { type: "watch.frame"; important: boolean; traceId?: string }

export type DomainEvent = Readonly<DomainEventInput & { seq: number; at: number; traceId: string }>

export type DomainEventListener = (event: DomainEvent) => void

export type DomainBusMetrics = {
  published: number
  delivered: number
  subscriberErrors: number
  subscribers: number
  historySize: number
  historyCapacity: number
  closed: boolean
}

export type DomainBusOptions = {
  historyLimit?: number
  now?: () => number
  onError?: (subscriberId: string, event: DomainEvent, error: unknown) => void
}

type Subscriber = { id: string; listener: DomainEventListener }

export const DEFAULT_DOMAIN_HISTORY_LIMIT = 2048

/**
 * In-process synchronous domain event bus with monotonic `seq`, `traceId`,
 * bounded circular history, and per-subscriber error isolation.
 */
export class DomainBus {
  private readonly historyCapacity: number
  private readonly now: () => number
  private readonly onError: (subscriberId: string, event: DomainEvent, error: unknown) => void
  private readonly ring: Array<DomainEvent | undefined>
  private ringHead = 0
  private ringSize = 0
  private subs: ReadonlyArray<Subscriber> = []
  private seq = 0
  private published = 0
  private delivered = 0
  private subscriberErrors = 0
  private closed = false

  constructor(options: DomainBusOptions = {}) {
    const requested = options.historyLimit ?? DEFAULT_DOMAIN_HISTORY_LIMIT
    const finiteLimit = Number.isFinite(requested) ? requested : DEFAULT_DOMAIN_HISTORY_LIMIT
    this.historyCapacity = Math.max(0, Math.min(DEFAULT_DOMAIN_HISTORY_LIMIT, Math.floor(finiteLimit)))
    this.now = options.now ?? Date.now
    this.onError =
      options.onError ??
      ((subscriberId, event, error) => {
        console.warn(`rudderd: domain bus subscriber "${subscriberId}" failed on ${event.type}#${event.seq}:`, error)
      })
    this.ring = this.historyCapacity > 0 ? new Array<DomainEvent | undefined>(this.historyCapacity) : []
  }

  subscribe(id: string, listener: DomainEventListener): () => void {
    if (this.closed) return () => {}
    const entry: Subscriber = { id, listener }
    this.subs = [...this.subs, entry]
    let active = true
    return () => {
      if (!active) return
      active = false
      this.subs = this.subs.filter((sub) => sub !== entry)
    }
  }

  publish(input: DomainEventInput): DomainEvent | null {
    if (this.closed) return null
    const seq = ++this.seq
    const event = Object.freeze({
      ...input,
      seq,
      at: this.now(),
      traceId: input.traceId ?? crypto.randomUUID(),
    }) as DomainEvent
    this.published += 1
    this.recordHistory(event)
    const snapshot = this.subs
    for (let i = 0; i < snapshot.length; i += 1) {
      const sub = snapshot[i]!
      try {
        sub.listener(event)
        this.delivered += 1
      } catch (error) {
        this.subscriberErrors += 1
        try {
          this.onError(sub.id, event, error)
        } catch {
          // Error reporting itself must never disrupt sibling projections or callers.
        }
      }
    }
    return event
  }

  private recordHistory(event: DomainEvent): void {
    if (this.historyCapacity <= 0) return
    const index = (this.ringHead + this.ringSize) % this.historyCapacity
    this.ring[index] = event
    if (this.ringSize < this.historyCapacity) {
      this.ringSize += 1
    } else {
      this.ringHead = (this.ringHead + 1) % this.historyCapacity
    }
  }

  recent(limit = 64): DomainEvent[] {
    if (this.ringSize === 0 || limit <= 0) return []
    const take = Math.min(this.ringSize, Math.floor(limit))
    const startOffset = this.ringSize - take
    const out: DomainEvent[] = new Array(take)
    for (let i = 0; i < take; i += 1) {
      out[i] = this.ring[(this.ringHead + startOffset + i) % this.historyCapacity]!
    }
    return out
  }

  metrics(): DomainBusMetrics {
    return {
      published: this.published,
      delivered: this.delivered,
      subscriberErrors: this.subscriberErrors,
      subscribers: this.subs.length,
      historySize: this.ringSize,
      historyCapacity: this.historyCapacity,
      closed: this.closed,
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.subs = []
    this.ring.fill(undefined)
    this.ringHead = 0
    this.ringSize = 0
  }
}
