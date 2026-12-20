import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PI_CALL_MARKER, PI_GATED_TOOLS, piApprovalExtensionSource } from "./pi-approval-extension"

test("source hooks tool_call, confirms and blocks on deny", () => {
  const source = piApprovalExtensionSource()
  expect(source).toContain('pi.on("tool_call"')
  expect(source).toContain("ctx.ui.confirm(")
  expect(source).toContain("block: true")
  for (const tool of PI_GATED_TOOLS) expect(source).toContain(`"${tool}"`)
})

test("loaded as a module it gates edit/write/bash and lets read through", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-pi-ext-"))
  try {
    const file = join(dir, "ext.mjs")
    writeFileSync(file, piApprovalExtensionSource())
    const mod = (await import(file)) as { default: (pi: unknown) => void }
    let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined
    mod.default({
      on: (name: string, fn: typeof handler) => {
        if (name === "tool_call") handler = fn
      },
    })
    const asked: string[] = []
    const ctx = (answer: boolean) => ({ ui: { confirm: async (title: string, message: string) => (asked.push(`${title}|${message}`), answer) } })
    expect(await handler?.({ toolName: "read", input: { path: "a" } }, ctx(false))).toBeUndefined()
    expect(asked).toEqual([])
    expect(await handler?.({ toolName: "bash", input: { command: "ls" } }, ctx(true))).toBeUndefined()
    expect(asked).toEqual(["Allow bash?|ls"])
    expect(await handler?.({ toolName: "bash", toolCallId: "call_7", input: { command: "pwd" } }, ctx(true))).toBeUndefined()
    expect(asked.at(-1)).toBe(`Allow bash?${PI_CALL_MARKER}call_7]|pwd`)
    expect(await handler?.({ toolName: "write", input: { path: "f.txt" } }, ctx(false))).toEqual({ block: true, reason: "write was declined in Rudder." })
    const answering = (confirm: () => Promise<unknown>) => ({ ui: { confirm } })
    const blocked = { block: true, reason: "bash was declined in Rudder." }
    const warn = console.warn
    const warned: unknown[][] = []
    console.warn = (...args: unknown[]) => {
      warned.push(args)
    }
    try {
      expect(await handler?.({ toolName: "bash", input: { command: "secret-x" } }, answering(async () => Promise.reject(new Error("token-y"))))).toEqual(blocked)
    } finally {
      console.warn = warn
    }
    expect(warned).toEqual([["rudder approval: the confirm dialog failed; bash was blocked"]])
    expect(await handler?.({ toolName: "bash", input: { command: "x" } }, answering(async () => undefined))).toEqual(blocked)
    expect(await handler?.({ toolName: "bash", input: { command: "x" } }, answering(async () => false))).toEqual(blocked)
    const seen: string[] = []
    const long = { ui: { confirm: async (_t: string, m: string) => (seen.push(m), true) } }
    await handler?.({ toolName: "bash", input: { command: "a".repeat(600) } }, long)
    expect(seen[0]).toBe(`${"a".repeat(500)}\u2026`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
