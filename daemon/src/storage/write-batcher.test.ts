import { describe, expect, test } from "bun:test"
import { FAKE_SPEC } from "../adapter/fake"
import type { AgentAdapter } from "../adapter/types"
import { SessionService } from "../session-service"
import { type MessageRow, Store } from "../store"
import { isWriteBatcherEnabled, WriteBatcher } from "./write-batcher"

describe("WriteBatcher", () => {
  test("coalesces repeated quiet writes per block and merges 10 concurrent sessions into minimal transactions (>= 70% reduction)", async () => {
    const store = new Store(":memory:")
    let topLevelTx = 0
    let depth = 0
    const origTx = store.transaction.bind(store)
    store.transaction = (<T>(fn: () => T): T => {
      if (depth === 0) topLevelTx += 1
      depth += 1
      try {
        return origTx(fn)
      } finally {
        depth -= 1
      }
    }) as typeof store.transaction

    const sessions = Array.from({ length: 10 }, (_, i) => store.createSession({ title: `S${i}`, agent: "claude" }))
    // Seed initial seq/row outside batcher measurement (simulating first insert establishing seq).
    const initialRows = sessions.map((s) =>
      store.insertMessage({
        id: `${s.id}-b1`,
        session_id: s.id,
        kind: "text",
        role: "assistant",
        text: "init",
        created_at: 1000,
      }, { quiet: true }),
    )
    topLevelTx = 0

    const savedById = new Map<string, MessageRow>()
    const batcher = new WriteBatcher(store, { windowMs: 30, maxBatchWrites: 500 })

    // 10 sessions x 20 quiet updates = 200 updates
    const totalUpdates = 200
    for (let step = 1; step <= 20; step++) {
      for (let sIdx = 0; sIdx < sessions.length; sIdx++) {
        const s = sessions[sIdx]!
        const row = initialRows[sIdx]!
        batcher.queueQuietMessage(
          s.id,
          {
            id: row.id,
            session_id: s.id,
            kind: "text",
            role: "assistant",
            text: `stream step ${step}`,
            payload: null,
            created_at: row.created_at,
          },
          {
            onSaved: (saved) => savedById.set(row.id, saved),
          },
        )
      }
    }

    await Bun.sleep(60)
    const stats = batcher.metrics()
    expect(stats.enqueued).toBe(totalUpdates)
    expect(stats.coalesced).toBe(totalUpdates - sessions.length)
    expect(stats.transactions).toBe(1)
    expect(topLevelTx).toBeLessThanOrEqual(2)
    const reduction = (totalUpdates - topLevelTx) / totalUpdates
    expect(reduction).toBeGreaterThanOrEqual(0.7)

    for (const s of sessions) {
      const rows = store.listMessages(s.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]!.text).toBe("stream step 20")
      expect(savedById.get(`${s.id}-b1`)?.text).toBe("stream step 20")
    }

    batcher.close()
    store.close()
  })

  test("flush(sessionId) flushes only the target session synchronously while discardSession drops pending writes", async () => {
    const store = new Store(":memory:")
    const s1 = store.createSession({ title: "S1", agent: "claude" })
    const s2 = store.createSession({ title: "S2", agent: "claude" })
    const r1 = store.insertMessage({ id: "m1", session_id: s1.id, kind: "text", role: "assistant", text: "a", created_at: 10 }, { quiet: true })
    const r2 = store.insertMessage({ id: "m2", session_id: s2.id, kind: "text", role: "assistant", text: "b", created_at: 10 }, { quiet: true })

    const batcher = new WriteBatcher(store, { windowMs: 5_000 })
    batcher.queueQuietMessage(s1.id, {
      id: r1.id,
      session_id: s1.id,
      kind: "text",
      role: "assistant",
      text: "flushed-s1",
      created_at: r1.created_at,
    })
    batcher.queueQuietMessage(s2.id, {
      id: r2.id,
      session_id: s2.id,
      kind: "text",
      role: "assistant",
      text: "pending-s2",
      created_at: r2.created_at,
    })

    batcher.flush(s1.id)
    expect(store.listMessages(s1.id)[0]!.text).toBe("flushed-s1")
    expect(store.listMessages(s2.id)[0]!.text).toBe("b")
    expect(batcher.pendingCount()).toBe(1)

    batcher.discardSession(s2.id)
    expect(batcher.pendingCount()).toBe(0)
    batcher.close()
    expect(store.listMessages(s2.id)[0]!.text).toBe("b")
    store.close()
  })

  test("isolates cross-session conflict items without aborting healthy writes in the same batch", () => {
    const store = new Store(":memory:")
    const s1 = store.createSession({ title: "Owner", agent: "claude" })
    const s2 = store.createSession({ title: "Hijacker", agent: "claude" })
    store.insertMessage({ id: "owned", session_id: s1.id, kind: "text", role: "assistant", text: "safe", created_at: 10 }, { quiet: true })
    store.insertMessage({ id: "healthy", session_id: s2.id, kind: "text", role: "assistant", text: "before", created_at: 10 }, { quiet: true })

    const batcher = new WriteBatcher(store, { windowMs: 1_000 })
    let conflicted = 0
    let healthySaved: string | undefined

    batcher.queueQuietMessage(
      s2.id,
      { id: "owned", session_id: s2.id, kind: "text", role: "assistant", text: "steal", created_at: 10 },
      {
        onConflict: () => {
          conflicted += 1
        },
      },
    )
    batcher.queueQuietMessage(
      s2.id,
      { id: "healthy", session_id: s2.id, kind: "text", role: "assistant", text: "after", created_at: 10 },
      {
        onSaved: (row) => {
          healthySaved = row.text
        },
      },
    )

    batcher.flush()
    expect(conflicted).toBe(1)
    expect(healthySaved).toBe("after")
    expect(store.listMessages(s2.id).find((m) => m.id === "healthy")?.text).toBe("after")
    expect(store.listMessages(s1.id)[0]!.text).toBe("safe")
    batcher.close()
    store.close()
  })

  test("respects RUDDER_WRITE_BATCHER=off passthrough and flushes remaining items on close()", () => {
    const prev = process.env.RUDDER_WRITE_BATCHER
    const store = new Store(":memory:")
    const s = store.createSession({ title: "Toggle", agent: "claude" })
    try {
      process.env.RUDDER_WRITE_BATCHER = "off"
      expect(isWriteBatcherEnabled()).toBe(false)
      const batcher = new WriteBatcher(store, { windowMs: 5_000 })
      batcher.queueQuietMessage(s.id, {
        id: "instant",
        session_id: s.id,
        kind: "text",
        role: "assistant",
        text: "immediate",
        created_at: 10,
      })
      expect(batcher.pendingCount()).toBe(0)
      expect(store.listMessages(s.id)[0]!.text).toBe("immediate")
      batcher.close()

      process.env.RUDDER_WRITE_BATCHER = "on"
      expect(isWriteBatcherEnabled()).toBe(true)
      const activeBatcher = new WriteBatcher(store, { windowMs: 5_000 })
      activeBatcher.queueQuietMessage(s.id, {
        id: "instant",
        session_id: s.id,
        kind: "text",
        role: "assistant",
        text: "flushed-on-close",
        created_at: 10,
      })
      expect(activeBatcher.pendingCount()).toBe(1)
      activeBatcher.close()
      expect(activeBatcher.pendingCount()).toBe(0)
      expect(store.listMessages(s.id)[0]!.text).toBe("flushed-on-close")
    } finally {
      if (prev === undefined) delete process.env.RUDDER_WRITE_BATCHER
      else process.env.RUDDER_WRITE_BATCHER = prev
      store.close()
    }
  })

  test("flushStream keeps retry timer and stream intact when writeBatcher.flush fails in settle and non-batch quiet paths", async () => {
    const store = new Store(":memory:")
    const adapter: AgentAdapter = { spec: { ...FAKE_SPEC, id: "s" }, reply: async () => {} }
    const service = new SessionService(store, adapter, () => {})
    try {
      const s = store.createSession({ title: "Retry Flush", agent: "s" })
      const ctx = Reflect.get(service, "ctx") as {
        streamText: (sessionId: string, id: string, text: string, notice: boolean) => void
        flushStream: (sessionId: string, mode?: "tick" | "timer" | "settle") => boolean
        dropStream: (sessionId: string) => void
        streams: Map<
          string,
          {
            lastFlush: number
            lastPersist: number
            persistTimer: ReturnType<typeof setTimeout> | null
            retryCount?: number
            retryAt?: number
            closing?: boolean
            blocks: Map<string, { unsaved?: boolean; text: string }>
          }
        >
        writeBatcher: WriteBatcher
      }

      // 1. Seed initial row with full preview so subsequent streamText queues into WriteBatcher (canBatchQuiet = true).
      const longBase = "a".repeat(200)
      const longDelta = `${longBase} queued delta text`
      ctx.streamText(s.id, "b1", longBase, false)
      const stream = ctx.streams.get(s.id)!
      expect(store.getMessage("b1")?.text).toBe(longBase)

      // Force next flush to be due and queue into WriteBatcher instead of skipping due to STREAM_FLUSH_MS / persistInterval.
      stream.lastFlush = 0
      stream.lastPersist = 0
      ctx.streamText(s.id, "b1", longDelta, false)
      expect(ctx.writeBatcher.pendingCount()).toBe(1)

      // Fail SQLite writes when WriteBatcher flushes inside dropStream -> flushStream(id, "settle") line 178.
      store.db.exec(`CREATE TRIGGER fail_b1_update BEFORE UPDATE ON messages
        WHEN NEW.id = 'b1' BEGIN SELECT RAISE(ABORT, 'disk_full_fixture'); END`)
      ctx.dropStream(s.id)

      expect(stream.retryCount).toBe(1)
      expect(stream.persistTimer).not.toBeNull()
      expect(ctx.streams.has(s.id)).toBe(true)
      expect(stream.blocks.get("b1")?.unsaved).toBe(true)

      // Drop trigger and let retry timer persist the unsaved block and discard the closing stream.
      store.db.exec("DROP TRIGGER fail_b1_update")
      const deadline = Date.now() + 2000
      while (ctx.streams.has(s.id) && Date.now() < deadline) await Bun.sleep(10)
      expect(ctx.streams.has(s.id)).toBe(false)
      expect(store.getMessage("b1")?.text).toBe(longDelta)

      // 2. Non-batch quiet path (line 268): b2 queues quietly while b3 has no row yet (canBatchQuiet = false).
      const s2 = store.createSession({ title: "Retry NonBatch", agent: "s" })
      const b2Base = "b".repeat(200)
      const b2Updated = `${b2Base} updated`
      ctx.streamText(s2.id, "b2", b2Base, false)
      const stream2 = ctx.streams.get(s2.id)!
      stream2.lastFlush = 0
      stream2.lastPersist = 0
      ctx.streamText(s2.id, "b2", b2Updated, false)
      expect(ctx.writeBatcher.pendingCount()).toBe(1)

      // Add a new block b3 (no row yet -> canBatchQuiet = false, enters line 268 writeBatcher.flush before tx).
      stream2.blocks.set("b3", { text: "new block" } as never)
      const b3Block = stream2.blocks.get("b3")! as unknown as {
        id: string
        kind: string
        text: string
        notice: boolean
        createdAt: number
        dirty: boolean
      }
      b3Block.id = "b3"
      b3Block.kind = "text"
      b3Block.notice = false
      b3Block.createdAt = Date.now()
      b3Block.dirty = true

      let topLevelTx = 0
      let depth = 0
      const origTx = store.transaction.bind(store)
      store.transaction = (<T>(fn: () => T): T => {
        if (depth === 0) topLevelTx += 1
        depth += 1
        try {
          return origTx(fn)
        } finally {
          depth -= 1
        }
      }) as typeof store.transaction
      store.db.exec(`CREATE TRIGGER fail_b2_update BEFORE UPDATE ON messages
        WHEN NEW.id = 'b2' BEGIN SELECT RAISE(ABORT, 'batch_fail_fixture'); END`)

      expect(ctx.flushStream(s2.id, "tick")).toBe(false)
      expect(stream2.retryCount).toBe(1)
      expect(stream2.persistTimer).not.toBeNull()
      // writeBatcher.flush ran 1 top-level transaction; store.transaction at line 269 must NOT have run after it failed.
      expect(topLevelTx).toBe(1)
      expect(stream2.blocks.get("b2")?.unsaved).toBe(true)

      store.db.exec("DROP TRIGGER fail_b2_update")
      store.transaction = origTx
      const deadline2 = Date.now() + 2000
      while ((store.getMessage("b2")?.text !== b2Updated || store.getMessage("b3")?.text !== "new block") && Date.now() < deadline2) {
        await Bun.sleep(10)
      }
      expect(store.getMessage("b2")?.text).toBe(b2Updated)
      expect(store.getMessage("b3")?.text).toBe("new block")
    } finally {
      await service.shutdown()
      store.close()
    }
  })
})
