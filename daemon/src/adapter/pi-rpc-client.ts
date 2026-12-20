// `pi --mode rpc` framing: one JSON object per LF-terminated line each way. spawnLines splits on "\n" only and trims
// the trailing "\r", so a U+2028 / U+2029 inside a JSON string stays in its line (node's readline would split there).
// Commands carry `id` and are answered by `{type:"response", id, command, success, data|error}`; `prompt` is sent
// without an id and its answer is matched first-in, first-out. Everything else pi writes is an event.
import { AgentError, classifyAgentFailure } from "./agent-error"
import { errorMessage, isObject, str, type Json } from "./json"
import { createTimedWaiter, resolveRpcRequestOptions, RpcTimeoutError, type RpcRequestOptions } from "./jsonrpc"
import { redactSecrets } from "./redact"
import { spawnLines, type LineProcess } from "./stdio"

const REQUEST_MS = 20_000

export function piFailure(message: string): Error {
  const safe = redactSecrets(message)
  const info = classifyAgentFailure("pi", safe)
  return info ? new AgentError(safe, info) : new Error(safe)
}

type Waiter = { resolve: (frame: Json) => void; reject: (error: Error) => void }

/** A `prompt` answer: `success` false is pi refusing the prompt (compaction running, a parse error), not a failure. */
export type PromptAck = { success: boolean; error: string; data: Json }

export class PiRpc {
  readonly child: LineProcess
  private next = 0
  private readonly pending = new Map<string, Waiter>()
  private readonly prompts: Waiter[] = []
  failure?: Error
  onEvent?: (frame: Json) => void
  onFailure?: (error: Error) => void
  onTimeout?: (error: RpcTimeoutError) => void

  constructor(argv: string[], cwd: string, private readonly options: { requestTimeoutMs?: number } = {}) {
    this.child = spawnLines(argv, { cwd, env: process.env, onLine: (line) => this.receive(line) })
    void this.child.exited.then((code) => {
      const detail = this.child.stderrTail()
      this.fail(piFailure(`pi exited with code ${code}${detail ? `: ${detail}` : ""}`))
    })
  }

  get pid() {
    return this.child.pid
  }

  /** Resolves to the response `data` (an empty object when there is none); a `success: false` answer rejects. */
  request(type: string, fields: Json = {}, timeoutOrOptions: number | RpcRequestOptions = this.options.requestTimeoutMs ?? REQUEST_MS): Promise<Json> {
    if (this.failure) return Promise.reject(this.failure)
    const { timeoutMs, signal } = resolveRpcRequestOptions(timeoutOrOptions, this.options.requestTimeoutMs ?? REQUEST_MS)
    if (signal?.aborted) {
      const err = new RpcTimeoutError(type, timeoutMs ?? 0, true, `pi aborted ${type}`)
      this.onTimeout?.(err)
      return Promise.reject(err)
    }
    const id = `rudder-${++this.next}`
    return new Promise<Json>((resolve, reject) => {
      const waiter = createTimedWaiter<Json>({
        method: type,
        timeoutMs,
        signal,
        timeoutMessage: (ms) => `pi ${type} did not answer within ${ms / 1000} s`,
        abortMessage: () => `pi aborted ${type}`,
        onTimeout: (err) => this.onTimeout?.(err),
        onCancel: () => this.pending.delete(id),
        resolve: (frame) => {
          if (frame.success === true) resolve(isObject(frame.data) ? frame.data : {})
          else reject(piFailure(`pi ${type}: ${str(frame.error) || "the command failed"}`))
        },
        reject,
      })
      this.pending.set(id, waiter)
      this.send({ type, ...fields, id })
    })
  }

  prompt(fields: Json): Promise<PromptAck> {
    if (this.failure) return Promise.reject(this.failure)
    return new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.retirePromptStream(new Error(`pi prompt did not answer within ${REQUEST_MS / 1000} s`))
      }, REQUEST_MS)
      this.prompts.push({
        resolve: (frame) => { clearTimeout(timer); resolve(frame) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      this.send({ type: "prompt", ...fields })
    }).then((frame) => ({ success: frame.success === true, error: str(frame.error), data: isObject(frame.data) ? frame.data : {} }))
  }

  retirePromptStream(error: Error) {
    // The next untagged prompt ACK could belong to any abandoned waiter.
    this.fail(error)
    void this.close()
  }

  send(frame: Json) {
    this.child.write(JSON.stringify(frame))
  }

  private receive(line: string) {
    let frame: unknown
    try {
      frame = JSON.parse(line)
    } catch {
      // A stray non-JSON line (an extension printing to stdout) is not a protocol frame.
      return
    }
    if (!isObject(frame)) return
    if (frame.type === "response") {
      const id = typeof frame.id === "string" ? frame.id : undefined
      if (id) {
        const waiter = this.pending.get(id)
        this.pending.delete(id)
        waiter?.resolve(frame)
      } else if (frame.command === "prompt") {
        this.prompts.shift()?.resolve(frame)
      }
      return
    }
    try {
      this.onEvent?.(frame)
    } catch (error) {
      console.warn("rudderd: pi event handler failed:", errorMessage(error))
    }
  }

  private fail(error: Error) {
    if (this.failure) return
    this.failure = error
    for (const waiter of [...this.pending.values(), ...this.prompts.splice(0)]) waiter.reject(error)
    this.pending.clear()
    this.onFailure?.(error)
  }

  close() {
    return this.child.stop({ closeStdinFirst: true })
  }
}
