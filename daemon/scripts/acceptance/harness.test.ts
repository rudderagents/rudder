import { expect, test } from "bun:test"
import { isVendorBlock } from "./harness"

test("vendor blocks are recognised", () => {
  expect(isVendorBlock("You have exhausted your daily quota on this model.")).toBe(true)
  expect(isVendorBlock("Your current account is not eligible for Gemini Code Assist")).toBe(true)
  expect(isVendorBlock("Agent reported failed completion")).toBe(false)
})

// rudderd fixes its workspace root at first import, and the full suite imports it before this file can set
// RUDDER_WORKSPACE. Each run therefore goes in its own process, as run.ts does.
async function isolated(body: string) {
  const code = `import { createSession, openRun, turn } from ${JSON.stringify(`${import.meta.dir}/harness`)}
import { renderMarkdown, runAgent } from ${JSON.stringify(`${import.meta.dir}/run`)}
const expect = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
${body}
process.exit(0)`
  const child = Bun.spawn(["bun", "-e", code], { stdout: "pipe", stderr: "pipe", env: { ...process.env, RUDDER_WORKSPACE: "" } })
  const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (status !== 0) throw new Error(`isolated run exited ${status}\n${out.slice(-2000)}\n${err.slice(-2000)}`)
}

test("a run pairs over WebSocket, finishes a turn, and keeps the session across a daemon restart", async () => {
  await isolated(`
const run = await openRun("claude", "fake")
try {
  const id = await createSession(run.client, run.cwd)
  expect((await turn(run.client, id, "hello")).phase === "done", "first turn done")
  const client = await run.restartDaemon()
  const session = await client.call("session.get", { id })
  expect(session.session.id === id, "session survives restart")
  expect((await turn(client, id, "again")).phase === "done", "turn after restart done")
} finally {
  await run.close()
}`)
}, 30_000)

test("runAgent reports R1 against the fake adapter and renders a markdown row", async () => {
  await isolated(`
const { outcomes } = await runAgent("claude", ["R1", "R16"], true)
expect(outcomes.map((o) => o.row).join() === "R1,R16", "rows in order")
expect(!outcomes.some((o) => o.detail.includes("outside workspace")), "inside the workspace")
expect(renderMarkdown("claude", "fake", outcomes).includes("| R1 |"), "markdown row")`)
}, 30_000)
