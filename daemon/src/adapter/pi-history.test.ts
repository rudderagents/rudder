import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FAKE_SPEC } from "./fake"
import { createPiAdapter } from "./pi-rpc"
import { piHistory, piHistoryAsync, sessionSummaryCached } from "./pi-history"

test("imported Pi tool results use the arguments from their own call", () => {
  const call = { type: "message", id: "a", message: { role: "assistant", content: [
    { type: "toolCall", id: "tool-a", name: "edit", arguments: { path: "a.txt" } },
    { type: "toolCall", id: "tool-b", name: "edit", arguments: { path: "b.txt" } },
  ] } }
  const result = { type: "message", id: "b", parentId: "a", message: {
    role: "toolResult", toolCallId: "tool-a", details: { patch: "+added" },
  } }
  expect(piHistory([call, result].map((entry) => JSON.stringify(entry)).join("\n"))[0]).toMatchObject({
    diffs: [{ path: "a.txt", patch: "+added" }],
  })
})

test("Pi history distinguishes a missing directory from an unreadable location", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-history-"))
  const previous = Bun.env.PI_CODING_AGENT_DIR
  Bun.env.PI_CODING_AGENT_DIR = dir
  try {
    const adapter = createPiAdapter({ spec: FAKE_SPEC, command: [process.execPath] })
    expect(await adapter.listExternal!({ since: 0, limit: 1 })).toEqual([])
    writeFileSync(join(dir, "sessions"), "not a directory")
    await expect(adapter.listExternal!({ since: 0, limit: 1 })).rejects.toMatchObject({ code: "ENOTDIR" })
  } finally {
    if (previous === undefined) delete Bun.env.PI_CODING_AGENT_DIR
    else Bun.env.PI_CODING_AGENT_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test("sessionSummaryCached caches by mtime/size and piHistoryAsync yields on large transcripts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-summary-cache-"))
  try {
    const file = join(dir, "session.jsonl")
    const header = { type: "session", id: "sess-1", cwd: dir }
    const userMsg = (text: string) => ({ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text }] } })
    writeFileSync(file, `${[header, userMsg("Initial summary prompt")].map((row) => JSON.stringify(row)).join("\n")}\n`)

    const first = await sessionSummaryCached(file)
    expect(first?.firstUser).toBe("Initial summary prompt")
    const second = await sessionSummaryCached(file)
    expect(second).toBe(first)

    await Bun.sleep(5)
    writeFileSync(file, `${[header, userMsg("Edited summary prompt")].map((row) => JSON.stringify(row)).join("\n")}\n`)
    const updated = await sessionSummaryCached(file)
    expect(updated?.firstUser).toBe("Edited summary prompt")

    const bigText = Array.from({ length: 1_500 }, (_, i) =>
      JSON.stringify({
        type: "message",
        id: `m-${i}`,
        ...(i > 0 ? { parentId: `m-${i - 1}` } : {}),
        message: { role: "user", content: [{ type: "text", text: `turn ${i}` }] },
      }),
    ).join("\n")
    const parsed = await piHistoryAsync(bigText)
    expect(parsed).toHaveLength(1_500)
    expect(parsed.at(-1)).toMatchObject({ type: "user", text: "turn 1499" })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
