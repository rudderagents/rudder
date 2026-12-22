// Background subagents a terminal Claude still has running. They live inside that Claude process: a takeover's
// SIGTERM ends them unfinished, and the phone's `--resume` only learns they were stopped. The registry says nothing
// about them, so the transcript is read: an `Agent` launch with `run_in_background` leaves a tool result with
// `status: "async_launched"`, its end a `task-notification` user record, Esc-Esc an `agents_killed` record, and each
// turn end a `turn_duration` record with Claude's own `pendingBackgroundAgentCount` (absent when zero).
import { open } from "node:fs/promises"
import { arr, isObject, isString, num, obj, str, type Json } from "../adapter/json"

export type BackgroundAgents = {
  /** Subagents started by this process that have not reported back. */
  running: number
  /** When the newest task notification was written, ms; 0 when none. The turn that reads it must end too. */
  lastNotifiedAt: number
}

/** Incremental parser state for a single Claude process's transcript tail. */
export type BackgroundTracker = {
  path: string
  since: number
  ino: number
  offset: number
  agents: string[]
  unknown: number
  shells: Set<string>
  lastNotifiedAt: number
}

/** How much of the transcript's end is read on cold seed. A process older than that undercounts. */
export const BACKGROUND_TAIL_BYTES = 16 * 1024 * 1024
const SEED_CHUNK_BYTES = 512 * 1024
const FOLLOW_LINE_MAX_BYTES = 1024 * 1024
const LINE_BUDGET_MS = 4

const time = (value: unknown): number => {
  const at = isString(value) ? Date.parse(value) : Number.NaN
  return Number.isFinite(at) ? at : 0
}

const notifiedTask = (record: Json): string | undefined => {
  if (record.type !== "user" || obj(record.origin).kind !== "task-notification") return undefined
  const content = obj(record.message).content
  const text = isString(content)
    ? content
    : arr(content)
        .filter(isObject)
        .map((block) => str(block.text))
        .join("\n")
  return /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1]?.trim() ?? ""
}

// `\\u` stays enabled to catch JSON-escaped ASCII marker characters; FOLLOW_LINE_MAX_BYTES (1 MiB) already bounds line size.
const hasBackgroundMarker = (line: string): boolean =>
  line.includes("async_launched") ||
  line.includes("backgroundTaskId") ||
  line.includes("task-notification") ||
  line.includes("agents_killed") ||
  line.includes("turn_duration") ||
  line.includes("\\u")

const emptyTracker = (path: string, since: number, ino: number, offset: number): BackgroundTracker => ({
  path,
  since,
  ino,
  offset,
  agents: [],
  unknown: 0,
  shells: new Set<string>(),
  lastNotifiedAt: 0,
})

const applyBackgroundRecord = (state: { agents: string[]; unknown: number; shells: Set<string>; lastNotifiedAt: number }, record: Json, since: number) => {
  if (record.entrypoint !== "cli") return
  const at = time(record.timestamp)
  if (at < since) return
  const result = obj(record.toolUseResult)
  if (result.status === "async_launched" && str(result.agentId)) {
    state.agents.push(str(result.agentId))
    return
  }
  if (str(result.backgroundTaskId)) {
    state.shells.add(str(result.backgroundTaskId))
    return
  }
  const task = notifiedTask(record)
  if (task !== undefined) {
    state.lastNotifiedAt = Math.max(state.lastNotifiedAt, at)
    const index = state.agents.indexOf(task)
    if (index >= 0) state.agents.splice(index, 1)
    else if (state.unknown > 0 && !state.shells.has(task)) state.unknown -= 1
    return
  }
  if (record.type !== "system") return
  if (record.subtype === "agents_killed") {
    state.agents.length = 0
    state.unknown = 0
  } else if (record.subtype === "turn_duration") {
    const counted = num(record.pendingBackgroundAgentCount) ?? 0
    if (state.agents.length > counted) state.agents.splice(0, state.agents.length - counted)
    state.unknown = counted - state.agents.length
  }
}

/**
 * Counts from the records of the Claude process started at `since` (ms): earlier records belong to an earlier
 * process of the same session, whose subagents are already gone.
 */
export function backgroundAgents(records: Json[], since: number): BackgroundAgents {
  // Launch order, so a turn end that counts fewer drops the oldest: stopping one from the UI leaves no record.
  const state = {
    agents: [] as string[],
    // Counted by a turn end but launched before the records read.
    unknown: 0,
    shells: new Set<string>(),
    lastNotifiedAt: 0,
  }
  for (const record of records) applyBackgroundRecord(state, record, since)
  return { running: state.agents.length + state.unknown, lastNotifiedAt: state.lastNotifiedAt }
}

const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

async function feedLinesChunked(state: BackgroundTracker, text: string): Promise<void> {
  let start = 0
  let sliceStart = Date.now()
  while (start < text.length) {
    const nl = text.indexOf("\n", start)
    const end = nl < 0 ? text.length : nl
    const line = text.slice(start, end)
    start = end + 1
    if (!line || !hasBackgroundMarker(line)) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isObject(parsed)) applyBackgroundRecord(state, parsed, state.since)
    } catch {
      // Partial or corrupt line skipped cleanly.
    }
    if (Date.now() - sliceStart >= LINE_BUDGET_MS && start < text.length) {
      await yieldTurn()
      sliceStart = Date.now()
    }
  }
}

/**
 * Incrementally maintains background agent counts from `path` across ticks, reading only complete lines
 * from `tracker.offset` onward and yielding when seeding a large transcript tail.
 */
export async function readBackgroundAgentsIncremental(
  path: string,
  since: number,
  prev?: BackgroundTracker,
  maxBytes = BACKGROUND_TAIL_BYTES,
): Promise<{ agents: BackgroundAgents; tracker: BackgroundTracker }> {
  try {
    const handle = await open(path, "r")
    try {
      const info = await handle.stat()
      const canResume =
        prev !== undefined &&
        prev.path === path &&
        prev.since === since &&
        prev.ino === info.ino &&
        info.size >= prev.offset

      if (canResume && info.size === prev.offset) {
        return {
          agents: { running: prev.agents.length + prev.unknown, lastNotifiedAt: prev.lastNotifiedAt },
          tracker: prev,
        }
      }

      const startOffset = canResume ? prev.offset : Math.max(0, info.size - maxBytes)
      const tracker = canResume ? prev : emptyTracker(path, since, info.ino, startOffset)
      let cursor = startOffset
      let dropLeadingPartial = !canResume && startOffset > 0
      const scratch = Buffer.allocUnsafe(Math.min(SEED_CHUNK_BYTES, Math.max(1, info.size - cursor)))
      // Collect incomplete trailing chunks in an array until `\n` arrives; drop lines past 1 MiB.
      let carryParts: Buffer[] = []
      let carryBytes = 0
      let skippingOversize = false

      while (cursor < info.size) {
        const want = Math.min(scratch.length, info.size - cursor)
        const { bytesRead } = await handle.read(scratch, 0, want, cursor)
        if (bytesRead <= 0) break
        cursor += bytesRead
        const chunk = scratch.subarray(0, bytesRead)
        if (skippingOversize) {
          const nl = chunk.indexOf(10)
          if (nl < 0) {
            tracker.offset = cursor
            continue
          }
          skippingOversize = false
          const afterNl = chunk.subarray(nl + 1)
          const lastNl = afterNl.lastIndexOf(10)
          if (lastNl < 0) {
            if (afterNl.length > FOLLOW_LINE_MAX_BYTES) {
              skippingOversize = true
              tracker.offset = cursor
            } else if (afterNl.length > 0) {
              carryParts = [Buffer.from(afterNl)]
              carryBytes = afterNl.length
              tracker.offset = cursor - afterNl.length
            } else {
              tracker.offset = cursor
            }
            continue
          }
          const complete = afterNl.subarray(0, lastNl + 1)
          const remainder = afterNl.subarray(lastNl + 1)
          tracker.offset = cursor - remainder.length
          if (remainder.length > FOLLOW_LINE_MAX_BYTES) {
            skippingOversize = true
            carryParts = []
            carryBytes = 0
          } else if (remainder.length > 0) {
            carryParts = [Buffer.from(remainder)]
            carryBytes = remainder.length
          }
          if (complete.length > 0) await feedLinesChunked(tracker, complete.toString("utf8"))
          continue
        }
        const lastNl = chunk.lastIndexOf(10)
        if (lastNl < 0) {
          carryBytes += chunk.length
          if (carryBytes > FOLLOW_LINE_MAX_BYTES) {
            carryParts = []
            carryBytes = 0
            skippingOversize = true
            dropLeadingPartial = false
            tracker.offset = cursor
          } else {
            carryParts.push(Buffer.from(chunk))
          }
          continue
        }
        const firstPart = chunk.subarray(0, lastNl + 1)
        const remainder = chunk.subarray(lastNl + 1)
        let complete: Buffer
        if (carryBytes > 0) {
          if (carryBytes + firstPart.length > FOLLOW_LINE_MAX_BYTES) {
            // Skip just the oversized leading line and keep any complete lines after its first `\n`.
            const firstNl = firstPart.indexOf(10)
            complete = firstNl >= 0 && firstNl + 1 < firstPart.length ? firstPart.subarray(firstNl + 1) : Buffer.alloc(0)
            dropLeadingPartial = false
          } else {
            carryParts.push(firstPart)
            complete = Buffer.concat(carryParts)
          }
          carryParts = []
          carryBytes = 0
        } else {
          complete = firstPart
        }
        // Advance persisted offset only through complete newline-terminated records (unless EOF has no trailing LF).
        tracker.offset = cursor - remainder.length
        let lineSlice = complete.length > 0 ? complete.toString("utf8") : ""
        if (dropLeadingPartial) {
          const firstNl = lineSlice.indexOf("\n")
          lineSlice = firstNl >= 0 ? lineSlice.slice(firstNl + 1) : ""
          dropLeadingPartial = false
        }
        if (remainder.length > FOLLOW_LINE_MAX_BYTES) {
          skippingOversize = true
          carryParts = []
          carryBytes = 0
        } else if (remainder.length > 0) {
          carryParts = [Buffer.from(remainder)]
          carryBytes = remainder.length
        }
        if (lineSlice) await feedLinesChunked(tracker, lineSlice)
      }
      // At EOF without a trailing newline on a cold read, still process the final complete JSON line if present.
      if (!skippingOversize && carryBytes > 0 && cursor === info.size) {
        const carry = carryParts.length === 1 ? carryParts[0]! : Buffer.concat(carryParts)
        let finalText = carry.toString("utf8")
        if (dropLeadingPartial) {
          const firstNl = finalText.indexOf("\n")
          finalText = firstNl >= 0 ? finalText.slice(firstNl + 1) : ""
        }
        let completeJson = false
        try {
          if (finalText.trim().length > 0) {
            JSON.parse(finalText)
            completeJson = true
          }
        } catch {
          completeJson = false
        }
        if (completeJson) {
          await feedLinesChunked(tracker, finalText)
          tracker.offset = cursor
        }
      }
      return {
        agents: { running: tracker.agents.length + tracker.unknown, lastNotifiedAt: tracker.lastNotifiedAt },
        tracker,
      }
    } finally {
      await handle.close()
    }
  } catch {
    return {
      agents: { running: 0, lastNotifiedAt: 0 },
      tracker: emptyTracker(path, since, 0, 0),
    }
  }
}

/** Reads the end of the transcript and counts; a missing or unreadable file counts nothing. */
export async function readBackgroundAgents(path: string, since: number, maxBytes = BACKGROUND_TAIL_BYTES): Promise<BackgroundAgents> {
  return (await readBackgroundAgentsIncremental(path, since, undefined, maxBytes)).agents
}
