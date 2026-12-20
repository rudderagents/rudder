import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { listGeminiJournals } from "./gemini-session-store"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("gemini session store", () => {
  test("strips session_context wrappers and falls back cleanly when no readable prompt exists", async () => {
    const geminiRoot = mkdtempSync(join(tmpdir(), "rudder-gemini-"))
    const workspace = mkdtempSync(join(tmpdir(), "rudder-workspace-"))
    dirs.push(geminiRoot, workspace)

    const projDir = join(geminiRoot, "proj-a")
    const chatsDir = join(projDir, "chats")
    mkdirSync(chatsDir, { recursive: true })
    writeFileSync(join(projDir, ".project_root"), workspace)

    const id1 = "11111111-1111-4111-8111-111111111111"
    const journal1 = [
      { sessionId: id1, kind: "main" },
      { type: "user", content: "<session_context>\n  cwd: /tmp\n</session_context>" },
      { type: "user", content: "<environment_context>macos</environment_context>\nFix Gemini session title" },
    ]
    writeFileSync(join(chatsDir, "session-one.jsonl"), `${journal1.map((row) => JSON.stringify(row)).join("\n")}\n`)

    const id2 = "22222222-2222-4222-8222-222222222222"
    const journal2 = [
      { sessionId: id2, kind: "main" },
      { type: "user", content: "<session_context>\n  only context" },
    ]
    writeFileSync(join(chatsDir, "session-two.jsonl"), `${journal2.map((row) => JSON.stringify(row)).join("\n")}\n`)

    const entries = await listGeminiJournals({ since: 0, limit: 10 }, geminiRoot)
    const byId = new Map(entries.map((entry) => [entry.nativeId, entry]))
    expect(byId.get(id1)?.title).toBe("Fix Gemini session title")
    expect(byId.get(id2)?.title).not.toContain("<session_context>")
    expect(byId.get(id2)?.title.length).toBeGreaterThan(0)

    // Subsequent call sees cached entry, and updates cleanly when the journal changes.
    const cachedPass = await listGeminiJournals({ since: 0, limit: 10 }, geminiRoot)
    expect(new Map(cachedPass.map((entry) => [entry.nativeId, entry])).get(id1)?.title).toBe("Fix Gemini session title")
    await Bun.sleep(5)
    writeFileSync(
      join(chatsDir, "session-one.jsonl"),
      `${[
        { sessionId: id1, kind: "main" },
        { type: "user", content: "Updated Gemini title after edit" },
      ].map((row) => JSON.stringify(row)).join("\n")}\n`,
    )
    const updatedPass = await listGeminiJournals({ since: 0, limit: 10 }, geminiRoot)
    expect(new Map(updatedPass.map((entry) => [entry.nativeId, entry])).get(id1)?.title).toBe("Updated Gemini title after edit")
  })
})
