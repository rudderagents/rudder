import { type AppLocale, appLocale } from "./app-locale"

/**
 * Session titles and the card's step line for two cases the plain text reads badly in (11-19, seen on device):
 * a session opened with a slash command (`/superpowers:requesting-code-review`), and a turn waiting on a sub-agent,
 * whose step was its long English task description shown as if it were a tool name.
 */

// `/name` or `/plugin:name`, then a blank or the end. A path (`/Users/…`) has a second slash and is not a command.
const COMMAND = /^\/([A-Za-z0-9][\w.:-]*)(?:\s+([\s\S]*))?$/

export function isSlashCommand(text: string): boolean {
  return COMMAND.test(text.trim())
}

/** `/superpowers:requesting-code-review` -> 「requesting code review」; its arguments follow on one line. */
export function readableCommand(text: string): string | undefined {
  const match = COMMAND.exec(text.trim())
  if (!match) return undefined
  const name = match[1]!.split(":").pop()!.replace(/[-_]+/g, " ").trim()
  const args = (match[2] ?? "").replace(/\s+/g, " ").trim()
  const readable = [name, args].filter((part) => part !== "").join(" ")
  return readable || undefined
}

/**
 * v112 short titles: the title the home list, the lock card and the island share. Chinese
 * 4–12 characters, Latin letters, digits and blanks counting half; English at most 26 characters. A longer one is cut
 * once, between words, with an ellipsis (rule 3).
 */
export const TITLE_UNITS_ZH = 12
export const TITLE_CHARS_EN = 26

const CJK = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/

function hasCJK(text: string): boolean {
  return CJK.test(text)
}

/** Length in v112 units: a CJK or full-width character 1, anything else ½ (Chinese); characters (English). */
export function titleUnits(text: string, chinese = hasCJK(text)): number {
  let units = 0
  for (const char of text) units += chinese ? (CJK.test(char) ? 1 : 0.5) : 1
  return units
}

/**
 * Cuts `text` once to `limit` units between words (ICU word breaks: Chinese between words, English at blanks), never
 * inside one, with a trailing ellipsis. Text within the limit comes back as it is.
 */
export function cutWords(text: string, limit: number, chinese = hasCJK(text)): string {
  if (titleUnits(text, chinese) <= limit) return text
  const segmenter = new Intl.Segmenter(chinese ? "zh" : "en", { granularity: "word" })
  let out = ""
  let best = ""
  for (const { segment, isWordLike } of segmenter.segment(text)) {
    out += segment
    if (titleUnits(out, chinese) + 1 > limit) break
    if (isWordLike) best = out
  }
  const head = best || [...text].slice(0, Math.max(1, Math.floor(limit) - 1)).join("")
  return `${head.replace(/[\s，,、:：;；·\-–—]+$/u, "")}…`
}

/** A short title within v112's limits: one line, cut once between words. */
export function shortTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  const chinese = hasCJK(oneLine)
  return cutWords(oneLine, chinese ? TITLE_UNITS_ZH : TITLE_CHARS_EN, chinese)
}

// v112 fallback ②: requests and pleasantries ahead of the ask, then everything after the first clause.
const LEAD_ZH = /^(?:请你|请|麻烦你|麻烦|你能不能|能不能|你可以|可以|帮我看看|帮我查一下|帮我|帮忙|看看|我想|我要)+/u
const LEAD_EN = /^(?:(?:please|pls|can you|could you|would you|help me|look at|i want you to|i need you to)[\s,]+)+/iu
const CLAUSE = /[，。！？；\n—]|[,!?;](?=\s|$)|\.(?=\s|$)/u

/** The ask in a first message: no 「帮我 / 请 / can you / please」, only its first clause. */
export function cleanPrompt(text: string): string {
  const line = text.split("\n").map((part) => part.trim()).find((part) => part !== "") ?? ""
  let ask = line.replace(LEAD_ZH, "").replace(LEAD_EN, "").trim()
  const end = ask.search(CLAUSE)
  if (end > 0) ask = ask.slice(0, end).trim()
  if (!ask) return line
  return hasCJK(ask) ? ask : ask.charAt(0).toUpperCase() + ask.slice(1)
}

/** v112 ③: known slash commands mapped across all 8 app locales. */
export const COMMAND_TITLES: Record<string, Record<AppLocale, string>> = {
  "requesting-code-review": {
    "zh-Hans": "请求代码审查",
    "zh-Hant": "請求程式碼審查",
    en: "Code review request",
    de: "Code-Review anfragen",
    fr: "Demande de revue de code",
    ja: "コードレビュー依頼",
    ko: "코드 리뷰 요청",
    "es-419": "Pedir revisión de código",
  },
  "receiving-code-review": {
    "zh-Hans": "处理审查意见",
    "zh-Hant": "處理審查意見",
    en: "Address review comments",
    de: "Review-Notizen umsetzen",
    fr: "Traiter les retours de revue",
    ja: "レビュー指摘の対応",
    ko: "리뷰 의견 처리",
    "es-419": "Atender notas de revisión",
  },
  brainstorming: {
    "zh-Hans": "头脑风暴",
    "zh-Hant": "腦力激盪",
    en: "Brainstorm",
    de: "Brainstorming",
    fr: "Brainstorming",
    ja: "ブレインストーミング",
    ko: "브레인스토밍",
    "es-419": "Lluvia de ideas",
  },
  "writing-plans": {
    "zh-Hans": "写实施计划",
    "zh-Hant": "寫實施計畫",
    en: "Write a plan",
    de: "Plan schreiben",
    fr: "Rédiger un plan",
    ja: "実装計画を書く",
    ko: "실행 계획 작성",
    "es-419": "Escribir un plan",
  },
  "executing-plans": {
    "zh-Hans": "按计划实施",
    "zh-Hant": "按計畫實施",
    en: "Carry out the plan",
    de: "Plan umsetzen",
    fr: "Exécuter le plan",
    ja: "計画どおり実装",
    ko: "계획대로 구현",
    "es-419": "Ejecutar el plan",
  },
  "systematic-debugging": {
    "zh-Hans": "系统排查问题",
    "zh-Hant": "系統排查問題",
    en: "Debug step by step",
    de: "Schrittweise debuggen",
    fr: "Déboguer pas à pas",
    ja: "段階的にデバッグ",
    ko: "단계별 디버깅",
    "es-419": "Depurar paso a paso",
  },
  "test-driven-development": {
    "zh-Hans": "测试驱动开发",
    "zh-Hant": "測試驅動開發",
    en: "Test-driven development",
    de: "Testgetrieben arbeiten",
    fr: "Travail piloté par les tests",
    ja: "テスト駆動開発",
    ko: "테스트 주도 개발",
    "es-419": "Trabajo guiado por pruebas",
  },
  review: {
    "zh-Hans": "代码审查",
    "zh-Hant": "程式碼審查",
    en: "Code review",
    de: "Code-Review",
    fr: "Revue de code",
    ja: "コードレビュー",
    ko: "코드 리뷰",
    "es-419": "Revisión de código",
  },
  init: {
    "zh-Hans": "初始化项目",
    "zh-Hant": "初始化專案",
    en: "Set up the project",
    de: "Projekt einrichten",
    fr: "Configurer le projet",
    ja: "プロジェクト初期化",
    ko: "프로젝트 초기화",
    "es-419": "Configurar el proyecto",
  },
  compact: {
    "zh-Hans": "压缩上下文",
    "zh-Hant": "壓縮上下文",
    en: "Compact context",
    de: "Kontext verdichten",
    fr: "Compacter le contexte",
    ja: "コンテキスト圧縮",
    ko: "컨텍스트 압축",
    "es-419": "Compactar contexto",
  },
}

/** `/superpowers:requesting-code-review focus` -> `requesting-code-review` (the namespace dropped, lower case). */
export function commandName(text: string): string | undefined {
  const match = COMMAND.exec(text.trim())
  if (!match) return undefined
  const name = match[1]!.split(":").pop()!.toLowerCase()
  return name || undefined
}

/**
 * v112 ③ in a phone language: the table's name; else Chinese 「运行命令」 and other languages the name's words
 * (`deploy-preview` -> 「Deploy preview」). Chinese never carries the plugin's or anyone's brand.
 */
export function commandTitle(name: string, locale = "zh-Hans"): string {
  const resolved = appLocale(locale)
  const known = COMMAND_TITLES[name]
  if (known) return known[resolved]
  if (resolved === "zh-Hans") return "运行命令"
  if (resolved === "zh-Hant") return "執行命令"
  const words = name.split(/[-_.]+/).filter(Boolean).join(" ")
  return shortTitle(words.charAt(0).toUpperCase() + words.slice(1))
}

/** What rudderd sends to carry on a stopped turn. Nobody typed it, so it names nothing. */
export const RESUME_PROMPT = "Continue where you left off. Your previous turn stopped before it was finished; carry on from that point without redoing work that is already done."

// An answered question card sends the agent's question, then 「→ answer」.
const CARD_ANSWER = /^[^\n]+\n→ /

/** What was typed: a send with photos or files starts with one `📎 name` line each. Empty when nothing was. */
export function typedText(text: string): string {
  if (CARD_ANSWER.test(text)) return ""
  const lines = text.split("\n")
  const start = lines.findIndex((line) => !line.trim().startsWith("📎 "))
  return start < 0 ? "" : lines.slice(start).join("\n").trim()
}

/** The title a first ordinary message gives (v112 ②), read off what was typed. */
export function titleFromMessage(text: string): string {
  return shortTitle(cleanPrompt(typedText(text)))
}

/**
 * The words a command was sent with, when they say more than one bare argument (`/brainstorming 侧栏分不清会话`, not
 * `/review 123`): they tell two sessions apart where the command's name cannot.
 */
export function commandWords(text: string): string | undefined {
  const words = COMMAND.exec(text.trim())?.[2]?.trim()
  return words && (hasCJK(words) || /\s/.test(words)) ? words : undefined
}

/** The title a session's user messages give, oldest first; undefined when none of them has words. */
export function titleFromMessages(texts: string[]): string | undefined {
  const typed = texts.map(typedText).filter((text) => text !== "")
  const first = typed[0]
  const prompt = (first && commandWords(first)) ?? typed.find((text) => !isSlashCommand(text))
  return prompt === undefined ? undefined : titleFromMessage(prompt)
}

/**
 * `sessions.auto_title`: who named the session, so a better source may still replace it. 1: the phone's placeholder;
 * 2: a slash command (`title_command` keeps its name, each phone words it); 3: the first ordinary message; 4: the
 * agent's own title (Claude's ai-title, an ACP `session_info_update`, a Codex thread name); 5: the agent's reply to a
 * first message of only photos or files, until one with words comes. 0: the user named it, and nothing replaces that.
 */
export const AUTO_TITLE_PLACEHOLDER = 1
export const AUTO_TITLE_COMMAND = 2
export const AUTO_TITLE_MESSAGE = 3
export const AUTO_TITLE_AGENT = 4
export const AUTO_TITLE_REPLY = 5

/** An agent's own title replaces any automatic one, never the user's (v112 ①). */
export function agentMayRetitle(autoTitle: number | undefined): boolean {
  return autoTitle === AUTO_TITLE_PLACEHOLDER || autoTitle === AUTO_TITLE_COMMAND || autoTitle === AUTO_TITLE_MESSAGE || autoTitle === AUTO_TITLE_AGENT || autoTitle === AUTO_TITLE_REPLY
}

/** The phone copy a command-named session's title travels as, so each phone words it in its own language. */
export function commandTitleCopy(name: string): { code: string; args: { command: string; words: string }; text: string } {
  return { code: "command_title", args: { command: name, words: commandTitle(name, "en") }, text: commandTitle(name, "zh-Hans") }
}

// Claude Code's sub-agent tool (`Task`, `Agent` since 2.x; every adapter maps its own to `Agent`) and Codex's collab
// tools that wait on one. `TaskOutput` and the todo tools are not sub-agents.
const SUBAGENT_TOOLS = new Set(["Task", "Agent", "spawnAgent", "wait", "waitAgent", "wait_agent", "resumeAgent"])

export function isSubagentTool(tool: string | undefined): boolean {
  return tool !== undefined && SUBAGENT_TOOLS.has(tool)
}

/** v103's step slot holds 「等子 agent · 」 and about this much more on the 393 phone. */
export const SUBAGENT_STEP_CHARS = 24

/**
 * The sub-agent's description cut for the card: its first line; the part before a colon when that is a short label
 * (「Implement D10: command ranking…」 -> 「Implement D10」); else clipped. Empty when it only repeats the tool.
 */
export function subagentStep(title: string, tool: string): string {
  const line = title.split("\n").map((part) => part.trim()).find((part) => part !== "") ?? ""
  if (!line || line.toLowerCase() === tool.toLowerCase() || /^(sub-?agent|agent)$/i.test(line)) return ""
  const head = /^(.{1,24}?):\s/.exec(line)?.[1]?.trim()
  const text = head || line
  const chars = [...text]
  return chars.length <= SUBAGENT_STEP_CHARS ? text : `${chars.slice(0, SUBAGENT_STEP_CHARS - 1).join("").trimEnd()}…`
}

/** Collapses shell backslash line continuations (`\` + newline) into a single space. */
export function unfoldShellContinuations(text: string): string {
  return text.replace(/[ \t]*\\[ \t]*\r?\n[ \t]*/g, " ")
}

/** First non-empty shell line after unfolding line continuations, stripping any dangling trailing lone `\`. */
export function firstCommandLine(text: string): string {
  const line = unfoldShellContinuations(text)
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part !== "") ?? ""
  return line.replace(/(?:^|\s)\\$/, "").trim()
}
