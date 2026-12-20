// opencode question and todo payloads mapped to Rudder's question card and plan card (opencode 1.19.6 recordings in
// fixtures/opencode/recorded: question.jsonl, todos.jsonl).
import { arr, obj, str } from "./json"
import type { PlanEntry, QuestionAnswers, QuestionItem } from "./types"

/**
 * `question.asked` `questions` -> card items, one slot per opencode question (undefined for one without text, so reply
 * indices stay aligned). opencode's `custom` (a typed answer) defaults to true.
 */
export function opencodeQuestions(requestId: string, questions: unknown): (QuestionItem | undefined)[] {
  return arr(questions).map(obj).map((q) => {
    const question = str(q.question)
    if (!question) return undefined
    const options = arr(q.options).map(obj).flatMap((o) => {
      const label = str(o.label)
      const description = str(o.description)
      return label ? [{ label, ...(description ? { description } : {}) }] : []
    })
    const header = str(q.header)
    return { nativeId: requestId, question, ...(header ? { header } : {}), options, multiSelect: q.multiple === true, allowsOther: q.custom !== false }
  })
}

/**
 * The card's answers as `POST /question/{id}/reply` `answers`: one entry per slot of opencodeQuestions(), in opencode's
 * question order (an empty answer for a slot without a card item). The card keys answers by question text.
 */
export function opencodeAnswers(slots: (QuestionItem | undefined)[], answers: QuestionAnswers): string[][] {
  return slots.map((item) => {
    const answer = item ? answers[item.question] : undefined
    if (Array.isArray(answer)) return answer.filter(Boolean)
    return answer ? [answer] : []
  })
}

/** `todo.updated` `todos` -> plan entries; cancelled items are dropped, unknown states are pending. */
export function opencodePlan(todos: unknown): PlanEntry[] {
  return arr(todos).map(obj).flatMap((todo): PlanEntry[] => {
    const content = str(todo.content)
    if (!content || todo.status === "cancelled") return []
    const status = todo.status === "in_progress" || todo.status === "completed" ? todo.status : "pending"
    return [{ content, status }]
  })
}
