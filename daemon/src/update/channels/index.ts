import type { TerminalLocale } from "../../qr"
import type { RudderdRelease } from "../manifest"
import type { LauncherEnv } from "../launcher-env"
import type { ChannelKind } from "../types"
import { killTree } from "../../platform/spawn"
import { createAppManagedChannel } from "./app-managed"
import type { RuntimeStore } from "../runtime-store"
import { createHomebrewChannel } from "./homebrew"
import { createLauncherChannel } from "./launcher"
import { createUnmanagedChannel } from "./unmanaged"

export type CanApply =
  | { ok: true }
  | { ok: false; reason: "noBrew" | "notServiceOwner" | "noSupervisor" | "unmanaged" | "notPublished" | "noArtifact" | "notWritable" | "disk" }
export type ApplyResult =
  | { kind: "applied" }
  /** The request reached the app that installs (Sparkle): rudderd must keep running until that app relaunches it. */
  | { kind: "handedOff" }
  | { kind: "retryLater"; afterMs: number; reason: "brewLocked" | "notPublished" }
  | { kind: "failed"; reason: string }
export type SpawnFn = (
  argv: string[],
  opts: { env: Record<string, string>; timeoutMs: number; signal: AbortSignal; captureStdout?: boolean },
) => Promise<{ exitCode: number | null; stderr: string; stdout?: string; timedOut: boolean }>
export interface Channel {
  readonly kind: ChannelKind
  detect(): boolean
  canApply(target: string, opts?: { manual?: boolean }): Promise<CanApply>
  apply(target: string, signal: AbortSignal): Promise<ApplyResult>
  manualCommand(locale: TerminalLocale): string
}
export type ChannelContext = {
  execPath: string
  platform: NodeJS.Platform
  env: Record<string, string | undefined>
  spawn: SpawnFn
  fetch: typeof fetch
  /** Only the service owner applies: Homebrew + App on one Mac must not both upgrade. */
  isServiceOwner: () => Promise<boolean>
  /** Task 10: asks the App (Sparkle) to install; true once the request was delivered. */
  requestAppUpdate: () => Promise<boolean>
  /** Launcher channel inputs; optional so the Homebrew / app-managed contexts stay unchanged. Without `launcher` the channel never detects. */
  arch?: string
  dataDir?: string
  current?: string
  release?: () => RudderdRelease | null
  launcher?: LauncherEnv | null
  statfs?: (path: string) => Promise<{ bavail: number; bsize: number }>
}

/** Registry order matters: first `detect()` wins; unmanaged is the catch-all. */
export function pickChannel(ctx: ChannelContext, store?: RuntimeStore): Channel {
  const registry = [createAppManagedChannel(ctx), ...(store ? [createLauncherChannel(ctx, store)] : []), createHomebrewChannel(ctx)]
  return registry.find((channel) => channel.detect()) ?? createUnmanagedChannel(ctx)
}

/** Argv only, never a shell. Kills the child tree with SIGTERM -> SIGKILL escalation on timeout or abort. */
export const defaultSpawn: SpawnFn = async (argv, { env, timeoutMs, signal, captureStdout }) => {
  const proc = Bun.spawn(argv, {
    env,
    stdout: captureStdout ? "pipe" : "ignore",
    stderr: "pipe",
    stdin: "ignore",
    detached: process.platform !== "win32",
    windowsHide: true,
  })
  let timedOut = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const stopProc = () => {
    if (killTree(proc.pid)) return
    try {
      process.kill(-proc.pid, "SIGTERM")
    } catch {
      try {
        proc.kill("SIGTERM")
      } catch {}
    }
    killTimer ??= setTimeout(() => {
      try {
        process.kill(-proc.pid, "SIGKILL")
      } catch {
        try {
          proc.kill("SIGKILL")
        } catch {}
      }
    }, 500)
    killTimer.unref?.()
  }
  const timer = setTimeout(() => {
    timedOut = true
    stopProc()
  }, timeoutMs)
  timer.unref?.()
  const onAbort = () => stopProc()
  if (signal.aborted) onAbort()
  else signal.addEventListener("abort", onAbort, { once: true })
  const readBounded = (stream: ReadableStream | null | undefined) =>
    stream ? new Response(stream).text().catch(() => "") : Promise.resolve("")
  const stderrPromise = readBounded(proc.stderr)
  const stdoutPromise = captureStdout ? readBounded(proc.stdout as ReadableStream) : Promise.resolve(undefined)
  try {
    const exitCode = await proc.exited
    const [stderr, stdout] = await Promise.race([
      Promise.all([stderrPromise, stdoutPromise]),
      Bun.sleep(500).then(() => ["", captureStdout ? "" : undefined] as [string, string | undefined]),
    ])
    return { exitCode: timedOut ? null : exitCode, stderr, stdout, timedOut }
  } finally {
    clearTimeout(timer)
    clearTimeout(killTimer)
    signal.removeEventListener("abort", onAbort)
  }
}
