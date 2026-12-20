// Records `opencode serve` (opencode-ai 1.x) over HTTP + SSE on DeepSeek, in a temp HOME / XDG root.
// Usage: bun scripts/record/record-opencode.ts [scenario...]   (default: all)
// Env: OPENCODE_BIN (default /tmp/rudder-agent-parity/opencode/node_modules/.bin/opencode), DEEPSEEK_API_KEY (read by
// opencode through {env:DEEPSEEK_API_KEY}; never written), DEEPSEEK_MODEL (default deepseek-flash).
// Output: src/adapter/fixtures/opencode/recorded/<scenario>.jsonl. Line shapes are in the fixture README.
import { spawn } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { createServer } from "node:net"
import { join } from "node:path"

const BIN = process.env.OPENCODE_BIN ?? "/tmp/rudder-agent-parity/opencode/node_modules/.bin/opencode"
const MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-flash"
const ROOT = "/tmp/rudder-agent-parity/opencode-run"
const OUT = join(import.meta.dir, "../../src/adapter/fixtures/opencode/recorded")
const REPO_HOME = process.env.HOME ?? ""

type Json = unknown
type Line = Record<string, Json>

const config = {
  $schema: "https://opencode.ai/config.json",
  autoupdate: false,
  share: "disabled",
  model: `deepseek/${MODEL}`,
  provider: {
    deepseek: {
      npm: "@ai-sdk/openai-compatible",
      name: "DeepSeek",
      options: { baseURL: "https://api.deepseek.com/v1", apiKey: "{env:DEEPSEEK_API_KEY}" },
      models: { [MODEL]: { name: "DeepSeek Flash", limit: { context: 128000, output: 8192 }, reasoning: true } },
    },
  },
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
    s.on("error", reject)
  })
}

function sanitize(text: string): string {
  let out = text.replaceAll(`private${ROOT}`, "<TMP>").replaceAll("/private/tmp/", "/tmp/").replaceAll(ROOT, "<TMP>")
  if (REPO_HOME) out = out.replaceAll(REPO_HOME, "<HOME>")
  out = out.replaceAll(homedir(), "<HOME>")
  const key = process.env.DEEPSEEK_API_KEY
  if (key) out = out.replaceAll(key, "<REDACTED>")
  return out.replace(/sk-[A-Za-z0-9]{16,}/g, "<REDACTED>")
}

const live = new Set<Server>()
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    for (const s of live) s.killNow()
    process.exit(130)
  })
}
process.on("exit", () => {
  for (const s of live) s.killNow()
})

class Server {
  proc!: ReturnType<typeof spawn>
  url = ""
  version = ""
  private events: Line[] = []
  private waiters: Array<() => void> = []
  private abortSse = new AbortController()
  lines: Line[] = []
  private t0 = Date.now()

  constructor(
    readonly cwd: string,
    readonly home: string,
  ) {}

  log(line: Line) {
    this.lines.push({ t: Date.now() - this.t0, ...line })
  }

  async start(): Promise<void> {
    mkdirSync(this.home, { recursive: true })
    const port = await freePort()
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: this.home,
      XDG_CONFIG_HOME: join(this.home, "config"),
      XDG_DATA_HOME: join(this.home, "data"),
      XDG_CACHE_HOME: join(this.home, "cache"),
      XDG_STATE_HOME: join(this.home, "state"),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_ENABLE_QUESTION_TOOL: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? "",
    }
    const argv = [BIN, "serve", "--hostname=127.0.0.1", `--port=${port}`]
    this.log({ dir: "spawn", argv: argv.map((a) => (a === BIN ? "opencode" : a)), env: ["OPENCODE_CONFIG_CONTENT", "OPENCODE_ENABLE_QUESTION_TOOL"] })
    live.add(this)
    this.proc = spawn(argv[0] as string, argv.slice(1), { cwd: this.cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    const ready = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`opencode did not listen in 30s; stdout=${stdout.slice(0, 500)}`)), 30000)
      this.proc.stdout?.on("data", (d) => {
        stdout += String(d)
        const m = /server listening on\s+(https?:\/\/\S+)/i.exec(stdout)
        if (m) {
          clearTimeout(timer)
          resolve(m[1] as string)
        }
      })
      this.proc.stderr?.on("data", (d) => {
        stdout += String(d)
      })
      this.proc.on("error", (e) => {
        clearTimeout(timer)
        reject(new Error(`cannot launch ${BIN}: ${e.message}`))
      })
      this.proc.on("exit", (code) => reject(new Error(`opencode exited early (${code}): ${stdout.slice(0, 500)}`)))
    })
    this.url = await ready
    this.log({ dir: "stdout", body: stdout.split("\n").filter((l) => /listening/i.test(l)) })
    const health = (await this.req("GET", "/global/health")) as { version: string }
    this.version = health.version
    void this.sse()
    await this.waitEvent((e) => e.type === "server.connected", 10000)
  }

  private async sse(): Promise<void> {
    try {
      const res = await fetch(`${this.url}/event`, { headers: this.headers(), signal: this.abortSse.signal })
      this.log({ dir: "send", method: "GET", path: "/event" })
      const reader = res.body?.getReader()
      if (!reader) return
      const dec = new TextDecoder()
      let buf = ""
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let i = buf.indexOf("\n\n")
        while (i >= 0) {
          const block = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const data = block
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n")
          if (data) {
            const body = JSON.parse(data) as Line
            this.events.push(body)
            this.log({ dir: "event", body })
            for (const w of this.waiters.splice(0)) w()
          }
          i = buf.indexOf("\n\n")
        }
      }
      this.log({ dir: "sse-end" })
    } catch (e) {
      if (!this.abortSse.signal.aborted) this.log({ dir: "sse-error", body: String(e) })
    }
  }

  headers(): Record<string, string> {
    return { "x-opencode-directory": encodeURIComponent(this.cwd), "content-type": "application/json" }
  }

  async req(method: string, path: string, body?: Json): Promise<Json> {
    this.log({ dir: "send", method, path, ...(body === undefined ? {} : { body: body as Json }) })
    const res = await fetch(`${this.url}${path}`, { method, headers: this.headers(), body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let parsed: Json = text
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {}
    // GET /provider lists the whole models.dev catalogue (~9 MB); keep only the connected providers.
    if (path === "/provider" && parsed && typeof parsed === "object") {
      const p = parsed as { all?: Array<{ id: string }>; connected?: string[]; default?: Record<string, string> }
      const keep = new Set(p.connected ?? [])
      parsed = {
        ...p,
        all: (p.all ?? []).filter((x) => keep.has(x.id)),
        default: Object.fromEntries(Object.entries(p.default ?? {}).filter(([k]) => keep.has(k))),
      }
    }
    this.log({ dir: "recv", method, path, status: res.status, body: parsed })
    return parsed
  }

  seen(pred: (e: Line) => boolean, from = 0): Line | undefined {
    return this.events.slice(from).find(pred)
  }
  mark(): number {
    return this.events.length
  }

  async waitEvent(pred: (e: Line) => boolean, ms: number, from = 0): Promise<Line | undefined> {
    const end = Date.now() + ms
    for (;;) {
      const hit = this.seen(pred, from)
      if (hit) return hit
      const left = end - Date.now()
      if (left <= 0) return undefined
      await new Promise<void>((r) => {
        this.waiters.push(r)
        setTimeout(r, Math.min(left, 500))
      })
    }
  }

  private stopped = false

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.abortSse.abort()
    const pid = this.proc?.pid
    try {
      if (pid) {
        try {
          process.kill(-pid, "SIGTERM")
        } catch {}
        await sleep(1000)
        try {
          process.kill(-pid, "SIGKILL")
        } catch {}
      }
    } finally {
      live.delete(this)
    }
  }

  killNow(): void {
    const pid = this.proc?.pid
    if (!pid) return
    try {
      process.kill(-pid, "SIGKILL")
    } catch {}
  }
}

const isType = (t: string, sid?: string) => (e: Line) =>
  e.type === t && (sid === undefined || (e.properties as { sessionID?: string } | undefined)?.sessionID === sid)

function msgID(): string {
  const n = BigInt(Date.now()) * 0x1000n + 1n
  const b62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
  let rand = ""
  for (let i = 0; i < 28; i++) rand += b62[Math.floor(Math.random() * 62)]
  return `msg_${(n & 0xffffffffffffn).toString(16).padStart(12, "0")}${rand}`
}

const allowAll = [
  { permission: "*", pattern: "*", action: "allow" },
  { permission: "question", pattern: "*", action: "allow" },
]
const askEditBash = [
  { permission: "*", pattern: "*", action: "allow" },
  { permission: "edit", pattern: "*", action: "ask" },
  { permission: "bash", pattern: "*", action: "ask" },
]

async function newSession(s: Server, permission: Json = allowAll): Promise<string> {
  const r = (await s.req("POST", "/session", { permission })) as { id: string }
  return r.id
}

async function prompt(s: Server, sid: string, text: string, agent = "build"): Promise<string> {
  const messageID = msgID()
  await s.req("POST", `/session/${sid}/prompt_async`, {
    messageID,
    model: { providerID: "deepseek", modelID: MODEL },
    agent,
    parts: [{ type: "text", text }],
  })
  return messageID
}

/** idle after the turn was seen busy (or a user message / any part arrived). */
async function waitIdle(s: Server, sid: string, from: number, ms = 180000): Promise<boolean> {
  const idle = (e: Line) =>
    e.type === "session.idle" ||
    (e.type === "session.status" && (e.properties as { status?: { type?: string } }).status?.type === "idle")
  const mine = (e: Line) => idle(e) && (e.properties as { sessionID?: string }).sessionID === sid
  return (await s.waitEvent(mine, ms, from)) !== undefined
}

type Ctx = { s: Server; work: string }
type Scenario = (c: Ctx) => Promise<void>

const scenarios: Record<string, Scenario> = {
  models: async ({ s }) => {
    await s.req("GET", "/provider")
    await s.req("GET", "/config/providers")
    await s.req("GET", "/agent")
  },
  "turn-ok": async ({ s, work }) => {
    const sid = await newSession(s)
    const from = s.mark()
    await prompt(s, sid, "Reply with exactly the word: pong")
    await waitIdle(s, sid, from)
    await s.req("GET", `/session/${sid}/message`)
    await s.req("GET", "/session/status")
    void work
  },
  think: async ({ s }) => {
    const sid = await newSession(s)
    const from = s.mark()
    await prompt(s, sid, "Think step by step: what is 17 * 23? Answer with just the number at the end.")
    await waitIdle(s, sid, from)
    await s.req("GET", `/session/${sid}/message`)
  },
  permission: async ({ s, work }) => {
    // once
    const sid = await newSession(s, askEditBash)
    let from = s.mark()
    await prompt(s, sid, "Create a file named note.txt in the current directory containing the text hello, using your edit/write tool. Then run `ls` with the bash tool.")
    for (let i = 0; i < 2; i++) {
      const ask = await s.waitEvent(isType("permission.asked", sid), 90000, from)
      if (!ask) break
      from = s.mark()
      const id = (ask.properties as { id: string }).id
      await s.req("POST", `/permission/${id}/reply`, { reply: "once" })
    }
    await waitIdle(s, sid, 0)
    await s.req("GET", `/session/${sid}/message`)
    // reject
    const sid2 = await newSession(s, askEditBash)
    const from2 = s.mark()
    await prompt(s, sid2, "Create a file named other.txt in the current directory containing the text no, using your edit/write tool.")
    const ask2 = await s.waitEvent(isType("permission.asked", sid2), 90000, from2)
    if (ask2) {
      await s.req("POST", `/permission/${(ask2.properties as { id: string }).id}/reply`, { reply: "reject" })
    }
    await waitIdle(s, sid2, s.mark() - 1, 90000)
    await s.req("GET", `/session/${sid2}/message`)
    void work
  },
  question: async ({ s }) => {
    const sid = await newSession(s)
    const from = s.mark()
    await prompt(s, sid, "Use your question tool to ask me which color I prefer, with exactly the options Red and Blue (header: Color). Wait for my answer, then tell me which one I chose.")
    const q = await s.waitEvent(isType("question.asked", sid), 90000, from)
    if (q) {
      const id = (q.properties as { id: string }).id
      await s.req("GET", "/question")
      await s.req("POST", `/question/${id}/reply`, { answers: [["Blue"]] })
    }
    await waitIdle(s, sid, s.mark() - 1)
    await s.req("GET", `/session/${sid}/message`)
  },
  todos: async ({ s }) => {
    const sid = await newSession(s)
    const from = s.mark()
    await prompt(s, sid, "Use your todowrite tool to plan three steps (create a.txt, create b.txt, create c.txt), then do each step, updating the todo list as you go.")
    await waitIdle(s, sid, from)
    await s.req("GET", `/session/${sid}/todo`)
  },
  steer: async ({ s }) => {
    const sid = await newSession(s)
    const from = s.mark()
    await prompt(s, sid, "Write a numbered list of 40 short facts about the ocean, one per line.")
    await s.waitEvent((e) => e.type === "message.part.delta", 60000, from)
    await prompt(s, sid, "Actually, stop the list and just say the word done.")
    await sleep(500)
    await waitIdle(s, sid, from)
    await sleep(3000)
    await s.req("GET", `/session/${sid}/message`)
    await s.req("GET", "/session/status")
  },
  interrupt: async ({ s }) => {
    const sid = await newSession(s)
    const from = s.mark()
    await prompt(s, sid, "Use your task tool (subagent type general) to count slowly: have the subagent run `sleep 20` with bash three times in a row and then report. Do not do it yourself.")
    // wait for a child session
    const end = Date.now() + 90000
    let kids: Array<{ id: string }> = []
    while (Date.now() < end) {
      await sleep(2000)
      kids = ((await s.req("GET", `/session/${sid}/children`)) as Array<{ id: string }>) ?? []
      if (kids.length > 0) break
    }
    await sleep(3000)
    await s.req("GET", "/session/status")
    await s.req("POST", `/session/${sid}/abort`)
    for (const k of kids) await s.req("POST", `/session/${k.id}/abort`)
    await waitIdle(s, sid, from, 60000)
    await sleep(2000)
    await s.req("GET", `/session/${sid}/children`)
    await s.req("GET", "/session/status")
    await s.req("GET", `/session/${sid}/message`)
  },
}

async function runResume(root: string): Promise<{ lines: Line[]; version: string }> {
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const home = join(root, "home")
  const s1 = new Server(work, home)
  let s2: Server | undefined
  try {
    await s1.start()
    const sid = await newSession(s1)
    const from = s1.mark()
    await prompt(s1, sid, "Remember the code word: banana. Reply with ok.")
    await waitIdle(s1, sid, from)
    s1.log({ dir: "restart", sessionId: sid })
    await s1.stop()
    s2 = new Server(work, home)
    await s2.start()
    s2.lines = [...s1.lines, ...s2.lines]
    await s2.req("GET", `/session/${sid}`)
    await s2.req("GET", `/session/${sid}/message`)
    await s2.req("GET", "/session")
    const f2 = s2.mark()
    await prompt(s2, sid, "What was the code word? Answer with one word.")
    await waitIdle(s2, sid, f2)
    await s2.req("GET", `/session/${sid}/message`)
    return { lines: s2.lines, version: s2.version }
  } finally {
    await s1.stop()
    await s2?.stop()
  }
}

function write(name: string, version: string, lines: Line[]) {
  mkdirSync(OUT, { recursive: true })
  const head = { recorded: { cli: `opencode ${version}`, at: new Date().toISOString(), scenario: name, model: `deepseek/${MODEL}` } }
  const body = [head, ...lines].map((l) => sanitize(JSON.stringify(l))).join("\n")
  writeFileSync(join(OUT, `${name}.jsonl`), `${body}\n`)
  console.log(`wrote ${name}.jsonl (${lines.length} lines)`)
}

if (!process.env.DEEPSEEK_API_KEY) {
  console.error("DEEPSEEK_API_KEY is not set; refusing to record auth failures (run via `zsh -lic`)")
  process.exit(1)
}

const wanted = process.argv.slice(2)
const all = [...Object.keys(scenarios), "resume"]
for (const name of wanted.length ? wanted : all) {
  const root = join(ROOT, name)
  rmSync(root, { recursive: true, force: true })
  try {
    if (name === "resume") {
      const r = await runResume(root)
      write(name, r.version, r.lines)
      continue
    }
    const run = scenarios[name]
    if (!run) throw new Error(`unknown scenario ${name}`)
    const work = join(root, "work")
    mkdirSync(work, { recursive: true })
    const s = new Server(work, join(root, "home"))
    try {
      await s.start()
      await run({ s, work })
      await sleep(1500)
    } catch (e) {
      s.log({ dir: "error", body: String(e) })
      console.error(`${name}: ${e}`)
    } finally {
      write(name, s.version || "unknown", s.lines)
      await s.stop()
    }
  } catch (e) {
    console.error(`${name}: ${e}`)
  }
}
