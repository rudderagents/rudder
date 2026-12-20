// A scripted stand-in for `opencode serve`, for opencode-server.test.ts.
// argv: serve --hostname=H --port=P. Behaviour comes from env:
//   FAKE_VERSION           version /global/health reports (default 1.19.6)
//   FAKE_BUSY_COUNTER      path of a counter file; with FAKE_BUSY_FIRST=N the first N starts print SQLITE_BUSY to stderr and exit 1
//   FAKE_IGNORE_TERM=1     SIGTERM is ignored (only SIGKILL stops it)
//   FAKE_SSE               JSON array of event objects streamed on GET /event after server.connected
//   FAKE_SSE_HOLD=1        keep the SSE stream open after the events (default: close it)
//   FAKE_SSE_RAW           raw bytes to stream on /event instead (for CRLF / multi-line tests)
//   FAKE_CHILD=1           start a `sleep` in the same process group, to prove the group is reaped
//   OPENCODE_SERVER_PASSWORD  as opencode does: every request needs `Authorization: Basic base64("opencode:<password>")`, else 401
// `--status-fail` (an argv before `serve`) makes GET /session/status answer 500 in replay mode.
// `--replay=<file.jsonl>` (an argv before `serve`) replays a recording in the recorded/ line shape instead, see replay().
import { existsSync, readFileSync, writeFileSync } from "node:fs"

const port = Number((process.argv.find((a) => a.startsWith("--port=")) ?? "--port=0").slice(7))
const env = process.env

const counter = env.FAKE_BUSY_COUNTER
if (counter) {
  const seen = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0
  writeFileSync(counter, String(seen + 1))
  if (seen < Number(env.FAKE_BUSY_FIRST ?? 0)) {
    console.error("Error: SQLITE_BUSY: database is locked")
    process.exit(1)
  }
}

if (env.FAKE_IGNORE_TERM === "1") process.on("SIGTERM", () => {})
if (env.FAKE_CHILD === "1") Bun.spawn(["sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] })

const enc = new TextEncoder()
const replayPath = process.argv.find((a) => a.startsWith("--replay="))?.slice(9)
const replaying = replayPath ? replay(replayPath) : undefined

const password = env.OPENCODE_SERVER_PASSWORD
const expected = password ? `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` : undefined
const statusFails = process.argv.includes("--status-fail")

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 0,
  fetch(req) {
    const url = new URL(req.url)
    // `/__requests` is the test's own window into the replay, not part of opencode.
    if (expected && url.pathname !== "/__requests" && req.headers.get("authorization") !== expected) {
      return new Response("Unauthorized", { status: 401, headers: { "www-authenticate": 'Basic realm="opencode"' } })
    }
    if (replaying && url.pathname !== "/global/health") return replaying(req)
    if (url.pathname === "/global/health") return Response.json({ healthy: true, version: env.FAKE_VERSION ?? "1.19.6" })
    if (url.pathname === "/echo") {
      return Response.json({
        directory: req.headers.get("x-opencode-directory"),
        method: req.method,
        
      })
    }
    if (url.pathname === "/echo-body") {
      return req.text().then((body) => Response.json({ directory: req.headers.get("x-opencode-directory"), body: JSON.parse(body) }))
    }
    if (url.pathname === "/slow") return new Promise<Response>((r) => setTimeout(() => r(Response.json({ ok: true })), 2000))
    if (url.pathname === "/fail") return new Response("nope", { status: 500 })
    if (url.pathname === "/empty") return new Response(null, { status: 204 })
    if (url.pathname === "/event") {
      const stream = new ReadableStream({
        start(controller) {
          if (env.FAKE_SSE_RAW !== undefined) controller.enqueue(enc.encode(env.FAKE_SSE_RAW))
          else {
            const events = [{ type: "server.connected", properties: {} }, ...JSON.parse(env.FAKE_SSE ?? "[]")]
            for (const e of events) controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`))
          }
          if (env.FAKE_SSE_HOLD !== "1") controller.close()
        },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    }
    return new Response("not found", { status: 404 })
  },
})
if (replayPath) {
  writeFileSync(`${replayPath}.url`, `http://127.0.0.1:${server.port}`)
  writeFileSync(`${replayPath}.cwd`, process.cwd())
}
console.log(`opencode server listening on http://127.0.0.1:${server.port}`)

type Recorded = { dir: string; method?: string; path?: string; status?: number; body?: unknown }
type Item = { send: true; method: string; path: string; body: unknown; reply?: Recorded } | { send: false; event: unknown } | { send: false; end: true }

// Replays a recording against the adapter: every request is matched to the next recorded send with the same method and
// path (sends the adapter skips are passed over); its recorded reply is returned, and the recorded SSE events up to the
// following send are pushed on /event. A `messageID` in a prompt body replaces the recorded one in later events.
// A `sse-end` line closes the event stream there.
// `GET /__requests` returns every request received (the server URL is written to `<file>.url`); unrecorded requests get a default (abort/reply true, else 404).
function replay(path: string): (req: Request) => Promise<Response> {
  const lines = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Recorded)
  const items: Item[] = []
  lines.forEach((line, i) => {
    if (line.dir === "event") items.push({ send: false, event: line.body })
    else if (line.dir === "sse-end") items.push({ send: false, end: true })
    else if (line.dir === "send" && line.method && line.path) {
      const reply = lines.slice(i + 1).find((l) => l.dir === "recv" && l.method === line.method && l.path === line.path)
      items.push({ send: true, method: line.method, path: line.path, body: line.body, reply })
    }
  })
  const subs = new Map<string, string>()
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const waiting: string[] = []
  const requests: { method: string; path: string; body: unknown }[] = []
  let cursor = 0
  const push = (event: unknown) => {
    let text = JSON.stringify(event)
    for (const [from, to] of subs) text = text.replaceAll(from, to)
    if (streams.size === 0) waiting.push(text)
    for (const c of streams) c.enqueue(enc.encode(`data: ${text}\n\n`))
  }
  const releaseTo = (end: number) => {
    for (; cursor < end; cursor++) {
      const item = items[cursor] as Item
      if (item.send) continue
      if ("end" in item) {
        for (const c of streams) c.close()
        streams.clear()
      } else push(item.event)
    }
  }
  const nextSend = (from: number) => {
    const i = items.findIndex((item, n) => n >= from && item.send)
    return i < 0 ? items.length : i
  }
  const match = (method: string, path: string, body: unknown): Recorded | undefined | null => {
    const at = items.findIndex((item, n) => n >= cursor && item.send && item.method === method && item.path === path)
    if (at < 0) return null
    const item = items[at] as Extract<Item, { send: true }>
    const recorded = (item.body as { messageID?: unknown } | undefined)?.messageID
    const actual = (body as { messageID?: unknown } | undefined)?.messageID
    if (typeof recorded === "string" && typeof actual === "string") subs.set(recorded, actual)
    releaseTo(at)
    cursor = at + 1
    releaseTo(nextSend(cursor))
    return item.reply
  }
  return async (req) => {
    const url = new URL(req.url)
    const text = req.method === "GET" ? "" : await req.text()
    const body = text ? JSON.parse(text) : undefined
    if (url.pathname === "/__requests") return Response.json(requests)
    requests.push({ method: req.method, path: url.pathname, body })
    if (url.pathname === "/event") {
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
          streams.add(c)
          for (const line of waiting.splice(0)) c.enqueue(enc.encode(`data: ${line}\n\n`))
          match("GET", "/event", undefined)
        },
        cancel() {
          streams.delete(controller)
        },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    }
    if (statusFails && url.pathname === "/session/status") return new Response("status failed", { status: 500 })
    const reply = match(req.method, url.pathname, body)
    if (reply) return reply.body === null || reply.body === undefined ? new Response(null, { status: reply.status ?? 204 }) : Response.json(reply.body, { status: reply.status ?? 200 })
    if (/^\/session\/[^/]+\/abort$|^\/permission\/[^/]+\/reply$/.test(url.pathname)) return Response.json(true)
    if (url.pathname === "/session/status") return Response.json({})
    if (req.method === "PATCH" && /^\/session\/[^/]+$/.test(url.pathname)) return Response.json({})
    return new Response(`not recorded: ${req.method} ${url.pathname}`, { status: 404 })
  }
}
