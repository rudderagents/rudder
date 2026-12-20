import { join } from "node:path"
import { readJsonOrNull, updateDir, writeJsonAtomic } from "./atomic-json"
import type { UpdateState } from "./types"

const MAX_PUSHES = 10

function defaults(): UpdateState {
  return {
    installId: crypto.randomUUID(),
    maxSerial: 0,
    control: { autoUpdateEnabled: true },
    halted: {},
    auto: true,
    failures: [],
    pushes: [],
    lastUpdate: null,
    rolledBack: null,
    available: null,
    lastCheckAt: 0,
    lastCheckOk: false,
    backoffStep: 0,
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** Merges a parsed file over defaults; wrong-typed fields fall back to defaults. */
function normalize(raw: unknown): UpdateState {
  const base = defaults()
  if (!isRecord(raw) || typeof raw.installId !== "string" || raw.installId === "") return base
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d)
  const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : [])
  return {
    installId: raw.installId,
    maxSerial: num(raw.maxSerial, 0),
    control: {
      autoUpdateEnabled: isRecord(raw.control) ? raw.control.autoUpdateEnabled !== false : true,
    },
    halted: isRecord(raw.halted) ? (raw.halted as Record<string, boolean>) : {},
    auto: raw.auto !== false,
    failures: arr(raw.failures),
    pushes: arr<UpdateState["pushes"][number]>(raw.pushes).slice(-MAX_PUSHES),
    lastUpdate: isRecord(raw.lastUpdate) ? (raw.lastUpdate as UpdateState["lastUpdate"]) : null,
    rolledBack:
      isRecord(raw.rolledBack) && typeof raw.rolledBack.from === "string" && typeof raw.rolledBack.at === "number"
        ? { from: raw.rolledBack.from, at: raw.rolledBack.at }
        : null,
    available:
      isRecord(raw.available) &&
      typeof raw.available.version === "string" &&
      (raw.available.level === "normal" || raw.available.level === "important" || raw.available.level === "critical")
        ? { version: raw.available.version, level: raw.available.level }
        : null,
    lastCheckAt: num(raw.lastCheckAt, 0),
    lastCheckOk: raw.lastCheckOk === true,
    backoffStep: num(raw.backoffStep, 0),
  }
}

export class UpdateStateStore {
  private chain: Promise<void> = Promise.resolve()

  private constructor(
    private readonly path: string,
    private state: UpdateState,
  ) {}

  static async open(dataDir: string): Promise<UpdateStateStore> {
    const path = join(updateDir(dataDir), "state.json")
    const store = new UpdateStateStore(path, normalize(await readJsonOrNull(path)))
    await writeJsonAtomic(path, store.state)
    return store
  }

  get(): Readonly<UpdateState> {
    return this.state
  }

  /** Serialized: each patch sees the previous patch's result; the file is written before resolving. */
  update(patch: (s: UpdateState) => void): Promise<void> {
    const run = this.chain.then(async () => {
      const next = structuredClone(this.state)
      patch(next)
      next.pushes = next.pushes.slice(-MAX_PUSHES)
      await writeJsonAtomic(this.path, next)
      this.state = next
    })
    this.chain = run.catch(() => {})
    return run
  }
}
