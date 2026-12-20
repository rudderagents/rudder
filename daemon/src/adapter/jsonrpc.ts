// Newline-delimited JSON-RPC 2.0 over a child's stdio, as ACP agents and `codex app-server` speak it.
import { errorMessage, isObject, type Json } from "./json"
import { spawnLines, type LineProcess } from "./stdio"

export type RpcId = number | string

export type RpcRequestOptions = {
  timeoutMs?: number
  signal?: AbortSignal
}

export class RpcTimeoutError extends Error {
  constructor(
    readonly method: string,
    readonly timeoutMs: number,
    readonly callerAborted: boolean,
    message: string,
  ) {
    super(message)
    this.name = "RpcTimeoutError"
  }
}

export function resolveRpcRequestOptions(
  timeoutOrOptions: number | RpcRequestOptions | undefined,
  defaultTimeoutMs: number | undefined,
): { timeoutMs: number | undefined; signal?: AbortSignal } {
  if (typeof timeoutOrOptions === "number") return { timeoutMs: timeoutOrOptions }
  return {
    timeoutMs: timeoutOrOptions?.timeoutMs === undefined ? defaultTimeoutMs : timeoutOrOptions.timeoutMs,
    signal: timeoutOrOptions?.signal,
  }
}

export function createTimedWaiter<T>(options: {
  method: string
  timeoutMs: number | undefined
  signal?: AbortSignal
  timeoutMessage: (ms: number) => string
  abortMessage: () => string
  onTimeout?: (error: RpcTimeoutError) => void
  onCancel: () => void
  resolve: (value: T) => void
  reject: (error: Error) => void
}): { resolve: (value: T) => void; reject: (error: Error) => void } {
  let settled = false
  let timer: Timer | undefined
  const cleanup = () => {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (options.signal) options.signal.removeEventListener("abort", onAbort)
  }
  const failTimeout = (callerAborted: boolean) => {
    if (settled) return
    settled = true
    options.onCancel()
    cleanup()
    const ms = options.timeoutMs ?? 0
    const err = new RpcTimeoutError(
      options.method,
      ms,
      callerAborted,
      callerAborted ? options.abortMessage() : options.timeoutMessage(ms),
    )
    options.onTimeout?.(err)
    options.reject(err)
  }
  const onAbort = () => failTimeout(true)
  if (options.timeoutMs) {
    timer = setTimeout(() => failTimeout(false), options.timeoutMs)
    timer.unref?.()
  }
  if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true })
  return {
    resolve(value) {
      if (settled) return
      settled = true
      cleanup()
      options.resolve(value)
    },
    reject(error) {
      if (settled) return
      settled = true
      cleanup()
      options.reject(error)
    },
  }
}

export class RpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

// Returned by onRequest to leave a server request unanswered (the server already resolved it).
export const NO_REPLY = Symbol("no reply")

export type RpcHandlers = {
  onNotification(method: string, params: unknown, meta?: unknown): void
  // Resolve to answer; throw RpcError (or anything) to send a JSON-RPC error.
  onRequest(method: string, params: unknown, id: RpcId): Promise<unknown>
  onClose(error: Error): void
}

export type RpcOptions = {
  cwd?: string
  env?: Record<string, string | undefined>
  // Used in error messages; defaults to command[0].
  name?: string
  // Timeout for request() calls that pass none; unset means none.
  defaultTimeoutMs?: number
  formatStderr?: (tail: string) => string
  // Defaults to spawnLines' cap.
  maxLineLength?: number
  // Notified whenever request() fails on timeout or caller AbortSignal.
  onTimeout?: (error: RpcTimeoutError) => void
}

export type Rpc = {
  // timeoutMs 0 waits forever.
  request<T = unknown>(method: string, params?: unknown, timeoutOrOptions?: number | RpcRequestOptions): Promise<T>
  notify(method: string, params?: unknown): void
  readonly pid: number
  readonly closed: boolean
  close(): Promise<void>
}

type Pending = { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }

function lastLines(tail: string) {
  return tail.trim().split("\n").slice(-3).join("\n")
}

export function spawnRpc(command: string[], handlers: RpcHandlers, options: RpcOptions = {}): Rpc {
  const name = options.name ?? command[0] ?? "agent"
  const pending = new Map<number, Pending>()
  let nextId = 1
  let closedError: Error | undefined
  // close() was called: the process is on its way out, so it takes no new work and counts as closed (a pool that
  // reused it in the meantime got its exit as the answer, MiMo R17).
  let stopping = false

  const send = (message: Json) => {
    if (!closedError && !stopping) proc.write(JSON.stringify({ jsonrpc: "2.0", ...message }))
  }

  const answer = async (id: RpcId, method: string, params: unknown) => {
    try {
      const result = await handlers.onRequest(method, params, id)
      if (result !== NO_REPLY) send({ id, result: result ?? null })
    } catch (error) {
      send({ id, error: { code: error instanceof RpcError ? error.code : -32603, message: errorMessage(error) } })
    }
  }

  const onLine = (line: string) => {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (!isObject(message)) return
    const id = message.id
    const method = typeof message.method === "string" ? message.method : undefined
    if (method && (typeof id === "number" || typeof id === "string")) return void answer(id, method, message.params)
    if (method) return handlers.onNotification(method, message.params, message._meta)
    // Responses to ids we never sent (Grok's "skills-reload") are dropped.
    const entry = typeof id === "number" ? pending.get(id) : undefined
    if (!entry) return
    pending.delete(id as number)
    if (isObject(message.error)) {
      const error = message.error
      const code = typeof error.code === "number" ? error.code : -32603
      const text = typeof error.message === "string" ? error.message : `${entry.method} failed`
      entry.reject(new RpcError(entry.method, code, text, error.data))
    } else {
      entry.resolve(message.result)
    }
  }

  const proc: LineProcess = spawnLines(command, {
    cwd: options.cwd,
    env: options.env,
    onLine,
    formatStderr: options.formatStderr ?? lastLines,
    maxLineLength: options.maxLineLength,
  })

  const shutdown = (error: Error) => {
    if (closedError) return
    closedError = error
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
    handlers.onClose(error)
  }

  void proc.exited.then((code) => {
    const tail = proc.stderrTail()
    shutdown(new Error(`${name} exited (code ${code})${tail ? `: ${tail}` : ""}`))
  })

  return {
    pid: proc.pid,
    get closed() {
      return closedError !== undefined || stopping
    },
    request<T>(method: string, params?: unknown, timeoutOrOptions?: number | RpcRequestOptions) {
      if (closedError || stopping) return Promise.reject(new Error(closedError?.message ?? `${name} stopped`))
      const { timeoutMs, signal } = resolveRpcRequestOptions(timeoutOrOptions, options.defaultTimeoutMs)
      if (signal?.aborted) {
        const err = new RpcTimeoutError(method, timeoutMs ?? 0, true, `${name} aborted ${method}`)
        options.onTimeout?.(err)
        return Promise.reject(err)
      }
      if (nextId >= Number.MAX_SAFE_INTEGER) nextId = 1
      const id = nextId++
      return new Promise<T>((resolve, reject) => {
        const waiter = createTimedWaiter<unknown>({
          method,
          timeoutMs,
          signal,
          timeoutMessage: (ms) => `${name} did not answer ${method} within ${ms} ms`,
          abortMessage: () => `${name} aborted ${method}`,
          onTimeout: options.onTimeout,
          onCancel: () => pending.delete(id),
          resolve: resolve as (value: unknown) => void,
          reject,
        })
        pending.set(id, { method, ...waiter })
        send({ id, method, params })
      })
    },
    notify(method: string, params?: unknown) {
      send({ method, params })
    },
    // Resolves once the process is gone (SIGTERM, then SIGKILL), so its files are free for other writers.
    async close() {
      stopping = true
      await proc.stop()
      shutdown(new Error(`${name} stopped`))
    },
  }
}
