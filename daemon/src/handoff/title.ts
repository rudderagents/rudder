import { previewText } from "../store"

const CONTEXT_TAG_NAMES =
  "session_context|environment_context|system-reminder|system_instruction|context|user_instructions|turn_aborted|local-command-caveat"

const CLOSED_CONTEXT_BLOCK = new RegExp(`<(${CONTEXT_TAG_NAMES})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, "gi")
const UNCLOSED_CONTEXT_BLOCK = new RegExp(`<(${CONTEXT_TAG_NAMES})\\b[^>]*>[\\s\\S]*$`, "gi")
const STANDALONE_XML_TAG_LINE = /^\s*<\/?(?:session_context|environment_context|system-reminder|system_instruction|context|user_instructions|turn_aborted|local-command-caveat|[a-z]+_[a-z0-9_-]*)(?:\s[^>]*)?>\s*$/i

/** Strips harness XML context wrappers before turning a prompt or snippet into a single-line handoff title. */
export function stripHandoffContextTags(raw: string): string {
  const withoutClosed = raw.replace(CLOSED_CONTEXT_BLOCK, "\n")
  const withoutUnclosed = withoutClosed.replace(UNCLOSED_CONTEXT_BLOCK, "\n")
  return withoutUnclosed
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim()
      if (!trimmed) return false
      return !STANDALONE_XML_TAG_LINE.test(trimmed)
    })
    .join("\n")
    .trim()
}

export function sanitizeHandoffTitle(raw: string): string {
  const cleaned = stripHandoffContextTags(raw)
  if (!cleaned) return ""
  const firstLine = cleaned.split(/\r?\n/).find((line) => previewText(line) !== "") ?? ""
  return previewText(firstLine).trim()
}
