import { readFileSync } from "node:fs"
import { rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { RelayLinkState } from "./link"

/** `RUDDER_HOME/relay-state.json`: what the running daemon's relay links are doing, for `rudder status`. */
export type RelayStateFile = { slotId: string; links: { base: string; state: RelayLinkState; since: number }[]; pid: number }

const FILE = "relay-state.json"
const RELAY_STATE_DEBOUNCE_MS = 50

type RelayStateWriter = {
  latest: RelayStateFile
  timer: ReturnType<typeof setTimeout> | null
  writing: boolean
  dirty: boolean
  waiters: Array<() => void>
}

const writers = new Map<string, RelayStateWriter>()

async function drainRelayStateWriter(dataDir: string, entry: RelayStateWriter): Promise<void> {
  if (entry.writing) return
  entry.writing = true
  try {
    while (entry.dirty) {
      entry.dirty = false
      const payload = JSON.stringify(entry.latest)
      const path = join(dataDir, FILE)
      const temp = `${path}.${process.pid}.tmp`
      try {
        await writeFile(temp, payload, { mode: 0o600 })
        await rename(temp, path)
      } catch (error) {
        console.warn(`rudderd: writing ${FILE} failed:`, error)
      }
    }
  } finally {
    entry.writing = false
    if (!entry.dirty && !entry.timer) {
      const waiters = entry.waiters.splice(0, entry.waiters.length)
      writers.delete(dataDir)
      for (const resolve of waiters) resolve()
    }
  }
}

export function writeRelayState(dataDir: string, state: RelayStateFile): void {
  let entry = writers.get(dataDir)
  if (!entry) {
    entry = { latest: state, timer: null, writing: false, dirty: true, waiters: [] }
    writers.set(dataDir, entry)
  } else {
    entry.latest = state
    entry.dirty = true
  }
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = setTimeout(() => {
    entry.timer = null
    void drainRelayStateWriter(dataDir, entry)
  }, RELAY_STATE_DEBOUNCE_MS)
  entry.timer.unref?.()
}

export async function flushRelayStates(): Promise<void> {
  const flushes: Promise<void>[] = []
  for (const [dataDir, entry] of [...writers.entries()]) {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    const done = new Promise<void>((resolve) => entry.waiters.push(resolve))
    flushes.push(done)
    void drainRelayStateWriter(dataDir, entry)
  }
  await Promise.all(flushes)
}

export function readRelayState(dataDir: string): RelayStateFile | null {
  try {
    // hotpath-lint: allow(no-sync-fs-hotpath) CLI-only `rudder status` read of relay-state.json
    const value = JSON.parse(readFileSync(join(dataDir, FILE), "utf8")) as RelayStateFile
    return typeof value.slotId === "string" && Array.isArray(value.links) ? value : null
  } catch {
    return null
  }
}

/** One line per link, e.g. `wss://relay.example connected (slot k5q3…)`. */
export function describeRelayState(state: RelayStateFile | null): string[] {
  if (!state) return ["unknown (the daemon has not written relay-state.json)"]
  if (state.links.length === 0) return ["off (disabled via rudder relay off or RUDDER_RELAY=off)"]
  return state.links.map((link) => `${link.base} ${link.state} (slot ${state.slotId})`)
}
