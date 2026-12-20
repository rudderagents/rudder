import { describe, expect, test } from "bun:test"
import { type AgentEvent, ToolOutputThrottle } from "../types"
import { abortableSleep, raceTimeout, signalProcessGroup } from "./process-utils"

describe("adapter/core/process-utils", () => {
  test("abortableSleep resolves immediately when pre-aborted or aborted early", async () => {
    const pre = new AbortController()
    pre.abort()
    expect(await abortableSleep(5_000, pre.signal)).toBe(true)

    const ctrl = new AbortController()
    const started = Date.now()
    setTimeout(() => ctrl.abort(), 10)
    expect(await abortableSleep(5_000, ctrl.signal)).toBe(true)
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  test("abortableSleep returns false when timer expires normally", async () => {
    const ctrl = new AbortController()
    expect(await abortableSleep(5, ctrl.signal)).toBe(false)
  })

  test("raceTimeout returns ok value before deadline and timeout on expiry", async () => {
    expect(await raceTimeout(Promise.resolve("fast"), 1_000)).toEqual({ status: "ok", value: "fast" })
    const never = new Promise<string>(() => {})
    expect(await raceTimeout(never, 5)).toEqual({ status: "timeout" })
  })

  test("signalProcessGroup returns false and invokes fallback when process group is absent", () => {
    let fallbackCalled = false
    const ok = signalProcessGroup(999_999_999, "SIGTERM", () => {
      fallbackCalled = true
    })
    expect(fallbackCalled).toBe(true)
    expect(ok).toBe(true)

    const failed = signalProcessGroup(999_999_999, "SIGTERM", () => {
      throw new Error("no such pid")
    })
    expect(failed).toBe(false)
  })

  test("ToolOutputThrottle coalesces running chunks within window and flushes metadata/terminal updates immediately", async () => {
    const emitted: Array<Extract<AgentEvent, { type: "tool" }>> = []
    const throttle = new ToolOutputThrottle((event) => emitted.push(event), 40)
    try {
      const base: Extract<AgentEvent, { type: "tool" }> = {
        type: "tool",
        id: "tool-1",
        tool: "Bash",
        title: "Run tests",
        kind: "execute",
        detail: "bun test",
        status: "running",
      }
      // First chunk emits immediately.
      throttle.emit({ ...base, output: "chunk-1" })
      expect(emitted).toHaveLength(1)
      expect(emitted[0]?.output).toBe("chunk-1")

      // Rapid subsequent chunks with same metadata coalesce to one trailing emit with latest output.
      throttle.emit({ ...base, output: "chunk-2" })
      throttle.emit({ ...base, output: "chunk-3" })
      expect(emitted).toHaveLength(1)
      await Bun.sleep(60)
      expect(emitted).toHaveLength(2)
      expect(emitted[1]?.output).toBe("chunk-3")

      // Metadata change emits immediately instead of waiting for window.
      throttle.emit({ ...base, detail: "bun test --watch", output: "chunk-4" })
      expect(emitted).toHaveLength(3)
      expect(emitted[2]?.detail).toBe("bun test --watch")

      // Pending throttled chunk is replaced immediately by terminal outcome without stale trailing emit.
      throttle.emit({ ...base, detail: "bun test --watch", output: "chunk-5" })
      throttle.emit({ ...base, detail: "bun test --watch", status: "completed", exitCode: 0, output: "final" })
      expect(emitted).toHaveLength(4)
      expect(emitted[3]).toMatchObject({ status: "completed", exitCode: 0, output: "final" })
      await Bun.sleep(60)
      expect(emitted).toHaveLength(4)

      // dispose() cancels pending trailing emission.
      throttle.emit({ ...base, id: "tool-2", output: "start" })
      throttle.emit({ ...base, id: "tool-2", output: "queued" })
      throttle.dispose()
      await Bun.sleep(60)
      expect(emitted).toHaveLength(5)
    } finally {
      throttle.dispose()
    }
  })
})
