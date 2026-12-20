// Records `pi --mode rpc` (pi 1.5.x) on DeepSeek in a temp PI_CODING_AGENT_DIR / HOME.
// Usage: bun scripts/record/record-pi-rpc.ts [scenario...]   (default: all)
// Env: PI_BIN (default pi), DEEPSEEK_MODEL (default deepseek-flash). DEEPSEEK_API_KEY comes from the environment or
// from `zsh -lic`; it goes only into the pi process env and is scrubbed from every recorded line.
// Output: src/adapter/fixtures/pi-rpc/recorded/<scenario>.jsonl, line shapes in the fixture README.
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { piApprovalExtensionSource } from "../../src/adapter/pi-approval-extension"

const PI = process.env.PI_BIN ?? "pi"
const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-flash"
const ROOT = "/tmp/rudder-agent-parity/pi"
const OUT = join(import.meta.dir, "../../src/adapter/fixtures/pi-rpc/recorded")
const HOME_REAL = process.env.HOME ?? ""

type Frame = Record<string, unknown>
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function key(): string {
  const fromEnv = process.env.DEEPSEEK_API_KEY
  if (fromEnv) return fromEnv
  const run = Bun.spawnSync(["zsh", "-lic", 'printf %s "$DEEPSEEK_API_KEY"'], { stdout: "pipe", stderr: "ignore" })
  const value = run.stdout.toString().trim()
  if (!value) throw new Error("DEEPSEEK_API_KEY not found in env or zsh -lic")
  return value
}
const KEY = key()

function sanitize(text: string): string {
  let out = text.replaceAll(`/private${ROOT}`, "<TMP>").replaceAll(ROOT, "<TMP>").replaceAll("/private/tmp/", "/tmp/")
  if (HOME_REAL) out = out.replaceAll(HOME_REAL, "<HOME>")
  out = out.replaceAll(homedir(), "<HOME>").replaceAll(KEY, "<REDACTED>")
  return out.replace(/sk-[A-Za-z0-9]{16,}/g, "<REDACTED>").replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "user@example.com")
}

class Pi {
  readonly lines: Frame[] = []
  readonly frames: Frame[] = []
  private readonly proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>
  private readonly pumps: Promise<void>[]
  private next = 0
  /** Frames before this index are ignored by `until` (a fresh wait for the next occurrence). */
  mark = 0

  constructor(
    private readonly all: Frame[],
    readonly cwd: string,
    readonly agentDir: string,
    extra: string[],
  ) {
    const argv = [PI, "--mode", "rpc", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--no-mcp", ...extra]
    this.all.push({ dir: "spawn", argv })
    this.proc = Bun.spawn(argv, {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", HOME: join(ROOT, "home"), PI_CODING_AGENT_DIR: agentDir, PI_TELEMETRY: "0", DEEPSEEK_API_KEY: KEY },
    })
    this.pumps = [
      this.pump(this.proc.stdout, (t) => {
        try {
          const frame = JSON.parse(t) as Frame
          this.all.push({ dir: "out", frame })
          this.frames.push(frame)
        } catch {
          this.all.push({ dir: "out", raw: t })
        }
      }),
      this.pump(this.proc.stderr, (text) => this.all.push({ dir: "err", text })),
    ]
  }

  send(frame: Frame) {
    this.all.push({ dir: "in", frame })
    this.proc.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  /** Sends a command with an id and returns its response. */
  async call(type: string, extra: Frame = {}, timeoutMs = 60_000): Promise<Frame> {
    const id = `r${++this.next}`
    this.send({ type, ...extra, id })
    return this.until((f) => f.type === "response" && f.id === id, timeoutMs, `${type} response`)
  }

  async until(match: (f: Frame) => boolean, timeoutMs: number, what: string, from = this.mark): Promise<Frame> {
    const end = Date.now() + timeoutMs
    let i = from
    while (Date.now() < end) {
      for (; i < this.frames.length; i++) {
        const f = this.frames[i]
        if (f && match(f)) {
          this.mark = i + 1
          return f
        }
      }
      await sleep(25)
    }
    throw new Error(`no ${what} within ${timeoutMs} ms`)
  }

  settled(timeoutMs = 120_000) {
    return this.until((f) => f.type === "agent_settled", timeoutMs, "agent_settled")
  }

  async close() {
    this.proc.stdin.end()
    const left = await Promise.race([this.proc.exited.then(() => true), sleep(3000).then(() => false)])
    if (!left) this.proc.kill()
    await this.proc.exited
    await Promise.all(this.pumps)
  }

  private async pump(stream: ReadableStream<Uint8Array>, onLine: (text: string) => void) {
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true })
      let index = buffer.indexOf("\n")
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "")
        buffer = buffer.slice(index + 1)
        if (line) onLine(line)
        index = buffer.indexOf("\n")
      }
    }
    if (buffer.trim()) onLine(buffer.trim())
  }
}

type Ctx = { start: (extra?: string[]) => Pi; cwd: string }
const prompt = (pi: Pi, message: string, extra: Frame = {}) => pi.send({ type: "prompt", message, ...extra })
const isTool = (name: string) => (f: Frame) => f.type === "tool_execution_start" && f.toolName === name

/** Answers every confirm request with `answer` until agent_settled. */
async function autoConfirm(pi: Pi, answers: boolean[], timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs
  let seen = pi.mark
  let used = 0
  while (Date.now() < end) {
    for (; seen < pi.frames.length; seen++) {
      const f = pi.frames[seen]
      if (f?.type === "extension_ui_request" && f.method === "confirm") pi.send({ type: "extension_ui_response", id: f.id, confirmed: answers[Math.min(used++, answers.length - 1)] ?? false })
      if (f?.type === "agent_settled") {
        pi.mark = seen + 1
        return
      }
    }
    await sleep(25)
  }
  throw new Error("no agent_settled while answering confirms")
}

const scenarios: Record<string, (c: Ctx) => Promise<void>> = {
  async "turn-ok"({ start }) {
    const pi = start()
    await pi.call("get_state")
    prompt(pi, "Reply with exactly the word: pong")
    await pi.settled()
    await pi.call("get_state")
    await pi.call("get_session_stats")
  },
  async think({ start }) {
    const pi = start()
    await pi.call("get_state")
    await pi.call("set_thinking_level", { level: "high" })
    prompt(pi, "What is 17 * 23? Think it through, then answer with the number only.")
    await pi.settled()
    await pi.call("get_session_stats")
  },
  async approval({ start }) {
    const ext = join(ROOT, "approval-extension.mjs")
    writeFileSync(ext, piApprovalExtensionSource())
    const pi = start(["--extension", ext])
    await pi.call("get_state")
    prompt(pi, "Use the write tool to create allowed.txt containing the word hello. Then say done.")
    await autoConfirm(pi, [true])
    prompt(pi, "Use the bash tool to run: echo denied-run > denied.txt. Then say done.")
    await autoConfirm(pi, [false])
    prompt(pi, "Use the bash tool to run: echo exit-code && exit 3. Then say done.")
    await autoConfirm(pi, [true])
    prompt(pi, "Use the edit tool to change hello to goodbye in allowed.txt. Then say done.")
    await autoConfirm(pi, [true])
  },
  async steer({ start }) {
    const pi = start()
    await pi.call("get_state")
    prompt(pi, "Use the bash tool to run `sleep 6; echo first`, then say done.")
    await pi.until(isTool("bash"), 60_000, "bash start")
    prompt(pi, "Also finish your final answer with the word banana.", { streamingBehavior: "steer" })
    await pi.settled()
    await pi.call("get_state")
  },
  async interrupt({ start }) {
    const pi = start()
    await pi.call("get_state")
    prompt(pi, "Use the bash tool to run `sleep 20; echo late`, then say done.")
    await pi.until(isTool("bash"), 60_000, "bash start")
    prompt(pi, "After that, also say banana.", { streamingBehavior: "steer" })
    await sleep(500)
    await pi.call("clear_queue")
    await pi.call("abort")
    await pi.until((f) => f.type === "agent_settled", 20_000, "agent_settled after abort").catch(() => undefined)
    await sleep(1500)
    await pi.call("get_state")
  },
  async resume({ start }) {
    const first = start()
    prompt(first, "Remember the code word: tangerine. Reply with: ok")
    await first.settled()
    const state = await first.call("get_state")
    const file = ((state.data ?? {}) as Frame).sessionFile
    if (typeof file !== "string") throw new Error("get_state has no sessionFile")
    await first.close()
    const second = start()
    await second.call("get_state")
    await second.call("switch_session", { sessionPath: file })
    await second.call("get_state")
    prompt(second, "What was the code word? Reply with the word only.")
    await second.settled()
    await second.call("get_messages")
  },
  async models({ start }) {
    const pi = start()
    await pi.call("get_state")
    await pi.call("get_available_models")
    await pi.call("set_model", { provider: "deepseek", modelId: "deepseek-v4-pro" })
    await pi.call("get_available_thinking_levels")
    await pi.call("get_state")
    await pi.call("set_model", { provider: "deepseek", modelId: "no-such-model" })
  },
  async "thinking-level"({ start }) {
    const pi = start()
    await pi.call("get_state")
    await pi.call("get_available_thinking_levels")
    for (const level of ["off", "low", "high", "xhigh", "max"]) {
      await pi.call("set_thinking_level", { level })
      await pi.call("get_state")
    }
  },
  async compaction({ start }) {
    const pi = start()
    await pi.call("get_state")
    prompt(pi, "Name three primary colors, one line.")
    await pi.settled()
    prompt(pi, "Now name three planets, one line.")
    await pi.settled()
    prompt(pi, "Write a 120 word paragraph about the sea.")
    await pi.settled()
    prompt(pi, "Write a 120 word paragraph about mountains.")
    await pi.settled()
    pi.send({ type: "compact", id: "compact-1" })
    await pi.until((f) => f.type === "response" && f.id === "compact-1", 120_000, "compact response")
    await pi.call("get_state")
    await pi.call("get_session_stats")
  },
}

const wanted = process.argv.slice(2)
const names = wanted.length ? wanted : Object.keys(scenarios)
mkdirSync(OUT, { recursive: true })
let failed = 0
for (const name of names) {
  const run = scenarios[name]
  if (!run) throw new Error(`unknown scenario ${name}`)
  const dir = join(ROOT, `run-${name}`)
  rmSync(dir, { recursive: true, force: true })
  const agentDir = join(dir, "agent")
  const cwd = join(dir, "work")
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "deepseek", defaultModel: MODEL, quietStartup: true, ...(name === "compaction" ? { compaction: { keepRecentTokens: 150 } } : {}) }, null, 2))
  const all: Frame[] = []
  const procs: Pi[] = []
  let error: string | undefined
  try {
    await run({ cwd, start: (extra = []) => (procs.push(new Pi(all, cwd, agentDir, extra)), procs[procs.length - 1] as Pi) })
  } catch (e) {
    error = sanitize(e instanceof Error ? e.message : String(e))
  } finally {
    for (const p of procs) await p.close()
  }
  const header = { recorded: { cli: `pi ${Bun.spawnSync([PI, "--version"], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim() || "unknown"}`, at: new Date().toISOString(), scenario: name, ...(error ? { error } : {}) } }
  const body = all.map((l) => sanitize(JSON.stringify(l)))
  writeFileSync(join(OUT, `${name}.jsonl`), `${[sanitize(JSON.stringify(header)), ...body].join("\n")}\n`)
  rmSync(dir, { recursive: true, force: true })
  console.log(`${name}: ${error ? `error: ${error}` : "ok"} · ${all.length} lines`)
  if (error) failed++
}
if (failed) process.exitCode = 1
