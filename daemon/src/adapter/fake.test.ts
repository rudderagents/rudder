import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { createFakeAdapter, fakeEditHoldMs, looksLikeEdit } from "./fake"
import type { AdapterContext, AgentEvent } from "./types"

function context(cwd: string, events: AgentEvent[], signal = new AbortController().signal): AdapterContext {
  return {
    sessionId: "s1",
    emit: (event) => {
      events.push(event)
    },
    askPermission: async () => null,
    askQuestion: async () => null,
    cwd,
    permissionMode: "default",
    signal,
  }
}

describe("fake adapter edit-files", () => {
  test("writes each named file in the folder through an edit tool that names it", async () => {
    const folder = mkdtempSync(join(tmpdir(), "rudder-fake-edit-"))
    try {
      writeFileSync(join(folder, "a.txt"), "one\n")
      const events: AgentEvent[] = []
      await createFakeAdapter().reply("edit-files: a.txt sub/b.txt ../outside.txt", context(folder, events))
      expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("one\nedited by the fake agent\n")
      expect(readFileSync(join(folder, "sub/b.txt"), "utf8")).toBe("edited by the fake agent\n")
      const done = events.filter((event) => event.type === "tool" && event.status === "completed")
      expect(done.map((event) => event.type === "tool" && [event.kind, event.detail])).toEqual([
        ["edit", join(folder, "a.txt")],
        ["edit", join(folder, "sub/b.txt")],
      ])
      const first = done[0]
      expect(first?.type === "tool" && first.diffs).toEqual([
        { path: join(folder, "a.txt"), oldText: "one\n", newText: "one\nedited by the fake agent\n" },
      ])
      const reply = events.filter((event) => event.type === "text").at(-1)
      expect(reply?.type === "text" && reply.text).toBe("Edited 2 files.")
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  test("the prefix wins over the command words and the hold reads its variable", () => {
    expect(looksLikeEdit("edit-files: a.txt")).toBe(true)
    expect(looksLikeEdit("edit a.txt")).toBe(false)
    expect(fakeEditHoldMs("2500")).toBe(2500)
    expect(fakeEditHoldMs(undefined)).toBe(0)
    expect(fakeEditHoldMs("-1")).toBe(0)
  })
})
