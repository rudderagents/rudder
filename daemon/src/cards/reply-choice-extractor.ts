import { isRustRulesEnabled, rustParseReplyChoices } from "../native/rust-bridge"
import { countCodePoints } from "../store/codec"
import type { ReplyCard, ReplyCardOption } from "./reply-card"

type Block =
  | { kind: "fence" | "blockquote" | "html" | "heading" | "hr" | "table" }
  | { kind: "paragraph"; lines: string[] }
  | { kind: "list"; ordered: boolean; start: number; items: string[][]; simple: boolean }

const ORDERED_ITEM_RE = /^(\s{0,3})(\d{1,9})([.)])\s+(\S.*)$/
const UNORDERED_ITEM_RE = /^(\s{0,3})([-*+])\s+(\S.*)$/
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/
const HTML_OPEN_RE = /^\s{0,3}<(?:!|\/?[a-zA-Z])/
const HEADING_RE = /^\s{0,3}#{1,6}(?:\s+|$)/
const SETEXT_RE = /^\s{0,3}(?:=+|-+)\s*$/
const DEEPER_LIST_RE = /^\s{2,}(?:[-*+]|\d{1,9}[.)])\s+/
const DEEPER_BLOCK_RE = /^\s{2,}(?:`{3,}|~{3,}|>|<)/

function isTableStart(lines: string[], index: number): boolean {
  if (!lines[index]?.includes("|")) return false
  const next = lines[index + 1]
  return next !== undefined && TABLE_SEP_RE.test(next)
}

function listStartAt(line: string): { ordered: boolean; start: number; marker: string; text: string } | null {
  if (HR_RE.test(line)) return null
  const ordered = line.match(ORDERED_ITEM_RE)
  if (ordered) {
    return { ordered: true, start: Number(ordered[2]), marker: ordered[3]!, text: ordered[4]! }
  }
  const unordered = line.match(UNORDERED_ITEM_RE)
  if (unordered) {
    return { ordered: false, start: 1, marker: unordered[2]!, text: unordered[3]! }
  }
  return null
}

function parseBlocks(raw: string): Block[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n")
  const blocks: Block[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      i += 1
      continue
    }

    const fenceMatch = line.match(FENCE_OPEN_RE)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      const ch = marker[0]!
      const info = fenceMatch[2] ?? ""
      if (ch !== "`" || !info.includes("`")) {
        const len = marker.length
        i += 1
        while (i < lines.length) {
          const trimmed = lines[i]!.trimStart()
          if (trimmed.startsWith(ch.repeat(len))) {
            let count = 0
            while (trimmed[count] === ch) count += 1
            if (count >= len && !trimmed.slice(count).trim()) {
              i += 1
              break
            }
          }
          i += 1
        }
        blocks.push({ kind: "fence" })
        continue
      }
    }

    if (HTML_OPEN_RE.test(line)) {
      i += 1
      while (i < lines.length && lines[i]!.trim()) i += 1
      blocks.push({ kind: "html" })
      continue
    }

    if (/^\s{0,3}>/.test(line)) {
      i += 1
      while (i < lines.length && lines[i]!.trim()) i += 1
      blocks.push({ kind: "blockquote" })
      continue
    }

    if (HR_RE.test(line)) {
      i += 1
      blocks.push({ kind: "hr" })
      continue
    }

    if (HEADING_RE.test(line)) {
      i += 1
      blocks.push({ kind: "heading" })
      continue
    }

    if (isTableStart(lines, i)) {
      i += 2
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) i += 1
      blocks.push({ kind: "table" })
      continue
    }

    const listFirst = listStartAt(line)
    if (listFirst) {
      const ordered = listFirst.ordered
      const start = listFirst.start
      const marker = listFirst.marker
      const items: string[][] = [[listFirst.text]]
      let simple = true
      i += 1

      while (i < lines.length) {
        const cur = lines[i]!
        if (!cur.trim()) {
          let look = i + 1
          while (look < lines.length && !lines[look]!.trim()) look += 1
          if (look >= lines.length) {
            i = look
            break
          }
          const nextItem = listStartAt(lines[look]!)
          if (nextItem && nextItem.ordered === ordered && nextItem.marker === marker) {
            items.push([nextItem.text])
            i = look + 1
            continue
          }
          if (/^\s{2,}/.test(lines[look]!)) {
            simple = false
            i = look + 1
            continue
          }
          i = look
          break
        }

        if (DEEPER_LIST_RE.test(cur) || DEEPER_BLOCK_RE.test(cur)) {
          simple = false
          items[items.length - 1]!.push(cur.trim())
          i += 1
          continue
        }

        if (HR_RE.test(cur) || HEADING_RE.test(cur) || FENCE_OPEN_RE.test(cur) || HTML_OPEN_RE.test(cur) || /^\s{0,3}>/.test(cur)) {
          break
        }

        const nextItem = listStartAt(cur)
        if (nextItem) {
          if (nextItem.ordered === ordered && nextItem.marker === marker) {
            items.push([nextItem.text])
            i += 1
            continue
          }
          break
        }

        items[items.length - 1]!.push(cur)
        i += 1
      }

      blocks.push({ kind: "list", ordered, start, items, simple })
      continue
    }

    const paraLines = [line]
    i += 1
    while (i < lines.length) {
      const cur = lines[i]!
      if (!cur.trim()) break
      if (paraLines.length === 1 && SETEXT_RE.test(cur)) {
        paraLines.pop()
        i += 1
        blocks.push({ kind: "heading" })
        break
      }
      if (
        FENCE_OPEN_RE.test(cur) ||
        HTML_OPEN_RE.test(cur) ||
        /^\s{0,3}>/.test(cur) ||
        HR_RE.test(cur) ||
        HEADING_RE.test(cur) ||
        isTableStart(lines, i) ||
        listStartAt(cur)
      ) {
        break
      }
      paraLines.push(cur)
      i += 1
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: "paragraph", lines: paraLines })
    }
  }

  return blocks
}

function splitSentences(text: string): string[] {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    const next = text[i + 1]
    const isBreak =
      ch === "\n" ||
      ch === "。" ||
      ch === "！" ||
      ch === "？" ||
      ch === "!" ||
      ch === "?" ||
      (ch === "." && (next === undefined || /\s/.test(next)))
    if (!isBreak) continue
    const end = ch === "\n" ? i : i + 1
    const segment = text.slice(start, end).trim()
    if (segment) out.push(segment)
    start = i + 1
  }
  const tail = text.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

function lastSentence(text: string): string | null {
  const sentences = splitSentences(text)
  return sentences.length > 0 ? sentences[sentences.length - 1]! : null
}

function normalizedWords(sentence: string): string {
  return ` ${sentence.toLowerCase().replace(/[^a-z]+/g, " ").trim()} `
}

const EXPLANATORY_ZH = ["为什么", "为啥", "怎么会", "为何", "是不是因为", "是否因为", "难道", "对吗", "对吧", "不是吗", "对不对"]
const EXPLANATORY_EN = ["why", "how come", "is it because", "could it be", "isn t it", "doesn t it", "don t you think", "makes sense", "make sense", "sounds right", "sound right", "right"]

function isExplanatoryOrRhetorical(sentence: string, words: string): boolean {
  if (EXPLANATORY_ZH.some((term) => sentence.includes(term))) return true
  if (EXPLANATORY_EN.some((term) => words.includes(` ${term} `))) return true
  return false
}

const P1_ZH_PHRASES = [
  "请选择",
  "请决定",
  "选哪个",
  "选哪一个",
  "选哪一项",
  "选哪条",
  "选一个",
  "选一下",
  "你来选",
  "挑一个",
  "如何处理",
  "怎么处理",
  "怎么选",
  "如何选",
  "哪种方式",
  "哪个方案",
  "采用哪种",
  "选择哪种",
  "用哪个",
  "请确认选择",
  "请从以下选项中选择",
]

const P1_EN_PHRASES = [
  "pick one",
  "pick a",
  "choose one",
  "choose between",
  "choose from",
  "please choose",
  "please decide",
  "please select",
  "decide how",
  "how should we proceed",
  "how would you like to proceed",
  "how do you want to proceed",
  "how should i proceed",
  "what should we do",
  "what would you like to do",
  "which option",
  "which approach",
  "which branch",
  "which path",
  "which route",
  "which method",
  "which mode",
  "which plan",
  "which choice",
  "which one",
  "which do you prefer",
  "which would you",
  "which should we",
  "which should i",
  "which of these",
  "which of the following",
]

function isP1Invitation(sentence: string): boolean {
  const trimmed = sentence.trim()
  if (!trimmed) return false
  const last = trimmed[trimmed.length - 1]
  if (last !== "？" && last !== "?" && last !== "：" && last !== ":") return false
  const words = normalizedWords(trimmed)
  if (isExplanatoryOrRhetorical(trimmed, words)) return false
  if (P1_ZH_PHRASES.some((phrase) => trimmed.includes(phrase))) return true
  return P1_EN_PHRASES.some((phrase) => words.includes(` ${phrase} `))
}

const YES_NO_ZH = ["要不要", "是否", "可不可以", "能不能", "行不行", "好不好", "对不对", "是不是", "需要我", "要我"]
const YES_NO_EN = ["shall i", "shall we", "should i", "should we", "do you want", "would you like me", "want me to", "can i", "may i", "ok", "okay", "ready", "is that ok", "is this ok", "sound good", "sounds good", "good to go"]

function isYesNoQuestion(sentence: string, words: string): boolean {
  const body = sentence.replace(/[？?]+$/, "").trim()
  if (body.endsWith("吗") || YES_NO_ZH.some((term) => body.includes(term))) return true
  return YES_NO_EN.some((prefix) => words.startsWith(` ${prefix} `))
}

type AskKind = "pick" | "open"

function classifyP2Question(text: string): AskKind | null {
  const sentence = lastSentence(text)
  if (!sentence) return null
  const trimmed = sentence.trim()
  const questionMark = trimmed.endsWith("？") || trimmed.endsWith("?")
  const colon = trimmed.endsWith("：") || trimmed.endsWith(":")
  if (!questionMark && !colon) return null
  const words = normalizedWords(trimmed)
  if (isExplanatoryOrRhetorical(trimmed, words)) return null

  const body = colon ? trimmed.slice(0, -1).trim() : trimmed
  const hasZhPick =
    P1_ZH_PHRASES.some((phrase) => trimmed.includes(phrase)) ||
    ["哪一个", "哪个"].some((phrase) => (colon || questionMark ? body.includes(phrase) : body.endsWith(phrase)))
  const hasEnPick =
    P1_EN_PHRASES.some((phrase) => words.includes(` ${phrase} `)) ||
    (questionMark && /\bwhich\b/.test(words) && !/\bwhich\s+(?:files|tests|rows|fields|items|lines|parameters)\s+(?:were|are|did|have|had)\b/.test(words))

  if (hasZhPick || hasEnPick) return "pick"
  if (!questionMark) return null
  if (isYesNoQuestion(trimmed, words) && !trimmed.includes("还是") && !trimmed.includes("或者") && !words.includes(" or ")) {
    return null
  }
  return "open"
}

const MARKER_RE =
  /^(?:\*\*|__)?(?:(?:方案|选项)\s*([A-Fa-f1-6])|(?:option|plan|choice)\s+(?:([A-Fa-f1-6])(?=\s*(?:\*\*|__)?\s*[.、:：)）\-—–]))|\(([A-Fa-f1-6])(?=(?:\*\*|__)?\s*\))|（([A-Fa-f1-6])(?=(?:\*\*|__)?\s*）)|([A-F1-6])(?=(?:\*\*|__)?\s*(?:\.(?=\s)|:(?=\s)|[、：)）])))(?:\*\*|__)?\s*(?:\.(?=\s)|:(?=\s)|[、：)）\-—–])*\s*(.+)$/i

function splitMarker(line: string): { marker: string; rest: string } | null {
  const match = line.trim().match(MARKER_RE)
  if (!match) return null
  const marker = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "").toUpperCase()
  const rest = (match[6] ?? "").trim()
  if (!marker || !rest) return null
  return { marker, rest }
}

function isSequentialMarkers(markers: string[]): boolean {
  if (markers.length < 2 || markers.length > 6) return false
  if (!markers.every((m) => m.length === 1)) return false
  const first = markers[0]!.codePointAt(0)!
  return markers.every((m, idx) => m.codePointAt(0) === first + idx)
}

const RECOMMEND_WORDS = ["推荐", "建议", "Recommended", "recommended", "Suggested", "suggested"]

const UNCLOSED_BACKTICK_CACHE_MAX = 4
const unclosedBacktickCache = new Map<string, Map<number, number>>()

function getUnclosedFrom(text: string, tickLen: number): number | undefined {
  const byLen = unclosedBacktickCache.get(text)
  if (!byLen) return undefined
  unclosedBacktickCache.delete(text)
  unclosedBacktickCache.set(text, byLen)
  return byLen.get(tickLen)
}

function recordUnclosedFrom(text: string, tickLen: number, fromIndex: number): void {
  if (text.length < 128) return
  let byLen = unclosedBacktickCache.get(text)
  if (!byLen) {
    byLen = new Map()
    unclosedBacktickCache.set(text, byLen)
    if (unclosedBacktickCache.size > UNCLOSED_BACKTICK_CACHE_MAX) {
      const oldest = unclosedBacktickCache.keys().next().value
      if (oldest !== undefined) unclosedBacktickCache.delete(oldest)
    }
  }
  const existing = byLen.get(tickLen)
  if (existing === undefined || fromIndex < existing) {
    byLen.set(tickLen, fromIndex)
  }
}

function skipBacktickRun(text: string, index: number): number {
  let end = index
  while (text[end] === "`") end += 1
  return end
}

function findCodeSpanClose(text: string, openIdx: number): { closeStart: number; closeEnd: number; tickLen: number } | null {
  let tickLen = 0
  while (text[openIdx + tickLen] === "`") tickLen += 1
  if (tickLen === 0) return null
  const scanStart = openIdx + tickLen
  const unclosedFrom = getUnclosedFrom(text, tickLen)
  if (unclosedFrom !== undefined && scanStart >= unclosedFrom) return null
  let scan = scanStart
  while (scan < text.length) {
    if (text[scan] === "`") {
      let closeLen = 0
      while (text[scan + closeLen] === "`") closeLen += 1
      if (closeLen === tickLen) {
        return { closeStart: scan, closeEnd: scan + tickLen, tickLen }
      }
      scan += closeLen
    } else {
      scan += 1
    }
  }
  recordUnclosedFrom(text, tickLen, scanStart)
  return null
}

function stripInlineMarkdown(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ""
  let out = ""
  let i = 0
  while (i < trimmed.length) {
    if (trimmed[i] === "`") {
      const span = findCodeSpanClose(trimmed, i)
      if (span) {
        out += trimmed.slice(i + span.tickLen, span.closeStart)
        i = span.closeEnd
        continue
      }
      let run = 0
      while (trimmed[i + run] === "`") run += 1
      out += trimmed.slice(i, i + run)
      i += run
      continue
    }
    if (trimmed[i] === "[") {
      const closeBracket = trimmed.indexOf("]", i + 1)
      if (closeBracket > i && trimmed[closeBracket + 1] === "(") {
        let scan = closeBracket + 2
        let depth = 1
        while (scan < trimmed.length && depth > 0) {
          if (trimmed[scan] === "(") depth += 1
          else if (trimmed[scan] === ")") depth -= 1
          if (depth > 0) scan += 1
        }
        if (depth === 0 && scan < trimmed.length) {
          out += stripInlineMarkdown(trimmed.slice(i + 1, closeBracket))
          i = scan + 1
          continue
        }
      }
    }
    if ((trimmed[i] === "*" && trimmed[i + 1] === "*") || (trimmed[i] === "_" && trimmed[i + 1] === "_")) {
      i += 2
      continue
    }
    out += trimmed[i]
    i += 1
  }
  return out.trim()
}

function findFenceOutsideCode(body: string, fence: string): number {
  let i = 0
  while (i < body.length) {
    if (body[i] === "`") {
      const span = findCodeSpanClose(body, i)
      if (span) {
        i = span.closeEnd
        continue
      }
      i = skipBacktickRun(body, i)
      continue
    }
    if (body.startsWith(fence, i)) return i
    i += 1
  }
  return -1
}

function leadingBoldOrCode(text: string): { title: string; rest: string } | null {
  if (text.startsWith("`")) {
    const span = findCodeSpanClose(text, 0)
    if (span) {
      const inner = text.slice(span.tickLen, span.closeStart)
      if (inner.trim()) {
        // Keep outer backticks so subsequent stripInlineMarkdown protects inner tokens.
        return { title: text.slice(0, span.closeEnd), rest: text.slice(span.closeEnd) }
      }
    }
  }
  for (const fence of ["**", "__"] as const) {
    if (!text.startsWith(fence)) continue
    const body = text.slice(fence.length)
    const close = findFenceOutsideCode(body, fence)
    if (close <= 0) continue
    const title = body.slice(0, close)
    if (!title.trim()) continue
    return { title, rest: body.slice(close + fence.length) }
  }
  return null
}

function firstOutsideBrackets(stops: string[], text: string): { index: number; len: number } | null {
  let depth = 0
  let i = 0
  while (i < text.length) {
    if (text[i] === "`") {
      const span = findCodeSpanClose(text, i)
      if (span) {
        i = span.closeEnd
        continue
      }
      i = skipBacktickRun(text, i)
      continue
    }
    const ch = text[i]!
    if (ch === "(" || ch === "（") depth += 1
    else if (ch === ")" || ch === "）") depth = Math.max(0, depth - 1)
    else if (depth === 0 && i > 0) {
      for (const stop of stops) {
        if (text.startsWith(stop, i)) return { index: i, len: stop.length }
      }
    }
    i += 1
  }
  return null
}

function splitTitleDetail(text: string): { title: string; detail: string } {
  for (const stops of [["—", "–", "：", ": ", " - "], ["，", "。"]]) {
    const cut = firstOutsideBrackets(stops, text)
    if (cut) {
      return {
        title: text.slice(0, cut.index),
        detail: text.slice(cut.index + cut.len),
      }
    }
  }
  return { title: text, detail: "" }
}

function extractTaggedGroup(title: string): { title: string; note: string } | null {
  const close = title[title.length - 1]
  if (close !== ")" && close !== "）") return null
  const open = Math.max(title.lastIndexOf("("), title.lastIndexOf("（"))
  if (open <= 0) return null
  const inner = title.slice(open + 1, -1)
  for (const word of RECOMMEND_WORDS) {
    if (!inner.startsWith(word)) continue
    const rest = inner.slice(word.length)
    const sep = rest[0]
    if (!sep || !"，,；;：:".includes(sep)) continue
    const note = rest.slice(1).trim()
    if (!note) continue
    return { title: title.slice(0, open).trim(), note }
  }
  return null
}

function trimLead(text: string): string {
  return text.replace(/^[\s：:—–\-·、，,。.]+/, "")
}

function buildOption(rawInput: string, index: number, marker?: string): ReplyCardOption | null {
  let text = rawInput.trim()
  let recommended = false

  for (const word of RECOMMEND_WORDS) {
    const leads = [`**${word}**`, `**${word}：`, `**${word}:`, `${word}：`, `${word}:`, `（${word}）`, `(${word})`, `[${word}]`]
    const hit = leads.find((lead) => text.startsWith(lead))
    if (hit) {
      recommended = true
      const restoreBold = hit.startsWith("**") && !hit.endsWith("**") ? "**" : ""
      text = trimLead(restoreBold + text.slice(hit.length))
      break
    }
  }

  const leadStyled = leadingBoldOrCode(text)
  let { title, detail } = leadStyled ? { title: leadStyled.title, detail: leadStyled.rest } : splitTitleDetail(text)
  title = title.trim()

  for (const word of RECOMMEND_WORDS) {
    for (const tail of [`（${word}）`, `(${word})`, `[${word}]`]) {
      if (title.endsWith(tail)) {
        recommended = true
        title = title.slice(0, -tail.length).trim()
      }
      const trimmedDetail = detail.trimStart()
      if (trimmedDetail.startsWith(tail)) {
        recommended = true
        detail = trimmedDetail.slice(tail.length)
      }
    }
  }

  if (!recommended) {
    const group = extractTaggedGroup(title)
    if (group) {
      recommended = true
      title = group.title
      const cleanDetail = trimLead(detail)
      detail = cleanDetail ? `${group.note}，${cleanDetail}` : group.note
    }
  }

  if (!recommended && RECOMMEND_WORDS.some((w) => rawInput.includes(`(${w})`) || rawInput.includes(`（${w}）`))) {
    recommended = true
  }

  const label = stripInlineMarkdown(title).replace(/[\s。.]+$/, "").trim()
  const cleanDetail = stripInlineMarkdown(trimLead(detail))
  if (!label) return null

  return {
    id: String(index + 1),
    label,
    ...(cleanDetail ? { detail: cleanDetail } : {}),
    ...(marker ? { marker } : {}),
    ...(recommended ? { recommended: true } : {}),
    sendText: label,
  }
}

function finalizeChoiceCard(messageId: string, options: (ReplyCardOption | null)[]): ReplyCard | undefined {
  if (options.length < 2 || options.length > 6) return undefined
  const valid: ReplyCardOption[] = []
  const seen = new Set<string>()
  for (const opt of options) {
    if (!opt?.label || seen.has(opt.label)) return undefined
    seen.add(opt.label)
    valid.push(opt)
  }
  return {
    version: 1,
    id: messageId,
    origin: "inferred",
    kind: "choice",
    status: "pending",
    items: [
      {
        id: "1",
        multiSelect: false,
        allowsOther: true,
        options: valid,
      },
    ],
  }
}

const LEAD_RECOMMEND_RE =
  /(推荐|建议|recommend(?:ed|ing)?|suggest(?:ed|ing)?)(?:[：:\s]*(?:选择|使用|采用|走|先|方案|选项|going\s+with|picking|choosing|using))?[：:\s]*(?:\*\*([^\n*]+?)\*\*|__([^\n_]+?)__|`([^\n`]+?)`)/gi

function applyLeadRecommendation(leadParagraph: string, options: ReplyCardOption[]): void {
  if (options.some((option) => option.recommended)) return
  for (const match of leadParagraph.matchAll(LEAD_RECOMMEND_RE)) {
    const idx = match.index ?? 0
    const before = leadParagraph.slice(Math.max(0, idx - 8), idx).toLowerCase()
    if (/(?:不|别|不要|勿|not\s+|don't\s+|do\s+not\s+|never\s+)$/.test(before)) continue
    const captured = match[2] ?? match[3] ?? match[4] ?? ""
    const cleaned = stripInlineMarkdown(captured).replace(/[\s。.]+$/, "").trim()
    if (!cleaned) continue
    const hits = options.filter((opt) => opt.label === cleaned)
    if (hits.length === 1) {
      hits[0]!.recommended = true
      return
    }
  }
}

function startsWithBoldOrCode(line: string): boolean {
  const trimmed = line.trim()
  for (const word of RECOMMEND_WORDS) {
    for (const lead of [`**${word}**`, `**${word}：`, `**${word}:`, `${word}：`, `${word}:`, `（${word}）`, `(${word})`, `[${word}]`]) {
      if (trimmed.startsWith(lead)) {
        const rest = trimLead((lead.startsWith("**") && !lead.endsWith("**") ? "**" : "") + trimmed.slice(lead.length))
        if (leadingBoldOrCode(rest) !== null) return true
      }
    }
  }
  return leadingBoldOrCode(trimmed) !== null
}

function optionsFromSimpleList(
  list: Extract<Block, { kind: "list" }>,
  opts: { allowBoldOnly: boolean },
): ReplyCardOption[] | null {
  if (!list.simple || list.items.length < 2 || list.items.length > 6) return null
  if (!list.items.every((lines) => lines.length === 1)) return null
  const lines = list.items.map((entry) => entry[0]!.trim())

  if (list.ordered) {
    const built = lines.map((line, i) => buildOption(line, i, String(list.start + i)))
    return built.every((o): o is ReplyCardOption => o !== null) ? built : null
  }

  const marked = lines.map(splitMarker)
  if (marked.every((m): m is { marker: string; rest: string } => m !== null) && isSequentialMarkers(marked.map((m) => m.marker))) {
    const built = marked.map((entry, i) => buildOption(entry.rest, i, entry.marker))
    return built.every((o): o is ReplyCardOption => o !== null) ? built : null
  }

  if (opts.allowBoldOnly && lines.every(startsWithBoldOrCode)) {
    const built = lines.map((line, i) => buildOption(line, i))
    return built.every((o): o is ReplyCardOption => o !== null) ? built : null
  }

  return null
}

function tryP1(blocks: Block[], messageId: string): ReplyCard | undefined {
  if (blocks.length < 2) return undefined
  const prev = blocks[blocks.length - 2]!
  const last = blocks[blocks.length - 1]!
  if (prev.kind !== "paragraph" || last.kind !== "list") return undefined

  const leadText = prev.lines.join("\n")
  const sentence = lastSentence(leadText)
  if (!sentence || !isP1Invitation(sentence)) return undefined

  const options = optionsFromSimpleList(last, { allowBoldOnly: true })
  if (!options) return undefined

  applyLeadRecommendation(leadText, options)
  return finalizeChoiceCard(messageId, options)
}

function optionsFromMarkerRows(lines: string[]): ReplyCardOption[] | null {
  if (lines.length < 2 || lines.length > 6) return null
  const found: { marker: string; rest: string }[] = []
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const row = splitMarker(lines[i]!)
    if (!row) break
    found.unshift(row)
  }
  if (found.length < 2 || found.length > 6 || !isSequentialMarkers(found.map((r) => r.marker))) return null
  const built = found.map((entry, i) => buildOption(entry.rest, i, entry.marker))
  return built.every((o): o is ReplyCardOption => o !== null) ? built : null
}

function tryP2(blocks: Block[], messageId: string): ReplyCard | undefined {
  const last = blocks[blocks.length - 1]
  if (!last) return undefined

  // Case A: list followed by a question paragraph.
  if (blocks.length >= 2 && last.kind === "paragraph") {
    const ask = classifyP2Question(last.lines.join("\n"))
    if (ask) {
      const prev = blocks[blocks.length - 2]!
      if (prev.kind === "list") {
        const options = optionsFromSimpleList(prev, { allowBoldOnly: ask === "pick" })
        if (options) return finalizeChoiceCard(messageId, options)
      }
      if (prev.kind === "paragraph") {
        const options = optionsFromMarkerRows(prev.lines)
        if (options) return finalizeChoiceCard(messageId, options)
      }
    }
  }

  // Case B: a simple list whose last item swallowed the trailing question as a lazy continuation line.
  if (last.kind === "list" && last.simple && last.items.length >= 2 && last.items.length <= 6) {
    const allHeadSingle = last.items.slice(0, -1).every((lines) => lines.length === 1)
    const tail = last.items[last.items.length - 1]!
    if (allHeadSingle && tail.length === 2) {
      const ask = classifyP2Question(tail[1]!)
      if (ask) {
        const detachedList: Extract<Block, { kind: "list" }> = {
          ...last,
          items: [...last.items.slice(0, -1), [tail[0]!]],
        }
        const options = optionsFromSimpleList(detachedList, { allowBoldOnly: ask === "pick" })
        if (options) return finalizeChoiceCard(messageId, options)
      }
    }
  }

  // Case C: sequential marker rows and trailing question inside the same paragraph.
  if (last.kind === "paragraph" && last.lines.length >= 3) {
    const askLine = last.lines[last.lines.length - 1]!
    if (classifyP2Question(askLine)) {
      const options = optionsFromMarkerRows(last.lines.slice(0, -1))
      if (options) return finalizeChoiceCard(messageId, options)
    }
  }

  return undefined
}

const P3_FORBIDDEN_RE = /[[\]<>\\|「」『』“”‘’"']/
const P3_PREAMBLE_FORBIDDEN_RE = /[「」『』“”"‘’'`*_[\]（）()<>\\①-⑳]/
const P3_INVITATION_RE = /^(?:请选择|请从以下选项中选择|请决定|请挑选|(?:please\s+)?(?:choose\s+one|pick\s+one|select\s+one))[ \t]*[：:]?[ \t]*/i

function isForbiddenInlineChar(ch: string): boolean {
  if (P3_FORBIDDEN_RE.test(ch)) return true
  const code = ch.charCodeAt(0)
  return code === 0x7f || (code < 0x20 && code !== 0x09) || /\p{Cf}/u.test(ch)
}

function scanInlineSegments(body: string, kind: "circled" | "paren"): string[] | null {
  const parts: string[] = []
  const brackets: string[] = []
  let bold = false
  let code = false
  let start = 0
  let i = 0

  while (i < body.length) {
    const ch = body[i]!
    if (isForbiddenInlineChar(ch)) return null

    if (kind === "paren" && i === start) {
      let leadIdx = i
      while (leadIdx < body.length && (body[leadIdx] === " " || body[leadIdx] === "\t")) leadIdx += 1
      const rest = body.slice(leadIdx)
      const lead = rest.match(/^(?:\*\*)?[(（][1-6A-Fa-f][)）]/)
      if (lead) {
        if (lead[0]!.startsWith("**")) bold = !bold
        i = leadIdx + lead[0]!.length
        continue
      }
    }

    const next = body[i + 1]
    if (ch === "`") {
      if (next === "`") return null
      code = !code
      i += 1
      continue
    }
    if (code) {
      i += 1
      continue
    }
    if (ch === "*") {
      if (next !== "*") return null
      bold = !bold
      i += 2
      continue
    }
    if (ch === "(" || ch === "（") {
      brackets.push(ch === "(" ? ")" : "）")
      i += 1
      continue
    }
    if (ch === ")" || ch === "）") {
      if (brackets.pop() !== ch) return null
      i += 1
      continue
    }
    if (brackets.length === 0 && (ch === "。" || ch === "？" || ch === "?" || ch === "." || ch === "!" || ch === "！")) {
      return null
    }
    if (brackets.length === 0 && !bold && (ch === "、" || ch === "，" || ch === "；" || ch === "," || ch === ";")) {
      if (parts.length >= 5) return null
      parts.push(body.slice(start, i))
      start = i + 1
      i += 1
      continue
    }
    if (
      kind === "circled" &&
      brackets.length === 0 &&
      !bold &&
      body.slice(start, i).trim().length > 0 &&
      /\s/.test(ch) &&
      next !== undefined &&
      ((next >= "②" && next <= "⑥") || (body.slice(i + 1).startsWith("**") && body[i + 3] !== undefined && body[i + 3]! >= "②" && body[i + 3]! <= "⑥"))
    ) {
      if (parts.length >= 5) return null
      parts.push(body.slice(start, i))
      start = i + 1
      i += 1
      continue
    }
    i += 1
  }

  if (code || bold || brackets.length > 0) return null
  parts.push(body.slice(start))
  return parts
}

function tryP3(blocks: Block[], messageId: string): ReplyCard | undefined {
  if (blocks.some((block) => block.kind === "html")) return undefined
  const last = blocks[blocks.length - 1]
  if (last?.kind !== "paragraph" || last.lines.length !== 1) return undefined
  const line = last.lines[0]!.trim()
  if (!line) return undefined

  // Locate the final sentence after the last preceding `。` (ignoring a sentence-ending `。` at the end of the line).
  let sentenceStart = 0
  for (let i = line.length - 2; i >= 0; i -= 1) {
    if (line[i] === "。") {
      sentenceStart = i + 1
      break
    }
  }
  const sentence = line.slice(sentenceStart).trim()
  if (sentence.length > 512 && countCodePoints(sentence) > 512) return undefined

  const inv = sentence.match(P3_INVITATION_RE)
  if (!inv) {
    // Allow brief intro text before the invitation in the same sentence, as long as it has no forbidden punctuation.
    const subMatch = sentence.match(/(请选择|请从以下选项中选择|请决定|请挑选|(?:please\s+)?(?:choose\s+one|pick\s+one|select\s+one))[ \t]*[：:]?[ \t]*/i)
    if (!subMatch || subMatch.index === undefined) return undefined
    const preamble = sentence.slice(0, subMatch.index)
    if (P3_PREAMBLE_FORBIDDEN_RE.test(preamble)) return undefined
    return parseP3Tail(sentence.slice(subMatch.index + subMatch[0]!.length), messageId)
  }

  return parseP3Tail(sentence.slice(inv[0]!.length), messageId)
}

function parseP3Tail(rawTail: string, messageId: string): ReplyCard | undefined {
  const body = rawTail.trim().replace(/[。？?.]$/, "").trim()
  if (!body) return undefined

  if (/^(?:\*\*)?①/.test(body)) {
    const parts = scanInlineSegments(body, "circled")
    if (!parts || parts.length < 2 || parts.length > 6) return undefined
    const options: (ReplyCardOption | null)[] = parts.map((part, index) => {
      let item = part.trim()
      const restoreBold = item.startsWith("**")
      if (restoreBold) item = item.slice(2).trimStart()
      const marker = String.fromCodePoint(0x2460 + index)
      if (!item.startsWith(marker)) return null
      item = item.slice(marker.length)
      if (/[①-⑳]/.test(item)) return null
      return buildOption(restoreBold ? `**${item}` : item, index, marker)
    })
    return finalizeChoiceCard(messageId, options)
  }

  if (/^(?:\*\*)?[(（](?:1|A|a)[)）]/.test(body)) {
    const parts = scanInlineSegments(body, "paren")
    if (!parts || parts.length < 2 || parts.length > 6) return undefined
    const markers: string[] = []
    const bodies: string[] = []
    for (const part of parts) {
      let item = part.trim()
      const restoreBold = item.startsWith("**")
      if (restoreBold) item = item.slice(2).trimStart()
      const m = item.match(/^[(（]([1-6A-Fa-f])[)）]\s*(.+)$/)
      if (!m) return undefined
      markers.push(m[1]!.toUpperCase())
      bodies.push(restoreBold ? `**${m[2]!}` : m[2]!)
    }
    if (!isSequentialMarkers(markers)) return undefined
    const options = bodies.map((text, index) => buildOption(text, index, `(${markers[index]!})`))
    return finalizeChoiceCard(messageId, options)
  }

  return undefined
}

const CONFIRM_ZH_STRONG_RE =
  /(?:(?:要不要|是否(?:[现現]在|需要|要|[继繼][续續]|[开開]始|提交|[删刪]除|[删刪]掉|[合併]|併|合併|[运運]行|[执執]行|[应應]用)).{0,48}|(?:需要我|要我).{1,48}?[吗嗎]?|[确確][认認].{0,24}?[吗嗎]|(?:[现現]在|[帮幫]你|替你).{1,24}?[吗嗎]|可以(?:[现現]在)?(?:[继繼][续續]|[开開]始|[执執]行|提交|[删刪]除|合併|[运運]行)[吗嗎])[？?]$/
const CONFIRM_ZH_CLAUSE_RE =
  /^(?:[继繼][续續]|[开開]始|[执執]行|提交|[删刪]掉|[删刪]除|合併|[运運]行|[应應]用|重[跑執行]|改|修)[吗嗎][？?]$/
const CONFIRM_ZH_REJECT_RE = /你看[这這][样樣]|[觉覺]得[这這][样樣]|有影[响響][吗嗎]|有[问問][题題][吗嗎]|[对對]了[吗嗎]/
const CONFIRM_EN_HEAD_RE =
  /^(?:shall i|shall we|should i|should we|do you want me to|do you want to|would you like me to|would you like to|want me to|ready to|ready for me to|can i proceed|may i proceed)\b/
const CONFIRM_EN_SHORT_RE =
  /^(?:proceed|continue|go ahead|commit and push|run tests|drop it|delete it|apply this|apply these|merge it)\??$/

function isConfirmQuestion(sentence: string): boolean {
  const trimmed = sentence.trim()
  if (!trimmed.endsWith("?") && !trimmed.endsWith("？")) return false
  if (trimmed.includes("还是") || trimmed.includes("還是") || trimmed.includes("或者") || trimmed.includes("选哪个") || trimmed.includes("選哪個") || trimmed.includes("哪一个") || trimmed.includes("哪一個")) return false
  const words = normalizedWords(trimmed)
  if (words.includes(" or ") || /\bwhich\b/.test(words)) return false
  if (isExplanatoryOrRhetorical(trimmed, words)) return false
  if (trimmed.includes("是不是") || CONFIRM_ZH_REJECT_RE.test(trimmed)) return false

  if (CONFIRM_ZH_STRONG_RE.test(trimmed)) return true
  const clauses = trimmed.split(/[，,]/).map((c) => c.trim()).filter(Boolean)
  const lastClause = clauses[clauses.length - 1] ?? ""
  if (CONFIRM_ZH_CLAUSE_RE.test(lastClause)) return true

  const lowerWords = words.trim()
  const lowerClauseWords = normalizedWords(lastClause).trim()
  return CONFIRM_EN_HEAD_RE.test(lowerWords) || CONFIRM_EN_SHORT_RE.test(lowerClauseWords)
}

function tryP4(blocks: Block[], messageId: string, locale?: string): ReplyCard | undefined {
  const last = blocks[blocks.length - 1]
  if (last?.kind !== "paragraph") return undefined
  const sentence = lastSentence(last.lines.join("\n"))
  if (!sentence || !isConfirmQuestion(sentence)) return undefined

  const trimmedSentence = sentence.trim()
  const words = normalizedWords(trimmedSentence)
  const clauses = trimmedSentence.split(/[，,]/).map((c) => c.trim()).filter(Boolean)
  const lastClause = clauses[clauses.length - 1] ?? ""
  const isEnSentence = CONFIRM_EN_HEAD_RE.test(words.trim()) || CONFIRM_EN_SHORT_RE.test(normalizedWords(lastClause).trim())
  const hasKana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(trimmedSentence)
  const hasHan = /\p{Script=Han}/u.test(trimmedSentence)
  const isZh = hasHan && !hasKana && !isEnSentence
  const isHant = isZh && /^zh-(?:hant|tw|hk|mo)\b/i.test(locale ?? "")
  const options: ReplyCardOption[] = isHant
    ? [
        { id: "yes", label: "確認繼續", sendText: "確認，請繼續" },
        { id: "no", label: "暫不處理", sendText: "暫不操作" },
      ]
    : isZh
      ? [
          { id: "yes", label: "确认继续", sendText: "确认，按上面继续" },
          { id: "no", label: "暂不处理", sendText: "暂不，先不要操作" },
        ]
      : [
          { id: "yes", label: "Continue", sendText: "Yes, go ahead" },
          { id: "no", label: "Not now", sendText: "No, hold off for now" },
        ]
  return {
    version: 1,
    id: messageId,
    origin: "inferred",
    kind: "confirm",
    status: "pending",
    items: [
      {
        id: "1",
        question: sentence.trim(),
        multiSelect: false,
        allowsOther: true,
        options,
      },
    ],
  }
}

export type ParsedReplyChoice = {
  badge: string
  marker: string | null
  title: string
  detail: string
  recommended: boolean
}

export type ParsedReplyChoicesResult = {
  origin: "block" | "inline_circled"
  choices: ParsedReplyChoice[]
}

/**
 * Shared cross-platform reply-choice extraction (`rudder-core::rules::reply_choices` when `RUDDER_RULES_IMPL=rust`,
 * otherwise falls back conservatively to the local TypeScript `tryP2` + circled `tryP3` rules).
 * Note: daemon v2 structured cards (`P1..P4`) continue using `extractReplyCard` directly.
 */
const P3_PAREN_LEAD_RE = /[(（](?:1|A|a)[)）]/

function mightMatchReplyTail(text: string, includeListP1: boolean): boolean {
  let end = text.length
  while (end > 0 && /\s/.test(text[end - 1]!)) end -= 1
  if (end === 0) return false
  const lineStart = text.lastIndexOf("\n", end - 1) + 1
  const lastLine = text.slice(lineStart, end).trim()
  if (!lastLine) return false
  const lastChar = lastLine[lastLine.length - 1]
  if (lastChar === "?" || lastChar === "？" || lastChar === ":" || lastChar === "：") return true
  if (lastLine.includes("①")) return true
  if (!includeListP1) return false
  if (P3_PAREN_LEAD_RE.test(lastLine)) return true
  // P1 only triggers when the very final block is a simple list whose last item sits in the trailing non-blank group.
  let pos = end
  while (pos > 0) {
    const start = text.lastIndexOf("\n", pos - 1) + 1
    const line = text.slice(start, pos).replace(/\r$/, "")
    if (!line.trim()) break
    if (listStartAt(line) !== null) return true
    if (start === 0) break
    pos = start - 1
  }
  return false
}

export function parseReplyChoices(text: string): ParsedReplyChoicesResult | undefined {
  if (!text.trim()) return undefined
  if (isRustRulesEnabled()) {
    return rustParseReplyChoices(text)
  }
  if (!mightMatchReplyTail(text, false)) return undefined
  const blocks = parseBlocks(text)
  if (blocks.length === 0) return undefined

  const blockCard = tryP2(blocks, "parse")
  if (blockCard) {
    const opts = blockCard.items[0]?.options ?? []
    if (opts.length === 0) return undefined
    return {
      origin: "block",
      choices: opts.map((opt, idx) => ({
        badge: opt.marker ?? String(idx + 1),
        marker: opt.marker ?? null,
        title: opt.label,
        detail: opt.detail ?? "",
        recommended: opt.recommended === true,
      })),
    }
  }

  const inlineCard = tryP3(blocks, "parse")
  const opts = inlineCard?.items[0]?.options ?? []
  if (opts.length === 0 || !opts.every((opt) => typeof opt.marker === "string" && /^[\u2460-\u2465]$/.test(opt.marker))) {
    return undefined
  }
  return {
    origin: "inline_circled",
    choices: opts.map((opt, idx) => ({
      badge: String(idx + 1),
      marker: opt.marker ?? null,
      title: opt.label,
      detail: opt.detail ?? "",
      recommended: opt.recommended === true,
    })),
  }
}

const REPLY_TAIL_WINDOW_CHARS = 32 * 1024

function tailWindowForReplyParsing(text: string): string {
  if (text.length <= REPLY_TAIL_WINDOW_CHARS) return text
  const startMin = text.length - REPLY_TAIL_WINDOW_CHARS
  let cut = text.indexOf("\n\n", startMin)
  if (cut === -1) cut = text.indexOf("\n", startMin)
  if (cut === -1) return text.slice(startMin)
  // Check fence parity before `cut` so slicing never turns an open fenced code block into prose.
  let openFence: { ch: string; len: number } | null = null
  let pos = 0
  while (pos < cut) {
    const nl = text.indexOf("\n", pos)
    const end = nl === -1 || nl > cut ? cut : nl
    const line = text.slice(pos, end)
    pos = end + 1
    if (!openFence) {
      const m = line.match(FENCE_OPEN_RE)
      if (m) {
        const marker = m[1]!
        const ch = marker[0]!
        const info = m[2] ?? ""
        if (ch !== "`" || !info.includes("`")) openFence = { ch, len: marker.length }
      }
    } else {
      const trimmed = line.trimStart()
      let count = 0
      while (trimmed[count] === openFence.ch) count += 1
      if (count >= openFence.len && !trimmed.slice(count).trim()) openFence = null
    }
  }
  const slice = text.slice(cut + (text[cut] === "\n" && text[cut + 1] === "\n" ? 2 : 1))
  return openFence ? `${openFence.ch.repeat(openFence.len)}\n${slice}` : slice
}

export function extractReplyCard(text: string, options: { messageId: string; locale?: string }): ReplyCard | undefined {
  if (!options.messageId || !mightMatchReplyTail(text, true)) return undefined
  const blocks = parseBlocks(tailWindowForReplyParsing(text))
  if (blocks.length === 0) return undefined
  const last = blocks[blocks.length - 1]!
  if (last.kind !== "list" && last.kind !== "paragraph") return undefined

  return (
    tryP1(blocks, options.messageId) ??
    tryP2(blocks, options.messageId) ??
    tryP3(blocks, options.messageId) ??
    tryP4(blocks, options.messageId, options.locale)
  )
}
