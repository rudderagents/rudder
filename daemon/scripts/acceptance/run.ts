// bun rudderd/scripts/acceptance/run.ts <agent> [--only R1,R3] [--out <dir>] [--fake]
// Runs checklist rows against one agent's real CLI (or the fake adapter with --fake) and writes <out>/<agent>.{json,md}.
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type Catalog, CHECKS } from "./checks"
import { isVendorBlock, obj, openRun, type Outcome, type Row, VendorBlock } from "./harness"

export function renderMarkdown(agent: string, version: string, outcomes: Outcome[]): string {
  const lines = [`### ${agent} (${version}, ${new Date().toISOString().slice(0, 10)})`, "", "| 项 | 结果 | 说明 |", "|---|---|---|"]
  for (const o of outcomes) lines.push(`| ${o.row} | ${o.status} | ${o.detail.replaceAll("|", "\\|")}${o.evidence ? ` (证据: ${o.evidence.slice(0, 160).replaceAll("|", "\\|")})` : ""} |`)
  return `${lines.join("\n")}\n`
}

export async function runAgent(agent: string, rows: Row[], fake = false): Promise<{ version: string; outcomes: Outcome[] }> {
  const run = await openRun(agent, fake ? "fake" : undefined)
  const outcomes: Outcome[] = []
  try {
    const listed = await run.client.call("models.list", { agent })
    const entry = (listed.agents as unknown[] | undefined)?.map(obj).find((a) => a.id === agent)
    if (entry?.available !== true) {
      return { version: "?", outcomes: rows.map((row) => ({ row, status: "blocked" as const, detail: `unavailable: ${String(entry?.unavailableReason ?? "?")}` })) }
    }
    const catalog: Catalog = { capabilities: obj(entry.capabilities), models: ((listed.models as unknown[]) ?? []).map(obj), modes: ((listed.modes as unknown[]) ?? []).map(obj) }
    const version = String(entry.version ?? "?")
    let blocked: string | undefined
    for (const row of rows) {
      if (blocked) {
        outcomes.push({ row, status: "blocked", detail: blocked })
        continue
      }
      try {
        outcomes.push(await CHECKS[row](run, catalog))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (error instanceof VendorBlock || isVendorBlock(message)) {
          blocked = `vendor: ${message.slice(0, 200)}`
          outcomes.push({ row, status: "blocked", detail: blocked })
        } else outcomes.push({ row, status: "fail", detail: `error: ${message.slice(0, 200)}` })
      }
      console.log(`${agent} ${outcomes.at(-1)!.row} ${outcomes.at(-1)!.status} ${outcomes.at(-1)!.detail}`)
    }
    return { version, outcomes }
  } finally {
    await run.close().catch(() => {})
    rmSync(run.root, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const agent = args[0]
  if (!agent) throw new Error("usage: run.ts <agent> [--only R1,R3] [--out dir] [--fake]")
  const only = args.includes("--only") ? args[args.indexOf("--only") + 1]!.split(",") as Row[] : (Object.keys(CHECKS) as Row[])
  const out = args.includes("--out") ? args[args.indexOf("--out") + 1]! : "/tmp/rudder-accept-report"
  const { version, outcomes } = await runAgent(agent, only, args.includes("--fake"))
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, `${agent}.json`), JSON.stringify({ agent, version, outcomes }, null, 2))
  writeFileSync(join(out, `${agent}.md`), renderMarkdown(agent, version, outcomes))
  process.exit(outcomes.some((o) => o.status === "fail") ? 1 : 0)
}
