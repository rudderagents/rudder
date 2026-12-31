// `opencode serve` as a child process plus its HTTP / SSE client: the transport under the opencode adapter.
// One server serves one working directory (every request names it in `x-opencode-directory`), so the caller keys
// servers by cwd (the adapter keeps the map); this module does not pool.
import { randomBytes } from "node:crypto"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { copyError, phoneCopy } from "../phone-copy"
import { defaultDataDir } from "../platform"
import { killTree, planSpawn } from "../platform/spawn"
import { signalProcessGroup } from "./core/process-utils"
import { isObject, type Json } from "./json"
import { RpcTimeoutError } from "./jsonrpc"
import { redactSecrets } from "./redact"
import { compareVersions, firstSemver, resolvedBinaryCached } from "./version"

export const OPENCODE_MIN_VERSION = "1.14.19"

/** Accepts only the exact loopback HTTP origin we bound `opencode serve` to, rejecting forged stdout/stderr URLs. */
export function parseLoopbackListenUrl(raw: string, expectedPort: number): string | null {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (
    parsed.protocol !== "http:"
    || parsed.hostname !== "127.0.0.1"
    || parsed.port !== String(expectedPort)
    || parsed.pathname !== "/"
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.search !== ""
    || parsed.hash !== ""
  ) {
    return null
  }
  return `http://127.0.0.1:${expectedPort}`
}

const LISTEN_RE = /server listening on\s+(https?:\/\/\S+)/i
const BUSY_RE = /SQLITE_BUSY|database is locked/i
const LISTEN_TIMEOUT_MS = 30_000
const HEALTH_TIMEOUT_MS = 5_000
const BUSY_RETRIES = 3
const BUSY_RETRY_MS = 250
const TERM_GRACE_MS = 1_000
const KILL_WAIT_MS = 1_000
const DRAIN_MS = 500
const STDERR_MAX = 4_000
export const REQUEST_TIMEOUT_MS = 15_000

export type OpencodeEvent = { type: string; properties: Json }

export type OpencodeServerOptions = {
  cwd: string
  // Added over process.env; `OPENCODE_CONFIG_CONTENT` defaults to "{}" and `OPENCODE_ENABLE_QUESTION_TOOL` to "1".
  env: Record<string, string>
  // Launch prefix, e.g. ["opencode"]; `serve --hostname=127.0.0.1 --port=<free>` is appended.
  command: string[]
  // Where each live server's pid record is kept (default `<RUDDER_HOME>/opencode-servers`), see sweepLeftovers().
  registryDir?: string
  requestTimeoutMs?: number
}

type ServerRecord = { pid: number; port: number; owner: number }

function defaultRegistryDir(): string {
  return join(process.env.RUDDER_HOME ?? defaultDataDir(), "opencode-servers")
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: it exists, just not ours to signal.
    return (error as { code?: string }).code === "EPERM"
  }
}

const PS_BATCH_TIMEOUT_MS = 3_000

async function batchCommandLines(pids: readonly number[]): Promise<Map<number, string>> {
  const result = new Map<number, string>()
  if (pids.length === 0) return result
  const proc = Bun.spawn(["ps", "-o", "pid=,command=", "-p", pids.join(",")], { stdout: "pipe", stderr: "ignore" })
  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL")
    } catch {}
  }, PS_BATCH_TIMEOUT_MS)
  timer.unref?.()
  try {
    const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    if (code > 1) return result
    for (const line of text.split("\n")) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line)
      if (match) result.set(Number(match[1]), match[2]!.trim())
    }
    return result
  } catch {
    return result
  } finally {
    clearTimeout(timer)
  }
}

const swept = new Map<string, Promise<void>>()

/**
 * `opencode serve` runs detached (its own process group), so a rudderd that is SIGKILLed or crashes leaves it running.
 * Every server gets a record `<registry>/<pid>.json` (removed on close); the first start in a process kills the groups
 * of records whose rudderd is gone, but only while the pid is still an `opencode … serve … --port=<recorded port>`
 * (a recycled pid running something else is left alone). Records of a live rudderd (another RUDDER_HOME user, a test
 * run beside the resident daemon) are not touched.
 */
export function sweepLeftovers(dir: string): Promise<void> {
  let pending = swept.get(dir)
  if (!pending) {
    pending = sweep(dir)
    swept.set(dir, pending)
  }
  return pending
}

async function sweep(dir: string): Promise<void> {
  if (process.platform === "win32") return
  let names: string[]
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json"))
  } catch {
    return
  }
  const stale: Array<{ file: string; record: ServerRecord }> = []
  for (const name of names) {
    const file = join(dir, name)
    let record: ServerRecord
    try {
      record = JSON.parse(await readFile(file, "utf8")) as ServerRecord
    } catch {
      await rm(file, { force: true }).catch(() => {})
      continue
    }
    // Our own pid in an old record means an earlier rudderd that had this pid: it is gone too.
    if (record.owner !== process.pid && alive(record.owner)) continue
    stale.push({ file, record })
  }
  if (stale.length === 0) return
  const livePids = [...new Set(stale.map((entry) => entry.record.pid).filter((pid) => alive(pid)))]
  const commands = await batchCommandLines(livePids)
  const doomed: number[] = []
  await Promise.all(
    stale.map(async ({ file, record }) => {
      const line = commands.get(record.pid) ?? ""
      if (/opencode/.test(line) && /\bserve\b/.test(line) && line.includes(`--port=${record.port}`)) doomed.push(record.pid)
      await rm(file, { force: true }).catch(() => {})
    }),
  )
  if (!doomed.length) return
  const signal = (sig: NodeJS.Signals) => {
    for (const pid of doomed) {
      signalProcessGroup(pid, sig)
    }
  }
  signal("SIGTERM")
  await Promise.all(doomed.map((pid) => untilGone(pid, TERM_GRACE_MS)))
  signal("SIGKILL")
  await Promise.all(doomed.map((pid) => untilGone(pid, KILL_WAIT_MS)))
}

class StartFailure extends Error {
  constructor(
    message: string,
    readonly busy: boolean,
    readonly copy?: ReturnType<typeof phoneCopy.agentStartFailed>,
  ) {
    super(message)
  }
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as { port: number }).port
      probe.close(() => resolve(port))
    })
  })
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

async function untilGone(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (groupAlive(pid)) {
    if (Date.now() >= end) return false
    await Bun.sleep(25)
  }
  return true
}

/** Writes `record` as `<dir>/<pid>.json`; a registry that cannot be written only loses the crash cleanup. */
async function writeRecord(dir: string, record: ServerRecord): Promise<string | undefined> {
  if (process.platform === "win32") return undefined
  const file = join(dir, `${record.pid}.json`)
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(file, JSON.stringify(record), { mode: 0o600 })
    return file
  } catch (error) {
    console.warn(`rudderd: could not record the opencode server pid in ${dir}: ${error instanceof Error ? error.message : error}`)
    return undefined
  }
}

const SSE_EVENT_MAX_BYTES = 8 * 1024 * 1024

/** Server-sent events: `data:` lines joined with "\n", events split by a blank line; CRLF and `:` comments tolerated; a malformed event is skipped. */
export async function* parseSse(chunks: AsyncIterable<Uint8Array>, maxBytes = SSE_EVENT_MAX_BYTES): AsyncGenerator<OpencodeEvent> {
  const decoder = new TextDecoder()
  let buffer = Buffer.alloc(0)
  let bytes = 0
  let lineBytes = 0
  let previousByte = 0
  let warned = false
  // One bad block must not end the stream (every live turn rides on it): drop it, warn once with a short excerpt.
  const skip = (data: string): undefined => {
    if (!warned) {
      warned = true
      console.warn(`rudderd: skipping a malformed opencode SSE event: ${data.slice(0, 200)}`)
    }
    return undefined
  }
  const parse = (block: string): OpencodeEvent | undefined => {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n")
    if (!data.trim()) return undefined
    let value: unknown
    try {
      value = JSON.parse(data)
    } catch {
      return skip(data)
    }
    if (!isObject(value) || typeof value.type !== "string") return skip(data)
    return { type: value.type, properties: isObject(value.properties) ? value.properties : {} }
  }
  const append = (part: Uint8Array) => {
    const next = bytes + part.byteLength
    if (next > maxBytes) throw new Error(`opencode SSE event exceeded ${maxBytes} bytes`)
    if (next > buffer.length) {
      const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(next, 4096, buffer.length * 2)))
      buffer.copy(grown, 0, 0, bytes)
      buffer = grown
    }
    buffer.set(part, bytes)
    bytes = next
  }
  const complete = () => {
    const text = decoder.decode(buffer.subarray(0, bytes)).replaceAll("\r\n", "\n")
    bytes = 0
    if (buffer.length > 256 * 1024) buffer = Buffer.allocUnsafe(4096)
    return parse(text)
  }
  for await (const chunk of chunks) {
    let start = 0
    for (let index = 0; index < chunk.length; index++) {
      const byte = chunk[index]!
      if (byte === 10) {
        if (lineBytes === 0 || (lineBytes === 1 && previousByte === 13)) {
          append(chunk.subarray(start, index))
          start = index + 1
          const event = complete()
          if (event) yield event
        }
        lineBytes = 0
      } else {
        lineBytes += 1
      }
      if (bytes + index - start + 1 > maxBytes) throw new Error(`opencode SSE event exceeded ${maxBytes} bytes`)
      previousByte = byte
    }
    append(chunk.subarray(start))
  }
  const last = complete()
  if (last) yield last
}

export class OpencodeServer {
  private closing: Promise<void> | undefined
  private readonly abort = new AbortController()
  onTimeout?: (error: RpcTimeoutError) => void

  private constructor(
    readonly url: string,
    readonly version: string,
    readonly pid: number,
    private readonly cwd: string,
    private readonly child: ReturnType<typeof Bun.spawn>,
    private readonly authorization: string,
    private readonly record: string | undefined,
    private readonly defaultTimeoutMs: number = REQUEST_TIMEOUT_MS,
  ) {}

  static async start(opts: OpencodeServerOptions): Promise<OpencodeServer> {
    await sweepLeftovers(opts.registryDir ?? defaultRegistryDir())
    for (let attempt = 0; ; attempt++) {
      try {
        return await OpencodeServer.launch(opts)
      } catch (error) {
        if (error instanceof StartFailure) {
          if (error.busy && attempt < BUSY_RETRIES) {
            await Bun.sleep(BUSY_RETRY_MS)
            continue
          }
          throw error.copy ? copyError(error.copy) : error
        }
        throw error
      }
    }
  }

  private static async launch(opts: OpencodeServerOptions): Promise<OpencodeServer> {
    const bin = opts.command[0] ?? "opencode"
    const port = await freePort()
    // `opencode serve` on 127.0.0.1 answers any local process; a per-server password (HTTP Basic, user "opencode")
    // keeps other users and programs on this computer out (t3code OpenCodeRuntime does the same).
    const password = randomBytes(24).toString("base64url")
    const authorization = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`
    const env = {
      ...process.env,
      OPENCODE_CONFIG_CONTENT: "{}",
      OPENCODE_ENABLE_QUESTION_TOOL: "1",
      ...opts.env,
      OPENCODE_SERVER_PASSWORD: password,
    }
    const plan = planSpawn([...opts.command, "serve", "--hostname=127.0.0.1", `--port=${port}`], env)
    let child: ReturnType<typeof Bun.spawn>
    try {
      child = Bun.spawn(plan.argv, {
        cwd: opts.cwd,
        env: plan.env ?? env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: process.platform !== "win32",
        ...plan.options,
      })
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === "ENOENT" && !resolvedBinaryCached(bin)) throw copyError(phoneCopy.commandMissing(bin))
      throw copyError(phoneCopy.agentStartFailed("opencode", `${error instanceof Error ? error.message : error} (cwd ${opts.cwd})`))
    }
    const record = await writeRecord(opts.registryDir ?? defaultRegistryDir(), { pid: child.pid, port, owner: process.pid })

    // Both pipes stay drained for the server's whole life, or it blocks on a full pipe.
    let output = ""
    let stderr = ""
    let listening: (url: string) => void = () => {}
    const ready = new Promise<string>((resolve) => {
      listening = resolve
    })
    const drain = async (stream: ReadableStream<Uint8Array>, isErr: boolean) => {
      const decoder = new TextDecoder()
      let listenBuf = ""
      let seen = false
      for await (const chunk of stream) {
        const text = decoder.decode(chunk, { stream: true })
        if (isErr) stderr = (stderr + text).slice(-STDERR_MAX)
        output = (output + text).slice(-STDERR_MAX)
        if (!seen) {
          listenBuf = (listenBuf + text).slice(-STDERR_MAX)
          while (!seen) {
            const match = LISTEN_RE.exec(listenBuf)
            if (!match) break
            const verified = parseLoopbackListenUrl(match[1] as string, port)
            if (verified) {
              seen = true
              listening(verified)
            } else {
              // Ignore forged URLs (e.g. from workspace plugins) without aborting readiness detection.
              listenBuf = listenBuf.slice(match.index + match[0].length)
            }
          }
        }
      }
    }
    const drained = Promise.all([drain(child.stdout as ReadableStream<Uint8Array>, false), drain(child.stderr as ReadableStream<Uint8Array>, true)]).catch(() => {})
    const exited = child.exited.then(async (code) => {
      await Promise.race([drained, Bun.sleep(DRAIN_MS)])
      return code
    })

    const stop = async () => {
      signalProcessGroup(child.pid, "SIGKILL")
      await Promise.race([exited, Bun.sleep(KILL_WAIT_MS)])
      if (record) await rm(record, { force: true })
    }
    const fail = async (reason: string, copy = true): Promise<never> => {
      await stop()
      const tail = redactSecrets(stderr.trim() || output.trim())
      const detail = tail ? `${reason}: ${tail}` : reason
      throw new StartFailure(detail, BUSY_RE.test(stderr), copy ? phoneCopy.agentStartFailed("opencode", detail) : undefined)
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      ready.then((url) => ({ url })),
      exited.then((code) => ({ code })),
      new Promise<{ timeout: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timeout: true }), LISTEN_TIMEOUT_MS)
      }),
    ])
    clearTimeout(timer)
    if ("code" in outcome) return fail(`opencode exited early (code ${outcome.code})`)
    if ("timeout" in outcome) return fail(`opencode did not start listening within ${LISTEN_TIMEOUT_MS / 1000} s`)

    const url = parseLoopbackListenUrl(outcome.url, port)
    if (!url) return fail(`opencode reported unexpected listen URL "${redactSecrets(outcome.url)}"`)
    let version: string
    try {
      const res = await fetch(`${url}/global/health`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        headers: { "x-opencode-directory": encodeURIComponent(opts.cwd), authorization },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as { healthy?: unknown; version?: unknown }
      if (body.healthy === false || typeof body.version !== "string") throw new Error(`unexpected health reply ${JSON.stringify(body).slice(0, 200)}`)
      version = body.version
    } catch (error) {
      return fail(`opencode /global/health failed (${error instanceof Error ? error.message : error})`)
    }

    const semver = firstSemver(version)
    if (!semver) return fail(`opencode reported an unreadable version "${version}"`)
    if (Number.parseInt(semver, 10) >= 2) {
      await stop()
      throw copyError(phoneCopy.opencodeUnsupportedMajor())
    }
    if (compareVersions(semver, OPENCODE_MIN_VERSION) < 0) {
      await stop()
      throw copyError(phoneCopy.agentOutdated("opencode", version, OPENCODE_MIN_VERSION))
    }
    return new OpencodeServer(url, version, child.pid, opts.cwd, child, authorization, record, opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)
  }

  private headers(directory?: string): Record<string, string> {
    return {
      "x-opencode-directory": encodeURIComponent(directory ?? this.cwd),
      "content-type": "application/json",
      authorization: this.authorization,
    }
  }

  /** JSON in, JSON out (default timeout 15 s, `options.timeoutMs` per call); an empty reply (204) resolves undefined. A non-2xx status throws with the reply body. */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal; directory?: string } = {},
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs
    const op = `${method} ${path}`
    if (options.signal?.aborted) {
      const err = new RpcTimeoutError(op, timeoutMs, true, `opencode ${op} aborted`)
      this.onTimeout?.(err)
      throw err
    }
    const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
    const signal = options.signal && timeoutSignal ? AbortSignal.any([timeoutSignal, options.signal]) : (options.signal ?? timeoutSignal)
    let text: string
    let res: Response
    try {
      res = await fetch(`${this.url}${path}`, {
        method,
        headers: this.headers(options.directory),
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(signal ? { signal } : {}),
      })
      text = await res.text()
    } catch (error) {
      if (options.signal?.aborted) {
        const err = new RpcTimeoutError(op, timeoutMs, true, `opencode ${op} aborted`)
        this.onTimeout?.(err)
        throw err
      }
      if (error instanceof Error && error.name === "TimeoutError") {
        const err = new RpcTimeoutError(op, timeoutMs, false, `opencode ${op} timed out after ${timeoutMs} ms`)
        this.onTimeout?.(err)
        throw err
      }
      throw error
    }
    if (!res.ok) throw new Error(`opencode ${method} ${path} failed: HTTP ${res.status} ${text.slice(0, 500)}`)
    if (!text) return undefined as T
    try {
      return JSON.parse(text) as T
    } catch (error) {
      throw new Error(`opencode ${method} ${path} returned non-JSON (${error instanceof Error ? error.message : error}): ${text.slice(0, 300)}`)
    }
  }

  /** The raw `GET /event` stream (including `server.connected` and plugin noise); ends when the server closes it. */
  async *events(): AsyncGenerator<OpencodeEvent> {
    let res: Response
    try {
      res = await fetch(`${this.url}/event`, { headers: { ...this.headers(), accept: "text/event-stream" }, signal: this.abort.signal })
    } catch (error) {
      if (this.abort.signal.aborted) return
      throw error
    }
    if (!res.ok || !res.body) throw new Error(`opencode GET /event failed: HTTP ${res.status}`)
    try {
      yield* parseSse(res.body as unknown as AsyncIterable<Uint8Array>)
    } catch (error) {
      if (this.abort.signal.aborted) return
      throw error
    }
  }

  /** SIGTERM to the process group, 1 s, then SIGKILL; resolves once nothing of the group is left. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.abort.abort()
      // Never signal a PID/PGID after the child has already exited and the OS may have recycled it.
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        await this.child.exited
        if (this.record) await rm(this.record, { force: true })
        return
      }
      const pid = this.pid
      if (killTree(pid)) {
        await this.child.exited
        if (this.record) await rm(this.record, { force: true })
        return
      }
      const send = (sig: NodeJS.Signals) => {
        try {
          process.kill(-pid, sig)
        } catch {
          // group already gone
        }
      }
      send("SIGTERM")
      if (!(await untilGone(pid, TERM_GRACE_MS))) {
        if (this.child.exitCode === null && this.child.signalCode === null) {
          send("SIGKILL")
          await untilGone(pid, KILL_WAIT_MS)
        } else {
          await this.child.exited
        }
      }
      if (this.record) await rm(this.record, { force: true })
    })()
    return this.closing
  }
}
