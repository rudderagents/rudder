import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { FAKE_SPEC } from "./adapter/fake"
import type { AdapterContext, AgentAdapter } from "./adapter/types"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
import { Store } from "./store"
import { scaled } from "./test-support/wait"
import { snapshotTree } from "./turn-changes"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

function sh(cwd: string, ...argv: string[]) {
  const proc = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" })
  if (proc.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${proc.stderr.toString()}`)
  return proc.stdout.toString()
}

function repo() {
  const dir = tempDir("rudder-v259-")
  sh(dir, "git", "init", "-q")
  sh(dir, "git", "config", "user.email", "t@example.com")
  sh(dir, "git", "config", "user.name", "t")
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n")
  writeFileSync(join(dir, "keep.txt"), "alpha\nbeta\n")
  sh(dir, "git", "add", "-A")
  sh(dir, "git", "commit", "-qm", "init")
  return dir
}

function payload(frame: Frame): Record<string, unknown> {
  return (frame.payload ?? {}) as Record<string, unknown>
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

async function shell(ctx: AdapterContext, write: () => void) {
  const id = crypto.randomUUID()
  await ctx.emit({ type: "tool", id, tool: "Bash", title: "sh", kind: "execute", status: "running", detail: "" })
  write()
  await ctx.emit({ type: "tool", id, tool: "Bash", title: "sh", kind: "execute", status: "completed", detail: "" })
}

function harness(
  reply: AgentAdapter["reply"],
  options: { workspace?: string; forks?: boolean } = {},
) {
  const workspace = options.workspace ?? realpathSync(tmpdir())
  const events: Frame[] = []
  const store = new Store(":memory:")
  let taking: Promise<unknown> = Promise.resolve()
  const adapter: AgentAdapter = {
    spec: { ...FAKE_SPEC, id: "s", label: "s" },
    ...(options.forks ? { forks: true } : {}),
    reply: async (text, ctx) => {
      await taking
      return reply(text, ctx)
    },
  }
  const service = new SessionService(store, adapter, (frame) => events.push(frame), {
    workspaceRoot: workspace,
    snapshotTree: (cwd, root) => {
      const taken = snapshotTree(cwd, root)
      taking = taken
      return taken
    },
  })
  const idle = (id: string) =>
    events.filter((event) => event.name === "agent.status" && payload(event).sessionId === id && payload(event).status === "idle").length
  async function call(method: string, params: Record<string, unknown>) {
    const frame = await service.invoke(method, params, method)
    if (frame.type !== "result") throw new Error(`${method}: ${JSON.stringify(frame.error)}`)
    return (frame.result ?? {}) as Record<string, unknown>
  }
  async function turn(sessionId: string, text = "go") {
    const before = idle(sessionId)
    await call("message.send", { sessionId, text })
    await waitFor(() => idle(sessionId) > before)
    await service.turnSettled(sessionId)
  }
  return { store, events, service, call, turn, idle }
}

describe("v259 subchat fork lineage", () => {
  test("subchat fork persists lineage, keeps empty transcript, forks natively on turn 1, and succeeds while parent is running", async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const seenCalls: Array<{ sessionId: string; text: string; forkFrom?: string; carryOver?: string }> = []
    let parentSessionId = ""
    let blockParent = false

    const h = harness(async (text, ctx) => {
      seenCalls.push({ sessionId: ctx.sessionId, text, forkFrom: ctx.forkFrom, carryOver: ctx.carryOver })
      if (ctx.sessionId === parentSessionId) {
        await ctx.emit({ type: "native", nativeId: "native-parent-1" })
        if (blockParent) {
          started.resolve()
          await release.promise
        }
        await ctx.emit({ type: "text", id: "parent-msg", text: "Here is the detailed explanation\nLine two." })
      } else {
        await ctx.emit({ type: "native", nativeId: "native-sub-1" })
        await ctx.emit({ type: "text", id: "sub-msg", text: "Subchat answer" })
      }
    }, { forks: true })

    try {
      const parent = h.store.createSession({ agent: "s", title: "Main Session" })
      parentSessionId = parent.id
      await h.turn(parent.id, "initial question")
      const parentMsgs = h.store.listMessages(parent.id)
      const assistantMsg = parentMsgs.find((m) => m.role === "assistant")!
      expect(assistantMsg).toBeDefined()

      // Start an active turn on the parent session and hold it open.
      blockParent = true
      const parentIdleBefore = h.idle(parent.id)
      await h.call("message.send", { sessionId: parent.id, text: "long task on parent" })
      await started.promise

      // Normal fork must still reject while parent turn is running.
      const normalFork = await h.service.invoke("session.fork", { id: parent.id, title: "Normal Copy" }, "f-busy")
      expect(normalFork.error?.code).toBe("busy")

      // Subchat fork succeeds even while parent turn is active.
      const forked = await h.call("session.fork", {
        id: parent.id,
        title: "Subchat Thread",
        parentMessageId: assistantMsg.id,
        quote: "detailed explanation",
        quoteAt: 1_700_000_123,
        subchat: true,
      })
      const forkedSession = forked.session as Record<string, unknown>
      const subId = forkedSession.id as string
      expect(subId).toBeTruthy()
      const expectedLineage = {
        sessionId: parent.id,
        title: "Main Session",
        messageId: assistantMsg.id,
        quote: "detailed explanation",
        quotedAt: 1_700_000_123,
      }
      expect(forkedSession.forkedFrom).toEqual(expectedLineage)
      expect(h.store.listMessages(subId)).toHaveLength(0)

      // Persists across session.list and session.open.
      const listed = await h.call("session.list", {})
      const listedSub = (listed.sessions as Record<string, unknown>[]).find((s) => s.id === subId)
      expect(listedSub?.forkedFrom).toEqual(expectedLineage)
      const opened = await h.call("session.open", { id: subId })
      expect((opened.session as Record<string, unknown>).forkedFrom).toEqual(expectedLineage)
      expect(opened.messages).toEqual([])

      // Subchat turn 1 uses parent's native id + quote carryOver; turn 2 clears forkFrom/carryOver.
      await h.turn(subId, "Why line two?")
      await h.turn(subId, "And then?")

      const subCalls = seenCalls.filter((c) => c.sessionId === subId)
      expect(subCalls).toHaveLength(2)
      expect(subCalls[0]!.forkFrom).toBe("native-parent-1")
      expect(subCalls[0]!.carryOver).toContain("detailed explanation")
      expect(subCalls[0]!.carryOver).toContain("Main Session")
      expect(subCalls[1]!.forkFrom).toBeUndefined()
      expect(subCalls[1]!.carryOver).toBeUndefined()

      release.resolve()
      await waitFor(() => h.idle(parent.id) > parentIdleBefore)
      await h.service.turnSettled(parent.id)

      // Normal fork when idle still copies the parent's transcript.
      const fullCopy = await h.call("session.fork", { id: parent.id, title: "Full Copy" })
      const fullCopyId = (fullCopy.session as Record<string, unknown>).id as string
      expect(h.store.listMessages(fullCopyId).length).toBeGreaterThanOrEqual(2)
    } finally {
      release.resolve()
      await h.service.shutdown()
    }
  })

  test("non-forking adapter injects quote context on turn 1 only", async () => {
    const prompts: string[] = []
    let subId = ""
    const h = harness(async (text, ctx) => {
      if (ctx.sessionId === subId) prompts.push(text)
      await ctx.emit({ type: "text", id: crypto.randomUUID(), text: "ok" })
    }, { forks: false })

    try {
      const parent = h.store.createSession({ agent: "s", title: "Parent Chat" })
      await h.turn(parent.id, "hello")
      const parentReply = h.store.listMessages(parent.id).find((m) => m.role === "assistant")!
      const forked = await h.call("session.fork", {
        id: parent.id,
        parentMessageId: parentReply.id,
        quote: "critical quoted sentence",
        quoteAt: 42,
        subchat: true,
      })
      subId = (forked.session as Record<string, unknown>).id as string
      await h.turn(subId, "explain this")
      await h.turn(subId, "next follow-up")

      expect(prompts).toHaveLength(2)
      expect(prompts[0]).toContain("critical quoted sentence")
      expect(prompts[0]).toContain("explain this")
      expect(prompts[1]).toBe("next follow-up")
    } finally {
      await h.service.shutdown()
    }
  })
})

describe("v259 turn.changes currentHash & turn.diff live", () => {
  test("exposes currentHash and serves live base-to-worktree patch + snapshot for modified, added, deleted, and binary edits", async () => {
    const dir = repo()
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "a.txt"), "one\nTURN\nthree\n")
        writeFileSync(join(ctx.cwd, "keep.txt"), "alpha\nbeta\ngamma\n")
        writeFileSync(join(ctx.cwd, "added.txt"), "new line 1\n")
      })
      await ctx.emit({ type: "text", id: "r", text: "done" })
    }, { workspace: dir })

    try {
      const session = h.store.createSession({ agent: "s", cwd: dir })
      await h.turn(session.id)
      const latestTurn = h.store.listLatestTurns().find((row) => row.session_id === session.id)!
      const turnId = latestTurn.id

      const initialChanges = await h.call("turn.changes", { sessionId: session.id, turnId })
      const aFileInitial = (initialChanges.files as Record<string, unknown>[]).find((f) => f.path === "a.txt")!
      const expectedInitialHash = sh(dir, "git", "hash-object", join(dir, "a.txt")).trim()
      expect(aFileInitial.current).toBe("same")
      expect(aFileInitial.currentHash).toBe(expectedInitialHash)

      // External edits after turn completed: modify a.txt, edit untracked added.txt, delete keep.txt.
      writeFileSync(join(dir, "a.txt"), "one\nTURN\nEXT_LINE\nthree\n")
      writeFileSync(join(dir, "added.txt"), "new line 1\next line 2\n")
      unlinkSync(join(dir, "keep.txt"))

      const updatedChanges = await h.call("turn.changes", { sessionId: session.id, turnId })
      const aFileUpdated = (updatedChanges.files as Record<string, unknown>[]).find((f) => f.path === "a.txt")!
      const expectedUpdatedHash = sh(dir, "git", "hash-object", join(dir, "a.txt")).trim()
      expect(aFileUpdated.current).toBe("changed")
      expect(aFileUpdated.currentHash).toBe(expectedUpdatedHash)
      expect(expectedUpdatedHash).not.toBe(expectedInitialHash)

      // Default turn.diff (live: false) remains pinned to the turn snapshot.
      const frozenDiff = await h.call("turn.diff", { sessionId: session.id, turnId, path: "a.txt" })
      expect(frozenDiff.snapshot).toBe("one\nTURN\nthree\n")
      expect(frozenDiff.live).toBeUndefined()
      expect(frozenDiff.patch).not.toContain("+EXT_LINE")

      // turn.diff with live: true serves base..worktree patch, live snapshot, live: true, and currentHash.
      const liveModified = await h.call("turn.diff", { sessionId: session.id, turnId, path: "a.txt", live: true })
      expect(liveModified.live).toBe(true)
      expect(liveModified.currentHash).toBe(expectedUpdatedHash)
      expect(liveModified.snapshot).toBe("one\nTURN\nEXT_LINE\nthree\n")
      expect(liveModified.patch).toContain("+TURN")
      expect(liveModified.patch).toContain("+EXT_LINE")

      // Untracked newly-added file synthesizes uniform addition patch against base absence.
      const liveAdded = await h.call("turn.diff", { sessionId: session.id, turnId, path: "added.txt", live: true })
      expect(liveAdded.live).toBe(true)
      expect(liveAdded.snapshot).toBe("new line 1\next line 2\n")
      expect(liveAdded.patch).toContain("--- /dev/null")
      expect(liveAdded.patch).toContain("+ext line 2")

      // Externally deleted file synthesizes deletion patch against base blob and omits currentHash.
      const liveDeleted = await h.call("turn.diff", { sessionId: session.id, turnId, path: "keep.txt", live: true })
      expect(liveDeleted.live).toBe(true)
      expect(liveDeleted.snapshot).toBe("")
      expect(liveDeleted.bytes).toBe(0)
      expect(liveDeleted.currentHash).toBeUndefined()
      expect(liveDeleted.patch).toContain("+++ /dev/null")
      expect(liveDeleted.patch).toContain("-alpha")

      // File externally overwritten with binary NUL bytes returns binary: true safely.
      writeFileSync(join(dir, "a.txt"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
      const liveBinary = await h.call("turn.diff", { sessionId: session.id, turnId, path: "a.txt", live: true })
      expect(liveBinary.live).toBe(true)
      expect(liveBinary.binary).toBe(true)
      expect(liveBinary.currentHash).toBeTruthy()
    } finally {
      await h.service.shutdown()
    }
  })
})
