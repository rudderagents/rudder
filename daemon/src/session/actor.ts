export const DEFAULT_SESSION_ACTOR_MAX_QUEUE = 256

export type SessionActorMetrics = {
  activeActors: number
  queuedCommands: number
  processedCommands: number
  rejectedCommands: number
  maxQueueDepth: number
  maxWaitMs: number
  closed: boolean
}

type QueuedCommand<T> = {
  fn: () => Promise<T> | T
  enqueuedAt: number
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

type SessionActor = {
  running: boolean
  activePromise: Promise<void> | null
  queue: QueuedCommand<unknown>[]
}

function busyError(message: string): Error {
  return Object.assign(new Error(message), { code: "busy" })
}

/**
 * Per-session bounded FIFO mailbox executor with immediate idle eviction.
 * Serializes mutations within the same session without cross-session head-of-line blocking.
 */
export class SessionActorPool {
  private readonly maxQueue: number
  private readonly actors = new Map<string, SessionActor>()
  private closed = false
  private processedCommands = 0
  private rejectedCommands = 0
  private maxQueueDepth = 0
  private maxWaitMs = 0

  constructor(options: { maxQueue?: number } = {}) {
    const rawMax = options.maxQueue ?? DEFAULT_SESSION_ACTOR_MAX_QUEUE
    this.maxQueue = Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : DEFAULT_SESSION_ACTOR_MAX_QUEUE
  }

  enqueue<T>(sessionId: string, fn: () => Promise<T> | T): Promise<T> {
    if (this.closed) {
      this.rejectedCommands += 1
      return Promise.reject(busyError("session actor pool is closing"))
    }
    let actor = this.actors.get(sessionId)
    if (!actor) {
      actor = { running: false, activePromise: null, queue: [] }
      this.actors.set(sessionId, actor)
    }
    if (actor.running && actor.queue.length >= this.maxQueue) {
      this.rejectedCommands += 1
      return Promise.reject(busyError(`session ${sessionId} mailbox full`))
    }

    const enqueuedAt = Date.now()
    return new Promise<T>((resolve, reject) => {
      actor.queue.push({
        fn: fn as () => Promise<unknown> | unknown,
        enqueuedAt,
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      if (actor.queue.length > this.maxQueueDepth) {
        this.maxQueueDepth = actor.queue.length
      }
      if (!actor.running) {
        this.startDrain(sessionId, actor)
      }
    })
  }

  private startDrain(sessionId: string, actor: SessionActor): void {
    actor.running = true
    const runLoop = async () => {
      try {
        while (true) {
          if (this.closed) {
            this.rejectQueued(actor, "session actor pool is closing")
            break
          }
          const next = actor.queue.shift()
          if (!next) break
          const waitMs = Math.max(0, Date.now() - next.enqueuedAt)
          if (waitMs > this.maxWaitMs) this.maxWaitMs = waitMs
          try {
            const value = await next.fn()
            next.resolve(value)
          } catch (error) {
            next.reject(error)
          } finally {
            this.processedCommands += 1
          }
        }
      } finally {
        actor.running = false
        actor.activePromise = null
        if (actor.queue.length === 0 && this.actors.get(sessionId) === actor) {
          this.actors.delete(sessionId)
        }
      }
    }
    actor.activePromise = runLoop()
  }

  private rejectQueued(actor: SessionActor, message: string): void {
    while (actor.queue.length > 0) {
      const pending = actor.queue.shift()!
      this.rejectedCommands += 1
      pending.reject(busyError(message))
    }
  }

  metrics(): SessionActorMetrics {
    let queuedCommands = 0
    for (const actor of this.actors.values()) {
      queuedCommands += actor.queue.length
    }
    return {
      activeActors: this.actors.size,
      queuedCommands,
      processedCommands: this.processedCommands,
      rejectedCommands: this.rejectedCommands,
      maxQueueDepth: this.maxQueueDepth,
      maxWaitMs: this.maxWaitMs,
      closed: this.closed,
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const inflight: Promise<void>[] = []
    for (const [sessionId, actor] of this.actors) {
      this.rejectQueued(actor, "session actor pool is closing")
      if (actor.activePromise) {
        inflight.push(actor.activePromise)
      } else if (!actor.running) {
        this.actors.delete(sessionId)
      }
    }
    await Promise.allSettled(inflight)
  }
}
