// Replay directory reads against the production ACP registrations without launching a vendor CLI.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BUILTIN_AGENTS, cachedDetect } from "../../src/adapter/registry"

const serverNames: Record<string, string> = {
  antigravity: "Antigravity ACP Server",
  kimi: "Kimi Code CLI",
  "deepseek-harness": "deepseek-harness-acp",
  "mimo-code": "OpenCode",
}
const fake = join(import.meta.dir, "../../src/adapter/fixtures/acp/fake-agent.ts")
const dir = mkdtempSync(join(tmpdir(), "rudder-discovery-acceptance-"))
const rows = []
try {
  for (const entry of BUILTIN_AGENTS.filter(({ spec }) => spec.transport === "acp")) {
    const { id } = entry.spec
    const profile = join(dir, id + ".json")
    const log = join(dir, id + ".jsonl")
    writeFileSync(profile, JSON.stringify({
      initialize: {
        protocolVersion: 1,
        agentInfo: { name: serverNames[id] ?? id },
        agentCapabilities: { sessionCapabilities: { close: {} } },
      },
      turns: {},
    }))
    const adapter = entry.create(entry.spec, [process.execPath, fake, profile, log])
    const count = (method: string): number => existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n").filter(line => JSON.parse(line).method === method).length
      : 0
    try {
      const detect = cachedDetect(() => adapter.detect!(), entry.detectCache)
      const results = await Promise.all(Array.from({ length: 100 }, () => detect()))
      if (results.some(answer => !answer.available)) throw new Error(id + ": fixture failed availability check")
      const cold = count("session/new")
      detect.forget()
      await detect()
      const refreshed = count("session/new")
      await adapter.listModels?.()
      const afterModels = count("session/new")
      await adapter.listCommands?.(dir)
      rows.push({ id, cold, afterInvalidation: refreshed - cold, models: afterModels - refreshed, commands: count("session/new") - afterModels, prompts: count("session/prompt") })
    } finally {
      await adapter.dispose?.()
    }
  }
  console.log(JSON.stringify(rows, null, 2))
  if (process.argv.includes("--require-zero") && rows.some(row => row.cold || row.afterInvalidation || row.models || row.commands || row.prompts)) {
    process.exitCode = 1
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
