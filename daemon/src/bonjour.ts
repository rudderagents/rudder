/**
 * Bonjour advertising while the pairing window is open (spec 2026-11-26 connect-redesign, contract C2). The record
 * carries only `v=1` and the window id `w`: no fingerprint, token or account. Registration is delegated to the
 * system tool (`dns-sd` on macOS, `avahi-publish-service` on Linux) so it lives and dies with a child process; a
 * `/bin/sh` guard holds the child on a stdin pipe, so even a SIGKILLed daemon leaves no orphan advertisement.
 */
export const BONJOUR_TYPE = "_rudder._tcp"
const NAME_BYTES = 63

export type BonjourAd = { name: string; port: number; txtId: string }

export type Advertiser = { start(ad: BonjourAd): void; stop(): void }

const utf8Encoder = new TextEncoder()

/** The DNS-SD instance name: UTF-8, at most 63 bytes, never cutting a code point in half. */
export function instanceName(name: string): string {
  const source = name.trim() ? name : "Rudder"
  let out = ""
  let bytes = 0
  for (const char of source) {
    const size = utf8Encoder.encode(char).byteLength
    if (bytes + size > NAME_BYTES) break
    out += char
    bytes += size
  }
  return out || "Rudder"
}

/** The registration command for this platform, or null when this machine cannot advertise. */
export function bonjourCommand(
  platform: NodeJS.Platform,
  ad: BonjourAd,
  which: (bin: string) => string | null = (bin) => Bun.which(bin), // hotpath-lint: allow(no-sync-fs-hotpath) pairing-window-only avahi binary lookup on Linux
): string[] | null {
  const name = instanceName(ad.name)
  const txt = ["v=1", `w=${ad.txtId}`]
  if (platform === "darwin") return ["/usr/bin/dns-sd", "-R", name, BONJOUR_TYPE, "local", String(ad.port), ...txt]
  if (platform === "linux") {
    const avahi = which("avahi-publish-service")
    return avahi ? [avahi, "--", name, BONJOUR_TYPE, String(ad.port), ...txt] : null
  }
  return null
}

type Spawn = typeof Bun.spawn

// The guard prints the child's pid, then blocks reading the daemon's pipe; EOF (daemon exit, SIGKILL included) kills the child.
const GUARD = '"$@" & c=$!; echo "$c"; read -r _; kill "$c" 2>/dev/null'

export type Guarded = { proc: ReturnType<Spawn>; childPid: Promise<number> }

export function spawnGuarded(cmd: string[], spawn: Spawn = Bun.spawn): Guarded {
  const proc = spawn(["/bin/sh", "-c", GUARD, "rudder-bonjour", ...cmd], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  }) as ReturnType<Spawn>
  const childPid = (async () => {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
    const decoder = new TextDecoder()
    let text = ""
    try {
      while (!text.includes("\n")) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
      }
      text += decoder.decode()
    } finally {
      reader.releaseLock()
    }
    const pid = Number.parseInt(text, 10)
    if (!Number.isInteger(pid)) throw new Error(`bonjour guard printed no child pid: ${JSON.stringify(text)}`)
    return pid
  })()
  childPid.catch(() => {})
  return { proc, childPid }
}

async function end(guard: Guarded): Promise<void> {
  const { proc } = guard
  let exited = false
  try {
    ;(proc.stdin as { end(): void }).end()
  } catch {
    // already closed
  }
  const timer = setTimeout(() => {
    if (exited) return
    void guard.childPid.then(
      (pid) => {
        if (exited) return
        try {
          process.kill(pid)
        } catch {
          // Child already exited.
        }
      },
      () => {},
    )
    try {
      proc.kill()
    } catch {
      // Guard already exited.
    }
  }, 1000)
  timer.unref?.()
  try {
    await proc.exited
    exited = true
  } finally {
    exited = true
    clearTimeout(timer)
  }
}

export function createAdvertiser(
  deps: {
    platform?: NodeJS.Platform
    which?: (bin: string) => string | null
    spawn?: Spawn
    log?: (line: string) => void
  } = {},
): Advertiser {
  const platform = deps.platform ?? process.platform
  const log = deps.log ?? ((line) => console.log(line))
  let current: Guarded | null = null
  const stop = () => {
    const guard = current
    current = null
    if (guard) void end(guard)
  }
  return {
    start(ad) {
      stop()
      const cmd = bonjourCommand(platform, ad, deps.which)
      if (!cmd) {
        if (platform === "linux") log("rudderd: avahi-publish-service not found, not advertising on the local network")
        return
      }
      try {
        current = spawnGuarded(cmd, deps.spawn)
      } catch (error) {
        log(`rudderd: bonjour advertising failed to start: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
    stop,
  }
}
