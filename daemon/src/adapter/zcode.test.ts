import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createZCodeAdapter, expandZCodeSkillPrompt } from "./zcode"
import { ProcessLifecycleLog } from "./process-supervisor"
import type { AdapterContext, AgentAdapter, AgentEvent, AgentSpec } from "./types"

const spec: AgentSpec = {
  id: "zcode", label: "ZCode", transport: "zcode", experimental: true,
  capabilities: { reasoning: true, steer: false, interrupt: true, plan: false, question: false, usage: "none", models: "dynamic", efforts: false, modes: [], permissionModes: ["ask"] },
}
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()))
})

function fixture(mismatch = "") {
  const cwd = mkdtempSync(join(tmpdir(), "rudder-zcode-test-"))
  const authorized = join(cwd, "login")
  const log = join(cwd, "log")
  const adapter: AgentAdapter = createZCodeAdapter({
    spec,
    command: [process.execPath, join(import.meta.dir, "fixtures/zcode/fake-zcode.ts"), log, authorized, mismatch],
  })
  cleanup.push(async () => {
    await adapter.dispose?.()
    rmSync(cwd, { recursive: true, force: true })
  })
  const controller = new AbortController()
  const events: AgentEvent[] = []
  const ctx: AdapterContext = {
    sessionId: "rudder", cwd, permissionMode: "ask", signal: controller.signal,
    emit: (event) => { events.push(event) },
    askPermission: async () => null, askQuestion: async () => null,
  }
  return { adapter, ctx, events, controller, authorized, log, file: join(cwd, "test.txt") }
}

test("fails explicitly on an unsupported protocol", async () => {
  const { adapter, ctx } = fixture("version")
  await expect(adapter.reply("message", ctx)).rejects.toThrow(/unsupported.*ZCode|ZCode.*unsupported/i)
})

test("lists and reads ZCode history in chronological order using native row paging", async () => {
  const { adapter, ctx, log } = fixture()
  const sessions = await adapter.listExternal!({ since: Date.now() - 60_000, limit: 1, cwd: ctx.cwd })
  expect(sessions).toMatchObject([{ nativeId: "sess_external", cwd: ctx.cwd, hasHistory: true }])
  expect((await adapter.readExternal!(sessions[0]!.nativeId, sessions[0]!.cwd)).entries).toMatchObject([
    { type: "user", id: "zcode:sess_external:2", text: "From the computer", at: 1000 },
    { type: "text", id: "zcode:sess_external:4", text: "First answer", at: 2000 },
  ])
  expect(readFileSync(log, "utf8")).toContain('"beforeRowId":4')
})

test("rejects a ZCode history that changes between pages", async () => {
  const { adapter, ctx } = fixture("history-revision")
  await expect(adapter.readExternal!("sess_external", ctx.cwd)).rejects.toThrow("history changed while reading it")
})

test("detect retries after terminal login", async () => {
  const { adapter, authorized } = fixture()
  expect(await adapter.detect?.()).toMatchObject({ available: false })
  writeFileSync(authorized, "")
  expect(await adapter.detect?.()).toMatchObject({ available: true })
  expect(await adapter.listModels?.()).toEqual([expect.objectContaining({ label: "Fixture" })])
})

for (const allow of [false, true]) {
  test(allow ? "only writes after a single approval" : "denies before the pending edit executes", async () => {
    const { adapter, ctx, file } = fixture()
    let shown = 0
    await adapter.reply("edit", {
      ...ctx,
      askPermission: async (request) => {
        shown++
        expect(existsSync(file)).toBeFalse()
        return request.options.find((option) => option.kind === (allow ? "allow_once" : "reject_once"))?.id ?? null
      },
    })
    expect(shown).toBe(1)
    expect(existsSync(file)).toBe(allow)
  })
}

test("cancel drops late output and suppresses the pending edit", async () => {
  const { adapter, ctx, controller, events, file } = fixture()
  await adapter.reply("edit", {
    ...ctx,
    askPermission: async (request) => {
      controller.abort()
      return request.options.find((option) => option.kind === "allow_once")!.id
    },
  })
  expect(existsSync(file)).toBeFalse()
  expect(events.some((event) => event.type === "text")).toBeFalse()
})

test("warm and restarted turns keep one original native identity and do not replay history", async () => {
  const { adapter, ctx, events, log } = fixture()
  await adapter.reply("message", ctx)
  const native = events.find((event) => event.type === "native")?.nativeId
  if (!native) throw new Error("Expected a native ZCode session ID")
  await adapter.reply("message", { ...ctx, nativeId: native })
  adapter.release?.(ctx.sessionId)
  await adapter.reply("message", { ...ctx, nativeId: native })
  const source = readFileSync(log, "utf8")
  expect(source.match(/"type":"createSession"/g)).toHaveLength(1)
  expect(source.match(/"method":"v4\/conversation\/subscribe"/g)).toHaveLength(2)
  expect(events.filter((event) => event.type === "native").map((event) => event.nativeId)).toEqual([native, native, native])
  const replies = events.filter((event) => event.type === "text").map((event) => event.text)
  expect(new Set(replies)).toEqual(new Set(["fixture reply"]))
})

test("a different native identity in a resumed snapshot cannot replace the binding", async () => {
  const { adapter, ctx, events } = fixture("resume")
  await expect(adapter.reply("message", { ...ctx, nativeId: "sess_original" })).rejects.toThrow(/session identity/i)
  expect(events.some((event) => event.type === "native")).toBeFalse()
})


test("parallel workspaces keep native model and permission decisions local", async () => {
  const { adapter, ctx, file, log } = fixture()
  const second = join(ctx.cwd, "second")
  mkdirSync(second)
  const chosen: string[] = []
  const runs = [
    { ...ctx, model: '["local","first"]', askPermission: async () => "deny" },
    {
      ...ctx, sessionId: "second", cwd: second, model: '["local","second"]',
      askPermission: async () => "allowOnce",
    },
  ]
  await Promise.all(runs.map((run) => adapter.reply("edit", {
    ...run,
    emit: (event) => {
      if (event.type === "native") chosen.push(event.nativeId)
    },
  })))
  expect(new Set(chosen).size).toBe(2)
  expect(existsSync(file)).toBeFalse()
  expect(readFileSync(join(second, "test.txt"), "utf8")).toBe("test")

  const source = readFileSync(log, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line.slice(line.indexOf(" ") + 1)) as { params?: { type: string; sessionId: string; payload: { modelSelection?: { modelId: string }; answer?: { optionId: string } } } })
  const calls = source.flatMap((frame) => frame.params ? [frame.params] : [])
  for (const [model, answer] of [["first", "deny"], ["second", "allowOnce"]]) {
    const send = calls.find((call) => call.type === "sendText" && call.payload.modelSelection?.modelId === model)
    if (!send) throw new Error("Expected a prompt for the selected ZCode model")
    expect(calls.find((call) => call.type === "resolveInteraction" && call.sessionId === send.sessionId)?.payload.answer?.optionId).toBe(answer)
  }
})

test("reports a native interruption without a local abort", async () => {
  const { adapter, ctx, events } = fixture()
  await adapter.reply("native-interruption", ctx)
  expect(ctx.signal.aborted).toBeFalse()
  expect(events.filter((event) => event.type === "lifecycle" && event.phase === "terminal")).toEqual([
    expect.objectContaining({ terminalStatus: "interrupted" }),
  ])
})

test("fails on the current native turn header without a matching session error", async () => {
  const { adapter, ctx, events } = fixture()
  await expect(adapter.reply("native-failure", ctx)).rejects.toThrow(/ZCode reported that turn .* failed/)
  expect(events.filter((event) => event.type === "lifecycle" && event.phase === "terminal")).toEqual([
    expect.objectContaining({ terminalStatus: "failed" }),
  ])
})

test("reports both the occupied token count and context window", async () => {
  const { adapter, ctx, events } = fixture()
  await adapter.reply("message", ctx)
  expect(events).toContainEqual({ type: "contextSnapshot", used: 9443, size: 1000000, observedAt: expect.any(Number) })
})

for (const stopFrame of [true, false]) {
  const scenario = stopFrame ? "after a stop frame" : "when the stop frame is missing"
  test(`the next turn resumes the same native ZCode session ${scenario}`, async () => {
    const { adapter, ctx, controller, events, log } = fixture(stopFrame ? "" : "no-stop-frame")
    let showPermission!: () => void
    const pendingApproval = new Promise<void>((resolve) => { showPermission = resolve })
    const running = adapter.reply("edit", {
      ...ctx,
      askPermission: async (_request, withdraw) => {
        showPermission()
        return new Promise((resolve) => withdraw?.addEventListener("abort", () => resolve(null), { once: true }))
      },
    })
    await pendingApproval
    const nativeId = events.find((event) => event.type === "native")?.nativeId
    if (!nativeId) throw new Error("Expected a persisted ZCode session")
    const next = { ...ctx, nativeId, signal: new AbortController().signal }
    await expect(adapter.reply("message", next)).rejects.toThrow(/already has an active turn/)
    controller.abort()
    const resumed = adapter.reply("message", next)
    await Promise.all([running, resumed])

    expect(events.filter((event) => event.type === "native").map((event) => event.nativeId)).toEqual([nativeId, nativeId])
    expect(events.filter((event) => event.type === "text").map((event) => event.text)).toEqual(["fixture reply"])
    const frames = readFileSync(log, "utf8").split("\n")
    const open = frames.filter((line) => line.includes('"method":"v4/conversation/subscribe"'))
    expect(open).toHaveLength(2)
    expect(open[0].split(" ")[0]).not.toBe(open[1].split(" ")[0])
    expect(frames.filter((line) => line.includes('"type":"createSession"'))).toHaveLength(1)
  })
}

function answeredResult(log: string): { action: string; content?: { answers: Record<string, string> } } | undefined {
  for (const line of readFileSync(log, "utf8").trim().split("\n")) {
    const frame = JSON.parse(line.slice(line.indexOf(" ") + 1)) as { id?: string; result?: { action?: string } }
    if (frame.id === "server-1" && frame.result?.action) return frame.result as never
  }
}

test("a ZCode question becomes a question card and the answer goes back in the recorded shape", async () => {
  const { adapter, ctx, log } = fixture()
  const shown: unknown[] = []
  let permissions = 0
  await adapter.reply("ask", {
    ...ctx,
    askPermission: async () => { permissions++; return null },
    askQuestion: async (request) => { shown.push(request); return { "Pick a color": "Blue" } },
  })
  expect(permissions).toBe(0)
  expect(shown).toEqual([{ questions: [{
    question: "Pick a color", header: "Color", multiSelect: false, allowsOther: true,
    options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cold" }],
  }] }])
  expect(answeredResult(log)).toEqual({ action: "accept", content: { answers: { "Pick a color": "Blue" } } })
})

test("a ZCode question without options shows a free-text card", async () => {
  const { adapter, ctx, log } = fixture()
  const shown: Array<{ questions: Array<{ options: unknown[]; allowsOther: boolean }> }> = []
  await adapter.reply("ask-free", {
    ...ctx,
    askQuestion: async (request) => { shown.push(request as never); return { "Name it": "teal" } },
  })
  expect(shown[0]!.questions[0]).toMatchObject({ options: [], allowsOther: true })
  expect(answeredResult(log)).toEqual({ action: "accept", content: { answers: { "Name it": "teal" } } })
})

test("an unanswered ZCode question is cancelled", async () => {
  const { adapter, ctx, log } = fixture()
  await adapter.reply("ask", ctx)
  expect(answeredResult(log)).toEqual({ action: "cancel" })
})

test("stop while a ZCode question is open cancels it and ends the turn interrupted", async () => {
  const { adapter, ctx, controller, events, log } = fixture()
  let shown!: () => void
  const open = new Promise<void>((resolve) => { shown = resolve })
  const running = adapter.reply("ask", {
    ...ctx,
    askQuestion: async (_request, withdraw) => {
      shown()
      return new Promise((resolve) => withdraw?.addEventListener("abort", () => resolve(null), { once: true }))
    },
  })
  await open
  controller.abort()
  await running
  expect(answeredResult(log)).toEqual({ action: "cancel" })
  expect(events.filter((event) => event.type === "lifecycle" && event.phase === "terminal")).toEqual([
    expect.objectContaining({ terminalStatus: "interrupted" }),
  ])
})

for (const approve of [true, false]) {
  test(approve ? "approving a ZCode plan answers with the approve label" : "rejecting a ZCode plan declines it", async () => {
    const { adapter, ctx, log } = fixture()
    const shown: Array<{ tool: string; detail: string }> = []
    await adapter.reply("plan", {
      ...ctx,
      askPermission: async (request) => {
        shown.push(request)
        return request.options.find((option) => option.kind === (approve ? "allow_once" : "reject_once"))!.id
      },
    })
    expect(shown).toHaveLength(1)
    expect(shown[0]!.detail).toContain("# Plan")
    expect(answeredResult(log)).toEqual(approve
      ? { action: "accept", content: { answers: { "Review this implementation plan.": "Approve" } } }
      : { action: "decline" })
  })
}

function sendTexts(log: string): Array<{ payload: { text: string; mode: string; planEnabled?: boolean; attachments?: Array<{ ref: string; fileName: string; mime: string; bytes: number }> } }> {
  return readFileSync(log, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line.slice(line.indexOf(" ") + 1)) as { params?: { type: string; payload: never } })
    .flatMap((frame) => frame.params?.type === "sendText" ? [frame.params as never] : [])
}

test("plan mode sends the native plan mode with planEnabled", async () => {
  const { adapter, ctx, log } = fixture()
  await adapter.reply("hello", { ...ctx, permissionMode: "plan" })
  expect(sendTexts(log)[0]!.payload).toMatchObject({ mode: "plan", planEnabled: true })
})

test("plan then build keeps native id", async () => {
  const { adapter, ctx, log } = fixture()
  await adapter.reply("one", { ...ctx, permissionMode: "plan" })
  await adapter.reply("two", { ...ctx, permissionMode: "ask" })
  const sent = sendTexts(log)
  expect(sent.map((call) => call.payload.mode)).toEqual(["plan", "build"])
  expect(sent[1]!.payload.planEnabled).toBeFalsy()
})

test("maps Rudder modes to the native submission mode", async () => {
  const { adapter, ctx, log } = fixture()
  for (const mode of ["acceptEdits", "bypassPermissions", "guarded"]) await adapter.reply("hi", { ...ctx, permissionMode: mode })
  expect(sendTexts(log).map((call) => call.payload.mode)).toEqual(["edit", "yolo", "guarded"])
})

test("sends an attached image as a local-path attachment", async () => {
  const { adapter, ctx, log } = fixture()
  const path = join(ctx.cwd, "shot.png")
  writeFileSync(path, "png-bytes")
  await adapter.reply("look", { ...ctx, images: [{ path, mediaType: "image/png", bytes: 9 }] })
  expect(sendTexts(log)[0]!.payload.attachments).toEqual([{ ref: path, fileName: "shot.png", mime: "image/png", bytes: 9 }])
})

test("an over-limit image falls back to a path silently", async () => {
  const { adapter, ctx, log, events } = fixture()
  const path = join(ctx.cwd, "big.png")
  writeFileSync(path, "x")
  await adapter.reply("look", { ...ctx, images: [{ path, mediaType: "image/png", bytes: 8 * 1024 * 1024 + 1 }] })
  expect(sendTexts(log)[0]!.payload.attachments).toBeUndefined()
  expect(sendTexts(log)[0]!.payload.text).toBe(`look\n\nAttached files (on this computer):\n- ${path}`)
  expect(events.filter((event) => event.type === "text" && event.notice)).toEqual([])
})

describe("ZCode process supervision", () => {
  test("replaces idle ZCode process on diskVersion/binary upgrade keeping nativeId and retires on processIdleMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-zcode-sup-"))
    const authorized = join(dir, "login")
    const log = join(dir, "log")
    const watched = join(dir, "zcode-bin")
    writeFileSync(watched, "v1")
    utimesSync(watched, 1_000, 1_000)

    let diskVer = "1.0.0"
    const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
    const adapter = createZCodeAdapter({
      spec,
      command: [process.execPath, join(import.meta.dir, "fixtures/zcode/fake-zcode.ts"), log, authorized, ""],
      watchedBinaryFiles: () => [watched],
      diskVersion: () => diskVer,
      runtimePolicy: { processIdleMs: 60 },
      lifecycleLog,
    })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    const events: AgentEvent[] = []
    const ctx: AdapterContext = {
      sessionId: "rudder",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: (e) => { events.push(e) },
      askPermission: async () => null,
      askQuestion: async () => null,
    }
    await adapter.reply("one", ctx)
    const pid1 = adapter.processes!()[0]!.pid
    const nativeEv1 = events.find((e) => e.type === "native")
    const nativeId1 = nativeEv1?.type === "native" ? nativeEv1.nativeId : undefined
    expect(nativeId1).toMatch(/^sess_/)

    writeFileSync(watched, "v2-bigger")
    diskVer = "1.1.0"
    const events2: AgentEvent[] = []
    await adapter.reply("two", { ...ctx, emit: (e) => { events2.push(e) } })
    const pid2 = adapter.processes!()[0]!.pid
    expect(pid2).not.toBe(pid1)
    const nativeEv2 = events2.find((e) => e.type === "native")
    const nativeId2 = nativeEv2?.type === "native" ? nativeEv2.nativeId : undefined
    expect(nativeId2).toBe(nativeId1)
    expect(adapter.processStats!()[0]?.pid).toBe(pid2)
    expect(lifecycleLog.recent().some((e) => e.pid === pid1 && e.reason === "cli_upgraded" && e.action === "closed")).toBe(true)

    const deadline = Date.now() + 3_000
    while (adapter.processes!().length > 0 && Date.now() < deadline) await Bun.sleep(10)
    expect(adapter.processes!()).toEqual([])
    expect(lifecycleLog.recent().some((e) => e.pid === pid2 && e.reason === "idle_retired")).toBe(true)
  })

  test("records control timeout in lifecycleLog for wedged listExternal and supports recycleProcess", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-zcode-timeout-"))
    const script = join(dir, "hang-list.ts")
    writeFileSync(
      script,
      `const dec = new TextDecoder();
let buf = "";
const send = (m) => console.log(JSON.stringify(m));
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "runtime/capabilities") {
      send({ id: msg.id, result: { sessionWorkspaceRouting: true, historyFirst: true } });
    } else if (msg.method === "v4/command" && msg.params?.type === "createSession") {
      send({ id: msg.id, result: { commandId: msg.params.commandId, status: "accepted", result: { sessionId: msg.params.payload.sessionId } } });
    } else if (msg.method === "v4/conversation/subscribe") {
      send({ id: msg.id, result: { ack: { subscriptionId: "sub-1" } } });
      send({ method: "v4/conversation/frame", params: { wireVersion: 3, kind: "complete", subscriptionId: "sub-1", topic: msg.params.topic, frame: { subscriptionId: "sub-1", topic: msg.params.topic, payload: { kind: "snapshot", snapshot: { protocolVersion: 1, sessionId: msg.params.topic.slice(13), config: {} } } } } });
    } else if (msg.method === "v4/command" && msg.params?.type === "sendText") {
      send({ id: msg.id, result: { commandId: msg.params.commandId, status: "accepted", result: { delivery: "startNow" } } });
      const topic = "conversation/" + msg.params.sessionId;
      send({ method: "v4/conversation/frame", params: { wireVersion: 3, kind: "complete", subscriptionId: "sub-1", topic, frame: { subscriptionId: "sub-1", topic, payload: { kind: "deltas", deltas: [{ op: "row.upserted", row: { rowId: 1, kind: "turnHeader", turnId: msg.params.commandId, sourceCommandId: msg.params.commandId, state: "completedSuccess" } }, { op: "state.updated", patch: { control: { phase: "completedSuccess", activeWorks: [] } } }] } } } });
    }
    // session/list intentionally hangs!
  }
}
`,
    )
    const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
    const adapter = createZCodeAdapter({
      spec,
      command: [process.execPath, script],
      requestTimeoutMs: 120,
      listTimeoutMs: 120,
      lifecycleLog,
    })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    await expect(adapter.listExternal!({ since: 0, limit: 10 })).rejects.toThrow(/timed out/)
    expect(lifecycleLog.recent().some((e) => e.reason === "control_timeout" && e.action === "poisoned")).toBe(true)

    await adapter.reply("hi", {
      sessionId: "s-rec",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: () => {},
      askPermission: async () => null,
      askQuestion: async () => null,
    })
    const pid = adapter.processes!()[0]!.pid
    expect(await adapter.recycleProcess!(pid, "high_memory_soft")).toBe("closed")
    expect(adapter.processStats!()).toEqual([])
  })

  test("failed draining turn closes child process, clears drainingSessions, and unblocks follow-up turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-zcode-drain-fail-"))
    const authorized = join(dir, "login")
    const log = join(dir, "log")
    const lifecycleLog = new ProcessLifecycleLog({ quiet: true })
    const adapter = createZCodeAdapter({
      spec,
      command: [process.execPath, join(import.meta.dir, "fixtures/zcode/fake-zcode.ts"), log, authorized, ""],
      lifecycleLog,
    })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    let shown!: () => void
    const pendingPermission = new Promise<void>((resolve) => {
      shown = resolve
    })
    let failPermission!: (err: Error) => void
    const running = adapter.reply("edit", {
      sessionId: "s-drain-fail",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: () => {},
      askPermission: () => {
        shown()
        return new Promise<string | null>((_resolve, reject) => {
          failPermission = reject
        })
      },
      askQuestion: async () => null,
    })

    await pendingPermission
    const pid = adapter.processes!()[0]!.pid
    expect(await adapter.recycleProcess!(pid, "high_memory_soft")).toBe("draining")
    failPermission(new Error("permission channel broke"))
    await expect(running).rejects.toThrow("permission channel broke")

    expect(adapter.processes!()).toEqual([])
    expect(adapter.processStats!()).toEqual([])
    expect(lifecycleLog.recent()).toContainEqual(
      expect.objectContaining({
        pid,
        reason: "high_memory_soft",
        action: "closed",
        detail: "drained zcode process failed",
      }),
    )

    const followUpEvents: AgentEvent[] = []
    await adapter.reply("message", {
      sessionId: "s-drain-fail",
      cwd: dir,
      permissionMode: "ask",
      signal: new AbortController().signal,
      emit: (event) => { followUpEvents.push(event) },
      askPermission: async () => null,
      askQuestion: async () => null,
    })
    expect(followUpEvents.filter((event) => event.type === "text").map((event) => event.text)).toEqual(["fixture reply"])
  })

  test("malformed non-JSON model id throws structured invalid error instead of SyntaxError", async () => {
    const f = fixture()
    writeFileSync(f.authorized, "ok")
    await expect(f.adapter.reply("hi", { ...f.ctx, model: "not-json" })).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringContaining("Invalid ZCode model selection"),
    })
  })

  test("listModels coalesces overlapping probes and forgetDetect resets in-flight coalescing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder-zcode-coalesce-"))
    const countFile = join(dir, "count.txt")
    const gateFile = join(dir, "gate.txt")
    writeFileSync(countFile, "0")
    const script = join(dir, "slow-zcode.ts")
    writeFileSync(
      script,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const countFile = ${JSON.stringify(countFile)};
const gateFile = ${JSON.stringify(gateFile)};
const n = Number(readFileSync(countFile, "utf8")) + 1;
writeFileSync(countFile, String(n));
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "runtime/capabilities") {
      send({ id: msg.id, result: { sessionWorkspaceRouting: true, historyFirst: true } });
    } else if (msg.method === "session/create") {
      while (!existsSync(gateFile)) await Bun.sleep(5);
      send({ id: msg.id, result: {
        protocol: { name: "ZCode Protocol", version: 1 },
        settings: { model: {
          current: { providerId: "prov", modelId: "m-" + n },
          available: [{ ref: { providerId: "prov", modelId: "m-" + n }, label: "M " + n }],
        } },
      } });
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const adapter = createZCodeAdapter({ spec, command: [process.execPath, script] })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    })

    const first = adapter.listModels!()
    const second = adapter.listModels!()
    while (Number(readFileSync(countFile, "utf8")) < 1) await Bun.sleep(5)
    expect(Number(readFileSync(countFile, "utf8"))).toBe(1)

    adapter.forgetDetect!()
    const afterForget = adapter.listModels!()
    while (Number(readFileSync(countFile, "utf8")) < 2) await Bun.sleep(5)
    writeFileSync(gateFile, "go")
    const [a, b, c] = await Promise.all([first, second, afterForget])
    expect(a.map((m) => m.id)).toEqual([JSON.stringify(["prov", "m-1"])])
    expect(b.map((m) => m.id)).toEqual([JSON.stringify(["prov", "m-1"])])
    expect(c.map((m) => m.id)).toEqual([JSON.stringify(["prov", "m-2"])])
    expect(Number(readFileSync(countFile, "utf8"))).toBe(2)
  })

  test("expandZCodeSkillPrompt formats /skill invocations and leaves other prompts unchanged", () => {
    expect(expandZCodeSkillPrompt("hello world")).toBe("hello world")
    expect(expandZCodeSkillPrompt("/custom-cmd arg")).toBe("/custom-cmd arg")
    expect(expandZCodeSkillPrompt("/skill my-sk")).toContain("First call the `Skill` tool with name `my-sk` before doing the task.")
    expect(expandZCodeSkillPrompt("/skill my-sk")).toContain("No additional user request was provided.")
    expect(expandZCodeSkillPrompt("/skill my-sk audit auth")).toContain("User request: audit auth")
    expect(expandZCodeSkillPrompt("/skill bad`name task")).toBe("/skill bad`name task")
  })

  test("reply expands /skill invocations in v4/command sendText payload", async () => {
    const { adapter, ctx, log } = fixture()
    await adapter.reply("/skill proj-sk audit auth", ctx)
    const sent = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line.slice(line.indexOf(" ") + 1)) as { method?: string; params?: { type?: string; payload?: { text?: string } } })
      .find((entry) => entry.method === "v4/command" && entry.params?.type === "sendText")
    expect(sent?.params?.payload?.text).toBe(expandZCodeSkillPrompt("/skill proj-sk audit auth"))
    expect(sent?.params?.payload?.text).toContain("First call the `Skill` tool with name `proj-sk` before doing the task.")
    expect(sent?.params?.payload?.text).toContain("User request: audit auth")
  })

  test("listCommands merges skills and commands with scope precedence, degrades on -32601, coalesces, and invalidates on dir change", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-zcode-cmds-"))
    const proj = join(root, "proj")
    mkdirSync(join(proj, ".zcode", "commands"), { recursive: true })
    writeFileSync(join(proj, ".zcode", "commands", "deploy.md"), "---\ndescription: Deploy\n---\n")
    const countFile = join(root, "count.txt")
    const modeFile = join(root, "mode.txt")
    writeFileSync(countFile, "0")
    writeFileSync(modeFile, "both")
    const prevData = process.env.ZCODE_DATA_BASE_DIR
    process.env.ZCODE_DATA_BASE_DIR = join(root, "data")
    mkdirSync(join(root, "data", ".zcode", "commands"), { recursive: true })
    writeFileSync(join(root, "data", ".zcode", "commands", "user-cmd.md"), "---\ndescription: User cmd\n---\n")

    const script = join(root, "fake-zcode-cmds.ts")
    writeFileSync(
      script,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const countFile = ${JSON.stringify(countFile)};
const modeFile = ${JSON.stringify(modeFile)};
writeFileSync(countFile, String(Number(readFileSync(countFile, "utf8")) + 1));
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const mode = readFileSync(modeFile, "utf8").trim();
    if (msg.method === "runtime/capabilities") {
      send({ id: msg.id, result: { sessionWorkspaceRouting: true, historyFirst: true } });
    } else if (msg.method === "workspace/readPresentation") {
      if (mode === "none" || mode === "skills-only") {
        send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
      } else {
        await Bun.sleep(20);
        send({ id: msg.id, result: { workspace: msg.params.workspace, mode: "build", slashCommands: [
          { name: "compact", description: "Compact", source: "builtin" },
          { name: "deploy", description: "Deploy cmd", source: "custom" },
          { name: "user-cmd", description: "User cmd", source: "custom" },
          { name: "shared", description: "Command copy", source: "custom" },
        ] } });
      }
    } else if (msg.method === "skills/referenceCatalog") {
      if (mode === "none" || mode === "cmds-only") {
        send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
      } else {
        const extra = existsSync(process.cwd() + "/.zcode/skills/added/SKILL.md")
          ? [{ id: "3", name: "added", description: "Added skill", path: "/p", scope: "workspace", enabled: true }]
          : [];
        send({ id: msg.id, result: { authority: "workspace", skills: [
          { id: "1", name: "shared", description: "Project skill copy", path: "/p", scope: "workspace", enabled: true },
          { id: "2", name: "disabled-sk", description: "Off", path: "/p", scope: "workspace", enabled: false },
          { id: "4", name: "u-sk", description: "User skill", path: "/u", scope: "user", enabled: true },
          { id: "5", name: "browse", description: "Plugin skill", path: "/pl", scope: "plugin", pluginName: "browser", enabled: true },
          ...extra,
        ] } });
      }
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
}
`,
    )
    const adapter = createZCodeAdapter({ spec, command: [process.execPath, script] })
    cleanup.push(async () => {
      await adapter.dispose?.()
      if (prevData === undefined) delete process.env.ZCODE_DATA_BASE_DIR
      else process.env.ZCODE_DATA_BASE_DIR = prevData
      rmSync(root, { recursive: true, force: true })
    })

    const [first, second] = await Promise.all([adapter.listCommands!(proj), adapter.listCommands!(proj)])
    expect(first).toEqual(second)
    expect(Number(readFileSync(countFile, "utf8"))).toBe(1)
    expect(first).toEqual([
      { name: "browser:browse", insert: "/skill browse", kind: "skill", description: "Plugin skill", source: "plugin:browser" },
      { name: "compact", insert: "/compact", kind: "command", description: "Compact", source: "agent" },
      { name: "deploy", insert: "/deploy", kind: "command", description: "Deploy cmd", source: "project" },
      { name: "shared", insert: "/skill shared", kind: "skill", description: "Project skill copy", source: "project" },
      { name: "u-sk", insert: "/skill u-sk", kind: "skill", description: "User skill", source: "user" },
      { name: "user-cmd", insert: "/user-cmd", kind: "command", description: "User cmd", source: "user" },
    ])

    // Adding a project skill invalidates cache immediately.
    mkdirSync(join(proj, ".zcode", "skills", "added"), { recursive: true })
    writeFileSync(join(proj, ".zcode", "skills", "added", "SKILL.md"), "---\nname: added\ndescription: Added skill\n---\n")
    const refreshed = (await adapter.listCommands!(proj))!
    expect(Number(readFileSync(countFile, "utf8"))).toBe(2)
    expect(refreshed.find((c) => c.name === "added")).toEqual({
      name: "added",
      insert: "/skill added",
      kind: "skill",
      description: "Added skill",
      source: "project",
    })

    // Partial and full -32601 graceful degradation.
    adapter.forgetDetect!()
    writeFileSync(modeFile, "cmds-only")
    expect((await adapter.listCommands!(proj))?.every((c) => c.kind === "command")).toBe(true)
    adapter.forgetDetect!()
    writeFileSync(modeFile, "none")
    expect(await adapter.listCommands!(proj)).toEqual([])
  })

  test("commandCache evicts least recently used entry past 64 directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "rudder-zcode-lru-"))
    const countFile = join(root, "count.txt")
    const fakeSh = join(root, "fake-zcode.sh")
    writeFileSync(countFile, "")
    writeFileSync(
      fakeSh,
      `#!/bin/sh
echo x >> ${JSON.stringify(countFile)}
while IFS= read -r line; do
  req_id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9]*\\).*/\\1/p')
  [ -z "$req_id" ] && req_id=$(printf '%s' "$line" | sed -n 's/.*"id":"\\([^"]*\\)".*/"\\1"/p')
  case "$line" in
    *"runtime/capabilities"*)
      printf '{"id":%s,"result":{"sessionWorkspaceRouting":true,"historyFirst":true}}\\n' "$req_id"
      ;;
    *"workspace/readPresentation"*)
      printf '{"id":%s,"result":{"mode":"build","slashCommands":[{"name":"ok","source":"builtin"}]}}\\n' "$req_id"
      ;;
    *"skills/referenceCatalog"*)
      printf '{"id":%s,"result":{"authority":"workspace","skills":[]}}\\n' "$req_id"
      ;;
    *)
      [ -n "$req_id" ] && printf '{"id":%s,"result":{}}\\n' "$req_id"
      ;;
  esac
done
`,
      { mode: 0o755 },
    )
    const adapter = createZCodeAdapter({ spec, command: [fakeSh] })
    cleanup.push(async () => {
      await adapter.dispose?.()
      rmSync(root, { recursive: true, force: true })
    })
    const dirs = Array.from({ length: 65 }, (_, i) => {
      const d = join(root, `d-${i}`)
      mkdirSync(d, { recursive: true })
      return d
    })
    for (const d of dirs) await adapter.listCommands!(d)
    const countSpawns = () => readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length
    expect(countSpawns()).toBe(65)
    await adapter.listCommands!(dirs[64]!)
    expect(countSpawns()).toBe(65)
    await adapter.listCommands!(dirs[0]!)
    expect(countSpawns()).toBe(66)
  })
})
