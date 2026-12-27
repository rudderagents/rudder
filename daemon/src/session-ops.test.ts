import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { AgentError } from "./adapter/agent-error"
import { createFakeAdapter, FAKE_NATIVE_PREFIX, FAKE_SPEC } from "./adapter/fake"
import type { AdapterContext, AgentAdapter } from "./adapter/types"
import { attachmentPublic, saveAttachment } from "./attachments"
import type { Frame } from "./protocol"
import { EXPORT_LIMIT_BYTES, SessionService } from "./session-service"
import { Store } from "./store"
import { scaled } from "./test-support/wait"

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > scaled(timeoutMs)) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

function payload(frame: Frame): Record<string, unknown> {
  return (frame.payload ?? {}) as Record<string, unknown>
}

// Holds every turn open until release() is called.
function gated() {
  const releases: Array<() => void> = []
  const adapter: AgentAdapter = {
    spec: { ...FAKE_SPEC, id: "s", label: "s" },
    reply: (_text, ctx) =>
      new Promise<void>((resolve) => {
        ctx.emit({ type: "text", id: crypto.randomUUID(), text: "working" })
        releases.push(resolve)
      }),
  }
  return { adapter, release: () => releases.shift()?.() }
}

function harness(adapter: AgentAdapter = createFakeAdapter()) {
  const store = new Store(":memory:")
  const events: Frame[] = []
  const service = new SessionService(store, adapter, (frame) => events.push(frame))
  const idle = (id: string) =>
    events.filter((event) => event.name === "agent.status" && payload(event).sessionId === id && payload(event).status === "idle").length
  return { store, events, service, idle }
}

describe("session creation idempotency", () => {
  test("concurrent submissions and a later service instance return the same session", async () => {
    const { store, service, events } = harness()
    const args = { agent: "fake", title: "One request", clientRequestId: crypto.randomUUID() }
    const created = (frame: Frame) => (frame.result as { session: { id: string } }).session.id
    const owner = { deviceKey: "paired-mac-key" }
    const requests = await Promise.all([
      service.invoke("session.create", args, "first", owner),
      service.invoke("session.create", args, "concurrent", owner),
    ])
    const id = created(requests[0]!)
    expect(created(requests[1]!)).toBe(id)
    expect(events.filter((event) => event.name === "session.upsert")).toHaveLength(1)

    const recovered = new SessionService(store, createFakeAdapter(), () => {})
    const replay = await recovered.invoke("session.create", args, "retry", owner)
    expect(created(replay)).toBe(id)
    const mismatch = await recovered.invoke("session.create", { ...args, title: "Different" }, "changed", owner)
    expect(mismatch.type).toBe("error")
    expect(mismatch.error?.code).toBe("conflict")
    const other = await recovered.invoke("session.create", args, "other", { deviceKey: "different-mac-key" })
    expect(created(other)).not.toBe(id)
    expect(store.listSessions().filter((session) => session.agent === "fake")).toHaveLength(2)
  })
})

describe("session metadata", () => {
  test("an invalid machine patch leaves the stored settings and events unchanged", async () => {
    const h = harness()
    h.store.setMeta("machine_name", "before")
    h.store.setMeta("auto_resume_limits", "1")
    const result = await h.service.invoke("machine.patch", {
      name: "after", autoResumeLimits: false, continueAfterRestart: "no",
    }, "patch")
    expect(result.error?.code).toBe("invalid")
    expect(h.store.getMeta("machine_name")).toBe("before")
    expect(h.store.getMeta("auto_resume_limits")).toBe("1")
    expect(h.events.some((event) => event.name === "machine.upsert")).toBe(false)
  })

  test("a turn waiting on its availability probe launches with the latest permission mode and model", async () => {
    const probing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<{ available: boolean }>()
    const started = Promise.withResolvers<AdapterContext>()
    const h = harness({
      ...createFakeAdapter(),
      detect: () => {
        probing.resolve()
        return release.promise
      },
      reply: async (_, ctx) => started.resolve(ctx),
    })
    const id = h.store.createSession({ agent: "fake", model: "before", permissionMode: "acceptEdits" }).id
    await h.service.invoke("message.send", { sessionId: id, text: "run after settings" }, "start")
    await probing.promise
    const patched = await h.service.invoke("session.patch", { id, model: "after", permissionMode: "ask" }, "tighten")
    expect(patched.type).toBe("result")
    release.resolve({ available: true })
    const ctx = await started.promise
    expect([ctx.model, ctx.permissionMode]).toEqual(["after", "ask"])
    await waitFor(() => h.idle(id) > 0)
  })

  test("settings changed during adapter setup bar the stale native prompt", async () => {
    const preparing = Promise.withResolvers<void>()
    const send = Promise.withResolvers<void>()
    let nativePrompts = 0
    const h = harness({
      ...createFakeAdapter(),
      reply: async (_, ctx) => {
        preparing.resolve()
        await send.promise
        ctx.assertLaunchCurrent?.()
        nativePrompts += 1
      },
    })
    const id = h.store.createSession({ agent: "fake", permissionMode: "acceptEdits" }).id
    await h.service.invoke("message.send", { sessionId: id, text: "wait before native prompt" }, "send")
    await preparing.promise
    expect((await h.service.invoke("session.patch", { id, permissionMode: "ask" }, "tighten")).type).toBe("result")
    send.resolve()
    await waitFor(() => h.idle(id) > 0)
    expect(nativePrompts).toBe(0)
  })

  test("a failed lifecycle preserves the adapter's typed error and pauses queued sends", async () => {
    const running = Promise.withResolvers<void>()
    const fail = Promise.withResolvers<void>()
    const h = harness({
      ...createFakeAdapter(),
      reply: async (_text, ctx) => {
        running.resolve()
        await fail.promise
        await ctx.emit({ type: "lifecycle", phase: "terminal", terminalStatus: "failed" })
        throw new AgentError("sign in required", { code: "auth_required" })
      },
    })
    const id = h.store.createSession({ agent: "fake" }).id
    await h.service.invoke("message.send", { sessionId: id, text: "first" }, "first")
    await running.promise
    await h.service.invoke("message.send", { sessionId: id, text: "queued", clientMessageId: crypto.randomUUID() }, "queue")
    fail.resolve()
    await waitFor(() => h.idle(id) > 0)
    const error = h.store.listMessages(id).find((row) => row.kind === "error")
    expect(JSON.parse(error?.payload ?? "{}")).toMatchObject({ error: { code: "auth_required" } })
    const queue = await h.service.invoke("queue.list", { sessionId: id }, "queue")
    expect(queue.result).toMatchObject({ items: [{ text: "queued" }], paused: "auth_required" })
  })

  test("snapshot rereads session metadata after a suspended steer probe", async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<"ok">()
    const h = harness({
      spec: { ...FAKE_SPEC, id: "grok" },
      reply: async () => {},
      probeSteer: async () => {
        entered.resolve()
        return release.promise
      },
    })
    const id = h.store.createSession({ agent: "grok" }).id
    const reading = h.service.invoke("session.get", { id, markRead: false }, "reading")
    await entered.promise
    const pin = await h.service.invoke("session.patch", { id, pinned: true }, "pin")
    release.resolve("ok")
    const read = await reading
    expect(pin.type).toBe("result")
    expect(read.result).toMatchObject({ session: { pinned: true, version: h.store.getSession(id)?.version } })
  })

  test("a capability lookup for the old agent cannot write into its replacement", async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const h = harness({
      spec: { ...FAKE_SPEC, id: "claude" },
      reply: async () => {},
      listModels: async () => {
        entered.resolve()
        await release.promise
        return [{ id: "m", label: "M", efforts: [], contextWindows: [200_000] }]
      },
    })
    const id = h.store.createSession({ agent: "claude", model: "m" }).id
    const patch = h.service.invoke("session.patch", { id, contextWindow: 200_000 }, "old")
    await entered.promise
    const switched = await h.service.invoke("session.switchAgent", { id, agent: "grok" }, "switch")
    release.resolve()
    expect(switched.type).toBe("result")
    expect((await patch).error?.code).toBe("conflict")
    expect(h.store.getSession(id)).toMatchObject({ agent: "grok", context_window: null })
  })

  test("viewing and settling one session does not enumerate other approvals", async () => {
    const h = harness({
      spec: { ...FAKE_SPEC, id: "s" },
      reply: async (_, ctx) => {
        await ctx.askPermission({
          tool: "Fixture", title: "Run fixture", detail: "local fixture", kind: "execute",
          options: [{ id: "reject", label: "Reject", kind: "reject_once" }],
        })
      },
    })
    const ids = Array.from({ length: 8 }, () => h.store.createSession({ agent: "s" }).id)
    for (const id of ids) await h.service.invoke("message.send", { sessionId: id, text: "wait" }, id)
    await waitFor(() => h.service.activity().pendingApprovals === ids.length)
    const approvals = Reflect.get(h.service, "pendingPermissions")
    Object.defineProperty(approvals, "values", { configurable: true, value: () => {
      throw new Error("an isolated session must not enumerate all approvals")
    } })
    try {
      const id = ids[0]!
      const pending = h.events.find((event) => event.name === "permission.asked" && payload(event).sessionId === id)
      expect((await h.service.invoke("session.get", { id, markRead: false }, "get")).result)
        .toMatchObject({ session: { pending: "permission" } })
      const decision = await h.service.invoke("permission.respond", { id: payload(pending!).id, optionId: "reject" }, "reject")
      expect(decision.type).toBe("result")
      expect((await h.service.invoke("session.get", { id, markRead: false }, "settled")).result)
        .toMatchObject({ session: { pending: null } })
      expect(h.service.activity().pendingApprovals).toBe(ids.length - 1)
      expect((await h.service.invoke("session.get", { id: ids[1], markRead: false }, "other")).result)
        .toMatchObject({ session: { pending: "permission" } })
    } finally {
      Reflect.deleteProperty(approvals, "values")
      await h.service.shutdown()
    }
  })

  test("reopen preserves the status of an archived live session", async () => {
    const h = harness()
    for (const status of ["idle", "running", "waiting"] as const) {
      const id = h.store.createSession({ agent: "s" }).id
      h.store.patchSession(id, { archived: true, status })
      const reopened = await h.service.invoke("session.reopen", { id }, "reopen")
      expect(reopened.result).toMatchObject({ session: { status, archived: false } })
    }
  })

  test("an archived session refuses new words until it is unarchived", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "fake" }).id
    h.store.patchSession(id, { archived: true })
    for (const [method, params] of [
      ["message.send", { sessionId: id, text: "keep going" }],
      ["message.steer", { sessionId: id, action: "steer", text: "keep going" }],
      ["queue.insert", { sessionId: id, text: "keep going", index: 0 }],
      ["queue.send", { sessionId: id, id: "q" }],
      ["queue.steer", { sessionId: id, id: "q" }],
      ["queue.resume", { sessionId: id }],
    ] as const) {
      const refused = await h.service.invoke(method, params, method)
      expect(refused.type).toBe("error")
      expect(refused.error?.code).toBe("archived")
    }
    expect(h.store.getSession(id)?.archived).toBe(1)

    await h.service.invoke("session.reopen", { id }, "reopen")
    const sent = await h.service.invoke("message.send", { sessionId: id, text: "keep going" }, "after")
    expect(sent.type).toBe("result")
    await waitFor(() => h.idle(id) > 0)
    await h.service.shutdown()
  })

  test("a send taken before archiving still answers its retry", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "fake" }).id
    const params = { sessionId: id, text: "taken", clientMessageId: crypto.randomUUID() }
    const first = await h.service.invoke("message.send", params, "first")
    expect(first.type).toBe("result")
    await waitFor(() => h.idle(id) > 0)
    h.store.patchSession(id, { archived: true })
    const retry = await h.service.invoke("message.send", params, "retry")
    expect(retry.type).toBe("result")
    const messageId = (frame: typeof first) => (frame.result as { message: { id: string } }).message.id
    expect(messageId(retry)).toBe(messageId(first))
    await h.service.shutdown()
  })

  test("an archived session holds its queue until it is unarchived", async () => {
    const gate = gated()
    const h = harness(gate.adapter)
    const id = h.store.createSession({ agent: "s" }).id
    await h.service.invoke("message.send", { sessionId: id, text: "first" }, "first")
    await waitFor(() => h.store.listMessages(id).some((message) => message.role === "assistant"))
    await h.service.invoke("message.send", { sessionId: id, text: "queued" }, "queue")
    await h.service.invoke("session.patch", { id, archived: true }, "archive")
    gate.release()
    await waitFor(() => h.idle(id) === 1)
    await Bun.sleep(50)
    const users = () => h.store.listMessages(id).filter((message) => message.role === "user").length
    expect(users()).toBe(1)

    await h.service.invoke("session.patch", { id, archived: false }, "unarchive")
    await waitFor(() => users() === 2)
    gate.release()
    await waitFor(() => h.idle(id) === 2)
    await h.service.shutdown()
  })
})

describe("scheduled sends", () => {
  test("a job due while the session is busy stays pending and fires on a later tick", async () => {
    const gate = gated()
    const h = harness(gate.adapter)
    const id = h.store.createSession({ agent: "s" }).id
    await h.service.invoke("message.send", { sessionId: id, text: "first" }, "1")
    const job = h.store.insertScheduled({ id: crypto.randomUUID(), session_id: id, text: "later", fire_at: 1 })
    await h.service.tickScheduled()
    expect(h.store.listScheduled(id)[0]?.status).toBe("pending")
    expect(h.store.listMessages(id).some((row) => row.text === "later")).toBe(false)
    gate.release()
    await waitFor(() => h.idle(id) >= 1)
    await h.service.tickScheduled()
    expect(h.store.listScheduled(id).find((row) => row.id === job.id)?.status).toBe("sent")
    expect(h.store.listMessages(id).some((row) => row.text === "later")).toBe(true)
    gate.release()
    await waitFor(() => h.idle(id) >= 2)
  })

  test("a scheduled send survives a rolled back message write and restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-scheduled-restart-"))
    const path = join(root, "test.sqlite")
    let store = new Store(path)
    try {
      const session = store.createSession({ agent: "claude" })
      const job = store.insertScheduled({ id: crypto.randomUUID(), session_id: session.id, text: "durable", fire_at: 1 })
      const adapter = { ...createFakeAdapter(), reply: async () => {} }
      const events: Frame[] = []
      const service = new SessionService(store, adapter, (frame) => events.push(frame))
      store.db.exec(`CREATE TRIGGER fail_scheduled_message BEFORE INSERT ON messages
        WHEN NEW.text = 'durable' BEGIN SELECT RAISE(ABORT, 'write fixture'); END`)
      await service.tickScheduled()
      expect(store.getScheduled(job.id)?.status).toBe("pending")
      expect(events.some((event) => event.name === "scheduled.fired")).toBe(false)
      store.db.exec("DROP TRIGGER fail_scheduled_message")
      await service.shutdown()
      store.db.close()

      store = new Store(path)
      const restarted = new SessionService(store, adapter, () => {})
      await Promise.all([restarted.tickScheduled(), restarted.tickScheduled()])
      await restarted.turnSettled(session.id)
      expect(store.getScheduled(job.id)?.status).toBe("sent")
      expect(store.listMessages(session.id).filter((row) => row.text === "durable")).toHaveLength(1)
      await restarted.shutdown()
    } finally {
      store.db.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("scheduled images keep structured attachment metadata and a missing upload leaves a durable failure", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rudder-scheduled-attachments-")))
    const inputs: Array<AdapterContext["images"]> = []
    const events: Frame[] = []
    const store = new Store(":memory:")
    const adapter = { ...createFakeAdapter(), reply: async (_: string, ctx: AdapterContext) => { inputs.push(ctx.images) } }
    const service = new SessionService(store, adapter, (frame) => events.push(frame), { workspaceRoot: root })
    try {
      const session = store.createSession({ agent: "claude", cwd: root })
      const image = await saveAttachment(root, session.id, "plan.png", Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+5nW0AAAAASUVORK5CYII=", "base64",
      ))
      const schedule = async (text: string) => {
        const answer = await service.invoke("message.send", {
          sessionId: session.id, text, fireAt: Date.now() + 120_000, attachments: [image.id],
        }, text)
        expect(answer.type).toBe("result")
        return (answer.result as { scheduled: { id: string } }).scheduled.id
      }
      const kept = await schedule("inspect this")
      const missing = await schedule("second")
      store.db.query("UPDATE scheduled SET fire_at = 1 WHERE id = ?").run(kept)
      await service.tickScheduled()
      await waitFor(() => events.some((event) => event.name === "agent.status" && payload(event).status === "idle"))
      await service.turnSettled(session.id)
      expect(inputs).toEqual([[{ path: image.path, mediaType: "image/png", bytes: image.bytes }]])
      const sent = store.listMessages(session.id).find((row) => row.role === "user")
      expect(sent?.text).toBe("inspect this")
      expect(JSON.parse(sent?.payload ?? "{}").attachments).toEqual([{ id: image.id, name: "plan.png", bytes: image.bytes, width: 1, height: 1 }])

      rmSync(image.path)
      store.db.query("UPDATE scheduled SET fire_at = 1 WHERE id = ?").run(missing)
      await service.tickScheduled()
      const listed = await service.invoke("scheduled.list", { sessionId: session.id }, "list")
      expect(listed.result).toMatchObject({ scheduled: expect.arrayContaining([
        expect.objectContaining({ id: missing, status: "failed", failure: expect.stringContaining("attachment") }),
      ]) })
      expect(events.filter((event) => event.name === "scheduled.fired")).toHaveLength(1)
      expect(inputs).toHaveLength(1)
    } finally {
      await service.shutdown()
      store.db.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("scheduled review cancels only the selected ID among identical jobs after restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-scheduled-review-"))
    const path = join(root, "review.sqlite")
    let store = new Store(path)
    const a = store.createSession({ agent: "fake" }).id
    const b = store.createSession({ agent: "fake" }).id
    const due = new Date()
    due.setDate(due.getDate() + 1)
    due.setHours(23, 30, 0, 0)
    for (const [session, ids] of [[a, ["a1", "a2", "a3"]], [b, ["b1", "b2"]]] as const) {
      for (const id of ids) store.insertScheduled({ id, session_id: session, text: "Continue", fire_at: due.getTime() })
    }
    store.db.close()
    store = new Store(path)
    const service = new SessionService(store, createFakeAdapter(), () => {})
    try {
      const listed = await service.invoke("scheduled.list", { sessionId: a }, "list-a")
      const rows = (listed.result as { scheduled: Array<{ id: string; status: string }> }).scheduled
      expect(rows.map(row => row.id).sort()).toEqual(["a1", "a2", "a3"])
      expect(rows.every(row => row.status === "pending")).toBe(true)
      const result = await service.invoke("scheduled.cancel", { id: "a2" }, "cancel-a2")
      expect(result.result).toMatchObject({ scheduled: { sessionId: a, id: "a2", status: "cancelled" } })
      expect(store.listScheduled(a).filter(row => row.status === "pending").map(row => row.id).sort()).toEqual(["a1", "a3"])
      expect(store.listScheduled(b).filter(row => row.status === "pending").map(row => row.id).sort()).toEqual(["b1", "b2"])
    } finally {
      await service.shutdown()
      store.db.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("cancel and claim only move a pending job", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "s" }).id
    const job = h.store.insertScheduled({ id: crypto.randomUUID(), session_id: id, text: "later", fire_at: Date.now() + 60_000 })
    expect(h.store.claimScheduled(job.id, "sent")?.status).toBe("sent")
    expect(h.store.claimScheduled(job.id, "cancelled")).toBeNull()
    const cancel = await h.service.invoke("scheduled.cancel", { id: job.id }, "c1")
    expect(cancel.error?.code).toBe("conflict")
    expect(h.store.listScheduled(id)[0]?.status).toBe("sent")
    const missing = await h.service.invoke("scheduled.cancel", { id: "nope" }, "c2")
    expect(missing.error?.code).toBe("not_found")
  })
})

describe("session mutation ownership", () => {
  test("a scoped stop keeps a newer turn running", async () => {
    const gate = gated()
    const h = harness(gate.adapter)
    const id = h.store.createSession({ agent: "s" }).id
    await h.service.invoke("message.send", { sessionId: id, text: "first" }, "first")
    await waitFor(() => h.store.listMessages(id).some((message) => message.role === "assistant"))
    const oldId = h.store.listLatestTurns().find((turn) => turn.session_id === id)!.id
    gate.release()
    await waitFor(() => h.idle(id) === 1)
    await h.service.invoke("message.send", { sessionId: id, text: "second" }, "second")
    await waitFor(() => h.store.listMessages(id).filter((message) => message.role === "assistant").length === 2)
    try {
      const stale = await h.service.invoke("message.steer", { sessionId: id, action: "cancel", expectedTurnId: oldId }, "stale")
      expect(stale.error?.code).toBe("turn_changed")
      const newId = h.store.listLatestTurns().find((turn) => turn.session_id === id)!.id
      expect(h.store.getTurn(newId)?.termination).toBeNull()
      const stop = await h.service.invoke("message.steer", { sessionId: id, action: "cancel", expectedTurnId: newId }, "correct")
      expect(stop.type).toBe("result")
    } finally {
      gate.release()
      await waitFor(() => h.idle(id) === 2)
    }
  })

  for (const method of ["session.clear", "session.rewind"]) {
    test(`${method} fences sends while waiting for the old turn to settle`, async () => {
      const h = harness({ spec: { ...FAKE_SPEC, id: "s" }, reply: async () => {} })
      const id = h.store.createSession({ agent: "s" }).id
      const other = h.store.createSession({ agent: "s" }).id
      h.store.insertMessage({ id: crypto.randomUUID(), session_id: id, kind: "text", role: "user", text: "keep", created_at: 1 })
      const settled = h.service.turnSettled.bind(h.service)
      const barrier = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      h.service.turnSettled = async (sessionId) => {
        if (sessionId === id) {
          entered.resolve()
          await barrier.promise
        }
        await settled(sessionId)
      }

      const mutation = h.service.invoke(method, { id, seq: 1 }, "mutation")
      await entered.promise
      const due = h.store.insertScheduled({ id: crypto.randomUUID(), session_id: id, text: "scheduled", fire_at: 1 })
      await h.service.tickScheduled()
      expect(h.store.listScheduled(id).find((row) => row.id === due.id)?.status).toBe("pending")
      const [send, independent] = await Promise.all([
        h.service.invoke("message.send", { sessionId: id, text: "new prompt" }, "send"),
        h.service.invoke("message.send", { sessionId: other, text: "independent" }, "other"),
      ])
      barrier.resolve()
      expect((await mutation).type).toBe("result")
      expect(independent.type).toBe("result")
      expect(send.error?.code).toBe("busy")
      expect(h.store.listMessages(id).map((row) => row.text)).toEqual(method === "session.clear" ? [] : ["keep"])
      const retry = { sessionId: id, text: "new prompt", clientMessageId: crypto.randomUUID() }
      for (const request of ["retry", "duplicate"]) {
        expect((await h.service.invoke("message.send", retry, request)).type).toBe("result")
      }
      await waitFor(() => h.idle(id) > 0 && h.idle(other) > 0)
      expect(h.store.listMessages(id).filter((row) => row.text === "new prompt")).toHaveLength(1)
    })
  }

  test("an accepted prompt survives a subsequent destructive request", async () => {
    const gate = gated()
    const h = harness(gate.adapter)
    const id = h.store.createSession({ agent: "s" }).id
    const accepted = await h.service.invoke("message.send", { sessionId: id, text: "accepted" }, "send")
    expect(accepted.type).toBe("result")
    expect((await h.service.invoke("session.clear", { id }, "clear")).error?.code).toBe("busy")
    expect((await h.service.invoke("session.rewind", { id, seq: 1 }, "rewind")).error?.code).toBe("busy")
    expect(h.store.listMessages(id)[0]?.text).toBe("accepted")
    await waitFor(() => h.store.listMessages(id).some((row) => row.text === "working"))
    gate.release()
    await waitFor(() => h.idle(id) > 0)
  })

  test("a guarded send cannot enter the queue after a clear overtakes attachment preparation", async () => {
    const gate = gated()
    const h = harness(gate.adapter)
    const id = h.store.createSession({ agent: "s" }).id
    const prepared = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const load = h.service["loadSendAttachments"].bind(h.service)
    h.service["loadSendAttachments"] = async (...args) => {
      const attachments = await load(...args)
      prepared.resolve()
      await proceed.promise
      return attachments
    }
    const outbound = h.service.invoke("message.send", {
      sessionId: id, clientMessageId: crypto.randomUUID(), text: "old draft", attachments: [], expectedGeneration: 0,
    }, "send")
    try {
      await prepared.promise
      expect((await h.service.invoke("session.clear", { id }, "clear")).type).toBe("result")
      await h.service.invoke("message.send", { sessionId: id, text: "current turn", expectedGeneration: 1 }, "current")
      proceed.resolve()
      expect((await outbound).error?.code).toBe("stale_generation")
      await waitFor(() => h.store.listMessages(id).some((row) => row.text === "working"))
      const queue = await h.service.invoke("queue.list", { sessionId: id }, "queue")
      expect(queue.result).toMatchObject({ items: [] })
      expect(h.store.listMessages(id).filter((row) => row.role === "user").map((row) => row.text)).toEqual(["current turn"])
    } finally {
      proceed.resolve()
      gate.release()
      await h.service.shutdown(10)
    }
  })

  test("a guarded retry can read its old receipt without rewriting the cleared prompt", async () => {
    const h = harness({ ...createFakeAdapter(), reply: async () => {} })
    const id = h.store.createSession({ agent: "fake" }).id
    const params = { sessionId: id, clientMessageId: crypto.randomUUID(), text: "before", expectedGeneration: 0 }
    expect((await h.service.invoke("message.send", params, "send")).type).toBe("result")
    await waitFor(() => h.idle(id) > 0)
    expect((await h.service.invoke("session.clear", { id }, "clear")).type).toBe("result")
    expect((await h.service.invoke("message.send", params, "retry")).result).toMatchObject({ ok: true, removed: true })
    expect((await h.service.invoke("message.send", { ...params, clientMessageId: crypto.randomUUID() }, "stale")).error?.code).toBe("stale_generation")
    expect((await h.service.invoke("message.send", { ...params, expectedGeneration: -1 }, "invalid")).error?.code).toBe("invalid")
    expect(h.store.listMessages(id)).toEqual([])
    expect((await h.service.invoke("message.send", { sessionId: id, text: "legacy" }, "legacy")).type).toBe("result")
    await h.service.shutdown()
  })

  test("an old execution cannot publish into a replaced transcript generation", async () => {
    const entered = Promise.withResolvers<AdapterContext>()
    const release = Promise.withResolvers<void>()
    const h = harness({
      spec: { ...FAKE_SPEC, id: "s", label: "s" },
      reply: async (_text, ctx) => {
        entered.resolve(ctx)
        await release.promise
      },
    })
    const id = h.store.createSession({ agent: "s" }).id
    expect((await h.service.invoke("message.send", { sessionId: id, text: "old" }, "send")).type).toBe("result")
    const ctx = await entered.promise
    h.store.clearMessages(id)
    try {
      await ctx.emit({ type: "native", nativeId: "obsolete-native" })
      await ctx.emit({ type: "text", id: crypto.randomUUID(), text: "obsolete text" })
      expect(h.store.getSession(id)?.native_id).toBeNull()
      expect(h.store.listMessages(id)).toHaveLength(0)
      expect(h.events.some((frame) => frame.name === "message.append" && payload(frame).text === "obsolete text")).toBe(false)
    } finally {
      release.resolve()
    }
    await waitFor(() => h.idle(id) > 0)
  })

  test("an in-flight queue steer owns the session after the turn stops", async () => {
    const replyStarted = Promise.withResolvers<void>()
    const replyDone = Promise.withResolvers<void>()
    const steering = Promise.withResolvers<void>()
    const answered = Promise.withResolvers<boolean>()
    const h = harness({
      spec: { ...FAKE_SPEC, id: "codex", capabilities: { ...FAKE_SPEC.capabilities, steer: true } },
      reply: async () => {
        replyStarted.resolve()
        await replyDone.promise
      },
      steer: async () => {
        steering.resolve()
        return answered.promise
      },
    })
    const id = h.store.createSession({ agent: "codex" }).id
    await h.service.invoke("message.send", { sessionId: id, text: "first" }, "send")
    await replyStarted.promise
    const queued = await h.service.invoke("message.send", { sessionId: id, text: "queued" }, "queue")
    const item = (queued.result as { queued: { id: string } }).queued
    const pending = h.service.invoke("queue.steer", { sessionId: id, id: item.id }, "steer")
    await steering.promise
    try {
      const stop = await h.service.invoke("message.steer", { sessionId: id, action: "cancel" }, "stop")
      expect(stop.type).toBe("result")
      replyDone.resolve()
      await waitFor(() => h.idle(id) > 0)
      const clear = await h.service.invoke("session.clear", { id }, "clear")
      expect(clear.error?.code).toBe("busy")
    } finally {
      replyDone.resolve()
      answered.resolve(true)
      await pending
    }
    expect((await h.service.invoke("session.clear", { id }, "retry")).type).toBe("result")
    expect(h.store.listMessages(id)).toHaveLength(0)
  })

  test("a due usage-limit resume stays pending until the running mutation settles", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "s" }).id
    const held = Promise.withResolvers<void>()
    h.service.turnSettled = () => held.promise
    const clear = h.service.invoke("session.clear", { id }, "clear")
    h.store.setLimitResume(id, "earlier-turn", Date.now())
    try {
      h.service["fireLimitResume"](id, "earlier-turn")
      expect(h.store.getLimitResume(id)?.turn_id).toBe("earlier-turn")
    } finally {
      held.resolve()
      await clear
    }
    expect(h.store.getLimitResume(id)).toBeNull()
  })

  test("a failed mutation releases the session for the next send", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "s" }).id
    h.service.turnSettled = async () => { throw new Error("settlement failed") }
    expect((await h.service.invoke("session.clear", { id }, "clear")).type).toBe("error")
    expect((await h.service.invoke("message.send", { sessionId: id, text: "not blocked" }, "send")).type).toBe("result")
    await waitFor(() => h.idle(id) > 0)
  })
})

describe("rewind", () => {
  test("clear and rewind broadcast their committed transcript generation", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "s" }).id
    h.store.insertMessage({ id: crypto.randomUUID(), session_id: id, kind: "text", role: "user", text: "keep", created_at: 1 })
    expect((await h.service.invoke("session.rewind", { id, seq: 1 }, "rewind")).type).toBe("result")
    expect((await h.service.invoke("session.clear", { id }, "clear")).type).toBe("result")
    const invalidations = h.events.filter((event) => event.name === "message.invalidate").map(payload)
    expect(invalidations).toEqual([
      { sessionId: id, reason: "rewind", generation: 1 },
      { sessionId: id, reason: "clear", generation: 2 },
    ])
  })

  test("a large rewind commits the cut and broadcasts once", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "s" }).id
    h.store.transaction(() => {
      for (let i = 0; i < 5000; i++) h.store.insertMessage({ id: crypto.randomUUID(), session_id: id, kind: "text", role: "user", text: `m${i}`, created_at: 1 })
    })
    expect((await h.service.invoke("session.rewind", { id, seq: 100 }, "rewind")).type).toBe("result")
    const remaining = h.store.db.query("SELECT MAX(seq) AS top, COUNT(*) AS n FROM messages WHERE session_id = ?").get(id) as { top: number; n: number }
    expect(remaining).toEqual({ top: 100, n: 100 })
    expect(h.events.filter((event) => event.name === "message.invalidate")).toHaveLength(1)
  })

  test("a history reset that fails before commit keeps rows and native context", async () => {
    for (const [method, params] of [
      ["session.rewind", { seq: 1 }],
      ["session.clear", {}],
    ] as const) {
      const h = harness()
      const id = h.store.createSession({ agent: "s", nativeId: "original" }).id
      for (let i = 0; i < 500; i++) h.store.insertMessage({ id: crypto.randomUUID(), session_id: id, kind: "text", role: "user", text: `m${i}`, created_at: 1 })
      h.store.db.exec(`CREATE TRIGGER test_reset_failure BEFORE UPDATE OF generation ON sessions
        BEGIN SELECT RAISE(ABORT, 'cannot commit generation'); END`)
      expect((await h.service.invoke(method, { id, ...params }, "x")).type).toBe("error")
      expect(h.store.getSession(id)).toMatchObject({ generation: 0, native_id: "original", last_seq: 500 })
      expect(h.store.listMessages(id, { limit: 501 })).toHaveLength(500)
      expect(h.events.filter((event) => event.name === "message.invalidate")).toHaveLength(0)
    }
  })

  test("seq must be a finite integer of at least 1", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "s" }).id
    h.store.insertMessage({ id: crypto.randomUUID(), session_id: id, kind: "text", role: "user", text: "keep", created_at: 1 })
    for (const seq of [undefined, 0, -1, 1.5, "x", null, Number.POSITIVE_INFINITY]) {
      const frame = await h.service.invoke("session.rewind", { id, seq }, "r")
      expect(frame.error?.code).toBe("invalid")
    }
    expect(h.store.listMessages(id)).toHaveLength(1)
  })

  test("rewind drops the agent-native session so the agent context matches the transcript", async () => {
    const h = harness()
    const id = h.store.createSession({ agent: "s" }).id
    await h.service.invoke("message.send", { sessionId: id, text: "one" }, "1")
    await waitFor(() => h.idle(id) >= 1)
    expect(h.store.getSession(id)?.native_id).toBe(`${FAKE_NATIVE_PREFIX}${id}`)
    const rewound = await h.service.invoke("session.rewind", { id, seq: 1 }, "r1")
    expect(rewound.type).toBe("result")
    expect(h.store.getSession(id)?.native_id).toBeNull()
  })
})

describe("fork", () => {
  test("refuses while a turn is running", async () => {
    const gate = gated()
    const h = harness(gate.adapter)
    const id = h.store.createSession({ agent: "s" }).id
    await h.service.invoke("message.send", { sessionId: id, text: "go" }, "1")
    const forked = await h.service.invoke("session.fork", { id }, "f1")
    expect(forked.error?.code).toBe("busy")
    gate.release()
    await waitFor(() => h.idle(id) >= 1)
    const later = await h.service.invoke("session.fork", { id }, "f2")
    expect(later.type).toBe("result")
  })
})

describe("attachment lifecycle", () => {
  test("delete publishes its committed removal while attachment cleanup is pending", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-drop-files-")))
    const store = new Store(":memory:")
    const events: Frame[] = []
    const service = new SessionService(store, createFakeAdapter(), (event) => events.push(event), { workspaceRoot: cwd })
    const started = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const cleanup = service.cleanupAttachmentJobs.bind(service)
    try {
      const session = store.createSession({ agent: "fake", cwd })
      await service.uploadAttachment(session.id, "note.txt", Uint8Array.of(1))
      service.cleanupAttachmentJobs = async (id) => { started.resolve(); await proceed.promise; await cleanup(id) }
      const deleting = service.invoke("session.delete", { id: session.id }, "delete")
      await started.promise
      expect(events).toContainEqual(expect.objectContaining({ name: "session.removed", payload: { id: session.id, version: store.sessionVersion() } }))
      expect(store.getSession(session.id)).toBeNull()
      expect(store.attachmentCleanupJobs(session.id)).toEqual([{ sessionId: session.id, cwd }])
      proceed.resolve()
      expect((await deleting).result).toEqual({ ok: true })
      expect(store.attachmentCleanupJobs(session.id)).toEqual([])
    } finally {
      proceed.resolve()
      await service.shutdown()
      store.db.close()
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test("a fork owns copied uploads and images after its source is deleted", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rudder-fork-files-")))
    const store = new Store(":memory:")
    const service = new SessionService(store, createFakeAdapter(), () => {}, { workspaceRoot: cwd })
    try {
      const session = store.createSession({ agent: "fake", cwd })
      const note = await service.uploadAttachment(session.id, "note.txt", Uint8Array.of(1, 2, 3))
      const image = await service.uploadAttachment(session.id, "image.png", Uint8Array.of(4, 5, 6))
      store.insertMessage({ id: crypto.randomUUID(), session_id: session.id, kind: "text", role: "user",
        text: "files", created_at: 1, payload: JSON.stringify({ attachments: [attachmentPublic(note)] }) })
      store.insertMessage({ id: crypto.randomUUID(), session_id: session.id, kind: "image", role: "assistant",
        text: "", created_at: 2, payload: JSON.stringify({ ...attachmentPublic(image), mediaType: "image/png", width: 1, height: 1 }) })
      const fork = await service.invoke("session.fork", { id: session.id }, "fork")
      const copied = (fork.result as { session: { id: string } }).session.id
      expect((await service.invoke("session.delete", { id: session.id }, "delete")).type).toBe("result")
      expect((await service.invoke("session.delete", { id: session.id }, "retry")).type).toBe("result")
      for (const [file, bytes] of [[note, Uint8Array.of(1, 2, 3)], [image, Uint8Array.of(4, 5, 6)]] as const) {
        const read = await service.invoke("attachment.get", { sessionId: copied, attachmentId: file.id }, file.id)
        expect(read.result).toMatchObject({ data: Buffer.from(bytes).toString("base64") })
      }
      expect(store.attachmentCleanupJobs()).toEqual([])
    } finally {
      await service.shutdown()
      store.db.close()
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe("adapter forget", () => {
  test("clear, rewind and delete tell the adapter to drop its per-session state", async () => {
    const forgotten: string[] = []
    const adapter = Object.assign(
      { spec: { ...FAKE_SPEC, id: "s", label: "s" }, reply: async () => {} } satisfies AgentAdapter,
      { forget: (sessionId: string) => void forgotten.push(sessionId) },
    )
    const h = harness(adapter)
    const id = h.store.createSession({ agent: "s" }).id
    h.store.insertMessage({ id: crypto.randomUUID(), session_id: id, kind: "text", role: "user", text: "a", created_at: 1 })
    await h.service.invoke("session.rewind", { id, seq: 1 }, "r")
    await h.service.invoke("session.clear", { id }, "c")
    await h.service.invoke("session.delete", { id }, "d")
    expect(forgotten).toEqual([id, id, id])
  })
})

describe("session.deleteMany", () => {
  test("deletes 60 archived sessions in one SQLite transaction with monotonic versions", async () => {
    const h = harness(createFakeAdapter())
    const ids: string[] = []
    for (let i = 0; i < 60; i++) {
      const s = h.store.createSession({ agent: "fake", title: `Archived ${i}` })
      h.store.patchSession(s.id, { archived: true })
      h.store.insertMessage({ id: crypto.randomUUID(), session_id: s.id, kind: "text", role: "user", text: `msg ${i}`, created_at: i })
      ids.push(s.id)
    }
    const kept = h.store.createSession({ agent: "fake", title: "Keep" })

    const txOrig = h.store.transaction.bind(h.store)
    let depth = 0
    let outerSeq = 0
    let currentOuter = 0
    const deleteOuterTxs = new Set<number>()
    h.store.transaction = (<T>(fn: () => T): T => {
      const isOuter = depth === 0
      if (isOuter) {
        outerSeq += 1
        currentOuter = outerSeq
      }
      depth += 1
      try {
        return txOrig(fn)
      } finally {
        depth -= 1
        if (isOuter) currentOuter = 0
      }
    }) as typeof h.store.transaction
    const delOrig = h.store.deleteSession.bind(h.store)
    h.store.deleteSession = ((id: string) => {
      expect(currentOuter).toBeGreaterThan(0)
      deleteOuterTxs.add(currentOuter)
      return delOrig(id)
    }) as typeof h.store.deleteSession

    const frame = await h.service.invoke("session.deleteMany", { ids: [...ids, ids[0]] }, "dm-60")
    expect(frame.type).toBe("result")
    expect(frame.result).toEqual({ ok: true, deleted: ids })
    expect(deleteOuterTxs.size).toBe(1)

    const removedEvents = h.events.filter((e) => e.name === "session.removed")
    expect(removedEvents).toHaveLength(60)
    const versions = removedEvents.map((e) => (e.payload as { version: number }).version)
    for (let i = 1; i < versions.length; i++) {
      expect(versions[i]!).toBeGreaterThan(versions[i - 1]!)
    }
    for (const id of ids) {
      expect(h.store.getSession(id)).toBeNull()
      expect(h.store.sessionWasDeleted(id)).toBe(true)
      expect(h.store.listMessages(id).length).toBe(0)
    }
    expect(h.store.getSession(kept.id)).not.toBeNull()
  })

  test("handles mix of existing, already-deleted tombstone, unknown, and duplicate IDs", async () => {
    const h = harness(createFakeAdapter())
    const live = h.store.createSession({ agent: "fake", title: "Live" })
    const alreadyGone = h.store.createSession({ agent: "fake", title: "Gone" })
    await h.service.invoke("session.delete", { id: alreadyGone.id }, "d-one")
    const beforeRemoved = h.events.filter((e) => e.name === "session.removed").length

    const frame = await h.service.invoke(
      "session.deleteMany",
      { ids: [alreadyGone.id, "never-existed", live.id, live.id] },
      "dm-mix",
    )
    expect(frame.type).toBe("result")
    expect(frame.result).toEqual({ ok: true, deleted: [alreadyGone.id, live.id] })
    const afterRemoved = h.events.filter((e) => e.name === "session.removed")
    expect(afterRemoved.length).toBe(beforeRemoved + 1)
    expect(h.store.getSession(live.id)).toBeNull()
  })

  test("rejects whole batch with busy and leaks no mutation lock when one session is mutating", async () => {
    const h = harness(createFakeAdapter())
    const a = h.store.createSession({ agent: "fake", title: "A" })
    const b = h.store.createSession({ agent: "fake", title: "B" })
    const mutations = (h.service as unknown as { ctx: { sessionMutations: Map<string, symbol> } }).ctx.sessionMutations
    mutations.set(b.id, Symbol("busy"))

    const frame = await h.service.invoke("session.deleteMany", { ids: [b.id, a.id] }, "dm-busy")
    expect(frame.type).toBe("error")
    expect(frame.error?.code).toBe("busy")
    expect(mutations.has(a.id)).toBe(false)
    expect(h.store.getSession(a.id)).not.toBeNull()
    expect(h.store.getSession(b.id)).not.toBeNull()
    mutations.delete(b.id)
  })

  test("rejects non-array or non-string ids with invalid error code", async () => {
    const h = harness(createFakeAdapter())
    const f1 = await h.service.invoke("session.deleteMany", { ids: "not-an-array" }, "dm-bad-1")
    expect(f1.type).toBe("error")
    expect(f1.error?.code).toBe("invalid")
    const f2 = await h.service.invoke("session.deleteMany", { ids: [123, "ok"] }, "dm-bad-2")
    expect(f2.type).toBe("error")
    expect(f2.error?.code).toBe("invalid")
  })
})

describe("export and fork read the transcript in pages", () => {
  const fill = (store: Store, id: string, count: number, text = (i: number) => `line ${i}`) => {
    for (let i = 0; i < count; i++) {
      store.insertMessage({ id: crypto.randomUUID(), session_id: id, kind: "text", role: i % 2 ? "assistant" : "user", text: text(i), created_at: i })
    }
  }
  // listMessages(id) with no bound loads the whole session at once.
  const forbidUnbounded = (store: Store) => {
    const list = store.listMessages.bind(store)
    store.listMessages = (sessionId, options = {}) => {
      if (options.limit === undefined && options.beforeSeq === undefined) throw new Error("unbounded listMessages")
      return list(sessionId, options)
    }
  }

  test("escaped transcript rows page by encoded size in both history directions", async () => {
    const h = harness()
    const id = h.store.createSession({ title: "escaping" }).id
    const first = h.store.insertMessage({ id: "esc-first", session_id: id, kind: "text", role: "user", text: "\0".repeat(2 * 1024 * 1024), created_at: 1 })
    const second = h.store.insertMessage({ id: "esc-second", session_id: id, kind: "text", role: "assistant", text: "\0".repeat(2 * 1024 * 1024), created_at: 2 })
    const opened = await h.service.invoke("session.get", { id, markRead: false }, "open")
    expect(opened.type).toBe("result")
    const result = opened.result as { messages: { id: string }[]; hasMore: boolean }
    expect(result.hasMore).toBe(true)
    expect(result.messages.map((row) => row.id)).toEqual([second.id])
    const older = await h.service.invoke("history.page", { sessionId: id, beforeSeq: second.seq }, "older")
    const page = older.result as { messages: { id: string }[]; hasMore: boolean }
    expect(page.messages.map((row) => row.id)).toEqual([first.id])
    expect(page.hasMore).toBe(false)
    const changes = await h.service.invoke("message.changes", { sessionId: id, generation: 0, sinceRev: 0 }, "changes")
    const forward = changes.result as { rows: { id: string }[]; hasMore: boolean }
    expect(forward.hasMore).toBe(true)
    expect(forward.rows.map((row) => row.id)).toEqual([first.id])
    const exported = await h.service.invoke("session.export", { id }, "exp")
    expect((exported.result as { truncated: boolean }).truncated).toBe(true)
    for (const reply of [opened, older, changes, exported]) {
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(16 * 1024 * 1024)
    }
  })

  test("one over-budget row produces an explicit boundary and escape-heavy export truncates safely", async () => {
    const h = harness()
    const id = h.store.createSession({ title: "escape-heavy" }).id
    fill(h.store, id, 1, () => "\0".repeat(3 * 1024 * 1024))
    const history = await h.service.invoke("history.page", { sessionId: id, beforeSeq: 10 }, "too-large")
    expect(history.error?.code).toBe("response_too_large")
    const exported = await h.service.invoke("session.export", { id }, "export")
    expect(exported.type).toBe("result")
    expect(exported.result).toMatchObject({ truncated: true })
    expect(Buffer.byteLength(JSON.stringify(exported))).toBeLessThanOrEqual(16 * 1024 * 1024)
  })

  test("a turn change file list resumes after its last emitted path", async () => {
    const { service, store } = harness()
    const sessionId = store.createSession({ title: "turn files" }).id
    const changes = {
      turnId: "change-pages", sessionId, source: "tools" as const, root: "/work", startedAt: 1, endedAt: 2, approx: false,
      files: Array.from({ length: 3 }, (_, index) => ({ path: `${index}-${"路".repeat(140)}.txt`, status: "M" as const, added: 1, removed: 1, binary: false, bytes: 1 })),
    }
    store.putTurnChanges(changes)
    const read = async (offset?: number) => {
      const result = await service.invoke("turn.changes", { sessionId, turnId: changes.turnId, summaryOnly: true, offset }, "turn", { frameBytes: 950 })
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(950)
      return result.result as { files: { path: string }[]; nextOffset?: number }
    }
    const first = await read()
    const second = await read(first.nextOffset)
    const third = await read(second.nextOffset)
    expect([...first.files, ...second.files, ...third.files].map(({ path }) => path)).toEqual(changes.files.map(({ path }) => path))
    expect(third.nextOffset).toBeUndefined()
  })

  test("exportYieldsBetweenPages", async () => {
    const h = harness()
    const id = h.store.createSession({ title: "yielding" }).id
    fill(h.store, id, 1500)
    const paused = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const exportRows = h.store.exportRowsInPages.bind(h.store)
    h.store.exportRowsInPages = (sessionId) => exportRows(sessionId, 500, () => {
      paused.resolve()
      return resume.promise
    })
    const pending = h.service.invoke("session.export", { id }, "yield")
    expect(await Promise.race([paused.promise.then(() => true), pending.then(() => false)])).toBe(true)
    fill(h.store, id, 1)
    resume.resolve()
    const result = (await pending).result as { markdown: string; truncated: boolean }
    expect(result.truncated).toBe(false)
    expect(result.markdown.match(/^## /gm)?.length).toBe(1500)
  })

  test("export asks to retry if history is reset at a page boundary", async () => {
    const h = harness()
    const id = h.store.createSession({ title: "yielding" }).id
    fill(h.store, id, 600)
    const exportRows = h.store.exportRowsInPages.bind(h.store)
    h.store.exportRowsInPages = (sessionId) => exportRows(sessionId, 500, async () => { h.store.clearMessages(id) })
    expect((await h.service.invoke("session.export", { id }, "export")).error?.code).toBe("conflict")
  })

  test("a long session exports and forks whole and in order without loading it at once", async () => {
    const h = harness()
    const id = h.store.createSession({ title: "long" }).id
    fill(h.store, id, 1205)
    forbidUnbounded(h.store)
    const exported = await h.service.invoke("session.export", { id }, "e")
    expect(exported.type).toBe("result")
    const result = exported.result as { markdown: string; truncated?: boolean }
    expect(result.truncated).toBe(false)
    expect(result.markdown.match(/^## /gm)?.length).toBe(1205)
    expect(result.markdown.indexOf("line 0\n")).toBeLessThan(result.markdown.indexOf("line 1204\n"))
    const forked = await h.service.invoke("session.fork", { id }, "f")
    expect(forked.type).toBe("result")
    const copy = (forked.result as { session: { id: string } }).session.id
    expect(h.store.listMessages(copy, { limit: 5000 }).map((row) => row.text)).toEqual(Array.from({ length: 1205 }, (_, i) => `line ${i}`))
  })

  test("an export past the frame budget stops at a whole message and says so", async () => {
    const h = harness()
    const id = h.store.createSession({ title: "huge" }).id
    fill(h.store, id, 40, () => "y".repeat(256 * 1024))
    const exported = await h.service.invoke("session.export", { id }, "e")
    const result = exported.result as { markdown: string; truncated: boolean }
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.markdown)).toBeLessThanOrEqual(EXPORT_LIMIT_BYTES)
    expect(result.markdown.endsWith("y\n")).toBe(false)
  })
})

// 2026-11-12 (perf-1112 R6): server.ts ran tickScheduled every second whether or not anything was scheduled.
describe("scheduler timer", () => {
  test("no pending job arms no timer; a job is fired once, when due, and leaves none behind", async () => {
    const h = harness()
    let ticks = 0
    const tick = h.service.tickScheduled.bind(h.service)
    h.service.tickScheduled = () => {
      ticks += 1
      return tick()
    }
    const armed = () => (h.service as unknown as { scheduler: { timer: unknown } | null }).scheduler?.timer ?? null
    h.service.startScheduler()
    expect(armed()).toBeNull()
    await Bun.sleep(1200)
    expect(ticks).toBe(0)
    const id = h.store.createSession({ agent: "fake" }).id
    await h.service.invoke("message.send", { sessionId: id, text: "later", fireAt: Date.now() + 600 }, "1")
    expect(armed()).not.toBeNull()
    await waitFor(() => h.store.listMessages(id).some((row) => row.text === "later"), 3000)
    expect(ticks).toBe(1)
    expect(armed()).toBeNull()
    h.service.stopScheduler()
  })
})

describe("session archive process release", () => {
  test("session.patch { archived: true } calls adapter.release(id) only when idle", async () => {
    const released: string[] = []
    const g = gated()
    const adapter: AgentAdapter = {
      ...g.adapter,
      release: (id) => { released.push(id) },
    }
    const h = harness(adapter)
    const created = await h.service.invoke("session.create", { title: "arch" }, "c1")
    const id = (created.result as { session: { id: string } }).session.id

    // Active turn: archiving does NOT release mid-turn.
    await h.service.invoke("message.send", { sessionId: id, text: "busy" }, "m1")
    await waitFor(() => h.store.getSession(id)?.status === "running")
    await h.service.invoke("session.patch", { id, archived: true }, "a1")
    expect(released).toEqual([])

    // Unarchive, finish turn cleanly, then archive while idle: adapter.release(id) runs immediately.
    await h.service.invoke("session.patch", { id, archived: false }, "u1")
    g.release()
    await waitFor(() => h.idle(id) >= 1)
    await h.service.invoke("session.patch", { id, archived: true }, "a2")
    expect(released).toEqual([id])
  })

  test("session.clear removes stored turn_changes rows and on-disk turn-snapshots directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-clear-snaps-"))
    const dbPath = join(dir, "rudder.sqlite")
    const store = new Store(dbPath)
    const service = new SessionService(store, createFakeAdapter(), () => {})
    try {
      const created = await service.invoke("session.create", { title: "clr" }, "c1")
      const id = (created.result as { session: { id: string } }).session.id
      const userMsg = store.insertMessage({ id: "u1", session_id: id, kind: "text", role: "user", text: "hi", created_at: Date.now() })
      const turn = store.createTurn(id, userMsg.id)
      store.putTurnChanges({
        turnId: turn.id,
        sessionId: id,
        source: "git",
        root: dir,
        startedAt: 1,
        endedAt: 2,
        files: [],
        approx: false,
      })
      const snapDir = join(dir, "turn-snapshots", createHash("sha256").update(id).digest("hex"), "turn-1")
      mkdirSync(snapDir, { recursive: true })
      writeFileSync(join(snapDir, "dummy.pack"), "abc")

      expect(store.getTurnChanges(turn.id)).not.toBeNull()
      expect(existsSync(snapDir)).toBe(true)

      const cleared = await service.invoke("session.clear", { id }, "clr1")
      expect(cleared.type).toBe("result")
      expect(store.getTurnChanges(turn.id)).toBeNull()
      expect(existsSync(join(dir, "turn-snapshots", createHash("sha256").update(id).digest("hex")))).toBe(false)
    } finally {
      await service.shutdown()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("model normalization and cross-model cleanup", () => {
  test("session.patch clears unsupported effort/contextWindow on model switch, normalizes flattened ids, and guards effort races", async () => {
    const models = [
      { id: "model-a", label: "Model A", efforts: ["low", "xhigh"], contextWindows: [200_000] },
      { id: "model-b", label: "Model B", efforts: ["low", "high"], contextWindows: [128_000] },
    ]
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const adapter: AgentAdapter = {
      ...createFakeAdapter(),
      spec: { ...FAKE_SPEC, id: "agy" },
      listModels: async () => models,
      normalizeModelSelection: (model, effort, catalog) => {
        if (model === "model-b-high" && catalog?.some((m) => m.id === "model-b")) {
          return { model: "model-b", effort: effort && ["low", "high"].includes(effort) ? effort : "high", changed: true }
        }
        return undefined
      },
    }
    const h = harness(adapter)
    const created = await h.service.invoke("session.create", {
      agent: "agy",
      model: "model-b-high",
      clientRequestId: "11111111-1111-4111-8111-111111111111",
    }, "c1", { deviceKey: "dev-1" })
    const id = (created.result as { session: { id: string; model: string; effort: string } }).session.id
    expect((created.result as { session: { model: string; effort: string } }).session).toMatchObject({
      model: "model-b",
      effort: "high",
    })
    // Replaying the same clientRequestId with raw params stays idempotent.
    const replay = await h.service.invoke("session.create", {
      agent: "agy",
      model: "model-b-high",
      clientRequestId: "11111111-1111-4111-8111-111111111111",
    }, "c2", { deviceKey: "dev-1" })
    expect((replay.result as { session: { id: string } }).session.id).toBe(id)

    // Switch to model-a with xhigh effort + 200k window, then to model-b: xhigh and 200k are cleared.
    await h.service.invoke("session.patch", { id, model: "model-a", effort: "xhigh", contextWindow: 200_000 }, "p1")
    const switched = await h.service.invoke("session.patch", { id, model: "model-b" }, "p2")
    expect((switched.result as { session: { model: string; effort: string; contextWindow?: number | null } }).session).toMatchObject({
      model: "model-b",
      effort: "",
    })
    expect(h.store.getSession(id)?.context_window).toBeNull()

    // Concurrent effort change while session.patch waits on catalog lookup yields conflict.
    const h2 = harness({
      ...createFakeAdapter(),
      spec: { ...FAKE_SPEC, id: "agy-race" },
      listModels: async () => {
        entered.resolve()
        await release.promise
        return models
      },
    })
    const raceId = h2.store.createSession({ agent: "agy-race", model: "model-a", effort: "low" }).id
    const racing = h2.service.invoke("session.patch", { id: raceId, model: "model-b" }, "p4")
    await entered.promise
    h2.store.patchSession(raceId, { effort: "xhigh" })
    release.resolve()
    expect((await racing).error?.code).toBe("conflict")
    expect(h2.store.getSession(raceId)?.effort).toBe("xhigh")
  })

  test("turn orchestrator self-heals flattened ids pre-launch and via selectionNormalized without conflict", async () => {
    const seen: Array<{ model?: string; effort?: string }> = []
    const catalog = [
      { id: "base", label: "Base", efforts: ["low", "medium"] },
      { id: "mid", label: "Mid", efforts: ["medium"] },
    ]
    const adapter: AgentAdapter = {
      ...createFakeAdapter(),
      spec: { ...FAKE_SPEC, id: "agy" },
      listModels: async () => catalog,
      normalizeModelSelection: (model, effort, list) => {
        if (model === "base-medium" && list?.some((m) => m.id === "base")) {
          return { model: "base", effort: effort || "medium", changed: true }
        }
        return undefined
      },
      reply: async (_text, ctx) => {
        seen.push({ model: ctx.model, effort: ctx.effort })
        if (ctx.model === "mid") {
          await ctx.emit({ type: "selectionNormalized", model: "base", effort: "low" })
        }
        ctx.assertLaunchCurrent?.()
        await ctx.emit({ type: "text", id: "t1", text: "ok" })
        await ctx.emit({ type: "lifecycle", phase: "terminal", terminalStatus: "completed" })
      },
    }
    const h = harness(adapter)
    h.store.setMeta("model_catalog:agy", JSON.stringify(catalog))
    const s1 = h.store.createSession({ agent: "agy", model: "base-medium", effort: "" }).id
    await h.service.invoke("message.send", { sessionId: s1, text: "go" }, "m1")
    await waitFor(() => h.idle(s1) >= 1)
    expect(seen[0]).toEqual({ model: "base", effort: "medium" })
    expect(h.store.getSession(s1)).toMatchObject({ model: "base", effort: "medium" })

    // Stale savedModelCatalog must NOT erase effort pre-launch before live catalog is loaded.
    const s2 = h.store.createSession({ agent: "agy", model: "mid", effort: "high" }).id
    await h.service.invoke("message.send", { sessionId: s2, text: "go2" }, "m2")
    await waitFor(() => h.idle(s2) >= 1)
    expect(seen[1]).toEqual({ model: "mid", effort: "high" })
    expect(h.store.getSession(s2)).toMatchObject({ model: "base", effort: "low" })

    // Once live catalog is in memory, unsupported cross-model effort IS stripped pre-launch.
    await h.service.invoke("models.list", { agent: "agy" }, "ml1")
    const s3 = h.store.createSession({ agent: "agy", model: "mid", effort: "high" }).id
    await h.service.invoke("message.send", { sessionId: s3, text: "go3" }, "m3")
    await waitFor(() => h.idle(s3) >= 1)
    expect(seen[2]).toEqual({ model: "mid", effort: undefined })
    expect(h.store.getSession(s3)).toMatchObject({ model: "base", effort: "low" })
  })
})
