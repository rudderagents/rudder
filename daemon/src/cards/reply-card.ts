import type { QuestionItem } from "../adapter/types"

export type ReplyCardOrigin = "protocol" | "inferred"
export type ReplyCardKind = "question" | "choice" | "confirm"
export type ReplyCardStatus = "pending" | "answered" | "expired"

export type ReplyCardOption = {
  id: string
  label: string
  detail?: string
  marker?: string
  recommended?: boolean
  sendText?: string
}

export type ReplyCardItem = {
  id: string
  question?: string
  header?: string
  multiSelect?: boolean
  allowsOther?: boolean
  options: ReplyCardOption[]
}

export type ReplyCardActor = {
  deviceId: string
  kind: string
  via?: string
}

export type ReplyCard = {
  version: 1
  id: string
  origin: ReplyCardOrigin
  kind: ReplyCardKind
  status: ReplyCardStatus
  deliveryPending?: true
  items: ReplyCardItem[]
  selectedOptionIds?: Record<string, string[]>
  answerTexts?: Record<string, string>
  answeredBy?: ReplyCardActor
}

export type ReplyCardAnswer =
  | { cardId: string; itemId: string; optionId: string }
  | { cardId: string; itemId: string; text: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function parseActor(raw: unknown): ReplyCardActor | undefined {
  if (!isRecord(raw) || typeof raw.deviceId !== "string" || !raw.deviceId || typeof raw.kind !== "string" || !raw.kind) {
    return undefined
  }
  return {
    deviceId: raw.deviceId,
    kind: raw.kind,
    ...(typeof raw.via === "string" && raw.via ? { via: raw.via } : {}),
  }
}

function parseOption(raw: unknown): ReplyCardOption | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id || typeof raw.label !== "string" || !raw.label) {
    return undefined
  }
  return {
    id: raw.id,
    label: raw.label,
    ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
    ...(typeof raw.marker === "string" ? { marker: raw.marker } : {}),
    ...(raw.recommended === true ? { recommended: true } : {}),
    ...(typeof raw.sendText === "string" ? { sendText: raw.sendText } : {}),
  }
}

function parseItem(raw: unknown): ReplyCardItem | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id || !Array.isArray(raw.options)) return undefined
  const options: ReplyCardOption[] = []
  for (const entry of raw.options) {
    const parsed = parseOption(entry)
    if (!parsed) return undefined
    options.push(parsed)
  }
  return {
    id: raw.id,
    ...(typeof raw.question === "string" ? { question: raw.question } : {}),
    ...(typeof raw.header === "string" ? { header: raw.header } : {}),
    ...(typeof raw.multiSelect === "boolean" ? { multiSelect: raw.multiSelect } : {}),
    ...(typeof raw.allowsOther === "boolean" ? { allowsOther: raw.allowsOther } : {}),
    options,
  }
}

function parseStringArrayMap(raw: unknown): Record<string, string[]> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return undefined
    out[key] = [...value]
  }
  return out
}

function parseStringMap(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") return undefined
    out[key] = value
  }
  return out
}

export function parseReplyCard(raw: unknown): ReplyCard | undefined {
  if (!isRecord(raw) || raw.version !== 1 || typeof raw.id !== "string" || !raw.id) return undefined
  if (raw.origin !== "protocol" && raw.origin !== "inferred") return undefined
  if (raw.kind !== "question" && raw.kind !== "choice" && raw.kind !== "confirm") return undefined
  if (raw.status !== "pending" && raw.status !== "answered" && raw.status !== "expired") return undefined
  if (!Array.isArray(raw.items) || raw.items.length === 0) return undefined
  const items: ReplyCardItem[] = []
  for (const entry of raw.items) {
    const parsed = parseItem(entry)
    if (!parsed) return undefined
    items.push(parsed)
  }
  const selectedOptionIds = raw.selectedOptionIds !== undefined ? parseStringArrayMap(raw.selectedOptionIds) : undefined
  const answerTexts = raw.answerTexts !== undefined ? parseStringMap(raw.answerTexts) : undefined
  const answeredBy = raw.answeredBy !== undefined ? parseActor(raw.answeredBy) : undefined
  return {
    version: 1,
    id: raw.id,
    origin: raw.origin,
    kind: raw.kind,
    status: raw.status,
    ...(raw.deliveryPending === true ? { deliveryPending: true } : {}),
    items,
    ...(selectedOptionIds ? { selectedOptionIds } : {}),
    ...(answerTexts ? { answerTexts } : {}),
    ...(answeredBy ? { answeredBy } : {}),
  }
}

export function parseReplyCardAnswer(raw: unknown): ReplyCardAnswer | undefined {
  if (!isRecord(raw)) return undefined
  const keys = Object.keys(raw)
  if (keys.some((key) => key !== "cardId" && key !== "itemId" && key !== "optionId" && key !== "text")) {
    return undefined
  }
  const { cardId, itemId, optionId, text } = raw
  if (typeof cardId !== "string" || !cardId.trim() || cardId.length > 128) return undefined
  if (typeof itemId !== "string" || !itemId.trim() || itemId.length > 128) return undefined
  const hasOption = optionId !== undefined
  const hasText = text !== undefined
  if (hasOption === hasText) return undefined
  if (hasOption) {
    if (typeof optionId !== "string" || !optionId.trim() || optionId.length > 128) return undefined
    return { cardId, itemId, optionId }
  }
  if (typeof text !== "string" || !text.trim() || text.length > 1_000_000) return undefined
  return { cardId, itemId, text }
}

/** Builds a protocol-origin `ReplyCard` with the exact same item/option IDs as `questionInteraction`. */
export function protocolReplyCard(id: string, questions: QuestionItem[], status: "pending" | "expired"): ReplyCard {
  const nativeIds = questions.map((item) => item.nativeId)
  const used = new Set(nativeIds.filter((nativeId): nativeId is string => !!nativeId))
  return {
    version: 1,
    id,
    origin: "protocol",
    kind: "question",
    status,
    items: questions.map(({ nativeId, options, question, header, multiSelect, allowsOther }, index) => {
      let itemId = nativeId
      if (!itemId || nativeIds.indexOf(itemId) !== index) {
        itemId = String(index + 1)
        while (used.has(itemId)) itemId = `_${itemId}`
        used.add(itemId)
      }
      return {
        id: itemId,
        question,
        ...(header !== undefined ? { header } : {}),
        multiSelect,
        allowsOther,
        options: options.map((option, i) => ({
          id: String(i + 1),
          label: option.label,
          ...(option.description !== undefined ? { detail: option.description } : {}),
        })),
      }
    }),
  }
}

/** Projects a protocol `ReplyCard` into the `QuestionInteraction` shape used by `question.respond`. */
export function replyCardInteraction(card: ReplyCard) {
  return {
    mode: "reply" as const,
    items: card.items.map((item) => ({
      id: item.id,
      question: item.question ?? "",
      ...(item.header !== undefined ? { header: item.header } : {}),
      multiSelect: item.multiSelect === true,
      allowsOther: item.allowsOther === true,
      options: item.options.map((option) => ({
        id: option.id,
        label: option.label,
        ...(option.detail !== undefined ? { description: option.detail } : {}),
      })),
    })),
  }
}
