import { describe, expect, test } from "bun:test"
import { createFakeAdapter } from "../adapter/fake"
import { SessionService } from "../session-service"
import { Store } from "../store"
import { SessionActorPool } from "./actor"

describe("SessionActorPool", () => {
  test("preserves strict FIFO execution order within a session and evicts when idle", async () => {
    const pool = new SessionActorPool()
    const observed: number[] = []
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        pool.enqueue("s-1", async () => {
          if (idx % 3 === 0) await Bun.sleep(2)
          observed.push(idx)
        }),
      ),
    )
    expect(observed).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(pool.metrics().activeActors).toBe(0)
    expect(pool.metrics().queuedCommands).toBe(0)
    expect(pool.metrics().processedCommands).toBe(12)
    expect(pool.metrics().rejectedCommands).toBe(0)
    await pool.close()
  })

  test("runs independent sessions concurrently without head-of-line blocking", async () => {
    const pool = new SessionActorPool()
    const gate = Promise.withResolvers<void>()
    const blocked = pool.enqueue("s-blocked", async () => {
      await gate.promise
      return "unblocked"
    })
    const fastSessions = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        pool.enqueue(`s-fast-${idx}`, async () => `ok-${idx}`),
      ),
    )
    expect(fastSessions).toEqual(Array.from({ length: 10 }, (_, idx) => `ok-${idx}`))
    expect(pool.metrics().activeActors).toBe(1)
    gate.resolve()
    expect(await blocked).toBe("unblocked")
    expect(pool.metrics().activeActors).toBe(0)
    await pool.close()
  })

  test("enforces bounded mailbox with busy error and tracks metrics", async () => {
    const pool = new SessionActorPool({ maxQueue: 3 })
    const gate = Promise.withResolvers<void>()
    const first = pool.enqueue("s-full", () => gate.promise)
    const queued = [
      pool.enqueue("s-full", () => 1),
      pool.enqueue("s-full", () => 2),
      pool.enqueue("s-full", () => 3),
    ]
    await expect(pool.enqueue("s-full", () => 4)).rejects.toMatchObject({ code: "busy" })
    const mid = pool.metrics()
    expect(mid.rejectedCommands).toBe(1)
    expect(mid.maxQueueDepth).toBe(3)
    expect(mid.queuedCommands).toBe(3)
    gate.resolve()
    expect(await Promise.all([first, ...queued])).toEqual([undefined, 1, 2, 3])
    expect(pool.metrics().activeActors).toBe(0)
    await pool.close()
  })

  test("gracefully rejects queued commands and awaits in-flight command on close", async () => {
    const pool = new SessionActorPool()
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    let finished = false

    const inflight = pool.enqueue("s-close", async () => {
      started.resolve()
      await finish.promise
      finished = true
      return "done"
    })
    const pending = pool.enqueue("s-close", () => "never")

    await started.promise
    const closing = pool.close()
    await expect(pending).rejects.toMatchObject({ code: "busy" })
    await expect(pool.enqueue("s-other", () => 1)).rejects.toMatchObject({ code: "busy" })
    expect(finished).toBe(false)
    finish.resolve()
    await closing
    expect(await inflight).toBe("done")
    expect(pool.metrics().closed).toBe(true)
    expect(pool.metrics().activeActors).toBe(0)
  })
})

describe("SessionService actor integration without turn deadlock", () => {
  test("interactive controls and session.delete succeed while turns are active or waiting on approval", async () => {
    const store = new Store(":memory:")
    const adapter = createFakeAdapter()
    const turnGate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    adapter.reply = async (_text, context) => {
      started.resolve()
      await new Promise<void>((resolve) => {
        if (context.signal.aborted) return resolve()
        context.signal.addEventListener("abort", () => resolve(), { once: true })
        void turnGate.promise.then(resolve)
      })
    }
    const service = new SessionService(store, adapter, () => {})
    const sessionA = store.createSession({ agent: "fake", title: "A" }).id
    const sessionB = store.createSession({ agent: "fake", title: "B" }).id
    try {
      expect((await service.invoke("message.send", { sessionId: sessionA, text: "long" }, "s1")).type).toBe("result")
      await started.promise

      // Simulate active permission & question requests on sessionA while turn runs.
      ;(service as unknown as {
        pendingPermissions: { set: (id: string, value: unknown) => void }
        pendingQuestions: { set: (id: string, value: unknown) => void }
      }).pendingPermissions.set("perm-1", {
        sessionId: sessionA,
        tool: "Bash",
        detail: "echo ok",
        options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
        risk: "safe",
        resolve: () => {},
      })
      ;(service as unknown as {
        pendingQuestions: { set: (id: string, value: unknown) => void }
      }).pendingQuestions.set("q-1", {
        sessionId: sessionA,
        questions: [{ header: "H", question: "Continue?", options: [{ label: "Yes", description: "go" }] }],
        firstKey: "Continue?",
        resolve: () => {},
      })

      const [perm, question, bgStop, steerCancel] = await Promise.all([
        service.invoke("permission.respond", { id: "perm-1", optionId: "allow" }, "p1"),
        service.invoke("question.respond", { id: "q-1", answers: { "Continue?": "Yes" } }, "q1"),
        service.invoke("background.stop", { sessionId: sessionA }, "bg1"),
        service.invoke("message.steer", { sessionId: sessionA, action: "cancel" }, "st1"),
      ])
      expect(perm.type).toBe("result")
      expect(question.type).toBe("result")
      expect(bgStop.type).toBe("result")
      expect(steerCancel.type).toBe("result")

      // session.delete during an active turn on sessionB also completes without deadlocking.
      const gateB = Promise.withResolvers<void>()
      adapter.reply = async (_text, context) => {
        gateB.resolve()
        await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }))
      }
      expect((await service.invoke("message.send", { sessionId: sessionB, text: "run B" }, "sb1")).type).toBe("result")
      await gateB.promise
      const del = await service.invoke("session.delete", { id: sessionB }, "delB")
      expect(del.type).toBe("result")
      expect(service.actorMetrics().activeActors).toBe(0)
      expect(service.actorMetrics().processedCommands).toBeGreaterThanOrEqual(6)
    } finally {
      turnGate.resolve()
      await service.shutdown(50)
    }
  })

  test("rejects session.patch and session.fork with busy while exclusive session mutation is in flight", async () => {
    const store = new Store(":memory:")
    const adapter = createFakeAdapter()
    const service = new SessionService(store, adapter, () => {})
    const sessionId = store.createSession({ agent: "fake", title: "Original" }).id
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    service.turnSettled = async () => {
      entered.resolve()
      await release.promise
    }
    try {
      const clearTask = service.invoke("session.clear", { id: sessionId }, "clear-1")
      await entered.promise
      const [patchRes, forkRes] = await Promise.all([
        service.invoke("session.patch", { id: sessionId, title: "ShouldReject" }, "patch-1"),
        service.invoke("session.fork", { id: sessionId, title: "ForkReject" }, "fork-1"),
      ])
      expect(patchRes.error?.code).toBe("busy")
      expect(forkRes.error?.code).toBe("busy")
      expect(store.getSession(sessionId)?.title).toBe("Original")
      release.resolve()
      expect((await clearTask).type).toBe("result")
    } finally {
      release.resolve()
      await service.shutdown(50)
    }
  })
})
