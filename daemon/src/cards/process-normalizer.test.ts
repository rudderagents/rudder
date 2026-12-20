import { describe, expect, test } from "bun:test"
import type { ToolKind } from "../adapter/types"
import {
  collectToolClaims,
  fallbackToolTitle,
  normalizePlanEntries,
  normalizeToolEvent,
} from "./process-normalizer"

describe("fallbackToolTitle", () => {
  test("maps every tool kind to readable title", () => {
    const cases: [ToolKind, string][] = [
      ["read", "Read file"],
      ["edit", "Edit file"],
      ["execute", "Run command"],
      ["search", "Search files"],
      ["fetch", "Fetch URL"],
      ["think", "Think"],
      ["other", "Tool"],
    ]
    for (const [kind, expected] of cases) {
      expect(fallbackToolTitle(kind)).toBe(expected)
    }
  })
})

describe("normalizeToolEvent", () => {
  test("replaces unresolved tool_call placeholder names and empty titles using kind fallback", () => {
    const unresolved = normalizeToolEvent({
      type: "tool",
      id: "t1",
      tool: "tool_call",
      title: "",
      kind: "read",
      status: "pending",
      detail: "/tmp/a.ts",
    })
    expect(unresolved).toEqual({
      type: "tool",
      id: "t1",
      tool: "Read file",
      title: "Read file",
      kind: "read",
      status: "pending",
      detail: "/tmp/a.ts",
    })

    const pascalPlaceholder = normalizeToolEvent({
      type: "tool",
      id: "t2",
      tool: "tool",
      title: "ToolCall",
      kind: "execute",
      status: "running",
      detail: "ls -la",
    })
    expect(pascalPlaceholder).toMatchObject({
      tool: "Run command",
      title: "Run command",
      kind: "execute",
      status: "running",
    })

    const unknownKind = normalizeToolEvent({
      type: "tool",
      id: "t3",
      tool: "",
      title: "tool_call",
      kind: "mystery" as ToolKind,
      status: "pending",
      detail: "",
    })
    expect(unknownKind).toMatchObject({
      tool: "Tool",
      title: "Tool",
      kind: "other",
      status: "pending",
    })
  })

  test("preserves valid native tool names, exitCode, outputTruncated, and diffs", () => {
    const normalized = normalizeToolEvent({
      type: "tool",
      id: "t4",
      tool: "read_file",
      title: "Read `notes.txt`",
      kind: "read",
      status: "completed",
      detail: "/tmp/notes.txt",
      output: "abc...",
      outputTruncated: true,
      exitCode: 0,
      diffs: [
        { path: "notes.txt", oldText: "old", newText: "new", truncated: true },
        { path: "   ", newText: "ignored" },
      ],
    })
    expect(normalized).toEqual({
      type: "tool",
      id: "t4",
      tool: "read_file",
      title: "Read `notes.txt`",
      kind: "read",
      status: "completed",
      detail: "/tmp/notes.txt",
      output: "abc...",
      outputTruncated: true,
      exitCode: 0,
      diffs: [{ path: "notes.txt", oldText: "old", newText: "new", truncated: true }],
    })

    const emptyTitleNativeTool = normalizeToolEvent({
      type: "tool",
      id: "t5",
      tool: "Bash",
      title: "   ",
      kind: "execute",
      status: "completed",
      detail: "echo hi",
      exitCode: 0,
    })
    expect(emptyTitleNativeTool).toMatchObject({
      tool: "Bash",
      title: "Run command",
      kind: "execute",
      exitCode: 0,
    })
  })
})

describe("normalizePlanEntries", () => {
  test("drops empty plan items and coerces unknown plan status to pending", () => {
    const entries = normalizePlanEntries([
      { content: "Read architecture doc", status: "completed" },
      { content: "   ", status: "in_progress" },
      { content: 123, status: "pending" },
      null,
      { content: "Write normalizer", status: "in_progress" },
      { content: "Verify replay", status: "bogus_status" },
    ])
    expect(entries).toEqual([
      { content: "Read architecture doc", status: "completed" },
      { content: "Write normalizer", status: "in_progress" },
      { content: "Verify replay", status: "pending" },
    ])
    expect(normalizePlanEntries("not-an-array")).toEqual([])
  })
})

describe("collectToolClaims", () => {
  test("excludes declined tools from turn change claims", () => {
    const claims = collectToolClaims(
      "sess-1",
      {
        cwd: "/workspace/project",
        tools: new Map([
          ["edit-ok", { status: "completed" }],
          ["edit-declined", { status: "declined" }],
          ["edit-open", { status: "running" }],
        ]),
        windows: new Map([
          ["edit-ok", { start: 100, end: 250 }],
          ["edit-declined", { start: 300, end: 320 }],
          ["edit-open", { start: 400 }],
        ]),
        named: new Map([
          ["edit-ok", ["src/a.ts"]],
          ["edit-declined", ["src/secret.ts"]],
          ["edit-open", ["src/b.ts"]],
        ]),
      },
      900,
      "/fallback",
    )
    expect(claims).toEqual([
      { sessionId: "sess-1", path: "/workspace/project/src/a.ts", start: 100, end: 250 },
      { sessionId: "sess-1", path: "/workspace/project/src/b.ts", start: 400, end: 900 },
    ])
  })
})
