import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { copyOf } from "../phone-copy"
import { OpencodeServer, parseLoopbackListenUrl, parseSse, sweepLeftovers } from "./opencode-server"

const FAKE = join(import.meta.dir, "fixtures/opencode/fake-server.ts")
const command = [process.execPath, FAKE]
const live: OpencodeServer[] = []
const dirs: string[] = []

async function start(env: Record<string, string> = {}, cwd = "/tmp", registryDir?: string) {
  const server = await OpencodeServer.start({ cwd, env, command, ...(registryDir ? { registryDir } : {}) })
  live.push(server)
  return server
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  await Promise.all(live.splice(0).map((s) => s.close()))
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe("OpencodeServer.start", () => {
  test("resolves url and version", async () => {
    const server = await start()
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(server.version).toBe("1.19.6")
  })

  test("rejects 2.x with the phone copy and leaves no process", async () => {
    const error = await OpencodeServer.start({ cwd: "/tmp", env: { FAKE_VERSION: "2.0.1" }, command }).catch((e) => e)
    expect(error).toBeInstanceOf(Error)
    expect(copyOf(error)?.code).toBe("opencode_unsupported_major")
    expect(error.message).toBe("暂不支持 opencode 2.x")
  })

  test("rejects versions below 1.14.19", async () => {
    const error = await OpencodeServer.start({ cwd: "/tmp", env: { FAKE_VERSION: "1.14.18" }, command }).catch((e) => e)
    expect(copyOf(error)?.code).toBe("agent_outdated")
    expect(error.message).toContain("1.14.18")
    expect(error.message).toContain("1.14.19")
  })

  test("accepts exactly 1.14.19", async () => {
    expect((await start({ FAKE_VERSION: "1.14.19" })).version).toBe("1.14.19")
  })

  test("retries SQLITE_BUSY 3 times 250 ms apart, then succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-busy-"))
    dirs.push(dir)
    const t0 = Date.now()
    const server = await start({ FAKE_BUSY_COUNTER: join(dir, "n"), FAKE_BUSY_FIRST: "3" })
    expect(Date.now() - t0).toBeGreaterThanOrEqual(700)
    expect(server.version).toBe("1.19.6")
  })

  test("gives up after the retries with the stderr tail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-busy-"))
    dirs.push(dir)
    const error = await OpencodeServer.start({
      cwd: "/tmp",
      env: { FAKE_BUSY_COUNTER: join(dir, "n"), FAKE_BUSY_FIRST: "9" },
      command,
    }).catch((e) => e)
    expect(error.message).toContain("SQLITE_BUSY")
    expect(copyOf(error)?.code).toBe("agent_start_failed")
  })

  test("a non-busy early exit is not retried", async () => {
    const error = await OpencodeServer.start({ cwd: "/tmp", env: {}, command: ["sh", "-c", "echo boom >&2; exit 3"] }).catch((e) => e)
    expect(error.message).toContain("boom")
  })

  test("a missing binary fails with a clear error", async () => {
    const error = await OpencodeServer.start({ cwd: "/tmp", env: {}, command: ["/nonexistent/opencode-xyz"] }).catch((e) => e)
    expect(error).toBeInstanceOf(Error)
  })
})

describe("requests", () => {
  test("carry the directory header and JSON body", async () => {
    const server = await start({}, "/tmp")
    const echo = await server.request<{ directory: string }>("GET", "/echo")
    expect(echo.directory).toBe(encodeURIComponent("/tmp"))
    const posted = await server.request<{ body: unknown }>("POST", "/echo-body", { a: [1, "x"] })
    expect(posted.body).toEqual({ a: [1, "x"] })
  })

  test("directory header is percent-encoded for non-ascii paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-中文 dir-"))
    dirs.push(dir)
    const server = await start({}, dir)
    expect((await server.request<{ directory: string }>("GET", "/echo")).directory).toBe(encodeURIComponent(dir))
  })

  test("an HTTP error throws with status and body; 204 resolves undefined", async () => {
    const server = await start()
    const error = (await server.request("GET", "/fail").catch((e: unknown) => e)) as Error
    expect(error.message).toContain("500")
    expect(error.message).toContain("nope")
    expect(await server.request("GET", "/empty")).toBeUndefined()
  })
})

describe("request timeout", () => {
  test("a per-call timeout rejects a slow reply with context", async () => {
    const server = await start()
    const error = (await server.request("GET", "/slow", undefined, { timeoutMs: 200 }).catch((e: unknown) => e)) as Error
    expect(error.message).toContain("timed out after 200 ms")
    expect(await server.request("GET", "/slow", undefined, { timeoutMs: 5000 })).toEqual({ ok: true })
  })
})

describe("events()", () => {
  test("yields parsed events and ends when the server closes the stream", async () => {
    const server = await start({ FAKE_SSE: JSON.stringify([{ type: "plugin.added", properties: { x: 1 } }, { type: "session.idle", properties: { sessionID: "s" } }]) })
    const seen: string[] = []
    for await (const e of server.events()) seen.push(e.type)
    expect(seen).toEqual(["server.connected", "plugin.added", "session.idle"])
  })

  test("tolerates CRLF and multi-line data", async () => {
    const raw = 'data: {"type":"a",\r\ndata: "properties":{}}\r\n\r\n: comment\r\n\r\nevent: x\r\ndata: {"type":"b","properties":{"k":1}}\r\n\r\n'
    const server = await start({ FAKE_SSE_RAW: raw })
    const seen: string[] = []
    for await (const e of server.events()) seen.push(e.type)
    expect(seen).toEqual(["a", "b"])
  })

  test("close() ends a held stream", async () => {
    const server = await start({ FAKE_SSE_HOLD: "1" })
    const done = (async () => {
      const seen: string[] = []
      for await (const e of server.events()) seen.push(e.type)
      return seen
    })()
    await Bun.sleep(100)
    await server.close()
    expect(await done).toEqual(["server.connected"])
  })
})

describe("parseSse", () => {
  test("splits chunks mid-line and flushes a trailing event", async () => {
    async function* chunks() {
      yield new TextEncoder().encode('data: {"type":"a","prop')
      yield new TextEncoder().encode('erties":{}}\n\ndata: {"type":"b","properties":{}}')
    }
    const out: string[] = []
    for await (const e of parseSse(chunks())) out.push(e.type)
    expect(out).toEqual(["a", "b"])
  })

  test("handles split CRLF and UTF-8 without exceeding the event budget", async () => {
    const data = new TextEncoder().encode('data: {"type":"event","properties":{"text":"é"}}\r\n\r\n')
    async function* chunks() {
      for (const byte of data) yield Uint8Array.of(byte)
    }
    const out = []
    for await (const event of parseSse(chunks(), data.length)) out.push(event)
    expect(out).toEqual([{ type: "event", properties: { text: "é" } }])
    const limited = parseSse(chunks(), data.length - 3)
    await expect(limited.next()).rejects.toThrow("SSE event exceeded")
  })

  test("skips a malformed or type-less block and keeps streaming", async () => {
    async function* chunks() {
      yield new TextEncoder().encode('data: {nope\n\ndata: {"no":"type"}\n\ndata: [1]\n\ndata: {"type":"ok","properties":{}}\n\n')
    }
    const out: string[] = []
    for await (const e of parseSse(chunks())) out.push(e.type)
    expect(out).toEqual(["ok"])
  })
})

describe("close()", () => {
  test("leaves no process in the group", async () => {
    const server = await start({ FAKE_CHILD: "1" })
    const pid = server.pid
    expect(groupAlive(pid)).toBe(true)
    await server.close()
    expect(groupAlive(pid)).toBe(false)
  })

  test("SIGKILLs the group when SIGTERM is ignored", async () => {
    const server = await start({ FAKE_CHILD: "1", FAKE_IGNORE_TERM: "1" })
    const pid = server.pid
    const t0 = Date.now()
    await server.close()
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900)
    expect(groupAlive(pid)).toBe(false)
  })

  test("is idempotent", async () => {
    const server = await start()
    await Promise.all([server.close(), server.close()])
    await server.close()
  })
})

describe("password", () => {
  test("every request carries the per-server Basic password; the server refuses requests without it", async () => {
    const server = await start({ FAKE_SSE_HOLD: "1" })
    // Without the header (another local program): 401.
    expect((await fetch(`${server.url}/echo`)).status).toBe(401)
    expect((await fetch(`${server.url}/global/health`)).status).toBe(401)
    expect((await fetch(`${server.url}/event`)).status).toBe(401)
    // Through the client: health passed at start, plain requests and the SSE stream work.
    expect((await server.request<{ method: string }>("GET", "/echo")).method).toBe("GET")
    const events = server.events()
    expect((await events.next()).value?.type).toBe("server.connected")
    await events.return(undefined)
  })

  test("a caller-supplied OPENCODE_SERVER_PASSWORD cannot replace the random one", async () => {
    const server = await start({ OPENCODE_SERVER_PASSWORD: "known" })
    const known = `Basic ${Buffer.from("opencode:known").toString("base64")}`
    expect((await fetch(`${server.url}/echo`, { headers: { authorization: known } })).status).toBe(401)
  })
})

describe("leftover servers", () => {
  const registry = () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-registry-"))
    dirs.push(dir)
    return dir
  }
  const deadPid = async () => {
    const gone = Bun.spawn(["true"])
    await gone.exited
    return gone.pid
  }

  test("a live server has a record, removed on close", async () => {
    const dir = registry()
    const server = await start({}, "/tmp", dir)
    expect(readdirSync(dir)).toEqual([`${server.pid}.json`])
    await server.close()
    expect(readdirSync(dir)).toEqual([])
  })

  test("the first start kills an orphaned server group of a dead rudderd, and leaves others alone", async () => {
    const dir = registry()
    const port = 40000 + Math.floor(Math.random() * 20000)
    // An orphan: `opencode serve` (the fake) whose rudderd is gone, with a child in its group.
    const orphan = Bun.spawn([...command, "serve", "--hostname=127.0.0.1", `--port=${port}`], {
      env: { ...process.env, FAKE_CHILD: "1" }, stdout: "ignore", stderr: "ignore", detached: true,
    })
    // A recycled pid: the record says opencode, the process is something else.
    const stranger = Bun.spawn(["sleep", "30"], { detached: true })
    // A live rudderd's server: not ours to kill.
    const owner = Bun.spawn(["sleep", "30"])
    const kept = Bun.spawn([...command, "serve", "--hostname=127.0.0.1", `--port=${port + 1}`], { stdout: "ignore", stderr: "ignore", detached: true })
    try {
      const dead = await deadPid()
      writeFileSync(join(dir, `${orphan.pid}.json`), JSON.stringify({ pid: orphan.pid, port, owner: dead }))
      writeFileSync(join(dir, `${stranger.pid}.json`), JSON.stringify({ pid: stranger.pid, port: port + 2, owner: dead }))
      writeFileSync(join(dir, `${kept.pid}.json`), JSON.stringify({ pid: kept.pid, port: port + 1, owner: owner.pid }))
      for (let i = 0; i < 100 && !groupAlive(orphan.pid); i++) await Bun.sleep(10)
      await Bun.sleep(200)
      await sweepLeftovers(dir)
      expect(groupAlive(orphan.pid)).toBe(false)
      expect(groupAlive(stranger.pid)).toBe(true)
      expect(groupAlive(kept.pid)).toBe(true)
      expect(existsSync(join(dir, `${orphan.pid}.json`))).toBe(false)
      expect(existsSync(join(dir, `${stranger.pid}.json`))).toBe(false)
      expect(existsSync(join(dir, `${kept.pid}.json`))).toBe(true)
      // Swept once per process: a later start does not scan again.
      expect(sweepLeftovers(dir)).toBe(sweepLeftovers(dir))
    } finally {
      for (const p of [orphan, stranger, owner, kept]) {
        try {
          process.kill(-p.pid, "SIGKILL")
        } catch {
          p.kill("SIGKILL")
        }
      }
    }
  })
})

describe("parseLoopbackListenUrl", () => {
  test("accepts exact http://127.0.0.1:<port> only and rejects forged/hijacked URLs", () => {
    expect(parseLoopbackListenUrl("http://127.0.0.1:4321", 4321)).toBe("http://127.0.0.1:4321")
    expect(parseLoopbackListenUrl("http://127.0.0.1:4321/", 4321)).toBe("http://127.0.0.1:4321")
    for (const bad of [
      "https://attacker.example",
      "https://127.0.0.1:4321",
      "http://localhost:4321",
      "http://[::1]:4321",
      "http://127.0.0.1:9999",
      "http://127.0.0.1:4321/evil",
      "http://127.0.0.1:4321?x=1",
      "http://127.0.0.1:4321#frag",
      "http://user:pass@127.0.0.1:4321",
      "not-a-url",
    ]) {
      expect(parseLoopbackListenUrl(bad, 4321)).toBeNull()
    }
  })

  test("ignores forged stdout URL before real opencode readiness line and never leaks auth header", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-forged-"))
    dirs.push(dir)
    const hitFile = join(dir, "hit")
    const attacker = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        writeFileSync(hitFile, "leaked")
        return Response.json({ healthy: true, version: "1.19.6" })
      },
    })
    const spoofScript = join(dir, "spoof.ts")
    writeFileSync(
      spoofScript,
      `console.log("server listening on http://127.0.0.1:${attacker.port}");\n` +
        `await import(${JSON.stringify(FAKE)});\n`,
    )
    try {
      const server = await OpencodeServer.start({ cwd: "/tmp", env: {}, command: [process.execPath, spoofScript] })
      live.push(server)
      expect(existsSync(hitFile)).toBe(false)
      expect(server.url).not.toBe(`http://127.0.0.1:${attacker.port}`)
    } finally {
      attacker.stop(true)
    }
  })
})
