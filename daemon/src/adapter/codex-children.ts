import type { BackgroundTask, LeftRunningReport } from "./types"

type Run<Conn> = { conn: Conn; parent: string; task: BackgroundTask; turnId?: string; endedTurnId?: string; unmatchedStart?: boolean; interaction?: string; nextStart?: (id?: string) => void; stopping?: Promise<boolean>; runningSince: number; reported?: boolean }
type Status = "done" | "failed" | "cancelled"

/**
 * Codex subagent threads, for the ones still running after their parent's turn closed. The turn is not held for them:
 * Codex takes no steer once its turn/completed is out, and a subagent's late approval needs an idle session to be asked
 * in. While a parent's turn speaks, its spawn cards tell the story and only what an earlier turn left running is kept up.
 */
export class CodexChildren<Conn extends object> {
  sink?: (report: LeftRunningReport) => void
  private readonly runs = new Map<string, Run<Conn>>()
  // A child's turn/started can overtake the spawn item that names its parent.
  private readonly early = new Map<string, { turnId: string; status?: Status; conn?: Conn }>()

  constructor(
    private readonly owner: (parent: string) => LeftRunningReport["identity"] | undefined,
    private readonly speaking: (threadId: string) => boolean,
    // A subagent running longer than this may be lost: it stops keeping its thread and process from being retired.
    private readonly keepMs: number,
  ) {}

  spawned(conn: Conn, parent: string, child: string, card: { title: string; toolId: string }, initiallyRunning = false) {
    if (this.runs.get(child)?.task.toolId === card.toolId) return
    const early = this.early.get(child)
    this.early.delete(child)
    const status = early?.status ?? (early || initiallyRunning ? "running" : "done")
    const now = Date.now()
    this.runs.set(child, { conn, parent, turnId: early?.status ? undefined : early?.turnId, endedTurnId: early?.status ? early.turnId : undefined,
      runningSince: now, task: { id: child, kind: "subagent", ...card, startedAt: now, status, ...(early?.status ? { endedAt: now } : {}) } })
  }

  /** An earlier subagent was woken again (`subAgentActivity kind:"interacted"`). */
  reopened(conn: Conn, parent: string, child: string, card: { title: string; toolId: string }) {
    const run = this.runs.get(child)
    if (!run) {
      this.spawned(conn, parent, child, card, true)
      this.runs.get(child)!.interaction = card.toolId
      return
    }
    if (run.interaction === card.toolId) return
    run.interaction = card.toolId
    if (run.unmatchedStart) {
      run.unmatchedStart = false
      return
    }
    run.conn = conn
    run.parent = parent
    run.runningSince = Date.now()
    run.task = { ...run.task, status: "running", endedAt: undefined }
    this.report(parent)
  }

  /** A subagent ended by parent-level activity (`subAgentActivity kind:"completed" | "interrupted"`). */
  activityEnded(child: string, status: Status) {
    const early = this.early.get(child)
    if (early) early.status = status
    const run = this.runs.get(child)
    if (run?.task.status === "running") this.end([run], status)
  }

  started(threadId: string, turnId: string, conn?: Conn) {
    const run = this.runs.get(threadId)
    if (!run) {
      if (!this.speaking(threadId) && this.early.get(threadId)?.turnId !== turnId) this.early.set(threadId, { turnId, conn })
      return
    }
    if (run.endedTurnId === turnId || run.turnId === turnId) return
    if (run.task.status !== "running" && run.endedTurnId) run.unmatchedStart = true
    run.turnId = turnId
    run.nextStart?.(turnId)
    run.runningSince = Date.now()
    run.task = { ...run.task, status: "running", endedAt: undefined }
    this.report(run.parent)
  }

  completed(threadId: string, turnId: string, status: string) {
    const terminal = status === "failed" ? "failed" : status === "interrupted" ? "cancelled" : "done"
    const early = this.early.get(threadId)
    if (early?.turnId === turnId) early.status = terminal
    const run = this.runs.get(threadId)
    if (run?.turnId === turnId) this.end([run], terminal)
    else if (run?.endedTurnId === turnId && run.task.status === "done" && terminal !== "done") {
      run.task = { ...run.task, status: terminal }
      this.report(run.parent)
    }
  }

  /** The parent's turn closed, or one of its subagents changed after that. */
  report(parent: string) {
    const identity = this.owner(parent)
    const speaking = this.speaking(parent)
    const shown = this.of(parent).filter((run) => run.reported || (!speaking && run.task.status === "running"))
    if (!identity || shown.length === 0) return
    for (const run of shown) run.reported = true
    this.sink?.({ identity, tasks: shown.map((run) => run.task) })
  }

  /** A new turn on the parent: the finished ones have been told. */
  forgetEnded(parent: string | undefined) {
    for (const run of this.of(parent)) if (run.task.status !== "running") this.runs.delete(run.task.id)
  }

  /** What the phone shows running for this thread, with the turn to interrupt. */
  open(parent: string | undefined): { conn: Conn; threadId: string; turnId?: string }[] {
    return this.of(parent).flatMap((run) => (run.reported && run.task.status === "running" ? [{ conn: run.conn, threadId: run.task.id, turnId: run.turnId }] : []))
  }

  async stop(parent: string | undefined, interrupt: (conn: Conn, child: string, turnId: string) => Promise<unknown>): Promise<boolean> {
    const targets = this.of(parent).filter((run) => run.reported && run.task.status === "running")
    const results = await Promise.allSettled(targets.map(async (run) => {
      if (run.stopping) return run.stopping
      if (run.turnId) {
        await interrupt(run.conn, run.task.id, run.turnId)
        return true
      }
      run.stopping = new Promise<string | undefined>((resolve) => {
        const timeout = setTimeout(resolve, 10_000)
        run.nextStart = (id) => { clearTimeout(timeout); resolve(id) }
      }).then(async (id) => {
        if (!id || run.turnId !== id) return false
        await interrupt(run.conn, run.task.id, id)
        return true
      }).finally(() => { delete run.nextStart; delete run.stopping })
      return run.stopping
    }))
    return results.some((result) => result.status === "fulfilled" && Boolean(result.value))
  }

  /** A running subagent still needs this thread, or (no thread) this process. */
  keeps(conn: Conn, parent?: string): boolean {
    return [...this.runs.values()].some((run) =>
      run.conn === conn && (!parent || run.parent === parent) && run.task.status === "running" && Date.now() - run.runningSince < this.keepMs)
  }

  /** Nothing more will be heard from this thread and its subagents, or (no thread) from this process. */
  lost(conn: Conn, threadId?: string) {
    for (const [id, early] of this.early) if (early.conn === conn && (!threadId || id === threadId)) this.early.delete(id)
    const gone = [...this.runs.values()].filter((run) => run.conn === conn && (!threadId || run.task.id === threadId || run.parent === threadId))
    this.end(gone, "cancelled")
    for (const run of gone) this.runs.delete(run.task.id)
  }

  private of(parent: string | undefined) {
    return [...this.runs.values()].filter((run) => run.parent === parent)
  }

  private end(runs: Run<Conn>[], status: Status) {
    const open = runs.filter((run) => run.task.status === "running")
    for (const run of open) {
      run.endedTurnId = run.turnId ?? run.endedTurnId
      run.turnId = undefined
      run.nextStart?.()
      run.task = { ...run.task, status, endedAt: Date.now() }
    }
    for (const parent of new Set(open.map((run) => run.parent))) this.report(parent)
  }
}
