import { expect, test } from "bun:test"
import { RpcTimeoutError, spawnRpc } from "./jsonrpc"

// A process that takes a while to exit on SIGTERM, as MiMo Code does.
const SLOW_EXIT = `process.on("SIGTERM", () => setTimeout(() => process.exit(143), 300)); setInterval(() => {}, 1000)`
const HANG = `setInterval(() => {}, 1000)`

test("close() marks the process closed at once: nothing reuses one that is being stopped", async () => {
  const rpc = spawnRpc([process.execPath, "-e", SLOW_EXIT], { onRequest: async () => undefined, onNotification: () => {}, onClose: () => {} })
  await Bun.sleep(100)
  const closing = rpc.close()
  expect(rpc.closed).toBe(true)
  await expect(rpc.request("session/new", {})).rejects.toThrow()
  await closing
})

test("request rejects with RpcTimeoutError and notifies onTimeout when server hangs", async () => {
  const timeouts: RpcTimeoutError[] = []
  const rpc = spawnRpc(
    [process.execPath, "-e", HANG],
    { onRequest: async () => undefined, onNotification: () => {}, onClose: () => {} },
    { onTimeout: (error) => timeouts.push(error) },
  )
  try {
    let caught: unknown
    try {
      await rpc.request("session/list", {}, 60)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(RpcTimeoutError)
    const err = caught as RpcTimeoutError
    expect(err.method).toBe("session/list")
    expect(err.timeoutMs).toBe(60)
    expect(err.callerAborted).toBe(false)
    expect(err.message).toContain("within 60 ms")
    expect(timeouts).toEqual([err])
  } finally {
    await rpc.close()
  }
})

test("caller AbortSignal rejects immediately with RpcTimeoutError(callerAborted: true)", async () => {
  const timeouts: RpcTimeoutError[] = []
  const rpc = spawnRpc(
    [process.execPath, "-e", HANG],
    { onRequest: async () => undefined, onNotification: () => {}, onClose: () => {} },
    { onTimeout: (error) => timeouts.push(error) },
  )
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error("handoff timed out")), 40)
  try {
    let caught: unknown
    const started = Date.now()
    try {
      await rpc.request("session/list", {}, { timeoutMs: 10_000, signal: controller.signal })
    } catch (error) {
      caught = error
    }
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(caught).toBeInstanceOf(RpcTimeoutError)
    const err = caught as RpcTimeoutError
    expect(err.method).toBe("session/list")
    expect(err.callerAborted).toBe(true)
    expect(timeouts).toEqual([err])

    // Already-aborted signal rejects synchronously without waiting.
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(rpc.request("session/load", {}, { signal: preAborted.signal })).rejects.toBeInstanceOf(RpcTimeoutError)
    expect(timeouts).toHaveLength(2)
  } finally {
    await rpc.close()
  }
})
