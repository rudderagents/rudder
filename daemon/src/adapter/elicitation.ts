// MCP form elicitation (`requestedSchema`, MCP 2025-11-25) as Rudder questions, and the phone's answers back as the
// form's `content`. Claude, Codex and Grok forward the same schema; each adapter words its own reply.
import { arr, isObject, type Json, obj, str } from "./json"
import { FORM_CONTENT } from "./types"
import type { AdapterContext, QuestionAnswerItem, QuestionAnswerSpec, QuestionAnswers, QuestionItem, QuestionRequest, QuestionSpecSelection, QuestionSpecSelections } from "./types"

export type FormMapping = {
  request: QuestionRequest
  answerSpec: QuestionAnswerSpec
  content(answers: QuestionAnswers): Record<string, unknown>
  specContent(answers: QuestionSpecSelections): Record<string, unknown>
}

export type SchemaGrouper = (ctx: { message: string; properties: Record<string, Json>; required: Set<string> }) => FormMapping | undefined

// Booleans read as two options; the form's own language is the server's, so the words stay English.
const YES = "Yes"
const NO = "No"

type Choice<T = string> = { label: string; value: T }
type Field = {
  key: string
  item: QuestionItem
  schema: Json
  choices?: Choice<string | boolean>[]
  omit?: string
  read(answer: string | string[]): unknown
}

export class FormValidationError extends Error {}

const AGY_MESSAGE = /^The agent has (?:a question|([1-9]\d*) questions?)\.$/
const AGY_OTHER_PREFIX = "Optional free-form answer to: "

type AntigravityGroup = {
  choiceKey: string
  otherKey: string
  choices: Choice<string>[]
  otherSchema: Json
  item: QuestionItem
  omit: string
}

/**
 * Collapses Antigravity `ask_question` elicitation schemas (`q{i}` choice + `q{i}_other` text) into
 * `allowsOther: true` items only when the verified structural contract holds (machine ID pairing,
 * `"Optional free-form answer to: <title>"` back-reference, `"The agent has N question(s)."` envelope,
 * and empty `required`).
 */
export const antigravitySchemaGrouper: SchemaGrouper = ({ message, properties, required }) => {
  const match = AGY_MESSAGE.exec(message.trim())
  if (!match || required.size > 0) return undefined
  const count = Number(match[1] ?? 1)
  if (Object.keys(properties).length !== count * 2) return undefined

  const groups: AntigravityGroup[] = []
  const items: QuestionAnswerItem[] = []
  let hasMultipleChoice = false
  for (let index = 1; index <= count; index += 1) {
    const choiceKey = `q${index}`
    const otherKey = `${choiceKey}_other`
    if (!Object.hasOwn(properties, choiceKey) || !Object.hasOwn(properties, otherKey)) return undefined
    const choiceRaw = properties[choiceKey]
    const otherRaw = properties[otherKey]
    if (!isObject(choiceRaw) || !isObject(otherRaw)) return undefined
    const multiSelect = choiceRaw.type === "array"
    if ((!multiSelect && choiceRaw.type !== "string") || choiceRaw.default !== undefined) return undefined
    if (otherRaw.type !== "string" || otherRaw.default !== undefined) return undefined
    if (otherRaw.enum !== undefined || otherRaw.oneOf !== undefined || otherRaw.anyOf !== undefined) return undefined

    const title = str(choiceRaw.title)
    if (!title.trim() || otherRaw.description !== `${AGY_OTHER_PREFIX}${title}`) return undefined

    const optionSchema = multiSelect ? obj(choiceRaw.items) : choiceRaw
    if (multiSelect && (optionSchema.enum !== undefined || optionSchema.oneOf !== undefined)) return undefined
    const oneOf = arr(multiSelect ? optionSchema.anyOf : choiceRaw.oneOf)
    if (oneOf.length === 0) return undefined
    const choices: Choice<string>[] = []
    for (const entry of oneOf) {
      if (!isObject(entry) || typeof entry.const !== "string" || entry.const.length === 0) return undefined
      if (entry.title !== undefined && typeof entry.title !== "string") return undefined
      choices.push({ value: entry.const, label: str(entry.title) || entry.const })
    }
    hasMultipleChoice ||= multiSelect

    const header = title
    const question = str(choiceRaw.description) || header
    items.push({
      id: `field-${items.length}`,
      question,
      header,
      multiSelect: false,
      allowsOther: true,
      options: choices.map((choice, optionIndex) => ({ id: `option-${optionIndex}`, label: choice.label })),
      input: "choice",
      canOmit: true,
      hasDefault: false,
    })

    const legacyOptions = choices.map((choice) => ({ label: choice.label }))
    let omit = "Leave blank (omit field)"
    while (legacyOptions.some((option) => option.label === omit)) omit += " ·"
    legacyOptions.push({ label: omit })
    groups.push({
      choiceKey,
      otherKey,
      choices,
      otherSchema: otherRaw,
      omit,
      item: { question, header, options: legacyOptions, multiSelect: false, allowsOther: true },
    })
  }

  if (hasMultipleChoice) {
    // Keep the original independent fields and wire answers available to every v1 client.
    const form = formQuestions(message, { type: "object", properties })
    if (!form) return undefined
    const byKey = new Map(Object.keys(properties).map((key, index) => [key, form.answerSpec.items[index]!]))
    for (const group of groups) byKey.get(group.choiceKey)!.otherFieldId = byKey.get(group.otherKey)!.id
    return form
  }

  const intro = message.trim()
  if (intro && groups[0]) groups[0].item.question = `${intro}\n${groups[0].item.question}`
  distinctTexts(groups.map((group) => group.item))

  return {
    request: { questions: groups.map((group) => group.item) },
    answerSpec: { version: 1, kind: "form", ...(intro ? { intro } : {}), items },
    content(answers) {
      const out: [string, unknown][] = []
      for (const group of groups) {
        const answer = answers[group.item.question]
        if (answer === undefined) continue
        let single: string
        if (Array.isArray(answer)) {
          if (answer.length === 0 || (answer.length === 1 && (answer[0] === group.omit || answer[0] === ""))) continue
          if (answer.length !== 1 || typeof answer[0] !== "string") {
            throw new FormValidationError(`${group.item.header}: choose one option or enter custom text`)
          }
          single = answer[0]
        } else {
          if (answer === group.omit || answer === "") continue
          single = answer
        }
        const matching = group.choices.filter((choice) => choice.label === single)
        if (matching.length === 1) out.push([group.choiceKey, matching[0]!.value])
        else if (matching.length > 1) throw new FormValidationError(`${group.item.header}: choose listed options`)
        else {
          validateStringBounds(group.item.header ?? group.choiceKey, group.otherSchema, single)
          out.push([group.otherKey, single])
        }
      }
      return Object.fromEntries(out)
    },
    specContent(answers) {
      const known = new Set(items.map((item) => item.id))
      if (Object.keys(answers).some((id) => !known.has(id))) throw new FormValidationError("unknown form field")
      const out: [string, unknown][] = []
      for (const [index, group] of groups.entries()) {
        const item = items[index]!
        const selection = answers[item.id]
        const invalid = (reason: string): never => { throw new FormValidationError(`${item.header}: ${reason}`) }
        const action = selection?.action
        if (action && (selection?.optionIds !== undefined || selection.text !== undefined)) invalid("choose an answer or a field action")
        if (selection === undefined || action === "omit") continue
        if (action === "default") invalid("this field has no default")
        if (selection.optionIds !== undefined && selection.text !== undefined) invalid("choose a listed option or enter custom text")
        if (selection.optionIds !== undefined) {
          const ids = selection.optionIds
          if (new Set(ids).size !== ids.length || ids.length !== 1) invalid("choose listed options")
          const optionIndex = item.options.findIndex((option) => option.id === ids[0])
          const choice = group.choices[optionIndex]
          if (!choice) invalid("choose listed options")
          out.push([group.choiceKey, choice.value])
        } else if (selection.text !== undefined) {
          if (!selection.text.trim()) invalid("enter an answer")
          validateStringBounds(item.header ?? group.choiceKey, group.otherSchema, selection.text)
          out.push([group.otherKey, selection.text])
        } else {
          invalid("choose listed options or enter custom text")
        }
      }
      return Object.fromEntries(out)
    },
  }
}

/** Undefined when a field is not one the spec allows (a nested object, an array of free text): the caller declines. */
export function formQuestions(message: string, schema: unknown, grouper?: SchemaGrouper): FormMapping | undefined {
  if (!isObject(schema) || (schema.type !== undefined && schema.type !== "object")) return undefined
  if (schema.properties !== undefined && !isObject(schema.properties)) return undefined
  const rawProperties = obj(schema.properties)
  const required = new Set(arr(schema.required).filter((key): key is string => typeof key === "string"))
  if ([...required].some((key) => !Object.hasOwn(rawProperties, key))) return undefined
  const entries: [string, Json][] = []
  for (const [key, raw] of Object.entries(rawProperties)) {
    if (!isObject(raw)) return undefined
    entries.push([key, raw])
  }
  if (entries.length > 0 && grouper) {
    const grouped = grouper({ message, properties: Object.fromEntries(entries), required: new Set(required) })
    if (grouped) return grouped
  }
  const fields: Field[] = []
  const items: QuestionAnswerItem[] = []
  for (const [key, raw] of entries) {
    const field = fieldOf(key, raw)
    if (!field) return undefined
    const { question, header, multiSelect, allowsOther } = field.item
    items.push({
      id: `field-${items.length}`,
      question,
      header,
      multiSelect,
      allowsOther,
      options: field.item.options.map((option, index) => ({ ...option, id: `option-${index}` })),
      input: field.choices ? "choice" : raw.type === "number" || raw.type === "integer" ? raw.type : "text",
      canOmit: !required.has(key),
      hasDefault: raw.default !== undefined,
      ...(multiSelect && typeof raw.minItems === "number" ? { minSelections: raw.minItems } : {}),
      ...(multiSelect && typeof raw.maxItems === "number" ? { maxSelections: raw.maxItems } : {}),
    })
    let omit: string | undefined
    if (!required.has(key) || raw.default !== undefined) {
      omit = raw.default !== undefined ? "Leave blank (use default)" : "Leave blank (omit field)"
      while (field.item.options.some((option) => option.label === omit)) omit += " ·"
      field.item.options.push({ label: omit })
    }
    fields.push({ ...field, schema: raw, omit })
  }
  const intro = message.trim()
  if (intro && fields[0]) fields[0].item.question = `${intro}\n${fields[0].item.question}`
  distinctTexts(fields.map((field) => field.item))
  return {
    request: { questions: fields.map((field) => field.item) },
    answerSpec: { version: 1, kind: "form", ...(intro ? { intro } : {}), items },
    content(answers) {
      const out: [string, unknown][] = []
      for (const field of fields) {
        const answer = answers[field.item.question]
        const omitted = field.omit !== undefined && (answer === field.omit || (Array.isArray(answer) && answer.length === 1 && answer[0] === field.omit))
        const missing = omitted || answer === undefined || (answer === "" && (!required.has(field.key) || field.schema.type !== "string"))
        let value: unknown
        if (missing) {
          if (field.schema.default !== undefined) value = field.schema.default
          else if (required.has(field.key)) throw new FormValidationError(`${field.item.header}: an answer is required`)
          else continue
        } else value = field.read(answer)
        validateValue(field, value)
        out.push([field.key, value])
      }
      return Object.fromEntries(out)
    },
    specContent(answers) {
      const known = new Set(items.map((item) => item.id))
      if (Object.keys(answers).some((id) => !known.has(id))) throw new FormValidationError("unknown form field")
      const out: [string, unknown][] = []
      for (const [index, field] of fields.entries()) {
        const item = items[index]!
        const value = readSpecField(field, item, answers[item.id])
        if (value !== undefined) out.push([field.key, value])
      }
      return Object.fromEntries(out)
    },
  }
}

function readSpecField(field: Field, item: QuestionAnswerItem, selection: QuestionSpecSelection | undefined): unknown {
  const invalid = (reason: string): never => { throw new FormValidationError(`${item.header}: ${reason}`) }
  const action = selection?.action
  if (action && (selection?.optionIds !== undefined || selection.text !== undefined)) invalid("choose an answer or a field action")
  if (action === "omit") {
    if (!item.canOmit) invalid("this field cannot be omitted")
    return undefined
  }
  let value: unknown
  if (selection === undefined || action === "default") {
    if (item.hasDefault) value = field.schema.default
    else if (action === "default") invalid("this field has no default")
    else if (item.canOmit) return undefined
    else invalid("an answer is required")
  } else if (field.choices) {
    const ids = selection.optionIds ?? invalid("choose listed options")
    if (selection.text !== undefined || new Set(ids).size !== ids.length || (!item.multiSelect && ids.length !== 1)) invalid("choose listed options")
    const values = ids.map((id) => {
      const index = item.options.findIndex((option) => option.id === id)
      return field.choices?.[index]?.value ?? invalid("choose listed options")
    })
    value = item.multiSelect ? values : values[0]
  } else {
    const answer = selection.text ?? invalid("enter an answer")
    if (selection.optionIds !== undefined) invalid("enter an answer")
    value = field.read(answer)
  }
  validateValue(field, value)
  return value
}

function validateStringBounds(header: string, raw: Json, text: string): void {
  if (typeof raw.minLength === "number" && [...text].length < raw.minLength) throw new FormValidationError(`${header}: minimum length is ${raw.minLength}`)
  if (typeof raw.maxLength === "number" && [...text].length > raw.maxLength) throw new FormValidationError(`${header}: maximum length is ${raw.maxLength}`)
}

function validateValue(field: Field, value: unknown): void {
  const raw = field.schema
  const invalid = (reason: string): never => { throw new FormValidationError(`${field.item.header}: ${reason}`) }
  if (raw.type === "number" || raw.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) invalid("enter a finite number")
    const number = value as number
    if (raw.type === "integer" && !Number.isInteger(number)) invalid("enter a whole number")
    if (typeof raw.minimum === "number" && number < raw.minimum) invalid(`minimum is ${raw.minimum}`)
    if (typeof raw.maximum === "number" && number > raw.maximum) invalid(`maximum is ${raw.maximum}`)
  } else if (raw.type === "boolean") {
    if (typeof value !== "boolean") invalid("choose Yes or No")
  } else if (raw.type === "string") {
    if (typeof value !== "string") invalid("choose a listed option or enter text")
    validateStringBounds(field.item.header ?? field.key, raw, value as string)
    const choices = choicesOf(raw)
    if (choices && !choices.some(choice => choice.value === value)) invalid("choose a listed option")
  } else if (raw.type === "array") {
    const choices = choicesOf(obj(raw.items)) ?? []
    if (!Array.isArray(value) || value.some(item => !choices.some(choice => choice.value === item))) invalid("choose listed options only")
    const count = (value as unknown[]).length
    if (typeof raw.minItems === "number" && count < raw.minItems) invalid(`choose at least ${raw.minItems}`)
    if (typeof raw.maxItems === "number" && count > raw.maxItems) invalid(`choose at most ${raw.maxItems}`)
  }
}

export async function elicitForm(form: FormMapping, ask: AdapterContext["askQuestion"], signal: AbortSignal): Promise<{ action: "accept"; content: Record<string, unknown> } | { action: "cancel" }> {
  const requestFor = (questions: QuestionItem[], spec: QuestionAnswerSpec): QuestionRequest => ({
    questions,
    form: {
      spec,
      decode: form.specContent,
      decodeLegacy(answers) {
        const normalized = Object.fromEntries(questions.flatMap((item, index) => {
          const answer = answers[item.question]
          return answer === undefined ? [] : [[form.request.questions[index]!.question, answer]]
        }))
        return form.content(normalized)
      },
    },
  })
  let request = requestFor(form.request.questions, form.answerSpec)
  while (!signal.aborted) {
    const answers = await ask(request, signal)
    if (!answers || signal.aborted) return { action: "cancel" }
    const content = answers[FORM_CONTENT]
    if (content !== undefined) return { action: "accept", content }
    try {
      return { action: "accept", content: request.form!.decodeLegacy(answers) }
    } catch (error) {
      if (!(error instanceof FormValidationError)) throw error
      request = requestFor(
        form.request.questions.map((item, index) => (index === 0 ? { ...item, question: `${error.message}\n${item.question}` } : item)),
        { ...form.answerSpec, intro: [error.message, form.answerSpec.intro].filter(Boolean).join("\n") },
      )
    }
  }
  return { action: "cancel" }
}

/**
 * The phone keys answers by question text: questions sharing one get their header (or their position) added, so one
 * answer cannot land on two fields.
 */
export function distinctTexts(items: QuestionItem[]) {
  const count = new Map<string, number>()
  for (const item of items) count.set(item.question, (count.get(item.question) ?? 0) + 1)
  const used = new Set<string>()
  items.forEach((item, index) => {
    if ((count.get(item.question) ?? 0) > 1) {
      const byHeader = item.header ? `${item.question} (${item.header})` : ""
      item.question = byHeader && !used.has(byHeader) && !count.has(byHeader) ? byHeader : `${item.question} (${index + 1})`
    }
    used.add(item.question)
  })
}

function fieldOf(key: string, raw: Json): Omit<Field, "schema"> | undefined {
  const header = str(raw.title) || key
  const question = str(raw.description) || header
  const item = (options: Choice<string | boolean>[], multiSelect: boolean, allowsOther: boolean): QuestionItem => ({
    question,
    header,
    options: options.map((choice) => ({ label: choice.label })),
    multiSelect,
    allowsOther,
  })
  const one = (answer: string | string[]) => (Array.isArray(answer) ? answer[0] ?? "" : answer)
  if (raw.type === "array") {
    const choices = choicesOf(obj(raw.items))
    if (!choices) return undefined
    const values = (answer: string | string[]) =>
      (Array.isArray(answer) ? answer : answer.split(", ")).map((label) => valueFor(choices, label))
    return { key, item: item(choices, true, false), choices, read: values }
  }
  if (raw.type === "boolean") {
    const choices = [{ label: YES, value: true }, { label: NO, value: false }]
    return { key, item: item(choices, false, false), choices, read: (answer) => choices.find((choice) => choice.label === one(answer))?.value }
  }
  if (raw.type === "number" || raw.type === "integer") {
    return {
      key,
      item: item([], false, true),
      read: (answer) => {
        const text = one(answer).trim()
        const value = Number(text)
        return text !== "" && Number.isFinite(value) ? value : undefined
      },
    }
  }
  if (raw.type === "string") {
    const choices = choicesOf(raw)
    if (choices) return { key, item: item(choices, false, false), choices, read: (answer) => valueFor(choices, one(answer)) }
    return { key, item: item([], false, true), read: one }
  }
  return undefined
}

// `enum` (with the legacy `enumNames` as labels), or titled `oneOf` / `anyOf` entries of `{const, title}`.
function choicesOf(raw: Json): Choice[] | undefined {
  const values = arr(raw.enum).filter((value): value is string => typeof value === "string")
  if (values.length) {
    const names = arr(raw.enumNames)
    return values.map((value, index) => ({ value, label: typeof names[index] === "string" ? (names[index] as string) : value }))
  }
  const titled = arr(raw.oneOf).length ? arr(raw.oneOf) : arr(raw.anyOf)
  const choices = titled.filter(isObject).filter((entry) => typeof entry.const === "string")
  if (!choices.length) return undefined
  return choices.map((entry) => ({ value: str(entry.const), label: str(entry.title) || str(entry.const) }))
}

function valueFor(choices: Choice[], label: string): string | undefined {
  const values = new Set(choices.filter((choice) => choice.label === label).map((choice) => choice.value))
  return values.size === 1 ? values.values().next().value : undefined
}
