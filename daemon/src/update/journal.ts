import { rm } from "node:fs/promises"
import { join } from "node:path"
import { readJsonOrNull, updateDir, writeJsonAtomic } from "./atomic-json"
import type { JournalEntry } from "./types"

function valid(v: unknown): v is JournalEntry {
  if (typeof v !== "object" || v === null) return false
  const e = v as Record<string, unknown>
  return (
    typeof e.target === "string" &&
    typeof e.from === "string" &&
    (e.stage === "applying" || e.stage === "restarting") &&
    typeof e.startedAt === "number" &&
    typeof e.attempt === "number" &&
    Array.isArray(e.crashes)
  )
}

export class Journal {
  private readonly path: string

  constructor(dataDir: string) {
    this.path = join(updateDir(dataDir), "journal.json")
  }

  async read(): Promise<JournalEntry | null> {
    const raw = await readJsonOrNull(this.path)
    return valid(raw) ? raw : null
  }

  write(e: JournalEntry): Promise<void> {
    return writeJsonAtomic(this.path, e)
  }

  async clear(): Promise<void> {
    await rm(this.path, { force: true })
  }
}
