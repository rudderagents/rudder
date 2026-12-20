import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, rmSync } from "node:fs"
import type { posix } from "node:path"

const markers = ["rudder.sqlite", "rudderd-cert.pem", "rudderd-key.pem"]
const ownedFiles = [
  ...markers, "rudder.sqlite-shm", "rudder.sqlite-wal", "rudder.sqlite-journal",
  "dictation-polish.json", "rudder.sock", "rudder-local.json", "rudder-task.cmd", "rudder-task.xml", "pair-qr.png",
  "relay-key.pem", "relay-mode", "relay-state.json", "relays.json", "update-check.json", "account-key.json", "account.json",
]

export function isPurgeableDataDirectory(dir: string, home: string, path: typeof posix): boolean {
  if (!existsSync(dir)) return true
  if (!lstatSync(dir).isDirectory()) return false
  const canonical = realpathSync(dir)
  const caseFolded = process.platform === "win32" || process.platform === "darwin"
  const normalized = (file: string) => caseFolded ? file.toLowerCase() : file
  const homeDirectory = existsSync(home) ? realpathSync(home) : path.resolve(home)
  return normalized(canonical) !== normalized(homeDirectory) && path.dirname(canonical) !== canonical
    && markers.some((name) => existsSync(path.join(canonical, name)) && lstatSync(path.join(canonical, name)).isFile())
}

function removeEmpty(dir: string) {
  try {
    rmdirSync(dir)
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
  }
}

export function purgeDataDirectory(dir: string, defaultDir: string, path: typeof posix): void {
  if (!existsSync(dir)) return
  if (!lstatSync(dir).isDirectory()) throw new Error(`Rudder data directory changed before purge: ${dir}`)
  const caseFolded = process.platform === "win32" || process.platform === "darwin"
  const normalize = (file: string) => (caseFolded ? file.toLowerCase() : file)
  const canonicalDir = realpathSync(dir)
  const canonicalDefault = existsSync(defaultDir) ? realpathSync(defaultDir) : path.resolve(defaultDir)
  // Only the application's dedicated default directory can be removed as a tree.
  if (path.relative(normalize(canonicalDefault), normalize(canonicalDir)) === "") {
    rmSync(dir, { recursive: true, force: true })
    return
  }
  for (const name of ownedFiles) {
    const file = path.join(dir, name)
    if (existsSync(file) && !lstatSync(file).isDirectory()) rmSync(file, { force: true })
  }
  // A process exit between write and rename may leave a credential-bearing staging file.
  const dictationStaging = /^dictation-polish\.json\.tmp-[1-9]\d*-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && dictationStaging.test(entry.name)) rmSync(path.join(dir, entry.name), { force: true })
  }
  rmSync(path.join(dir, "turn-snapshots"), { recursive: true, force: true })
  // Cached thumbnails, update metadata, side-by-side runtimes and the Windows launcher copy live under the data directory.
  rmSync(path.join(dir, "thumbs"), { recursive: true, force: true })
  rmSync(path.join(dir, "update"), { recursive: true, force: true })
  rmSync(path.join(dir, "runtimes"), { recursive: true, force: true })
  rmSync(path.join(dir, "bin"), { recursive: true, force: true })
  const logs = path.join(dir, "logs")
  if (existsSync(logs) && lstatSync(logs).isDirectory()) {
    for (const name of ["rudder.out.log", "rudder.err.log"]) {
      const file = path.join(logs, name)
      if (existsSync(file) && !lstatSync(file).isDirectory()) rmSync(file, { force: true })
    }
    removeEmpty(logs)
  }
  removeEmpty(dir)
}
