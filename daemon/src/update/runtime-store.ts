import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readJsonOrNull } from "./atomic-json"

/** Same grammar as the Rust launcher (Global Constraints). */
export const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/

export type RuntimeInfo = { version: string; schemaEpoch: number; sha256: string; installedAt: number }
export type RollbackRecord = { from: string; to: string; at: number }

function checkedVersion(version: string): string {
  if (!VERSION_RE.test(version)) throw new Error(`invalid runtime version: ${JSON.stringify(version)}`)
  return version
}

/** Side-by-side runtimes under RUDDER_HOME/runtimes. Pointer files are one line, written tmp + rename so a power cut leaves old or new. */
export class RuntimeStore {
  readonly runtimesDir: string
  private readonly home: string
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  /** staging dir -> version dir it was installed as (null until install). Cleanup never touches either while registered. */
  private readonly active = new Map<string, string | null>()

  constructor(home: string, opts: { platform?: NodeJS.Platform; now?: () => number } = {}) {
    this.home = home
    this.runtimesDir = join(home, "runtimes")
    this.platform = opts.platform ?? process.platform
    this.now = opts.now ?? Date.now
  }

  binaryPath(version: string): string {
    return join(this.runtimesDir, checkedVersion(version), this.platform === "win32" ? "rudder.exe" : "rudder")
  }

  current(): Promise<string | null> {
    return this.readPointer("current")
  }

  previous(): Promise<string | null> {
    return this.readPointer("previous")
  }

  async makeStaging(): Promise<string> {
    await mkdir(this.runtimesDir, { recursive: true, mode: 0o700 })
    const dir = await mkdtemp(join(this.runtimesDir, ".staging-"))
    this.active.set(dir, null)
    await chmod(dir, 0o700)
    return dir
  }

  async install(staging: string, info: RuntimeInfo): Promise<void> {
    checkedVersion(info.version)
    await writeFile(join(staging, "runtime.json"), JSON.stringify(info), { mode: 0o600 })
    const target = join(this.runtimesDir, info.version)
    await rm(target, { recursive: true, force: true })
    await rename(staging, target)
    if (this.active.has(staging)) this.active.set(staging, target)
  }

  /** Ends protection for a staging dir and the version it became; call on every exit path once the pointers are settled. */
  releaseStaging(staging: string): void {
    this.active.delete(staging)
  }

  /** `previous` first: a cut between the two writes leaves current untouched and previous merely stale. */
  async switchTo(target: string, previous: string): Promise<void> {
    checkedVersion(target)
    checkedVersion(previous)
    await this.writePointer("previous", previous)
    await this.writePointer("current", target)
  }

  async markHealthy(version: string): Promise<void> {
    await writeFile(join(this.runtimesDir, checkedVersion(version), ".healthy"), "", { mode: 0o600 })
  }

  /** Drops every version dir not in `keep` and every `.staging-*` that is not an in-flight apply; boots.json, pointers and rollback.json are never touched. */
  async cleanup(keep: readonly string[]): Promise<void> {
    let entries: import("node:fs").Dirent[]
    try {
      entries = await readdir(this.runtimesDir, { withFileTypes: true })
    } catch {
      return
    }
    const protectedPaths = new Set<string>()
    for (const [staging, target] of this.active) {
      protectedPaths.add(staging)
      if (target) protectedPaths.add(target)
    }
    for (const entry of entries) {
      if (protectedPaths.has(join(this.runtimesDir, entry.name))) continue
      const stale = entry.name.startsWith(".staging-") || (entry.isDirectory() && VERSION_RE.test(entry.name) && !keep.includes(entry.name))
      if (stale) await rm(join(this.runtimesDir, entry.name), { recursive: true, force: true })
    }
  }

  async peekRollback(): Promise<RollbackRecord | null> {
    const path = join(this.runtimesDir, "rollback.json")
    const raw = await readJsonOrNull(path)
    if (raw === null) {
      // Unparsable content must not linger either; a missing file makes this a no-op.
      await unlink(path).catch(() => undefined)
      return null
    }
    const r = raw as Partial<RollbackRecord>
    if (typeof r.from !== "string" || typeof r.to !== "string" || !VERSION_RE.test(r.from) || !VERSION_RE.test(r.to)) {
      await unlink(path).catch(() => undefined)
      return null
    }
    if (typeof r.at !== "number" || !Number.isFinite(r.at)) {
      await unlink(path).catch(() => undefined)
      return null
    }
    return { from: r.from, to: r.to, at: r.at }
  }

  async clearRollback(): Promise<void> {
    await unlink(join(this.runtimesDir, "rollback.json")).catch(() => undefined)
  }

  async takeRollback(): Promise<RollbackRecord | null> {
    const record = await this.peekRollback()
    await this.clearRollback()
    return record
  }

  async writeDbEpoch(epoch: number): Promise<void> {
    if (!Number.isInteger(epoch) || epoch < 0) throw new Error(`invalid db epoch: ${epoch}`)
    const dir = join(this.home, "update")
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await this.writeLine(join(dir, "db-epoch"), String(epoch))
  }

  private async readPointer(name: "current" | "previous"): Promise<string | null> {
    try {
      const text = (await readFile(join(this.runtimesDir, name), "utf8")).trim()
      return VERSION_RE.test(text) ? text : null
    } catch {
      return null
    }
  }

  private async writePointer(name: "current" | "previous", version: string): Promise<void> {
    await mkdir(this.runtimesDir, { recursive: true, mode: 0o700 })
    await this.writeLine(join(this.runtimesDir, name), version)
  }

  private async writeLine(path: string, value: string): Promise<void> {
    const tmp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      await writeFile(tmp, `${value}\n`, { mode: 0o600 })
      await rename(tmp, path)
    } catch (error) {
      await rm(tmp, { force: true })
      throw error
    }
  }
}

/** 120 s after /health answers; `RUDDER_TEST_HEALTHY_MS` shortens it for acceptance runs, only with RUDDER_TLS=0. */
export function healthyDelayMs(env: Record<string, string | undefined> = process.env): number {
  const override = env.RUDDER_TEST_HEALTHY_MS?.trim()
  if (env.RUDDER_TLS === "0" && override && /^[0-9]+$/.test(override) && Number(override) > 0) return Number(override)
  return 120_000
}

export function armHealthyMarker(opts: {
  store: RuntimeStore
  version: string
  keep: () => Promise<string[]>
  delayMs?: number
  setTimer?: typeof setTimeout
  log: (l: string) => void
  onHealthy?: () => void
}): () => void {
  const set = opts.setTimer ?? setTimeout
  let cancelled = false
  const timer = set(() => {
    if (cancelled) return
    void (async () => {
      try {
        await opts.store.markHealthy(opts.version)
        await opts.store.cleanup(await opts.keep())
        opts.onHealthy?.()
      } catch (error) {
        opts.log(`runtime ${opts.version}: could not mark healthy: ${error instanceof Error ? error.message : String(error)}`)
      }
    })()
  }, opts.delayMs ?? healthyDelayMs())
  ;(timer as { unref?: () => void }).unref?.()
  return () => {
    cancelled = true
    clearTimeout(timer)
  }
}
