import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { PIZZA } from "../../scripts/record/mcp-elicit-server"
import { antigravitySchemaGrouper, elicitForm, formQuestions, FormValidationError, type FormMapping, type SchemaGrouper } from "./elicitation"

// The form scripts/record/mcp-elicit-server.ts asks, as Claude 2.1.312 forwarded it (claude/recorded/elicit-form.jsonl).
const SCHEMA = {
  type: "object",
  properties: {
    toppings: {
      type: "array",
      title: "Toppings",
      description: "Pick any number",
      items: { type: "string", enum: ["cheese", "mushroom", "olive", "pepper"] },
    },
    size: { type: "string", title: "Size", oneOf: [{ const: "s", title: "Small" }, { const: "l", title: "Large" }] },
    crust: { type: "string", title: "Crust", enum: ["thin", "thick"] },
    extraSauce: { type: "boolean", title: "Extra sauce", default: false },
    count: { type: "number", title: "How many", minimum: 1, maximum: 5 },
    note: { type: "string", title: "Note for the kitchen", maxLength: 80 },
  },
  required: ["toppings", "size"],
}

describe("formQuestions", () => {
  test("one question per field, in order, with the form's message first", () => {
    const form = formQuestions("How do you want your pizza?", SCHEMA)!
    const questions = form.request.questions
    expect(questions.map((item) => item.header)).toEqual(["Toppings", "Size", "Crust", "Extra sauce", "How many", "Note for the kitchen"])
    expect(questions[0]!.question.startsWith("How do you want your pizza?\n")).toBe(true)
    expect(questions[0]).toMatchObject({ multiSelect: true, allowsOther: false })
    expect(questions[0]!.options.map((option) => option.label)).toEqual(["cheese", "mushroom", "olive", "pepper"])
    expect(questions[1]).toMatchObject({ multiSelect: false, allowsOther: false, options: [{ label: "Small" }, { label: "Large" }] })
    expect(questions[3]!.options.map((option) => option.label)).toEqual(["Yes", "No", "Leave blank (use default)"])
    expect(questions[4]).toMatchObject({ options: [{ label: "Leave blank (omit field)" }], allowsOther: true })
    expect(questions[5]).toMatchObject({ options: [{ label: "Leave blank (omit field)" }], allowsOther: true })
  })

  test("answers map back to the form's values: const for titles, booleans, numbers", () => {
    const form = formQuestions("How do you want your pizza?", SCHEMA)!
    const [toppings, size, crust, sauce, count, note] = form.request.questions.map((item) => item.question)
    const content = form.content({
      [toppings!]: ["cheese", "olive"],
      [size!]: "Large",
      [crust!]: "thin",
      [sauce!]: "Yes",
      [count!]: "2",
      [note!]: "no onions",
    })
    expect(content).toEqual(PIZZA)
  })

  test("invalid numbers and missing required answers are not silently omitted", () => {
    const form = formQuestions("", SCHEMA)!
    const [toppings, , , , count] = form.request.questions.map((item) => item.question)
    expect(() => form.content({ [toppings!]: ["pepper"], [count!]: "two" })).toThrow()
  })

  test("fields with the same text get distinct questions, so their answers do not merge", () => {
    const form = formQuestions("", {
      type: "object",
      properties: { min: { type: "number", description: "Enter a value" }, max: { type: "number", description: "Enter a value" } },
    })!
    const [min, max] = form.request.questions.map((item) => item.question)
    expect(min).not.toBe(max)
    expect(form.content({ [min!]: "1", [max!]: "5" })).toEqual({ min: 1, max: 5 })
  })

  test("a field it cannot show makes the whole form unshowable; an empty form has no questions", () => {
    expect(formQuestions("x", { type: "object", properties: { address: { type: "object" } } })).toBeUndefined()
    const empty = formQuestions("Allow it?", { type: "object", properties: {} })!
    expect(empty.request.questions).toEqual([])
    expect(empty.content({})).toEqual({})
  })
})

describe("MCP form validation", () => {
  test("answerSpec preserves duplicate-label consts, same-stem keys, false/0 defaults, omit vs default, and empty-input validation", () => {
    const form = formQuestions("Choose", {
      type: "object",
      properties: {
        size: { type: "string", description: "Value", oneOf: [{ const: "s", title: "Same" }, { const: "l", title: "Same" }] },
        note: { type: "string", description: "Value" },
        toppings: { type: "array", items: { type: "string", enum: ["cheese"] }, maxItems: 1 },
        sauce: { type: "boolean", default: false },
        count: { type: "integer", default: 0 },
      },
      required: ["size"],
    })!
    const spec = form.answerSpec
    expect(spec).toMatchObject({ version: 1, kind: "form", intro: "Choose" })
    expect(spec.items.every((item) => item.options.every((option) => !option.label.startsWith("Leave blank")))).toBe(true)
    const [size, note, toppings, sauce, count] = spec.items
    expect(size!.question).toBe(note!.question)
    expect(size!.id).not.toBe(note!.id)
    expect(size!.options.map((option) => option.label)).toEqual(["Same", "Same"])
    expect(size!.options[0]!.id).not.toBe(size!.options[1]!.id)
    expect(size!.canOmit).toBe(false)
    expect(note!.canOmit).toBe(true)
    expect(note!.input).toBe("text")
    expect(sauce!.hasDefault).toBe(true)
    expect(count!.hasDefault).toBe(true)
    expect(count!.input).toBe("integer")
    expect(toppings!.maxSelections).toBe(1)
    const answer = { [size!.id]: { optionIds: [size!.options[1]!.id] } }
    expect(form.specContent({
      ...answer,
      [note!.id]: { text: "" },
      [toppings!.id]: { optionIds: [] },
      [sauce!.id]: { action: "omit" },
      [count!.id]: { action: "default" },
    })).toEqual({ size: "l", note: "", toppings: [], count: 0 })
    expect(form.specContent(answer)).toEqual({ size: "l", sauce: false, count: 0 })
    expect(() => form.specContent({})).toThrow("an answer is required")
    expect(() => form.specContent({ [size!.id]: { action: "omit" } })).toThrow("cannot be omitted")
  })

  test("answerSpec validates explicit empty string and array constraints while allowing explicit omit", () => {
    const form = formQuestions("", {
      type: "object",
      properties: {
        note: { type: "string", minLength: 2 },
        toppings: { type: "array", items: { type: "string", enum: ["cheese", "olive"] }, minItems: 1 },
      },
    })!
    const spec = form.answerSpec
    const [note, toppings] = spec.items
    expect(form.specContent({ [note!.id]: { action: "omit" }, [toppings!.id]: { action: "omit" } })).toEqual({})
    expect(() => form.specContent({ [note!.id]: { text: "" } })).toThrow("minimum length is 2")
    expect(() => form.specContent({ [toppings!.id]: { optionIds: [] } })).toThrow("choose at least 1")
    expect(() => form.specContent({ [note!.id]: { action: "default" } })).toThrow("no default")
    expect(() => form.specContent({ [note!.id]: { text: "ok", action: "omit" } })).toThrow("choose an answer or a field action")
    expect(() => form.specContent({ unknown: { text: "x" } })).toThrow("unknown form field")
  })

  const schema = { type: "object", properties: { count: { type: "integer", title: "Count", minimum: 1, maximum: 5 } }, required: ["count"] }
  test("required integers retain their type and range", () => {
    const form = formQuestions("", schema)!
    for (const answer of ["1.5", "6", "0", "", "two"]) expect(() => form.content({ Count: answer })).toThrow()
    expect(() => form.content({})).toThrow()
    expect(form.content({ Count: "2" })).toEqual({ count: 2 })
  })

  test("defaults retain type and unknown boolean or enum labels are rejected", () => {
    const form = formQuestions("", { type: "object", properties: {
      sauce: { type: "boolean", title: "Sauce", default: false },
      size: { type: "string", title: "Size", oneOf: [{ const: "s", title: "Small" }] },
      toppings: { type: "array", title: "Toppings", items: { type: "string", enum: ["cheese"] } },
    } })!
    expect(form.content({})).toEqual({ sauce: false })
    expect(() => form.content({ Sauce: "perhaps" })).toThrow()
    expect(() => form.content({ Size: "invalid" })).toThrow()
    expect(() => form.content({ Toppings: ["cheese", "invalid"] })).toThrow()
    expect(form.content({ Size: "Small" })).toEqual({ sauce: false, size: "s" })
  })

  test("invalid editable answers are re-asked and can be corrected", async () => {
    const form = formQuestions("", schema)!
    let attempts = 0
    const result = await elicitForm(form, async request => {
      attempts++
      const question = request.questions[0]!.question
      if (attempts === 2) expect(question).toContain("Count")
      return { [question]: attempts === 1 ? "1.5" : "2" }
    }, new AbortController().signal)
    expect(result).toEqual({ action: "accept", content: { count: 2 } })
    expect(attempts).toBe(2)
  })
})

test("optional fields offer card-selectable omission and defaults without protocol changes", () => {
  const form = formQuestions("", {type:"object",properties:{note:{type:"string"},count:{type:"integer",default:2}}})!
  const answers = Object.fromEntries(form.request.questions.map(q => [q.question, [q.options.at(-1)!.label]]))
  expect(form.request.questions.every(q => q.options.some(o => o.label.startsWith("Leave blank")))).toBe(true)
  expect(form.content(answers)).toEqual({count:2})
})

describe("SchemaGrouper hook", () => {
  test("injected grouper receives { message, properties, required } and returns custom FormMapping directly", () => {
    const schema = {
      type: "object",
      properties: {
        framework: { type: "string", title: "Framework", enum: ["Next.js", "Astro"] },
        custom: { type: "string", title: "Custom" },
      },
      required: ["framework"],
    }
    const customMapping: FormMapping = {
      request: { questions: [{ question: "Framework", header: "Framework", options: [{ label: "Next.js" }, { label: "Astro" }], multiSelect: false, allowsOther: true }] },
      answerSpec: {
        version: 1,
        kind: "form",
        intro: "Pick one",
        items: [{
          id: "grouped-0",
          question: "Framework",
          header: "Framework",
          options: [{ id: "opt-0", label: "Next.js" }, { id: "opt-1", label: "Astro" }],
          multiSelect: false,
          allowsOther: true,
          input: "choice",
          canOmit: false,
          hasDefault: false,
        }],
      },
      content: (answers) => ({ framework: answers.Framework }),
      specContent: (answers) => ({ custom: answers["grouped-0"]?.text ?? "" }),
    }
    let received: Parameters<SchemaGrouper>[0] | undefined
    const grouper: SchemaGrouper = (ctx) => {
      received = ctx
      return customMapping
    }
    const form = formQuestions("Pick one", schema, grouper)
    expect(form).toBe(customMapping)
    expect(received).toBeDefined()
    expect(received!.message).toBe("Pick one")
    expect(received!.properties).toEqual(schema.properties)
    expect(received!.required).toBeInstanceOf(Set)
    expect([...received!.required]).toEqual(["framework"])
  })

  test("falls back cleanly to standard per-property mapping when grouper returns undefined", () => {
    const schema = {
      type: "object",
      properties: {
        choice: { type: "string", title: "Choice", enum: ["A", "B"] },
        note: { type: "string", title: "Note" },
      },
      required: ["choice"],
    }
    let calls = 0
    const grouper: SchemaGrouper = (ctx) => {
      calls++
      // Mutating ctx must not corrupt standard per-property fallback.
      ctx.required.delete("choice")
      delete ctx.properties.note
      return undefined
    }
    const form = formQuestions("Fill in", schema, grouper)!
    expect(calls).toBe(1)
    expect(form.answerSpec.items).toHaveLength(2)
    expect(form.answerSpec.items[0]).toMatchObject({ header: "Choice", input: "choice", canOmit: false, allowsOther: false })
    expect(form.answerSpec.items[1]).toMatchObject({ header: "Note", input: "text", canOmit: true, allowsOther: true })
    expect(() => form.specContent({})).toThrow("an answer is required")
    expect(form.specContent({
      [form.answerSpec.items[0]!.id]: { optionIds: [form.answerSpec.items[0]!.options[0]!.id] },
      [form.answerSpec.items[1]!.id]: { text: "extra" },
    })).toEqual({ choice: "A", note: "extra" })
  })

  test("basic schema validation runs before grouper and empty properties stay bare confirmations", () => {
    let calls = 0
    const grouper: SchemaGrouper = () => {
      calls++
      return undefined
    }
    expect(formQuestions("x", "not-an-object", grouper)).toBeUndefined()
    expect(formQuestions("x", { type: "string" }, grouper)).toBeUndefined()
    expect(formQuestions("x", { type: "object", properties: "bad" }, grouper)).toBeUndefined()
    expect(formQuestions("x", { type: "object", properties: [] }, grouper)).toBeUndefined()
    expect(formQuestions("x", { type: "object", properties: null }, grouper)).toBeUndefined()
    expect(formQuestions("x", { type: "object", properties: { a: { type: "string" } }, required: ["missing"] }, grouper)).toBeUndefined()
    expect(formQuestions("x", { type: "object", properties: { a: "invalid-field" } }, grouper)).toBeUndefined()
    expect(calls).toBe(0)

    const empty = formQuestions("Proceed?", { type: "object", properties: {} }, grouper)!
    const omittedProps = formQuestions("Proceed?", { type: "object" }, grouper)!
    expect(calls).toBe(0)
    expect(empty.request.questions).toEqual([])
    expect(empty.answerSpec.items).toEqual([])
    expect(empty.content({})).toEqual({})
    expect(empty.specContent({})).toEqual({})
    expect(omittedProps.request.questions).toEqual([])
    expect(omittedProps.answerSpec.items).toEqual([])
  })

  test("grouper receives valid Json property objects even if standard fieldOf would decline them", () => {
    const customMapping: FormMapping = {
      request: { questions: [] },
      answerSpec: { version: 1, kind: "form", items: [] },
      content: () => ({ ok: true }),
      specContent: () => ({ ok: true }),
    }
    const nestedSchema = { type: "object", properties: { nested: { type: "object" } } }
    expect(formQuestions("Nested", nestedSchema, () => undefined)).toBeUndefined()
    expect(formQuestions("Nested", nestedSchema, () => customMapping)).toBe(customMapping)
  })
})

describe("default formQuestions anti-grouping guarantees", () => {
  test("adjacent Other/other field after enum with Other option stays a separate independent item", () => {
    const schema = {
      type: "object",
      properties: {
        framework: { type: "string", title: "Framework", enum: ["Next.js", "Astro", "Other"] },
        other: { type: "string", title: "Other", description: "Specify another framework" },
      },
      required: ["framework"],
    }
    const form = formQuestions("Choose framework", schema)!
    expect(form.request.questions).toHaveLength(2)
    expect(form.answerSpec.items).toHaveLength(2)

    const [choiceItem, otherItem] = form.answerSpec.items
    expect(choiceItem).toMatchObject({
      header: "Framework",
      input: "choice",
      multiSelect: false,
      allowsOther: false,
      canOmit: false,
    })
    expect(choiceItem!.options.map((option) => option.label)).toEqual(["Next.js", "Astro", "Other"])
    expect(otherItem).toMatchObject({
      header: "Other",
      question: "Specify another framework",
      input: "text",
      multiSelect: false,
      allowsOther: true,
      canOmit: true,
    })

    const otherChoiceId = choiceItem!.options[2]!.id
    expect(form.specContent({
      [choiceItem!.id]: { optionIds: [otherChoiceId] },
      [otherItem!.id]: { text: "Remix" },
    })).toEqual({ framework: "Other", other: "Remix" })

    const astroChoiceId = choiceItem!.options[1]!.id
    expect(form.specContent({
      [choiceItem!.id]: { optionIds: [astroChoiceId] },
      [otherItem!.id]: { action: "omit" },
    })).toEqual({ framework: "Astro" })

    const [q0, q1] = form.request.questions.map((q) => q.question)
    expect(form.content({ [q0!]: "Other", [q1!]: "Remix" })).toEqual({ framework: "Other", other: "Remix" })
  })

  test("shuffled property order ([other, enum] vs [enum, other]) keeps both fields independent", () => {
    const enumDef = {
      type: "string",
      title: "Channel",
      oneOf: [{ const: "email", title: "Email" }, { const: "other", title: "Other" }],
    }
    const otherDef = { type: "string", title: "other", description: "If you picked Other, explain" }

    const forward = formQuestions("Contact", {
      type: "object",
      properties: { channel: enumDef, other: otherDef },
      required: ["channel"],
    })!
    const reversed = formQuestions("Contact", {
      type: "object",
      properties: { other: otherDef, channel: enumDef },
      required: ["channel"],
    })!

    expect(forward.answerSpec.items).toHaveLength(2)
    expect(reversed.answerSpec.items).toHaveLength(2)
    expect(forward.answerSpec.items.map((item) => item.header)).toEqual(["Channel", "other"])
    expect(reversed.answerSpec.items.map((item) => item.header)).toEqual(["other", "Channel"])

    const fwdChoice = forward.answerSpec.items[0]!
    const fwdOther = forward.answerSpec.items[1]!
    const revOther = reversed.answerSpec.items[0]!
    const revChoice = reversed.answerSpec.items[1]!

    expect(fwdChoice.allowsOther).toBe(false)
    expect(revChoice.allowsOther).toBe(false)
    expect(fwdChoice.options.map((o) => o.label)).toEqual(["Email", "Other"])
    expect(revChoice.options.map((o) => o.label)).toEqual(["Email", "Other"])
    expect(fwdOther.input).toBe("text")
    expect(revOther.input).toBe("text")

    expect(forward.specContent({
      [fwdChoice.id]: { optionIds: [fwdChoice.options[1]!.id] },
      [fwdOther.id]: { text: "SMS" },
    })).toEqual({ channel: "other", other: "SMS" })
    expect(reversed.specContent({
      [revOther.id]: { text: "SMS" },
      [revChoice.id]: { optionIds: [revChoice.options[1]!.id] },
    })).toEqual({ other: "SMS", channel: "other" })
  })

  test("multi-question form without verified grouping contract never auto-groups heuristically", () => {
    const schema = {
      type: "object",
      properties: {
        q1_choice: { type: "string", title: "Language", enum: ["TypeScript", "Swift", "Other"] },
        q1_other: { type: "string", title: "Other" },
        q2_choice: { type: "string", title: "Deploy", enum: ["Cloud", "On-prem", "其他"] },
        q2_other: { type: "string", title: "其他说明" },
        q3_choice: { type: "string", title: "Priority", enum: ["High", "Low", "Other"] },
        custom_detail: { type: "string", title: "Other details" },
      },
      required: ["q1_choice", "q2_choice", "q3_choice"],
    }
    const form = formQuestions("Preferences", schema)!
    const propertyKeys = Object.keys(schema.properties)
    expect(form.request.questions).toHaveLength(propertyKeys.length)
    expect(form.answerSpec.items).toHaveLength(propertyKeys.length)

    for (const index of [0, 2, 4]) {
      expect(form.answerSpec.items[index]).toMatchObject({ input: "choice", allowsOther: false, canOmit: false })
    }
    for (const index of [1, 3, 5]) {
      expect(form.answerSpec.items[index]).toMatchObject({ input: "text", allowsOther: true, canOmit: true })
    }

    const selections = Object.fromEntries(form.answerSpec.items.map((item, index) => [
      item.id,
      index % 2 === 0
        ? { optionIds: [item.options[2]!.id] }
        : { text: `custom-${index}` },
    ]))
    expect(form.specContent(selections)).toEqual({
      q1_choice: "Other",
      q1_other: "custom-1",
      q2_choice: "其他",
      q2_other: "custom-3",
      q3_choice: "Other",
      custom_detail: "custom-5",
    })
  })
})

function recordedAntigravityElicit(scenario: "elicit-zh" | "elicit-en" | "elicit-mixed-both"): { message: string; requestedSchema: Record<string, unknown>; content: Record<string, unknown> } {
  const path = join(import.meta.dir, "fixtures", "antigravity", "recorded", `${scenario}.jsonl`)
  type RecordedLine = {
    dir: string
    frame?: {
      id?: string | number
      method?: string
      params?: { message: string; requestedSchema: Record<string, unknown> }
      result?: { content: Record<string, unknown> }
    }
  }
  const lines = readFileSync(path, "utf8").trim().split("\n").slice(1).map((line) => JSON.parse(line) as RecordedLine)
  const req = lines.find((line) => line.dir === "out" && line.frame?.method === "elicitation/create")!.frame!
  const reply = lines.find((line) => line.dir === "in" && line.frame?.id === req.id && line.frame?.result)!.frame!
  return {
    message: req.params!.message,
    requestedSchema: req.params!.requestedSchema,
    content: reply.result!.content,
  }
}

describe("antigravitySchemaGrouper", () => {
  test("pairs the singular envelope with exactly one question and its optional text", () => {
    const capture = recordedAntigravityElicit("elicit-zh")
    const { q1, q1_other } = capture.requestedSchema.properties as Record<string, unknown>
    const schema = { type: "object", properties: { q1, q1_other } }
    const message = "The agent has a question."
    const form = formQuestions(message, schema, antigravitySchemaGrouper)!
    expect(form.answerSpec.items).toHaveLength(1)
    expect(form.answerSpec.intro).toBeUndefined()
    expect(form.request.questions[0]!.question.startsWith("The agent has")).toBe(false)
    expect(form.answerSpec.items[0]?.allowsOther).toBe(true)
    expect(form.specContent({ "field-0": { optionIds: ["option-1"] } })).toEqual({ q1: "2" })
    expect(form.specContent({ "field-0": { text: "Custom" } })).toEqual({ q1_other: "Custom" })
    expect(formQuestions(message, capture.requestedSchema, antigravitySchemaGrouper)?.answerSpec)
      .toEqual(formQuestions(message, capture.requestedSchema)?.answerSpec)
  })

  test("mixed form pairing keeps wire fields in order and requires the verified back-reference", () => {
    const capture = recordedAntigravityElicit("elicit-mixed-both")
    const properties = capture.requestedSchema.properties as Record<string, Record<string, unknown>>
    const reordered = { type: "object", properties: { q2_other: properties.q2_other, q1: properties.q1, q2: properties.q2, q1_other: properties.q1_other } }
    const paired = formQuestions(capture.message, reordered, antigravitySchemaGrouper)!
    expect(paired.answerSpec.intro).toBeUndefined()
    expect(paired.request.questions[0]!.question.startsWith("The agent has")).toBe(false)
    expect(paired.answerSpec.items.map((item) => item.otherFieldId)).toEqual([undefined, "field-3", "field-0", undefined])
    expect(paired.specContent({
      "field-0": { text: "Run an accessibility audit" },
      "field-1": { optionIds: ["option-0"] },
      "field-2": { optionIds: ["option-0", "option-1"] },
    })).toEqual(capture.content)
    const generic = formQuestions(capture.message, reordered)!
    expect(generic.answerSpec.items.every((item) => item.otherFieldId === undefined)).toBe(true)
    const mismatched = {
      ...reordered,
      properties: {
        ...reordered.properties,
        q2_other: { ...reordered.properties.q2_other, description: "Optional free-form answer to: Different question" },
      },
    }
    expect(formQuestions(capture.message, mismatched, antigravitySchemaGrouper)?.answerSpec).toEqual(formQuestions(capture.message, mismatched)?.answerSpec)
  })

  test("groups real Chinese 2-question capture into 2 allowsOther items and round-trips preset, custom, and omit", () => {
    const capture = recordedAntigravityElicit("elicit-zh")
    const form = formQuestions(capture.message, capture.requestedSchema, antigravitySchemaGrouper)!
    expect(form.answerSpec).toMatchObject({
      version: 1,
      kind: "form",
    })
    expect(form.answerSpec.intro).toBeUndefined()
    expect("intro" in form.answerSpec).toBe(false)
    expect(form.answerSpec.items).toHaveLength(2)
    expect(form.request.questions).toHaveLength(2)
    for (const [index, item] of form.answerSpec.items.entries()) {
      expect(item).toMatchObject({
        id: `field-${index}`,
        input: "choice",
        multiSelect: false,
        allowsOther: true,
        canOmit: true,
        hasDefault: false,
      })
      expect(item.options).toHaveLength(3)
      expect(item.options.every((option) => !option.label.startsWith("Leave blank"))).toBe(true)
    }
    expect(form.request.questions[0]!.question.startsWith("The agent has")).toBe(false)
    expect(form.request.questions.every((q) => q.allowsOther && q.options.at(-1)?.label === "Leave blank (omit field)")).toBe(true)

    const [q1, q2] = form.answerSpec.items
    // Matches the exact recorded round-trip response in elicit-zh.jsonl
    expect(form.specContent({
      [q1!.id]: { optionIds: [q1!.options[0]!.id] },
      [q2!.id]: { text: "使用本地 SQLite 文件存储" },
    })).toEqual(capture.content)

    // Omitting Q1 and picking preset Q2 clears both q1 and q1_other and q2_other
    expect(form.specContent({
      [q1!.id]: { action: "omit" },
      [q2!.id]: { optionIds: [q2!.options[1]!.id] },
    })).toEqual({ q2: "2" })
    expect(form.specContent({})).toEqual({})

    // Legacy answers path maps option labels, custom text, and blank/omit cleanly
    const [legacyQ1, legacyQ2] = form.request.questions
    expect(form.content({
      [legacyQ1!.question]: q1!.options[0]!.label,
      [legacyQ2!.question]: "使用本地 SQLite 文件存储",
    })).toEqual(capture.content)
    expect(form.content({
      [legacyQ1!.question]: "Leave blank (omit field)",
      [legacyQ2!.question]: q2!.options[2]!.label,
    })).toEqual({ q2: "3" })
  })

  test("groups real English 3-question capture with distinct option counts (2, 3, 4) and enforces validation", () => {
    const capture = recordedAntigravityElicit("elicit-en")
    const form = formQuestions(capture.message, capture.requestedSchema, antigravitySchemaGrouper)!
    expect(form.answerSpec.intro).toBeUndefined()
    expect(form.request.questions[0]!.question.startsWith("The agent has")).toBe(false)
    expect(form.answerSpec.items).toHaveLength(3)
    expect(form.answerSpec.items.map((item) => item.options.length)).toEqual([2, 3, 4])
    expect(form.answerSpec.items.every((item) => item.allowsOther && item.canOmit && item.input === "choice")).toBe(true)

    const [q1, q2, q3] = form.answerSpec.items
    expect(form.specContent({
      [q1!.id]: { optionIds: [q1!.options[0]!.id] },
      [q2!.id]: { text: "PostgreSQL with local connection pooling" },
      [q3!.id]: { optionIds: [q3!.options[2]!.id] },
    })).toEqual(capture.content)

    // Custom text on Q1, omit Q2, preset on Q3
    expect(form.specContent({
      [q1!.id]: { text: "Deno 2" },
      [q3!.id]: { optionIds: [q3!.options[3]!.id] },
    })).toEqual({ q1_other: "Deno 2", q3: "4" })

    // Mutual-exclusion and validation checks
    expect(() => form.specContent({ [q1!.id]: { optionIds: [q1!.options[0]!.id], text: "custom" } })).toThrow(FormValidationError)
    expect(() => form.specContent({ [q1!.id]: { optionIds: [q1!.options[0]!.id], action: "omit" } })).toThrow(FormValidationError)
    expect(() => form.specContent({ [q1!.id]: { action: "default" } })).toThrow(FormValidationError)
    expect(() => form.specContent({ [q1!.id]: { text: "   " } })).toThrow(FormValidationError)
    expect(() => form.specContent({ [q1!.id]: { optionIds: ["missing"] } })).toThrow(FormValidationError)
    expect(() => form.specContent({ unknown: { action: "omit" } })).toThrow(FormValidationError)
  })

  test("relies strictly on verified structural contract rather than Other label or field adjacency", () => {
    // Reordered keys and localized companion title still group when machine IDs + description cross-reference + message match
    const reorderedAndRenamedTitle = {
      type: "object",
      properties: {
        q2_other: { type: "string", title: "自定义说明", description: "Optional free-form answer to: Second question?" },
        q1: { type: "string", title: "First question?", oneOf: [{ const: "1", title: "Alpha" }, { const: "2", title: "Beta" }] },
        q2: { type: "string", title: "Second question?", oneOf: [{ const: "1", title: "Gamma" }, { const: "2", title: "Delta" }] },
        q1_other: { type: "string", title: "Custom text", description: "Optional free-form answer to: First question?" },
      },
    }
    const grouped = formQuestions("The agent has 2 questions.", reorderedAndRenamedTitle, antigravitySchemaGrouper)!
    expect(grouped.answerSpec.items).toHaveLength(2)
    expect(grouped.answerSpec.items.map((item) => item.question)).toEqual(["First question?", "Second question?"])
    expect(grouped.specContent({
      [grouped.answerSpec.items[0]!.id]: { text: "Custom 1" },
      [grouped.answerSpec.items[1]!.id]: { optionIds: [grouped.answerSpec.items[1]!.options[1]!.id] },
    })).toEqual({ q1_other: "Custom 1", q2: "2" })

    // Missing structural contract MUST NOT group even when title is "Other" and fields are adjacent
    const wrongMessage = formQuestions("Please answer these 2 questions.", reorderedAndRenamedTitle, antigravitySchemaGrouper)!
    expect(wrongMessage.answerSpec.items).toHaveLength(4)
    expect(wrongMessage.answerSpec.intro).toBe("Please answer these 2 questions.")

    const missingDescriptionLink = formQuestions("The agent has 1 question.", {
      type: "object",
      properties: {
        q1: { type: "string", title: "Runtime?", oneOf: [{ const: "1", title: "Node" }] },
        q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Different question?" },
      },
    }, antigravitySchemaGrouper)!
    expect(missingDescriptionLink.answerSpec.items).toHaveLength(2)
    expect(missingDescriptionLink.answerSpec.items[0]!.allowsOther).toBe(false)

    const nonContractOther = formQuestions("The agent has 1 question.", {
      type: "object",
      properties: {
        framework: { type: "string", title: "Framework?", enum: ["Next.js", "Astro", "Other"] },
        other: { type: "string", title: "Other", description: "Optional free-form answer to: Framework?" },
      },
    }, antigravitySchemaGrouper)!
    expect(nonContractOther.answerSpec.items).toHaveLength(2)
    expect(nonContractOther.answerSpec.items[0]!.allowsOther).toBe(false)

    const withRequired = formQuestions("The agent has 1 question.", {
      type: "object",
      properties: {
        q1: { type: "string", title: "Runtime?", oneOf: [{ const: "1", title: "Node" }] },
        q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Runtime?" },
      },
      required: ["q1"],
    }, antigravitySchemaGrouper)!
    expect(withRequired.answerSpec.items).toHaveLength(2)
  })
})
