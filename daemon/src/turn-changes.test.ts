import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { FAKE_SPEC } from "./adapter/fake"
import type { AdapterContext, AgentAdapter } from "./adapter/types"
import { copyError, phoneCopy } from "./phone-copy"
import type { Frame } from "./protocol"
import { SessionService } from "./session-service"
import { Store } from "./store"
import * as turnChangesMod from "./turn-changes"
import {
  archiveTurnSnapshot,
  classifyShellCommand,
  countToolDiff,
  countTreeEdits,
  diffSnapshots,
  IncompleteSnapshotDiff,
  readCapped,
  skippedChanged,
  editsInTurn,
  parseRaw,
  removeSnapshotArchives,
  restoreOwnedPaths,
  restoreWorktree,
  SNAPSHOT_UNTRACKED_LIMIT,
  snapshotPatch,
  snapshotToRestore,
  snapshotTree,
  type TurnChanges,
} from "./turn-changes"
import { scaled } from "./test-support/wait"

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
  const dir = tempDir("rudder-turn-")
  sh(dir, "git", "init", "-q")
  sh(dir, "git", "config", "user.email", "t@example.com")
  sh(dir, "git", "config", "user.name", "t")
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n")
  writeFileSync(join(dir, "c.txt"), "gone\n")
  writeFileSync(join(dir, ".gitignore"), "ignored/\n")
  sh(dir, "git", "add", "-A")
  sh(dir, "git", "commit", "-qm", "init")
  return dir
}

test("private turn snapshot survives pruning the source repository without copying unrelated paths", async () => {
  const workspace = repo()
  const database = join(tempDir("rudder-archive-"), "state.sqlite")
  const start = (await snapshotTree(workspace, workspace))!
  writeFileSync(join(workspace, "a.txt"), "saved turn body\n")
  writeFileSync(join(workspace, "private.txt"), "unrelated worktree edit\n")
  const end = (await snapshotTree(workspace, workspace))!
  const files = (await diffSnapshots(start, end)).filter((entry) => entry.path === "a.txt")
  const changes: TurnChanges = {
    turnId: "turn-a", sessionId: "session-a", root: workspace, source: "git", base: start.tree, head: end.tree,
    startedAt: 1, endedAt: 2, approx: false, files,
  }
  const args = ["git", "for-each-ref"]
  const refs = sh(workspace, ...args)
  changes.archive = await archiveTurnSnapshot(database, changes, start)
  expect(changes.archive).toBeDefined()
  expect(sh(workspace, ...args)).toBe(refs)
  expect(sh(workspace, "git", "prune", "--expire", "now")).toBe("")
  const original = Bun.spawnSync(["git", "cat-file", "-e", end.tree], { cwd: workspace, stderr: "pipe" })
  expect(original.exitCode).not.toBe(0)
  const result = await snapshotPatch(changes, "a.txt", workspace)
  expect("patch" in result ? result.patch : undefined).toContain("+saved turn body")
  expect("snapshot" in result ? result.snapshot : undefined).toBe("saved turn body\n")
  expect(await restoreOwnedPaths(workspace, [changes], workspace)).toBe("restored")
  expect(readFileSync(join(workspace, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n")
  expect(readFileSync(join(workspace, "private.txt"), "utf8")).toBe("unrelated worktree edit\n")
  const objects = changes.archive!.objects
  expect(existsSync(objects)).toBe(true)
  await removeSnapshotArchives(database, changes.sessionId)
  expect(existsSync(objects)).toBe(false)
})

async function waitFor(predicate: () => boolean, timeoutMs = 5000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

function payload(frame: Frame): Record<string, unknown> {
  return (frame.payload ?? {}) as Record<string, unknown>
}

// The service's own session view (what session.list / session.upsert carry).
function peek(service: SessionService, id: string): unknown {
  return (service as unknown as { publicSession(id: string): unknown }).publicSession(id)
}

// The writes run inside a shell tool of the turn, as an agent's do; only those count as the turn's changes.
async function shell(ctx: AdapterContext, write: () => void) {
  const id = crypto.randomUUID()
  await ctx.emit({ type: "tool", id, tool: "Bash", title: "sh", kind: "execute", status: "running", detail: "" })
  write()
  await ctx.emit({ type: "tool", id, tool: "Bash", title: "sh", kind: "execute", status: "completed", detail: "" })
}

// The turn's start snapshot runs beside the agent; a real agent's first tool comes a model response later. The fake
// reply waits for the snapshot instead, so these tests diff trees (turn-start.test.ts covers a late snapshot).
function harness(reply: AgentAdapter["reply"], workspace: string, takeSnapshot = snapshotTree) {
  const events: Frame[] = []
  const store = new Store(":memory:")
  let taking: Promise<unknown> = Promise.resolve()
  const adapter: AgentAdapter = {
    spec: { ...FAKE_SPEC, id: "s", label: "s" },
    reply: async (text, ctx) => {
      await taking
      return reply(text, ctx)
    },
  }
  const service = new SessionService(store, adapter, (frame) => events.push(frame), {
    workspaceRoot: workspace,
    snapshotTree: (cwd, root) => {
      const taken = takeSnapshot(cwd, root)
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
    // The changes are counted after idle (perf-1112 round two).
    await service.turnSettled(sessionId)
  }
  const pub = (id: string) => peek(service, id)
  return { store, events, service, call, turn, pub }
}

describe("edit count from the two recorded trees", () => {
  test("an exhausted snapshot deadline returns no tree before repository discovery", async () => {
    const dir = repo()
    const deadline = new AbortController()
    deadline.abort()
    expect(await snapshotTree(dir, dir, { signal: deadline.signal })).toBeNull()
  })

  test("a queued snapshot spends its deadline while waiting", async () => {
    const dir = repo()
    const release = Promise.withResolvers<null>()
    let invoked = 0
    const h = harness(async () => {}, dir, async () => {
      invoked += 1
      return release.promise
    })
    const owner = h.service as unknown as { queueSnapshot(cwd: string): ReturnType<typeof snapshotTree> }
    const running = owner.queueSnapshot(dir)
    try {
      const waiting = owner.queueSnapshot(dir)
      const result = await Promise.race([waiting, Bun.sleep(5500).then(() => "deadline did not settle")])
      expect(result).toBeNull()
      expect(invoked).toBe(1)
      release.resolve(null)
      await running
      await Bun.sleep(0)
      expect(invoked).toBe(1)
    } finally {
      release.resolve(null)
    }
  }, 8000)

  test("hunks between the snapshots, plus one for a binary file", async () => {
    const dir = repo()
    const before = await snapshotTree(dir, dir)
    writeFileSync(join(dir, "a.txt"), "one\nTWO\nthree\nfour\n")
    unlinkSync(join(dir, "c.txt"))
    writeFileSync(join(dir, "new.txt"), "fresh\n")
    writeFileSync(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 3]))
    const after = await snapshotTree(dir, dir)
    if (!before || !after) throw new Error("snapshot")
    const files = await diffSnapshots(before, after)
    const edits = await countTreeEdits(before.top, before.tree, after.tree, files)
    const diff = sh(dir, "git", "diff", "--no-color", "--no-ext-diff", before.tree, after.tree)
    expect(edits).toBe(editsInTurn(diff, files))
    expect(edits).toBe(4)
  })
})

// 2026-12-05: another session added `.claude/scratch/` to `.gitignore` while a turn ran; the 1,912 untracked files
// under it left the end snapshot and the turn read 「改了 1,912 个文件」 though none had gone.
test("untracked files that became ignored during the turn are not deleted", async () => {
  const dir = repo()
  mkdirSync(join(dir, "scratch"))
  writeFileSync(join(dir, "scratch", "shot.mjs"), "one\ntwo\n")
  writeFileSync(join(dir, "gone.txt"), "bye\n")
  const before = await snapshotTree(dir, dir)
  writeFileSync(join(dir, ".gitignore"), "ignored/\nscratch/\n")
  unlinkSync(join(dir, "gone.txt"))
  const after = await snapshotTree(dir, dir)
  if (!before || !after) throw new Error("snapshot")
  const files = await diffSnapshots(before, after)
  expect(files.map((file) => `${file.status} ${file.path}`).sort()).toEqual(["D gone.txt", "M .gitignore"])
})

// v165 2111 / 2091: the Mac shows 「改了 N 个文件」 while a turn runs. A client that asks with `provisional: true` gets
// the changes since the turn's start snapshot, marked `running`; the record written at the end stays authoritative.
describe("turn.changes while the turn runs", () => {
  function held() {
    let release = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    return { gate, release }
  }

  test("a provisional read answers the changes so far, an old client still gets the empty list", async () => {
    const dir = repo()
    const hold = held()
    const second = held()
    let wrote = 0
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "a.txt"), "one\nTWO\nthree\n")
        mkdirSync(join(ctx.cwd, "lib"))
        writeFileSync(join(ctx.cwd, "lib", "d.txt"), "d\n")
      })
      wrote = 1
      await second.gate
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "new.txt"), "fresh\n"))
      wrote = 2
      await hold.gate
      await ctx.emit({ type: "text", id: "r", text: "done" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.call("message.send", { sessionId: id, text: "go" })
    await waitFor(() => wrote === 1)
    const turnId = (h.pub(id) as { turn: { id: string } }).turn.id

    // Without the opt-in the answer is what rudderd always said before the turn ended.
    const legacy = await h.call("turn.changes", { sessionId: id, turnId, summaryOnly: true })
    expect(legacy.files).toEqual([])
    expect(legacy.root).toBeUndefined()
    expect(legacy.running).toBeUndefined()

    const early = await h.call("turn.changes", { sessionId: id, turnId, summaryOnly: true, provisional: true })
    expect(early.running).toBe(true)
    expect(early.root).toBe(dir)
    expect((early.files as Record<string, unknown>[]).map((file) => file.path).sort()).toEqual(["a.txt", "lib/d.txt"])
    expect(early.totals).toEqual({ files: 2, added: 2, removed: 1 })

    second.release()
    await waitFor(() => wrote === 2)
    const later = await h.call("turn.changes", { sessionId: id, turnId, summaryOnly: true, provisional: true })
    expect(later.running).toBe(true)
    expect((later.files as Record<string, unknown>[]).map((file) => file.path).sort()).toEqual(["a.txt", "lib/d.txt", "new.txt"])

    hold.release()
    await waitFor(() => (h.pub(id) as { status: string }).status === "idle")
    await h.service.turnSettled(id)
    const final = await h.call("turn.changes", { sessionId: id, turnId, provisional: true })
    expect(final.running).toBeUndefined()
    expect((final.files as Record<string, unknown>[]).map((file) => file.path).sort()).toEqual(["a.txt", "lib/d.txt", "new.txt"])
    expect(final.totals).toEqual({ files: 3, added: 3, removed: 1 })
  })

  test("reads with no tool event between them share one snapshot", async () => {
    const dir = repo()
    const hold = held()
    let started = false
    let snapshots = 0
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "a.txt"), "changed\n"))
      started = true
      await hold.gate
    }, dir, (cwd, root) => {
      snapshots++
      return snapshotTree(cwd, root)
    })
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.call("message.send", { sessionId: id, text: "go" })
    await waitFor(() => started)
    const turnId = (h.pub(id) as { turn: { id: string } }).turn.id
    const before = snapshots
    const reads = await Promise.all([1, 2, 3].map(() => h.call("turn.changes", { sessionId: id, turnId, summaryOnly: true, provisional: true })))
    const again = await h.call("turn.changes", { sessionId: id, turnId, summaryOnly: true, provisional: true })
    expect(snapshots - before).toBe(1)
    for (const read of [...reads, again]) expect((read.files as Record<string, unknown>[]).map((file) => file.path)).toEqual(["a.txt"])
    hold.release()
    await waitFor(() => (h.pub(id) as { status: string }).status === "idle")
    await h.service.turnSettled(id)
  })

  test("provisional turn.diff serves modified and added files (and live: true) while running, then finalized after end", async () => {
    const dir = repo()
    const hold = held()
    let wrote = false
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "a.txt"), "one\nTWO\nthree\n")
        writeFileSync(join(ctx.cwd, "fresh.txt"), "hello\nworld\n")
      })
      wrote = true
      await hold.gate
      await ctx.emit({ type: "text", id: "r", text: "done" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.call("message.send", { sessionId: id, text: "go" })
    await waitFor(() => wrote)
    const turnId = (h.pub(id) as { turn: { id: string } }).turn.id

    const modDiff = await h.call("turn.diff", { sessionId: id, turnId, path: "a.txt", provisional: true })
    expect(modDiff.running).toBe(true)
    expect(modDiff.patch).toContain("+TWO")
    expect(modDiff.snapshot).toBe("one\nTWO\nthree\n")

    const addDiff = await h.call("turn.diff", { sessionId: id, turnId, path: "fresh.txt", provisional: true })
    expect(addDiff.running).toBe(true)
    expect(addDiff.patch).toContain("+hello")
    expect(addDiff.snapshot).toBe("hello\nworld\n")

    const liveDiff = await h.call("turn.diff", { sessionId: id, turnId, path: "a.txt", live: true, provisional: true })
    expect(liveDiff.running).toBe(true)
    expect(liveDiff.live).toBe(true)
    expect(liveDiff.patch).toContain("+TWO")

    hold.release()
    await waitFor(() => (h.pub(id) as { status: string }).status === "idle")
    await h.service.turnSettled(id)

    const finalDiff = await h.call("turn.diff", { sessionId: id, turnId, path: "a.txt", provisional: true })
    expect(finalDiff.running).toBeUndefined()
    expect(finalDiff.patch).toContain("+TWO")
  })

  test("provisional turn.diff falls back to tool diffs outside git", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-prov-nogit-"))
    const hold = held()
    let wrote = false
    const h = harness(async (_text, ctx) => {
      const target = join(ctx.cwd, "note.ts")
      writeFileSync(target, "export const v = 1\n")
      await ctx.emit({
        type: "tool", id: "e1", tool: "Edit", title: "Edit note.ts", kind: "edit", detail: target, status: "completed",
        diffs: [{ path: target, oldText: "export const v = 0\n", newText: "export const v = 1\n" }],
      })
      wrote = true
      await hold.gate
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.call("message.send", { sessionId: id, text: "go" })
    await waitFor(() => wrote)
    const turnId = (h.pub(id) as { turn: { id: string } }).turn.id

    const diff = await h.call("turn.diff", { sessionId: id, turnId, path: "note.ts", provisional: true })
    expect(diff.running).toBe(true)
    expect(diff.snapshot).toBe("export const v = 1\n")
    hold.release()
    await waitFor(() => (h.pub(id) as { status: string }).status === "idle")
    await h.service.turnSettled(id)
    rmSync(dir, { recursive: true, force: true })
  })

  test("provisional turn.changes includes preview metadata and readTurnPreview skips stale caching mid-turn", async () => {
    const dir = repo()
    const hold = held()
    const second = held()
    const pngA = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f80f00000101000518d84e0000000049454e44ae426082", "hex")
    const pngB = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cf00000201000508b1a9110000000049454e44ae426082", "hex")
    let stage = 0
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "shot.png"), pngA))
      stage = 1
      await second.gate
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "shot.png"), pngB))
      stage = 2
      await hold.gate
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.call("message.send", { sessionId: id, text: "go" })
    await waitFor(() => stage === 1)
    const turnId = (h.pub(id) as { turn: { id: string } }).turn.id

    const summary = await h.call("turn.changes", { sessionId: id, turnId, summaryOnly: true, provisional: true })
    const summaryFile = (summary.files as Record<string, unknown>[]).find((f) => f.path === "shot.png")
    expect(summaryFile?.preview).toBeUndefined()

    const full = await h.call("turn.changes", { sessionId: id, turnId, summaryOnly: false, provisional: true })
    const fullFile = (full.files as Record<string, unknown>[]).find((f) => f.path === "shot.png")
    expect(fullFile?.preview).toEqual({ after: true })

    const firstBytes = await h.call("turn.preview", { sessionId: id, turnId, path: "shot.png", side: "after" })
    expect(Buffer.from(firstBytes.data as string, "base64").equals(pngA)).toBe(true)

    second.release()
    await waitFor(() => stage === 2)
    const secondBytes = await h.call("turn.preview", { sessionId: id, turnId, path: "shot.png", side: "after" })
    expect(Buffer.from(secondBytes.data as string, "base64").equals(pngB)).toBe(true)

    hold.release()
    await waitFor(() => (h.pub(id) as { status: string }).status === "idle")
    await h.service.turnSettled(id)
  })

  test("background tool completion pushes session.upsert with runningChanges once and clears on turn end", async () => {
    const dir = repo()
    const hold = held()
    let wrote = false
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "a.txt"), "one\nTWO\nthree\n")
        writeFileSync(join(ctx.cwd, "b.txt"), "fresh\n")
      })
      wrote = true
      await hold.gate
      await ctx.emit({ type: "text", id: "r", text: "done" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      await h.call("message.send", { sessionId: id, text: "go" })
      await waitFor(() => wrote)
      const turnId = (h.pub(id) as { turn: { id: string } }).turn.id
      await waitFor(() => Boolean((h.pub(id) as { runningChanges?: unknown }).runningChanges), 3000)
      const upserts = h.events.filter(
        (frame) => frame.name === "session.upsert" && payload(frame).id === id && payload(frame).runningChanges !== undefined,
      )
      expect(upserts.length).toBe(1)
      expect(payload(upserts[0]!).runningChanges).toEqual({
        turnId,
        files: 2,
        added: 2,
        removed: 1,
        names: ["a.txt", "b.txt"],
        source: "git",
      })
      // Unchanged re-read does not emit a duplicate session.upsert.
      const beforeDup = h.events.filter(
        (frame) => frame.name === "session.upsert" && payload(frame).id === id && payload(frame).runningChanges !== undefined,
      ).length
      const ctxInternal = (h.service as unknown as { ctx: { runningTurns: Map<string, unknown>; provisionalChanges: (s: string, r: unknown) => Promise<unknown> } }).ctx
      const active = ctxInternal.runningTurns.get(id)
      await ctxInternal.provisionalChanges(id, active)
      const afterDup = h.events.filter(
        (frame) => frame.name === "session.upsert" && payload(frame).id === id && payload(frame).runningChanges !== undefined,
      ).length
      expect(afterDup).toBe(beforeDup)

      hold.release()
      await waitFor(() => (h.pub(id) as { status: string }).status === "idle")
      const idleUpsert = h.events.find(
        (frame) => frame.name === "session.upsert" && payload(frame).id === id && payload(frame).status === "idle",
      )
      expect(idleUpsert).toBeDefined()
      expect(payload(idleUpsert!).runningChanges).toBeUndefined()
      await h.service.turnSettled(id)
      expect((h.pub(id) as { runningChanges?: unknown }).runningChanges).toBeUndefined()
    } finally {
      hold.release()
      await h.service.shutdown(500)
    }
  })

  test("session.open warms runningChanges inline before the background debounce fires", async () => {
    const dir = repo()
    const hold = held()
    let wrote = false
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "a.txt"), "one\nTWO\nthree\n")
        writeFileSync(join(ctx.cwd, "added.txt"), "hello\n")
      })
      wrote = true
      await hold.gate
      await ctx.emit({ type: "text", id: "r", text: "done" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      await h.call("message.send", { sessionId: id, text: "go" })
      await waitFor(() => wrote)
      const turnId = (h.pub(id) as { turn: { id: string } }).turn.id
      const beforeUpserts = h.events.filter(
        (frame) => frame.name === "session.upsert" && payload(frame).id === id && payload(frame).runningChanges !== undefined,
      ).length
      const opened = await h.call("session.open", { id, outline: true, limit: 40 })
      const openedSession = opened.session as { runningChanges?: unknown }
      expect(openedSession.runningChanges).toEqual({
        turnId,
        files: 2,
        added: 2,
        removed: 1,
        names: ["a.txt", "added.txt"],
        source: "git",
      })
      const afterUpserts = h.events.filter(
        (frame) => frame.name === "session.upsert" && payload(frame).id === id && payload(frame).runningChanges !== undefined,
      ).length
      expect(afterUpserts).toBe(beforeUpserts)
    } finally {
      hold.release()
      await h.service.shutdown(500)
    }
  })

  test("session.open respects OPEN_PROVISIONAL_BUDGET_MS and broadcasts once the slow snapshot finishes", async () => {
    const dir = repo()
    const hold = held()
    const slowSnapshot = held()
    let wrote = false
    let snapshots = 0
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "a.txt"), "one\nTWO\nthree\n"))
      wrote = true
      await hold.gate
    }, dir, async (cwd, root) => {
      snapshots += 1
      if (snapshots === 2) await slowSnapshot.gate
      return snapshotTree(cwd, root)
    })
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      await h.call("message.send", { sessionId: id, text: "go" })
      await waitFor(() => wrote)
      const turnId = (h.pub(id) as { turn: { id: string } }).turn.id
      const started = Date.now()
      const opened = await h.call("session.open", { id, outline: true, limit: 40 })
      const elapsed = Date.now() - started
      expect(elapsed).toBeLessThan(800)
      expect((opened.session as { runningChanges?: unknown }).runningChanges).toBeUndefined()

      slowSnapshot.release()
      await waitFor(() =>
        h.events.some((frame) => frame.name === "session.upsert" && payload(frame).id === id && payload(frame).runningChanges !== undefined),
      )
      const upsert = h.events.find(
        (frame) => frame.name === "session.upsert" && payload(frame).id === id && payload(frame).runningChanges !== undefined,
      )!
      expect(payload(upsert).runningChanges).toEqual({
        turnId,
        files: 1,
        added: 1,
        removed: 1,
        names: ["a.txt"],
        source: "git",
      })
    } finally {
      slowSnapshot.release()
      hold.release()
      await h.service.shutdown(500)
    }
  })

  test("approx turns omit runningChanges while non-git tool diffs tag source as tools", async () => {
    const gitDir = repo()
    const holdGit = held()
    let wroteGit = false
    const hg = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "a.txt"), "changed\n")
        writeFileSync(join(ctx.cwd, "dump.bin"), Buffer.alloc(SNAPSHOT_UNTRACKED_LIMIT + 1))
      })
      wroteGit = true
      await holdGit.gate
    }, gitDir)
    const gitId = hg.store.createSession({ agent: "s", cwd: gitDir }).id
    try {
      await hg.call("message.send", { sessionId: gitId, text: "go" })
      await waitFor(() => wroteGit)
      const openedGit = await hg.call("session.open", { id: gitId, outline: true, limit: 40 })
      expect((openedGit.session as { runningChanges?: unknown }).runningChanges).toBeUndefined()
      expect((hg.pub(gitId) as { runningChanges?: unknown }).runningChanges).toBeUndefined()
    } finally {
      holdGit.release()
      await hg.service.shutdown(500)
    }

    const dir = tempDir("rudder-nogit-summary-")
    const hold = held()
    let wrote = false
    const h = harness(async (_text, ctx) => {
      const target = join(ctx.cwd, "note.ts")
      writeFileSync(target, "export const v = 1\n")
      await ctx.emit({
        type: "tool", id: "e1", tool: "Edit", title: "Edit note.ts", kind: "edit", detail: target, status: "completed",
        diffs: [{ path: target, oldText: "export const v = 0\n", newText: "export const v = 1\n" }],
      })
      wrote = true
      await hold.gate
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      await h.call("message.send", { sessionId: id, text: "go" })
      await waitFor(() => wrote)
      const turnId = (h.pub(id) as { turn: { id: string } }).turn.id
      const opened = await h.call("session.open", { id, outline: true, limit: 40 })
      expect((opened.session as { runningChanges?: unknown }).runningChanges).toEqual({
        turnId,
        files: 1,
        added: 1,
        removed: 1,
        names: ["note.ts"],
        source: "tools",
      })
    } finally {
      hold.release()
      await h.service.shutdown(500)
    }
  })

  test("warmProvisionalForOpen re-arms summaryTimer when reusing a stale-epoch pending read", async () => {
    const dir = repo()
    const hold = held()
    const slowSnapshot = held()
    let wroteFirst = false
    let wroteSecond = false
    let snapshots = 0
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "a.txt"), "one\nTWO\nthree\n"))
      wroteFirst = true
      await waitFor(() => wroteSecond, 5000)
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "b.txt"), "second\n"))
      await hold.gate
    }, dir, async (cwd, root) => {
      snapshots += 1
      if (snapshots === 2) await slowSnapshot.gate
      return snapshotTree(cwd, root)
    })
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      await h.call("message.send", { sessionId: id, text: "go" })
      await waitFor(() => wroteFirst)
      const ctxInternal = (h.service as unknown as {
        ctx: {
          runningTurns: Map<string, { epoch: number; summaryEpoch?: number; summaryTimer?: ReturnType<typeof setTimeout>; read?: { epoch: number; pending: boolean } }>
          provisionalChanges: (s: string, r: unknown) => Promise<unknown>
        }
      }).ctx
      const running = ctxInternal.runningTurns.get(id)!
      // Start a pending read at the current epoch and hold it at the snapshot step.
      const pendingRead = ctxInternal.provisionalChanges(id, running)
      await waitFor(() => snapshots >= 2)
      const staleEpoch = running.read!.epoch
      // Advance epoch with a newer tool completion (arms summaryTimer) while the older read is still pending.
      wroteSecond = true
      await waitFor(() => running.epoch > staleEpoch && Boolean(running.summaryTimer), 3000)
      // Open joins the stale pending read and cancels summaryTimer; once the stale read settles, the timer must re-arm.
      await h.call("session.open", { id, outline: true, limit: 40 })
      slowSnapshot.release()
      await pendingRead
      await waitFor(() => Boolean(running.summaryTimer) || running.summaryEpoch === running.epoch, 3000)
      expect(running.summaryEpoch === running.epoch || Boolean(running.summaryTimer)).toBe(true)
      // The re-armed timer refreshes the summary to include b.txt from the newer epoch.
      await waitFor(() => {
        const summary = (h.pub(id) as { runningChanges?: { files: number; names?: string[] } }).runningChanges
        return summary?.files === 2 && Boolean(summary.names?.includes("b.txt"))
      }, 4000)
    } finally {
      slowSnapshot.release()
      hold.release()
      await h.service.shutdown(500)
    }
  })
})

describe("turn.changes over git snapshots", () => {
  test("rewind waits for an older turn after the newer turn settles", async () => {
    const first = repo()
    const second = repo()
    const held = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    let firstSnapshots = 0
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "a.txt"), "changed\n"))
    }, realpathSync(tmpdir()), async (cwd, workspace) => {
      const snapshot = await snapshotTree(cwd, workspace)
      if (cwd === first && ++firstSnapshots === 2) {
        entered.resolve()
        await held.promise
      }
      return snapshot
    })
    const id = h.store.createSession({ agent: "s", cwd: first }).id
    try {
      await h.call("message.send", { sessionId: id, text: "first" })
      await entered.promise
      h.store.patchSession(id, { cwd: second })
      await h.call("message.send", { sessionId: id, text: "second" })
      await waitFor(() => h.store.listMessages(id).filter((row) => row.role === "user").length === 2)
      const secondTurn = h.store.listLatestTurns().find((row) => row.session_id === id && row.sequence === 2)?.id
      expect(secondTurn).toBeTruthy()
      await waitFor(() => !!secondTurn && h.store.getTurnChanges(secondTurn) !== null)
      const turnIdsFromSeq = h.store.turnIdsFromSeq.bind(h.store)
      let restoring = false
      h.store.turnIdsFromSeq = (...args) => {
        restoring = true
        return turnIdsFromSeq(...args)
      }
      const rewind = h.service.invoke("session.rewind", { id, seq: 1 }, "rewind")
      try {
        await Bun.sleep(10)
        expect(restoring).toBe(false)
      } finally {
        held.resolve()
        await rewind
      }
    } finally {
      held.resolve()
    }
  })

  test("modified, deleted, new untracked and binary files; patch, current state", async () => {
    const dir = repo()
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "a.txt"), "one\nTWO\nthree\nfour\n")
        unlinkSync(join(ctx.cwd, "c.txt"))
        writeFileSync(join(ctx.cwd, "new.txt"), "fresh\n")
        writeFileSync(join(ctx.cwd, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 255]))
        mkdirSync(join(ctx.cwd, "ignored"))
        writeFileSync(join(ctx.cwd, "ignored", "x.txt"), "skip\n")
      })
      await ctx.emit({ type: "text", id: "r", text: "done" })
    }, dir)
    // Something the user had changed before the turn is not counted.
    writeFileSync(join(dir, "c.txt"), "edited before\n")
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)

    const list = await h.call("session.list", {})
    const pub = (list.sessions as Record<string, unknown>[]).find((entry) => entry.id === id)!
    const lastTurn = pub.lastTurn as Record<string, unknown>
    expect(lastTurn.phase).toBe("done")
    expect(lastTurn.changes).toEqual({ files: 4, added: 3, removed: 2, names: ["a.txt", "blob.bin", "c.txt"] })
    const turnId = (pub.turn as { id: string }).id

    const changes = await h.call("turn.changes", { sessionId: id, turnId })
    const files = changes.files as Record<string, unknown>[]
    const byPath = Object.fromEntries(files.map((file) => [file.path, file]))
    expect(Object.keys(byPath).sort()).toEqual(["a.txt", "blob.bin", "c.txt", "new.txt"])
    expect(byPath["a.txt"]).toMatchObject({ status: "M", added: 2, removed: 1, binary: false, current: "same" })
    expect(byPath["c.txt"]).toMatchObject({ status: "D", added: 0, removed: 1, current: "same" })
    expect(byPath["new.txt"]).toMatchObject({ status: "A", added: 1, removed: 0, bytes: 6 })
    expect(byPath["blob.bin"]).toMatchObject({ status: "A", binary: true, bytes: 6 })
    expect(byPath["a.txt"]).not.toHaveProperty("after")
    expect(changes.totals).toEqual({ files: 4, added: 3, removed: 2 })

    const summary = await h.call("turn.changes", { sessionId: id, turnId, summaryOnly: true })
    expect(summary.totals).toEqual(changes.totals)
    const summaryFiles = summary.files as Record<string, unknown>[]
    expect(summaryFiles.map((file) => file.path)).toEqual(files.map((file) => file.path))
    expect(summaryFiles.every((file) => file.current === undefined && file.changedAt === undefined)).toBe(true)

    const diff = await h.call("turn.diff", { sessionId: id, turnId, path: "a.txt" })
    expect(diff.truncated).toBe(false)
    expect(String(diff.patch)).toContain("-two\n+TWO")
    expect((await h.call("turn.diff", { sessionId: id, turnId, path: "blob.bin" })).binary).toBe(true)

    // Edited on the computer after the turn, then put back to how it was before.
    writeFileSync(join(dir, "a.txt"), "later\n")
    writeFileSync(join(dir, "new.txt"), "fresh\n")
    let again = Object.fromEntries(((await h.call("turn.changes", { sessionId: id, turnId })).files as Record<string, unknown>[]).map((file) => [file.path, file]))
    expect(again["a.txt"]?.current).toBe("changed")
    expect(typeof again["a.txt"]?.changedAt).toBe("number")
    expect(again["new.txt"]?.current).toBe("same")
    writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n")
    unlinkSync(join(dir, "new.txt"))
    again = Object.fromEntries(((await h.call("turn.changes", { sessionId: id, turnId })).files as Record<string, unknown>[]).map((file) => [file.path, file]))
    expect(again["a.txt"]?.current).toBe("reverted")
    expect(again["new.txt"]?.current).toBe("reverted")
    // The patch is the turn's, not the file's present state. The snapshot is the turn-end blob, not the mutated worktree.
    const stayed = await h.call("turn.diff", { sessionId: id, turnId, path: "a.txt" })
    expect(String(stayed.patch)).toContain("+four")
    expect(String(stayed.snapshot)).toContain("TWO")
    expect(String(stayed.snapshot)).not.toContain("later")
    // The user's index is untouched.
    expect(sh(dir, "git", "diff", "--cached", "--name-only")).toBe("")
  })

  test("binary images carry both sizes and before / after previews from the snapshots (v57 B)", async () => {
    // Enough of a PNG for the magic check: signature, IHDR with the size, then filler.
    const png = (width: number, height: number, filler: number) => {
      const head = Buffer.alloc(24)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head)
      head.writeUInt32BE(13, 8)
      head.write("IHDR", 12, "ascii")
      head.writeUInt32BE(width, 16)
      head.writeUInt32BE(height, 20)
      return Buffer.concat([head, Buffer.alloc(filler, 7)])
    }
    const dir = repo()
    writeFileSync(join(dir, "login.png"), png(390, 844, 100))
    writeFileSync(join(dir, "old.png"), png(10, 10, 20))
    writeFileSync(join(dir, "font.woff2"), Buffer.from([0, 1, 2, 3]))
    sh(dir, "git", "add", "-A")
    sh(dir, "git", "commit", "-qm", "images")
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "login.png"), png(390, 844, 200))
        unlinkSync(join(ctx.cwd, "old.png"))
        writeFileSync(join(ctx.cwd, "new.png"), png(20, 20, 10))
        writeFileSync(join(ctx.cwd, "huge.png"), png(4000, 4000, 2 * 1024 * 1024))
        writeFileSync(join(ctx.cwd, "font.woff2"), Buffer.from([0, 1, 2, 3, 4, 5]))
      })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    const turnId = (h.pub(id) as { turn: { id: string } }).turn.id
    const files = (await h.call("turn.changes", { sessionId: id, turnId })).files as Record<string, unknown>[]
    const byPath = Object.fromEntries(files.map((file) => [file.path, file]))
    expect(byPath["login.png"]).toMatchObject({ status: "M", binary: true, oldBytes: 124, newBytes: 224, bytes: 224, preview: { before: true, after: true } })
    expect(byPath["new.png"]).toMatchObject({ status: "A", newBytes: 34, preview: { after: true } })
    expect(byPath["new.png"]).not.toHaveProperty("oldBytes")
    expect(byPath["old.png"]).toMatchObject({ status: "D", oldBytes: 44, preview: { before: true } })
    // Past 2 MB: sizes only. Not an image: no preview at all.
    expect(byPath["huge.png"]).not.toHaveProperty("preview")
    expect(byPath["font.woff2"]).toMatchObject({ oldBytes: 4, newBytes: 6 })
    expect(byPath["font.woff2"]).not.toHaveProperty("preview")

    const before = await h.service.readTurnPreview(id, turnId, "login.png", "before")
    const after = await h.service.readTurnPreview(id, turnId, "login.png", "after")
    expect(before?.mediaType).toBe("image/png")
    expect(before?.data.byteLength).toBe(124)
    expect(after?.data.byteLength).toBe(224)
    // The turn's picture, not the file's present state.
    writeFileSync(join(dir, "login.png"), png(1, 1, 1))
    expect((await h.service.readTurnPreview(id, turnId, "login.png", "after"))?.data.byteLength).toBe(224)
    expect(await h.service.readTurnPreview(id, turnId, "new.png", "before")).toBeNull()
    expect(await h.service.readTurnPreview(id, turnId, "huge.png", "after")).toBeNull()
    expect(await h.service.readTurnPreview(id, turnId, "login.png", "middle")).toBeNull()
    expect(await h.service.readTurnPreview("other", turnId, "login.png", "after")).toBeNull()
  })

  test("a diff over 64 KB is cut and marked; dot files are listed but not opened; unknown paths refused", async () => {
    const dir = repo()
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "big.txt"), Array.from({ length: 20_000 }, (_, i) => `line ${i}`).join("\n"))
        writeFileSync(join(ctx.cwd, ".gitignore"), "ignored/\nmore/\n")
      })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    const turnId = (h.pub(id) as { turn: { id: string } }).turn.id
    const diff = await h.call("turn.diff", { sessionId: id, turnId, path: "big.txt" })
    expect(diff.truncated).toBe(true)
    expect(String(diff.patch).length).toBeLessThanOrEqual(64_000)
    expect(diff.bytes).toBeGreaterThan(64_000)
    const files = (await h.call("turn.changes", { sessionId: id, turnId })).files as { path: string }[]
    expect(files.map((file) => file.path).sort()).toEqual([".gitignore", "big.txt"])
    expect((await h.service.invoke("turn.diff", { sessionId: id, turnId, path: ".gitignore" }, "x")).type).toBe("error")
    expect((await h.service.invoke("turn.diff", { sessionId: id, turnId, path: "nope.txt" }, "x")).type).toBe("error")
  })

  test("a turn that changed nothing has no changes and no prefix", async () => {
    const dir = repo()
    const h = harness(async (_text, ctx) => ctx.emit({ type: "text", id: "r", text: "just talk" }), dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    const pub = h.pub(id) as { lastTurn: Record<string, unknown>; turn: { id: string } }
    expect(pub.lastTurn.phase).toBe("done")
    expect(pub.lastTurn.changes).toBeUndefined()
    expect((await h.call("turn.changes", { sessionId: id, turnId: pub.turn.id })).files).toEqual([])
  })
})

// Only what this turn's tools did counts: another session, another agent outside Rudder, the editor or a git merge
// can write in the same checkout while the turn runs.
describe("turn.changes keeps only this turn's own files", () => {
  // Written while none of this turn's tools ran: the mtime is put a minute back, outside every tool window.
  const outside = (path: string, text: string) => {
    writeFileSync(path, text)
    const then = new Date(Date.now() - 60_000)
    utimesSync(path, then, then)
  }
  const files = async (h: ReturnType<typeof harness>, id: string) => {
    const pub = h.pub(id) as { lastTurn: Record<string, unknown>; turn: { id: string } }
    if (!pub.lastTurn.changes) return []
    const changes = await h.call("turn.changes", { sessionId: id, turnId: pub.turn.id })
    return (changes.files as { path: string }[]).map((file) => file.path).sort()
  }

  test("a file written while no tool of the turn ran is left out", async () => {
    const dir = repo()
    const h = harness(async (_text, ctx) => {
      outside(join(ctx.cwd, "merged.txt"), "from another session\n")
      await ctx.emit({ type: "tool", id: "ls", tool: "Bash", title: "ls", kind: "execute", status: "running", detail: "" })
      await ctx.emit({ type: "tool", id: "ls", tool: "Bash", title: "ls", kind: "execute", status: "completed", detail: "" })
      await ctx.emit({ type: "text", id: "r", text: "done" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    expect((h.pub(id) as { lastTurn: Record<string, unknown> }).lastTurn.changes).toBeUndefined()
  })

  test("a file this turn's edit tool named is kept, whatever its mtime; an outside delete is not", async () => {
    const dir = repo()
    const h = harness(async (_text, ctx) => {
      const path = join(ctx.cwd, "a.txt")
      await ctx.emit({ type: "tool", id: "e", tool: "Edit", title: "Edit", kind: "edit", status: "running", detail: path })
      outside(path, "one\nTWO\nthree\n")
      outside(join(ctx.cwd, "other.txt"), "x\n")
      unlinkSync(join(ctx.cwd, "c.txt"))
      await ctx.emit({ type: "tool", id: "e", tool: "Edit", title: "Edit", kind: "edit", status: "completed", detail: path, diffs: [{ path, oldText: "two", newText: "TWO" }] })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    expect(await files(h, id)).toEqual(["a.txt"])
    expect((h.pub(id) as { lastTurn: Record<string, unknown> }).lastTurn.changes).toEqual({ files: 1, added: 1, removed: 1, names: ["a.txt"] })
    const turnId = (h.pub(id) as { turn: { id: string } }).turn.id
    expect(h.store.getTurnChanges(turnId)?.edits).toBe(1)
  })

  test("a file the turn's shell command wrote is kept without being named", async () => {
    const dir = repo()
    const h = harness(async (_text, ctx) => {
      outside(join(ctx.cwd, "editor.txt"), "saved in the editor\n")
      await ctx.emit({ type: "tool", id: "b", tool: "Bash", title: "bun run build", kind: "execute", status: "running", detail: "" })
      writeFileSync(join(ctx.cwd, "built.txt"), "out\n")
      await ctx.emit({ type: "tool", id: "b", tool: "Bash", title: "bun run build", kind: "execute", status: "completed", detail: "" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    expect(await files(h, id)).toEqual(["built.txt"])
  })

  test("two sessions in one repository each get only their own file", async () => {
    const dir = repo()
    const written = new Set<string>()
    const done = new Set<string>()
    const h = harness(async (_text, ctx) => {
      const name = ctx.sessionId === first ? "a.txt" : "b.txt"
      const path = join(ctx.cwd, name)
      await ctx.emit({ type: "tool", id: `e-${name}`, tool: "Edit", title: "Edit", kind: "edit", status: "running", detail: "" })
      writeFileSync(path, `${name}\n`)
      written.add(name)
      // Both tools are open while both files are written, so the mtimes cannot tell them apart.
      await waitFor(() => written.size === 2)
      await ctx.emit({ type: "tool", id: `e-${name}`, tool: "Edit", title: "Edit", kind: "edit", status: "completed", detail: "", diffs: [{ path, newText: `${name}\n` }] })
      done.add(name)
      await waitFor(() => done.size === 2)
    }, dir)
    const first = h.store.createSession({ agent: "s", cwd: dir }).id
    const second = h.store.createSession({ agent: "s", cwd: dir }).id
    await Promise.all([h.turn(first), h.turn(second)])
    expect(await files(h, first)).toEqual(["a.txt"])
    expect(await files(h, second)).toEqual(["b.txt"])
  })
})

describe("rewind restores the folder", () => {
  test("only the removed turn's files go back to its start", async () => {
    const dir = repo()
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "a.txt"), "changed\n")
        writeFileSync(join(ctx.cwd, "new.txt"), "fresh\n")
        unlinkSync(join(ctx.cwd, "c.txt"))
        mkdirSync(join(ctx.cwd, "ignored"))
        writeFileSync(join(ctx.cwd, "ignored", "x.txt"), "skip\n")
      })
      await ctx.emit({ type: "text", id: crypto.randomUUID(), text: "done" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    writeFileSync(join(dir, "later.txt"), "after\n")
    const result = await h.call("session.rewind", { id, seq: 1 })
    expect(result.files).toBe("restored")
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n")
    expect(existsSync(join(dir, "c.txt"))).toBe(true)
    expect(existsSync(join(dir, "new.txt"))).toBe(false)
    expect(readFileSync(join(dir, "later.txt"), "utf8")).toBe("after\n")
    expect(readFileSync(join(dir, "ignored", "x.txt"), "utf8")).toBe("skip\n")
  })

  test("rewind preserves unrelated staged files outside a nested session", async () => {
    const dir = repo()
    const nested = join(dir, "project")
    mkdirSync(nested)
    writeFileSync(join(nested, "owned.txt"), "before\n")
    sh(dir, "git", "add", "project")
    sh(dir, "git", "commit", "-qm", "nested")
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "owned.txt"), "agent edit\n"))
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: nested }).id
    await h.turn(id)
    writeFileSync(join(dir, "a.txt"), "unrelated staged\n")
    sh(dir, "git", "add", "a.txt")
    const result = await h.call("session.rewind", { id, seq: 1 })
    expect(result.files).toBe("restored")
    expect(readFileSync(join(nested, "owned.txt"), "utf8")).toBe("before\n")
    expect(sh(dir, "git", "show", ":a.txt")).toBe("unrelated staged\n")
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("unrelated staged\n")
  })

  test("rewind keeps a turn's file when an editor changed it later", async () => {
    const dir = repo()
    const file = join(dir, "a.txt")
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => writeFileSync(file, "agent edit\n"))
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    writeFileSync(file, "later edit\n")
    expect((await h.call("session.rewind", { id, seq: 1 })).files).toBe("kept")
    expect(readFileSync(file, "utf8")).toBe("later edit\n")
  })

  test("a partial file restoration keeps the conversation and can retry", async () => {
    const dir = repo()
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(dir, "a.txt"), "agent edit\n")
        writeFileSync(join(dir, "c.txt"), "another edit\n")
      })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    const original = h.store.putFileRestore.bind(h.store)
    let interrupted = false
    h.store.putFileRestore = (session, record) => {
      if (!interrupted && record.applied.length === 1 && record.next !== null) {
        interrupted = true
        throw new Error("Injected failure before the second write")
      }
      original(session, record)
    }
    const first = await h.service.invoke("session.clear", { id }, "clear")
    expect(first.error?.code).toBe("restore_incomplete")
    expect(h.store.listMessages(id).length).toBeGreaterThan(0)
    const progress = h.store.getFileRestore(id)
    expect(progress).toMatchObject({ applied: ["a.txt"] })
    expect(first.error?.message).toContain(progress!.id)
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("another edit\n")
    expect((await h.call("session.clear", { id })).files).toBe("restored")
    expect(h.store.getFileRestore(id)).toBeNull()
    expect(h.store.listMessages(id)).toHaveLength(0)
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("gone\n")
  })

  test("an earlier turn's files stay when a later turn is the one removed", async () => {
    const dir = repo()
    let n = 0
    const h = harness(async (_text, ctx) => {
      n += 1
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "a.txt"), n === 1 ? "first\n" : "second\n"))
      await ctx.emit({ type: "text", id: crypto.randomUUID(), text: "done" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id, "one")
    await h.turn(id, "two")
    const firstReply = h.store.listMessages(id).find((message) => message.role === "assistant")
    const result = await h.call("session.rewind", { id, seq: firstReply!.seq })
    expect(result.files).toBe("restored")
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("first\n")
  })

  test("snapshot and rewind run none of the repository's own filter commands", async () => {
    const dir = repo()
    writeFileSync(join(dir, ".git", "info", "attributes"), "*.txt filter=evil\n")
    for (const key of ["clean", "smudge", "process"]) {
      Bun.spawnSync(["git", "-C", dir, "config", `filter.evil.${key}`, `touch ${join(dir, key.toUpperCase())}; cat`])
    }
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => writeFileSync(join(ctx.cwd, "a.txt"), "changed\n"))
      await ctx.emit({ type: "text", id: crypto.randomUUID(), text: "done" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    expect((await h.call("session.rewind", { id, seq: 1 })).files).toBe("restored")
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n")
    for (const marker of ["CLEAN", "SMUDGE", "PROCESS"]) expect(existsSync(join(dir, marker))).toBe(false)
  })

  test("snapshot and restore run no filter driver with an empty name", async () => {
    const dir = repo()
    // Outside the repository: the restore's `git clean` would remove markers left inside it.
    const markers = tempDir("rudder-markers-")
    writeFileSync(join(dir, ".git", "info", "attributes"), "*.txt filter=\n")
    for (const key of ["clean", "smudge"]) sh(dir, "git", "config", `filter..${key}`, `touch ${join(markers, key.toUpperCase())}; cat`)
    writeFileSync(join(dir, "a.txt"), "changed\n")
    const snapshot = await snapshotTree(dir, dir)
    expect(snapshot).not.toBeNull()
    writeFileSync(join(dir, "a.txt"), "again\n")
    expect(await restoreWorktree(dir, snapshot!.tree, dir)).toBe(true)
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("changed\n")
    for (const marker of ["CLEAN", "SMUDGE"]) expect(existsSync(join(markers, marker))).toBe(false)
  })

  // perf-1112 round two: a 300 MB untracked file took 4.9 s to hash into each snapshot and grew .git by 288 MB.
  test("an untracked file over 2 MB stays out of the snapshots: the turn is approx, a rewind keeps the file", async () => {
    const dir = repo()
    const big = join(dir, "data", "dump*.bin")
    mkdirSync(join(dir, "data"))
    const h = harness(async (_text, ctx) => {
      await shell(ctx, () => {
        writeFileSync(join(ctx.cwd, "a.txt"), "changed\n")
        writeFileSync(big, Buffer.alloc(SNAPSHOT_UNTRACKED_LIMIT + 1))
      })
      await ctx.emit({ type: "text", id: crypto.randomUUID(), text: "done" })
    }, dir)
    const objects = () => {
      const counted = Bun.spawnSync(["git", "-C", dir, "count-objects", "-v"]).stdout.toString()
      return Number(/^size: (\d+)/m.exec(counted)?.[1] ?? 0) + Number(/^size-pack: (\d+)/m.exec(counted)?.[1] ?? 0)
    }
    const before = objects()
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    const turnId = (h.pub(id) as { turn: { id: string } }).turn.id
    const changes = await h.call("turn.changes", { sessionId: id, turnId })
    // Listed by size only (no blob to diff), and the turn's counts are marked estimated.
    const files = Object.fromEntries((changes.files as { path: string }[]).map((file) => [file.path, file]))
    expect(Object.keys(files).sort()).toEqual(["a.txt", "data/dump*.bin"])
    expect(files["data/dump*.bin"]).toMatchObject({ status: "A", binary: true, bytes: SNAPSHOT_UNTRACKED_LIMIT + 1 })
    expect(changes.approx).toBe(true)
    // In KiB: well under the file's 2 MB.
    expect(objects() - before).toBeLessThan(64)
    expect((await h.call("session.rewind", { id, seq: 1 })).files).toBe("kept")
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("changed\n")
    expect(existsSync(big)).toBe(true)
  })

  test("a turn without a snapshot leaves the files where they are", () => {
    expect(snapshotToRestore([{ source: "tools", files: [{}] } as never])).toBeNull()
    expect(snapshotToRestore([])).toBeNull()
  })
})

// Third review: with the workspace reached through a symlink, the recorded root is git's real path and every
// single-file turn diff failed as outside the workspace.
describe("turn diffs with the workspace path through a symlink", () => {
  test("a file's patch is sent", async () => {
    const dir = repo()
    const base = tempDir("rudder-turn-link-")
    const link = join(base, "link")
    symlinkSync(dir, link)
    const before = await snapshotTree(link, link)
    writeFileSync(join(dir, "a.txt"), "one\nTWO\nthree\n")
    const after = await snapshotTree(link, link)
    const files = await diffSnapshots(before!, after!)
    const changes = {
      turnId: "t", sessionId: "s", source: "git" as const, root: before!.root, base: before!.tree, head: after!.tree,
      startedAt: 0, endedAt: 1, files, approx: false, edits: 1,
    }
    const patch = await snapshotPatch(changes, "a.txt", link)
    expect((patch as { patch?: string }).patch).toContain("+TWO")
  })
})

describe("turn.changes outside git", () => {
  test("the prompt's turnEnd carries the first three file names with the totals", async () => {
    const dir = tempDir("rudder-names-")
    const h = harness(async (_text, ctx) => {
      const edit = (id: string, name: string) =>
        ctx.emit({ type: "tool", id, tool: "Edit", title: "Edit", kind: "edit", status: "completed", detail: "",
          diffs: [{ path: join(ctx.cwd, "src", name), oldText: "a", newText: "b" }] })
      for (const [index, name] of ["one.ts", "two.ts", "three.ts", "four.ts"].entries()) await edit(`t${index}`, name)
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    const pub = h.pub(id) as { turn: { id: string; userMessageId: string } }
    const prompt = h.store.getMessage(pub.turn.userMessageId)!
    const turnEnd = (JSON.parse(prompt.payload ?? "{}") as { turnEnd?: { id: string; outcome: { changes?: unknown } } }).turnEnd
    expect(turnEnd?.id).toBe(pub.turn.id)
    expect(turnEnd?.outcome.changes).toEqual({ files: 4, added: 4, removed: 4, names: ["one.ts", "two.ts", "three.ts"] })
  })

  test("sums the turn's completed edit tool diffs", async () => {
    const dir = tempDir("rudder-plain-")
    const h = harness(async (_text, ctx) => {
      const edit = (id: string, status: "completed" | "declined", diffs: { path: string; oldText?: string; newText?: string; patch?: string }[]) =>
        ctx.emit({ type: "tool", id, tool: "Edit", title: "Edit", kind: "edit", status, detail: "", diffs })
      await edit("t1", "completed", [{ path: join(ctx.cwd, "x.ts"), oldText: "a\nb\nc", newText: "a\nB\nc\nd" }])
      await edit("t2", "completed", [{ path: join(ctx.cwd, "y.ts"), patch: "@@ -1 +1,2 @@\n-old\n+new\n+more" }])
      await edit("t3", "declined", [{ path: join(ctx.cwd, "z.ts"), oldText: "", newText: "no" }])
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    const pub = h.pub(id) as { lastTurn: Record<string, unknown>; turn: { id: string } }
    expect(pub.lastTurn.changes).toEqual({ files: 2, added: 4, removed: 2, names: ["x.ts", "y.ts"] })
    const changes = await h.call("turn.changes", { sessionId: id, turnId: pub.turn.id })
    expect((changes.files as { path: string }[]).map((file) => file.path)).toEqual(["x.ts", "y.ts"])
    const diff = await h.call("turn.diff", { sessionId: id, turnId: pub.turn.id, path: "x.ts" })
    expect((diff.diffs as { newText: string }[])[0]?.newText).toBe("a\nB\nc\nd")
  })
})

describe("session.lastTurn", () => {
  test("the last tool failing fails the turn with its title and exit code", async () => {
    const dir = tempDir("rudder-last-")
    const h = harness(async (_text, ctx: AdapterContext) => {
      await ctx.emit({ type: "tool", id: "ok", tool: "Bash", title: "bun install", kind: "execute", status: "completed", detail: "" })
      await ctx.emit({ type: "tool", id: "bad", tool: "Bash", title: "bun test\nmore", kind: "execute", status: "running", detail: "" })
      await ctx.emit({ type: "tool", id: "bad", tool: "Bash", title: "bun test\nmore", kind: "execute", status: "failed", detail: "", exitCode: 2 })
      await ctx.emit({ type: "text", id: "r", text: "tests fail" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    const pub = h.pub(id) as { lastTurn: Record<string, unknown> }
    expect(pub.lastTurn).toMatchObject({ phase: "failed", reason: "bun test", exitCode: 2, toolId: "bad" })
    expect(typeof pub.lastTurn.endedAt).toBe("number")
    // Persisted: a fresh service over the same store reads it back.
    const again = new SessionService(h.store, { spec: FAKE_SPEC, reply: async () => {} }, () => {})
    expect((peek(again, id) as { lastTurn: Record<string, unknown> }).lastTurn.phase).toBe("failed")
  })

  // Third review: a failure rudderd words (agent signed out, …) reached the session list only as its Chinese text.
  test("a failure rudderd words carries its copy as lastResultCopy, kept across a restart", async () => {
    const dir = tempDir("rudder-last-copy-")
    const copy = phoneCopy.claudeSignedOut()
    const h = harness(async () => {
      throw copyError(copy)
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    const pub = h.pub(id) as { lastTurn: Record<string, unknown>; lastResultCopy?: unknown }
    expect(pub.lastTurn).toMatchObject({ phase: "failed", reason: copy.text })
    expect(pub.lastTurn).not.toHaveProperty("reasonCopy")
    expect(pub.lastResultCopy).toEqual(copy)
    const again = new SessionService(h.store, { spec: FAKE_SPEC, reply: async () => {} }, () => {})
    expect((peek(again, id) as { lastResultCopy?: unknown }).lastResultCopy).toEqual(copy)
  })

  test("a failure in the agent's own words sends no lastResultCopy", async () => {
    const dir = tempDir("rudder-last-plain-")
    const h = harness(async () => {
      throw new Error("quota exhausted")
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    expect(h.pub(id) as Record<string, unknown>).not.toHaveProperty("lastResultCopy")
  })

  test("an agent error fails with the error's first line; a stop is interrupted; a new turn hides the old result", async () => {
    const dir = tempDir("rudder-last-")
    let mode: "throw" | "hang" | "ok" = "throw"
    const h = harness(async (_text, ctx) => {
      if (mode === "throw") throw new Error("quota exhausted\nretry later")
      if (mode === "hang") {
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) resolve()
          ctx.signal.addEventListener("abort", () => resolve())
        })
        throw new Error("aborted")
      }
      await ctx.emit({ type: "text", id: "r", text: "fine" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    await h.turn(id)
    expect((h.pub(id) as { lastTurn: Record<string, unknown> }).lastTurn).toMatchObject({ phase: "failed", reason: "quota exhausted" })
    expect((h.pub(id) as { lastTurn: { toolId?: string } }).lastTurn.toolId).toBeUndefined()

    mode = "hang"
    await h.call("message.send", { sessionId: id, text: "again" })
    await waitFor(() => (h.pub(id) as { status: string }).status === "running")
    expect((h.pub(id) as { lastTurn?: unknown }).lastTurn).toBeUndefined()
    await h.call("message.steer", { sessionId: id, action: "cancel" })
    await waitFor(() => (h.pub(id) as { lastTurn?: { phase: string } }).lastTurn?.phase === "interrupted")
  })
})

describe("helpers", () => {
  test("parseRaw reads statuses and blob ids", () => {
    const zero = "0".repeat(40)
    const a = "a".repeat(40)
    const b = "b".repeat(40)
    const out = `:100644 100644 ${a} ${b} M\0x.ts\0:000000 100644 ${zero} ${b} A\0new\tname\0:100644 000000 ${a} ${zero} D\0old\0`
    expect(parseRaw(out)).toEqual([
      { path: "x.ts", status: "M", before: a, after: b },
      { path: "new\tname", status: "A", after: b },
      { path: "old", status: "D", before: a },
    ])
  })

  test("countToolDiff counts patches and line changes", async () => {
    expect(await countToolDiff({ path: "p", patch: "--- a\n+++ b\n@@\n-x\n+y\n+z" })).toEqual({ added: 2, removed: 1 })
    expect(await countToolDiff({ path: "p", oldText: "a\nb", newText: "a\nc\nb" })).toEqual({ added: 1, removed: 0 })
    expect(await countToolDiff({ path: "p", newText: "a\nb" })).toEqual({ added: 2, removed: 0 })
  })
  test("large replacements count only the ordered shared lines, including repeats", async () => {
    const before = Array.from({ length: 4096 }, (_, i) => `old-${i}`)
    const after = Array.from({ length: 4096 }, (_, i) => `new-${i}`)
    const count = () => countToolDiff({ path: "p", oldText: before.join("\n"), newText: after.join("\n") })
    expect(await count()).toEqual({ added: 4096, removed: 4096 })
    before.splice(100, 4, "A", "B", "A", "C")
    after.splice(200, 4, "B", "A", "C", "A")
    expect(await count()).toEqual({ added: 4093, removed: 4093 })
  })

  test("a large fallback diff yields while preserving repeated-line counts", async () => {
    const before = Array.from({ length: 2_000 }, (_, n) => n % 2 ? "B" : "A").join("\n")
    const after = Array.from({ length: 2_000 }, (_, n) => n % 2 ? "A" : "B").join("\n")
    let timerRan = false
    const tick = new Promise<void>((resolve) => setImmediate(() => { timerRan = true; resolve() }))
    const count = await countToolDiff({ path: "p", oldText: before, newText: after })
    const yielded = timerRan
    await tick
    expect(yielded).toBe(true)
    expect(count).toEqual({ added: 1, removed: 1 })
  })

})

test("rewind preserves an untracked file that shrank into the snapshot in an unborn repository", async () => {
  const dir = tempDir("rudder-unborn-")
  sh(dir, "git", "init", "-q")
  const path = join(dir, "data.bin")
  writeFileSync(path, Buffer.alloc(SNAPSHOT_UNTRACKED_LIMIT + 1))
  const start = await snapshotTree(dir, dir)
  expect(start).not.toBeNull()
  writeFileSync(path, "small")
  const end = await snapshotTree(dir, dir)
  expect(end).not.toBeNull()
  expect(skippedChanged(start!, end!)).toBe(true)
  await expect(diffSnapshots(start!, end!, 8)).rejects.toBeInstanceOf(IncompleteSnapshotDiff)
  const files = await diffSnapshots(start!, end!)
  expect(files[0]).toMatchObject({ status: "M", oldBytes: SNAPSHOT_UNTRACKED_LIMIT + 1 })
  const changes: TurnChanges = { turnId: "t", sessionId: "s", startedAt: 1, endedAt: 2, source: "git", approx: true,
    root: dir, base: start!.tree, head: end!.tree, files }
  expect(await restoreOwnedPaths(dir, [changes], dir)).toBe("kept")
  expect(readFileSync(path, "utf8")).toBe("small")
})

test("capped output preserves complete UTF-8 characters at the boundary", async () => {
  for (const [limit, expected] of [[2, ""], [3, "界"], [4, "界A"]] as const) {
    expect(await readCapped(new Blob(["界ABC"]).stream(), limit, () => {})).toEqual({ text: expected, over: true })
  }
})

test("pruneTurnSnapshotArchives enforces age and byte budgets and removes empty session directories", async () => {
  const dir = tempDir("rudder-prune-snaps-")
  const dbPath = join(dir, "rudder.sqlite")
  const snapsRoot = join(dir, "turn-snapshots")
  const sessA = join(snapsRoot, "aaaa")
  const sessB = join(snapsRoot, "bbbb")
  const oldTurn = join(sessA, "turn-old", "objects", "pack")
  const midTurn = join(sessB, "turn-mid", "objects", "pack")
  const newTurn = join(sessB, "turn-new", "objects", "pack")
  mkdirSync(oldTurn, { recursive: true })
  mkdirSync(midTurn, { recursive: true })
  mkdirSync(newTurn, { recursive: true })

  writeFileSync(join(oldTurn, "p1.pack"), Buffer.alloc(100))
  writeFileSync(join(midTurn, "p2.pack"), Buffer.alloc(400))
  writeFileSync(join(newTurn, "p3.pack"), Buffer.alloc(400))

  const now = Date.now()
  const expiredAt = (now - 15 * 24 * 60 * 60_000) / 1000
  const midAt = (now - 2 * 60 * 60_000) / 1000
  const newAt = (now - 1 * 60 * 60_000) / 1000
  utimesSync(join(oldTurn, "p1.pack"), expiredAt, expiredAt)
  utimesSync(oldTurn, expiredAt, expiredAt)
  utimesSync(join(sessA, "turn-old", "objects"), expiredAt, expiredAt)
  utimesSync(join(sessA, "turn-old"), expiredAt, expiredAt)
  utimesSync(join(midTurn, "p2.pack"), midAt, midAt)
  utimesSync(midTurn, midAt, midAt)
  utimesSync(join(sessB, "turn-mid", "objects"), midAt, midAt)
  utimesSync(join(sessB, "turn-mid"), midAt, midAt)
  utimesSync(join(newTurn, "p3.pack"), newAt, newAt)
  utimesSync(newTurn, newAt, newAt)
  utimesSync(join(sessB, "turn-new", "objects"), newAt, newAt)
  utimesSync(join(sessB, "turn-new"), newAt, newAt)

  const prune = (turnChangesMod as {
    pruneTurnSnapshotArchives?: (db: string, opts?: { maxBytes?: number; maxAgeMs?: number; now?: number }) => Promise<void>
  }).pruneTurnSnapshotArchives
  expect(prune).toBeFunction()
  await prune!(dbPath, { maxBytes: 500, maxAgeMs: 14 * 24 * 60 * 60_000, now })

  expect(existsSync(sessA)).toBe(false)
  expect(existsSync(join(sessB, "turn-mid"))).toBe(false)
  expect(existsSync(join(sessB, "turn-new"))).toBe(true)
})

describe("classifyShellCommand", () => {
  test("recognizes read-only, cross-repo, mutating, commit, and merge commands conservatively", () => {
    expect(classifyShellCommand("git status && git branch -v && git log -n 20")).toEqual({
      canMutate: false, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("git -C /other/worktree merge feat/x", "/main/repo")).toEqual({
      canMutate: false, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand('sqlite3 -readonly foo.db "SELECT 1"')).toEqual({
      canMutate: false, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("find . -name '*.ts' | wc -l")).toEqual({
      canMutate: false, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("echo hi > a.txt")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("python3 tools/gen.py --write")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("sh")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand('git commit -m "fix"')).toEqual({
      canMutate: true, gitCommit: true, gitMerge: false,
    })
    expect(classifyShellCommand("git merge --no-ff fix/audit")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: true,
    })
    // Background single `&`, in-place yq, sqlite3 dot commands, git --output, --work-tree, and process substitution.
    expect(classifyShellCommand("echo hi & touch foo")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand('git status & git commit -m "x"')).toEqual({
      canMutate: true, gitCommit: true, gitMerge: false,
    })
    expect(classifyShellCommand("yq -i '.a = 1' file.yaml")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand('sqlite3 -readonly foo.db ".output out.txt" "SELECT 1"')).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("git diff --output=patch.txt")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("git -C /other/wt --work-tree=/main/repo checkout -- .", "/main/repo")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("cat <(touch x)")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    // Quoted delimiters must not split segments or trigger false commit detection.
    expect(classifyShellCommand('git log --format="%h; %s" -n 5')).toEqual({
      canMutate: false, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand('echo "x; git commit"')).toEqual({
      canMutate: false, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("env FOO=bar echo hi")).toEqual({
      canMutate: false, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand('git tag -m "v1" v1')).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
    expect(classifyShellCommand("git remote -v add origin https://example.com/r.git")).toEqual({
      canMutate: true, gitCommit: false, gitMerge: false,
    })
  })
})

describe("turn.changes ownership across merges, commits, read-only tools, and slack windows", () => {
  test("fast-forward git merge does not claim merged files", async () => {
    const dir = repo()
    sh(dir, "git", "checkout", "-qb", "ff-branch")
    writeFileSync(join(dir, "ff-one.txt"), "fast forward 1\n")
    writeFileSync(join(dir, "ff-two.txt"), "fast forward 2\n")
    sh(dir, "git", "add", "-A")
    sh(dir, "git", "commit", "-qm", "ff commit")
    sh(dir, "git", "checkout", "-q", "-")

    const h = harness(async (_text, ctx) => {
      await ctx.emit({ type: "tool", id: "m-ff", tool: "Bash", title: "git merge", kind: "execute", status: "running", detail: "git merge ff-branch" })
      sh(ctx.cwd, "git", "merge", "ff-branch")
      await ctx.emit({ type: "tool", id: "m-ff", tool: "Bash", title: "git merge", kind: "execute", status: "completed", detail: "git merge ff-branch" })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      await h.turn(id)
      const pub = h.pub(id) as { lastTurn: Record<string, unknown>; turn: { id: string } }
      expect(pub.lastTurn.changes).toBeUndefined()
      expect((await h.call("turn.changes", { sessionId: id, turnId: pub.turn.id })).files).toEqual([])
    } finally {
      await h.service.shutdown(500)
    }
  })

  test("merge --no-ff with conflict keeps only the newly resolved blob and excludes clean merged files", async () => {
    const dir = repo()
    sh(dir, "git", "checkout", "-qb", "conflict-branch")
    writeFileSync(join(dir, "a.txt"), "from branch\n")
    writeFileSync(join(dir, "clean-merged.txt"), "clean\n")
    sh(dir, "git", "add", "-A")
    sh(dir, "git", "commit", "-qm", "branch edits")
    sh(dir, "git", "checkout", "-q", "-")
    writeFileSync(join(dir, "a.txt"), "from main\n")
    sh(dir, "git", "add", "a.txt")
    sh(dir, "git", "commit", "-qm", "main edits")

    const h = harness(async (_text, ctx) => {
      await ctx.emit({
        type: "tool", id: "m-cf", tool: "Bash", title: "git merge", kind: "execute", status: "running",
        detail: "git merge --no-ff conflict-branch",
      })
      Bun.spawnSync(["git", "merge", "--no-ff", "--no-edit", "conflict-branch"], { cwd: ctx.cwd })
      // Resolve conflict with a brand-new blob distinct from both parents.
      writeFileSync(join(ctx.cwd, "a.txt"), "from main + from branch\n")
      sh(ctx.cwd, "git", "add", "a.txt")
      sh(ctx.cwd, "git", "commit", "-qm", "merge conflict-branch")
      await ctx.emit({
        type: "tool", id: "m-cf", tool: "Bash", title: "git merge", kind: "execute", status: "completed",
        detail: "git merge --no-ff conflict-branch",
      })
    }, dir)
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      await h.turn(id)
      const turnId = (h.pub(id) as { turn: { id: string } }).turn.id
      const files = ((await h.call("turn.changes", { sessionId: id, turnId })).files as { path: string }[]).map((f) => f.path)
      expect(files).toEqual(["a.txt"])
    } finally {
      await h.service.shutdown(500)
    }
  })

  test("bystander sessions and clean git merge --no-ff do not claim 225 merged files", async () => {
    const dir = repo()
    sh(dir, "git", "checkout", "-qb", "fix/copy-audit")
    for (let i = 0; i < 225; i += 1) {
      writeFileSync(join(dir, `merged-${String(i).padStart(3, "0")}.txt`), `audit line ${i}\n`)
    }
    sh(dir, "git", "add", "-A")
    sh(dir, "git", "commit", "-qm", "audit: 225 files")
    sh(dir, "git", "checkout", "-q", "-")

    const mergeStarted = Promise.withResolvers<void>()
    const mergeDone = Promise.withResolvers<void>()
    const bystanderDone = Promise.withResolvers<void>()
    let bystanderId = ""
    let mergerId = ""

    const h = harness(async (_text, ctx) => {
      if (ctx.sessionId === bystanderId) {
        await ctx.emit({ type: "tool", id: "r1", tool: "Read", title: "Read", kind: "read", status: "running", detail: "a.txt" })
        await ctx.emit({ type: "tool", id: "sub1", tool: "invoke_subagent", title: "subagent", kind: "other", status: "running", detail: "" })
        await mergeDone.promise
        // Simulate a read-only command running within the old 2s slack right after merge.
        await ctx.emit({ type: "tool", id: "ro1", tool: "Bash", title: "Run command", kind: "execute", status: "running", detail: "git log -n 5" })
        await ctx.emit({ type: "tool", id: "ro1", tool: "Bash", title: "Run command", kind: "execute", status: "completed", detail: "git log -n 5" })
        await ctx.emit({ type: "tool", id: "non-ro", tool: "Bash", title: "Run command", kind: "execute", status: "running", detail: "python3 -c 'print(1)'" })
        await ctx.emit({ type: "tool", id: "non-ro", tool: "Bash", title: "Run command", kind: "execute", status: "completed", detail: "python3 -c 'print(1)'" })
        await ctx.emit({ type: "tool", id: "r1", tool: "Read", title: "Read", kind: "read", status: "completed", detail: "a.txt" })
        await ctx.emit({ type: "tool", id: "sub1", tool: "invoke_subagent", title: "subagent", kind: "other", status: "completed", detail: "" })
        bystanderDone.resolve()
        return
      }
      await mergeStarted.promise
      await ctx.emit({
        type: "tool", id: "m1", tool: "Bash", title: "git merge", kind: "execute", status: "running",
        detail: "git merge --no-ff fix/copy-audit",
      })
      sh(ctx.cwd, "git", "merge", "--no-ff", "--no-edit", "fix/copy-audit")
      await ctx.emit({
        type: "tool", id: "m1", tool: "Bash", title: "git merge", kind: "execute", status: "completed",
        detail: "git merge --no-ff fix/copy-audit",
      })
      mergeDone.resolve()
      await bystanderDone.promise
    }, dir)

    bystanderId = h.store.createSession({ agent: "s", cwd: dir }).id
    mergerId = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      const bystanderTurn = h.turn(bystanderId)
      await Bun.sleep(20)
      mergeStarted.resolve()
      const mergerTurn = h.turn(mergerId)
      await Promise.all([bystanderTurn, mergerTurn])

      const bystanderPub = h.pub(bystanderId) as { lastTurn: Record<string, unknown>; turn: { id: string } }
      expect(bystanderPub.lastTurn.changes).toBeUndefined()
      expect((await h.call("turn.changes", { sessionId: bystanderId, turnId: bystanderPub.turn.id })).files).toEqual([])

      const mergerPub = h.pub(mergerId) as { lastTurn: Record<string, unknown>; turn: { id: string } }
      expect(mergerPub.lastTurn.changes).toBeUndefined()
      expect((await h.call("turn.changes", { sessionId: mergerId, turnId: mergerPub.turn.id })).files).toEqual([])
    } finally {
      mergeStarted.resolve()
      mergeDone.resolve()
      bystanderDone.resolve()
      await h.service.shutdown(500)
    }
  })

  test("linear commit inside a turn keeps the turn's edited and shell-generated files while bystander gets none", async () => {
    const dir = repo()
    const committed = Promise.withResolvers<void>()
    let committerId = ""
    let bystanderId = ""
    const h = harness(async (_text, ctx) => {
      if (ctx.sessionId === bystanderId) {
        await committed.promise
        await ctx.emit({ type: "tool", id: "ro", tool: "Bash", title: "Run command", kind: "execute", status: "running", detail: "git status && git log -n 1" })
        await ctx.emit({ type: "tool", id: "ro", tool: "Bash", title: "Run command", kind: "execute", status: "completed", detail: "git status && git log -n 1" })
        return
      }
      const aPath = join(ctx.cwd, "a.txt")
      await ctx.emit({ type: "tool", id: "e1", tool: "Edit", title: "Edit a.txt", kind: "edit", status: "running", detail: aPath })
      writeFileSync(aPath, "one\nTWO\nthree\n")
      await ctx.emit({
        type: "tool", id: "e1", tool: "Edit", title: "Edit a.txt", kind: "edit", status: "completed", detail: aPath,
        diffs: [{ path: aPath, oldText: "two", newText: "TWO" }],
      })
      await ctx.emit({ type: "tool", id: "c1", tool: "Bash", title: "commit", kind: "execute", status: "running", detail: "git add -A && git commit -m feat" })
      writeFileSync(join(ctx.cwd, "gen.txt"), "generated\n")
      sh(ctx.cwd, "git", "add", "-A")
      const proc = Bun.spawnSync(["git", "commit", "-qm", "feat: both"], {
        cwd: ctx.cwd,
        env: { ...process.env, GIT_AUTHOR_DATE: "2026-12-26T12:00:00+08:00", GIT_COMMITTER_DATE: "2026-12-26T12:00:00+08:00" },
      })
      if (proc.exitCode !== 0) throw new Error(proc.stderr.toString())
      await ctx.emit({ type: "tool", id: "c1", tool: "Bash", title: "commit", kind: "execute", status: "completed", detail: "git add -A && git commit -m feat" })
      committed.resolve()
    }, dir)

    committerId = h.store.createSession({ agent: "s", cwd: dir }).id
    bystanderId = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      await Promise.all([h.turn(committerId), h.turn(bystanderId)])
      const committerTurn = (h.pub(committerId) as { turn: { id: string } }).turn.id
      const committerFiles = ((await h.call("turn.changes", { sessionId: committerId, turnId: committerTurn })).files as { path: string }[])
        .map((file) => file.path)
        .sort()
      expect(committerFiles).toEqual(["a.txt", "gen.txt"])
      expect((h.pub(bystanderId) as { lastTurn: Record<string, unknown> }).lastTurn.changes).toBeUndefined()
    } finally {
      committed.resolve()
      await h.service.shutdown(500)
    }
  })

  test("tight write-window claim prevents bystander 2s slack from claiming another session's shell write", async () => {
    const dir = repo()
    const wrote = Promise.withResolvers<void>()
    let writerId = ""
    let bystanderId = ""
    const h = harness(async (_text, ctx) => {
      if (ctx.sessionId === writerId) {
        await ctx.emit({ type: "tool", id: "w", tool: "Bash", title: "build", kind: "execute", status: "running", detail: "bun run build" })
        writeFileSync(join(ctx.cwd, "built.txt"), "output\n")
        await ctx.emit({ type: "tool", id: "w", tool: "Bash", title: "build", kind: "execute", status: "completed", detail: "bun run build" })
        wrote.resolve()
        return
      }
      await wrote.promise
      // 1.2s later: inside TOOL_WINDOW_SLACK_MS (2000ms), outside TIGHT_WINDOW_SLACK_MS (50ms).
      await Bun.sleep(1200)
      await ctx.emit({ type: "tool", id: "b", tool: "Bash", title: "script", kind: "execute", status: "running", detail: "python3 -c 'pass'" })
      await ctx.emit({ type: "tool", id: "b", tool: "Bash", title: "script", kind: "execute", status: "completed", detail: "python3 -c 'pass'" })
    }, dir)

    writerId = h.store.createSession({ agent: "s", cwd: dir }).id
    bystanderId = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      await Promise.all([h.turn(writerId), h.turn(bystanderId)])
      const writerTurn = (h.pub(writerId) as { turn: { id: string } }).turn.id
      const writerFiles = ((await h.call("turn.changes", { sessionId: writerId, turnId: writerTurn })).files as { path: string }[])
        .map((file) => file.path)
      expect(writerFiles).toEqual(["built.txt"])
      expect((h.pub(bystanderId) as { lastTurn: Record<string, unknown> }).lastTurn.changes).toBeUndefined()
    } finally {
      wrote.resolve()
      await h.service.shutdown(500)
    }
  })

  test("open long-running shell window in another session does not swallow a fast writer with >50ms event lag", async () => {
    const dir = repo()
    const longOpen = Promise.withResolvers<void>()
    const writerDone = Promise.withResolvers<void>()
    let longId = ""
    let writerId = ""
    const h = harness(async (_text, ctx) => {
      if (ctx.sessionId === longId) {
        await ctx.emit({ type: "tool", id: "long", tool: "Bash", title: "dev", kind: "execute", status: "running", detail: "bun run dev" })
        longOpen.resolve()
        await writerDone.promise
        await ctx.emit({ type: "tool", id: "long", tool: "Bash", title: "dev", kind: "execute", status: "completed", detail: "bun run dev" })
        return
      }
      await longOpen.promise
      writeFileSync(join(ctx.cwd, "fast.txt"), "fast write\n")
      // Simulate 120ms delay before the writer's tool event reaches rudderd (> TIGHT_WINDOW_SLACK_MS = 50ms).
      await Bun.sleep(120)
      await ctx.emit({ type: "tool", id: "w-fast", tool: "Bash", title: "write", kind: "execute", status: "running", detail: "python3 -c 'pass'" })
      await ctx.emit({ type: "tool", id: "w-fast", tool: "Bash", title: "write", kind: "execute", status: "completed", detail: "python3 -c 'pass'" })
    }, dir)

    longId = h.store.createSession({ agent: "s", cwd: dir }).id
    writerId = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      const longTurn = h.turn(longId)
      await longOpen.promise
      await h.turn(writerId)
      await h.service.turnSettled(writerId)
      // Close the long-running shell only after writerId has finalized its ownership.
      writerDone.resolve()
      await longTurn
      const writerTurn = (h.pub(writerId) as { turn: { id: string } }).turn.id
      const writerFiles = ((await h.call("turn.changes", { sessionId: writerId, turnId: writerTurn })).files as { path: string }[])
        .map((file) => file.path)
      expect(writerFiles).toEqual(["fast.txt"])
    } finally {
      longOpen.resolve()
      writerDone.resolve()
      await h.service.shutdown(500)
    }
  })

  test("read, search, fetch, think, other, and read-only execute trigger zero background provisional snapshots", async () => {
    const dir = repo()
    let snapshots = 0
    const hold = Promise.withResolvers<void>()
    const emittedAll = Promise.withResolvers<void>()
    const h = harness(async (_text, ctx) => {
      for (const [id, kind, detail] of [
        ["t1", "read", "a.txt"],
        ["t2", "search", "two"],
        ["t3", "fetch", "https://example.com"],
        ["t4", "think", "plan"],
        ["t5", "other", "subagent"],
        ["t6", "execute", "git status && git log -n 5"],
      ] as const) {
        await ctx.emit({ type: "tool", id, tool: id, title: id, kind, status: "running", detail })
        await ctx.emit({ type: "tool", id, tool: id, title: id, kind, status: "completed", detail })
      }
      emittedAll.resolve()
      await hold.promise
    }, dir, async (cwd, root) => {
      snapshots += 1
      return snapshotTree(cwd, root)
    })
    const id = h.store.createSession({ agent: "s", cwd: dir }).id
    try {
      await h.call("message.send", { sessionId: id, text: "go" })
      await emittedAll.promise
      // Longer than PROVISIONAL_BACKGROUND_DEBOUNCE_MS (1200ms).
      await Bun.sleep(1500)
      // Only the initial turn-start snapshot should have been taken.
      expect(snapshots).toBe(1)
    } finally {
      hold.resolve()
      await h.service.shutdown(500)
    }
  })
})
