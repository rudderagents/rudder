import { describe, expect, test } from "bun:test"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Json } from "../adapter/json"
import { backgroundAgents, readBackgroundAgents, readBackgroundAgentsIncremental } from "./claude-background"

const T0 = Date.parse("2026-11-30T00:00:00.000Z")
let clock = T0
const at = (ms?: number) => {
  if (ms !== undefined) return new Date(ms).toISOString()
  clock += 1000
  return new Date(clock).toISOString()
}
const base = (extra: Json, ms?: number): Json => ({ entrypoint: "cli", timestamp: at(ms), ...extra })
const launch = (agentId: string, ms?: number) => base({ type: "user", toolUseResult: { status: "async_launched", agentId } }, ms)
const shell = (taskId: string) => base({ type: "user", toolUseResult: { stdout: "", backgroundTaskId: taskId } })
const notify = (taskId: string) =>
  base({ type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>` } })
const turnEnd = (pending?: number) => base({ type: "system", subtype: "turn_duration", ...(pending ? { pendingBackgroundAgentCount: pending } : {}) })

describe("backgroundAgents", () => {
  test("a launch counts until its notification", () => {
    expect(backgroundAgents([launch("a1"), launch("a2"), notify("a1")], T0).running).toBe(1)
    const done = backgroundAgents([launch("a1"), notify("a1")], T0)
    expect(done.running).toBe(0)
    expect(done.lastNotifiedAt).toBeGreaterThan(T0)
  })

  test("records before the process started belong to an earlier process", () => {
    expect(backgroundAgents([launch("old", T0 - 60_000), launch("new")], T0).running).toBe(1)
  })

  test("a turn end that counts fewer drops the oldest: a stop from the UI leaves no record", () => {
    const counted = backgroundAgents([launch("a1"), launch("a2"), turnEnd(1), notify("a2")], T0)
    expect(counted.running).toBe(0)
  })

  test("a turn end that counts more keeps the extra ones until notifications arrive", () => {
    const records = [turnEnd(2), launch("a3")]
    expect(backgroundAgents(records, T0).running).toBe(3)
    expect(backgroundAgents([...records, notify("unseen")], T0).running).toBe(2)
  })

  test("background shell commands and their notifications do not count", () => {
    expect(backgroundAgents([turnEnd(1), shell("b1"), notify("b1")], T0).running).toBe(1)
  })

  test("agents_killed ends them all; the daemon's own sdk-cli records are not the terminal's", () => {
    expect(backgroundAgents([launch("a1"), turnEnd(1), base({ type: "system", subtype: "agents_killed" })], T0).running).toBe(0)
    expect(backgroundAgents([{ ...launch("a1"), entrypoint: "sdk-cli" }], T0).running).toBe(0)
  })

  test("reads only whole lines from the end of the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-bg-"))
    try {
      const path = join(dir, "s.jsonl")
      const filler = JSON.stringify(base({ type: "user", message: { content: "x".repeat(400) } }))
      writeFileSync(path, [filler, filler, JSON.stringify(launch("a1"))].join("\n") + "\n")
      expect((await readBackgroundAgents(path, T0, 600)).running).toBe(1)
      expect((await readBackgroundAgents(join(dir, "missing.jsonl"), T0)).running).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("readBackgroundAgentsIncremental resumes by byte offset across partial lines and updates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-bg-inc-"))
    try {
      const path = join(dir, "inc.jsonl")
      const filler = JSON.stringify(base({ type: "user", message: { content: "y".repeat(200) } }))
      const launchLine = JSON.stringify(launch("a1"))
      const partialLaunch = JSON.stringify(launch("a2"))
      const cut = Math.floor(partialLaunch.length / 2)
      writeFileSync(path, `${filler}\n${launchLine}\n${partialLaunch.slice(0, cut)}`)

      const tick1 = await readBackgroundAgentsIncremental(path, T0)
      expect(tick1.agents.running).toBe(1)
      const offsetAfterTick1 = tick1.tracker.offset

      // Unchanged file skips parsing cleanly.
      const tickUnchanged = await readBackgroundAgentsIncremental(path, T0, tick1.tracker)
      expect(tickUnchanged.agents.running).toBe(1)
      expect(tickUnchanged.tracker).toBe(tick1.tracker)

      // Finish the partial line + append notification for a1; only new bytes are parsed.
      appendFileSync(path, `${partialLaunch.slice(cut)}\n${JSON.stringify(notify("a1"))}\n`)
      const tick2 = await readBackgroundAgentsIncremental(path, T0, tick1.tracker)
      expect(tick2.tracker.offset).toBeGreaterThan(offsetAfterTick1)
      expect(tick2.agents.running).toBe(1)
      expect(tick2.agents.lastNotifiedAt).toBeGreaterThan(T0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("readBackgroundAgentsIncremental does not advance offset past incomplete JSONL ending in inner brace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-bg-brace-"))
    try {
      const path = join(dir, "brace.jsonl")
      const fullLine = JSON.stringify(launch("a9"))
      // Cut right after the nested toolUseResult closing brace so trimEnd().endsWith("}") is true but JSON is invalid.
      const innerBrace = fullLine.indexOf("}")
      expect(innerBrace).toBeGreaterThan(0)
      const prefix = fullLine.slice(0, innerBrace + 1)
      writeFileSync(path, prefix)

      const tick1 = await readBackgroundAgentsIncremental(path, T0)
      expect(tick1.agents.running).toBe(0)
      expect(tick1.tracker.offset).toBe(0)

      appendFileSync(path, `${fullLine.slice(innerBrace + 1)}\n`)
      const tick2 = await readBackgroundAgentsIncremental(path, T0, tick1.tracker)
      expect(tick2.agents.running).toBe(1)
      expect(tick2.tracker.offset).toBe(Buffer.byteLength(fullLine) + 1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
