import type { AgentEvent, BackgroundTask } from "../adapter/types"

// A background task that failed while the agent kept working is the agent's business: it read the result and went on
// (a test run it then fixed, an `rg` without a match). Only a failure nothing followed is news for the user, so the
// daemon marks the others `handled` once, here, and every client counts the rest.

/** The message, thought or tool call this event belongs to; null for everything that is not the agent's own work. */
function stepId(event: AgentEvent): string | null {
  if (event.type === "text") return event.notice || !event.text ? null : `text:${event.id}`
  if (event.type === "reasoning") return `reasoning:${event.id}`
  return event.type === "tool" ? `tool:${event.id}` : null
}

/**
 * The tasks after [event], or null when nothing changed. [seen] holds the turn's steps so far: the rest of a message or
 * the result of a tool that was already under way says nothing about a failure in between.
 */
export function markHandled(tasks: BackgroundTask[] | undefined, event: AgentEvent, seen: Set<string>): BackgroundTask[] | null {
  const id = stepId(event)
  if (!id || seen.has(id)) return null
  seen.add(id)
  if (!tasks?.some((task) => task.status === "failed" && !task.handled)) return null
  return tasks.map((task) => (task.status === "failed" ? { ...task, handled: true } : task))
}

/** The adapter's whole list again: a failure already handled stays so, unless the task ran again in between. */
export function keepHandled(previous: BackgroundTask[] | undefined, next: BackgroundTask[]): BackgroundTask[] {
  const handled = new Set(previous?.filter((task) => task.handled).map((task) => task.id))
  return next.map((task) => (task.status === "failed" && handled.has(task.id) ? { ...task, handled: true } : { ...task }))
}
