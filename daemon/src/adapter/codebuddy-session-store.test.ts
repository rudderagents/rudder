import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { listCodeBuddyJournals } from "./codebuddy-session-store"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("codebuddy session store", () => {
  test("handles oversized quoted fields without failing and invalidates summary cache on change", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-codebuddy-"))
    const workspace = mkdtempSync(join(tmpdir(), "rudder-codebuddy-ws-"))
    dirs.push(root, workspace)

    const projDir = join(root, "proj-a")
    mkdirSync(projDir, { recursive: true })
    const nativeId = "33333333-3333-4333-8333-333333333333"
    const file = join(projDir, `${nativeId}.jsonl`)

    // Giant quoted string exceeds FAST_LINE_BYTES (8 KiB) before user prompt line.
    const rows = [
      { sessionId: nativeId, cwd: workspace, type: "system", blob: `start-${"x".repeat(20_000)}-end` },
      { sessionId: nativeId, cwd: workspace, type: "message", role: "user", content: [{ text: "Fix CodeBuddy streaming preview" }] },
    ]
    writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`)

    const first = await listCodeBuddyJournals({ since: 0, limit: 10 }, root)
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ nativeId, title: "Fix CodeBuddy streaming preview" })

    const second = await listCodeBuddyJournals({ since: 0, limit: 10 }, root)
    expect(second[0]?.title).toBe("Fix CodeBuddy streaming preview")

    await Bun.sleep(5)
    writeFileSync(
      file,
      `${JSON.stringify({ sessionId: nativeId, cwd: workspace, type: "message", role: "user", content: [{ text: "Updated CodeBuddy prompt" }] })}\n`,
    )
    const updated = await listCodeBuddyJournals({ since: 0, limit: 10 }, root)
    expect(updated[0]?.title).toBe("Updated CodeBuddy prompt")
  })
})
