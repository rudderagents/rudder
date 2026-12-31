import { createHash } from "node:crypto"
import { access, chmod, lstat, mkdir, readdir, rename, rm, statfs } from "node:fs/promises"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { join, win32 } from "node:path"
import type { TerminalLocale } from "../../qr"
import { installChannel, upgradeCommand } from "../../update-check"
import { expectedTeamId, WINDOWS_PUBLISHER_THUMBPRINTS } from "../keys"
import { isAllowedArtifactUrl } from "../manifest"
import type { RuntimeStore } from "../runtime-store"
import type { ApplyResult, CanApply, Channel, ChannelContext } from "./index"

const DOWNLOAD_TIMEOUT_MS = 600_000
const EXTRACT_TIMEOUT_MS = 120_000
const SIGN_TIMEOUT_MS = 30_000
const PROBE_TIMEOUT_MS = 2_000

/** `<os>-<arch>` manifest key; null for platforms or architectures the release does not cover. */
export function artifactKey(platform: NodeJS.Platform, arch: string): string | null {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : null
  const cpu = arch === "arm64" || arch === "x64" ? arch : null
  return os && cpu ? `${os}-${cpu}` : null
}

/** The runtime inside the release archive (D1); the archive's own launcher is never extracted. */
export function archiveMember(platform: NodeJS.Platform): string {
  return platform === "win32" ? "runtime/rudder.exe" : "libexec/rudder-runtime"
}

function stringEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value
  return out
}

class StepFailure extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

const MAX_REDIRECTS = 5

/** Fixed system tar so a hostile PATH cannot substitute the extractor. */
export function systemTar(platform: NodeJS.Platform, env: Record<string, string | undefined>): string {
  if (platform !== "win32") return "/usr/bin/tar"
  return `${env.SystemRoot?.trim() || "C:\\Windows"}\\System32\\tar.exe`
}

/** Entries that could write outside staging or mutate the member's parent directory. */
function unsafeEntry(entry: string, member: string): boolean {
  const name = entry.replace(/\\/g, "/")
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.split("/").includes("..")) return true
  const parent = member.split("/")[0]!
  return name === parent // a bare parent entry may be a symlink; a real directory is listed with a trailing slash
}

export function createLauncherChannel(ctx: ChannelContext, store: RuntimeStore, opts: { tar?: string } = {}): Channel {
  const platform = ctx.platform
  const tarPath = opts.tar ?? systemTar(platform, ctx.env)
  const statfsFn = ctx.statfs ?? ((path: string) => statfs(path))

  function artifactFor(target: string) {
    const release = ctx.release?.() ?? null
    const key = artifactKey(platform, ctx.arch ?? process.arch)
    if (!release || release.version !== target || !key) return null
    const artifact = release.artifacts[key]
    return artifact ? { release, artifact } : null
  }

  async function supervised(): Promise<CanApply | null> {
    if (platform === "darwin") return (await ctx.isServiceOwner()) ? null : { ok: false, reason: "notServiceOwner" }
    if (platform === "linux") return ctx.env.INVOCATION_ID ? null : { ok: false, reason: "noSupervisor" }
    const copy = join(ctx.dataDir ?? "", "bin", "rudder-launcher.exe").toLowerCase()
    return ctx.launcher?.launcher.toLowerCase() === copy ? null : { ok: false, reason: "notServiceOwner" }
  }

  async function canApply(target: string): Promise<CanApply> {
    const found = artifactFor(target)
    if (!found) return { ok: false, reason: "noArtifact" }
    const blocked = await supervised()
    if (blocked) return blocked
    try {
      await mkdir(store.runtimesDir, { recursive: true, mode: 0o700 })
      await access(store.runtimesDir, constants.W_OK)
    } catch {
      return { ok: false, reason: "notWritable" }
    }
    try {
      const fs = await statfsFn(store.runtimesDir)
      if (fs.bavail * fs.bsize < 3 * found.artifact.size) return { ok: false, reason: "disk" }
    } catch {
      return { ok: false, reason: "disk" }
    }
    return { ok: true }
  }

  /** Streams the body to `dest`, hashing as it goes; peak memory is one network chunk. */
  async function download(url: string, dest: string, size: number, signal: AbortSignal): Promise<string> {
    if (!isAllowedArtifactUrl(url)) throw new StepFailure("download")
    let res: Response
    try {
      const guard = AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)])
      let next = url
      for (let hop = 0; ; hop++) {
        res = await ctx.fetch(next, { signal: guard, redirect: "manual" })
        if (res.status < 300 || res.status >= 400) break
        const location = res.headers.get("location")
        await res.body?.cancel().catch(() => undefined)
        if (!location || hop >= MAX_REDIRECTS) throw new StepFailure("download")
        next = new URL(location, next).toString()
        if (!isAllowedArtifactUrl(next)) throw new StepFailure("download")
      }
    } catch {
      throw new StepFailure("download")
    }
    if (!res.ok || !res.body) throw new StepFailure("download")
    const declared = Number(res.headers.get("content-length"))
    if (Number.isFinite(declared) && declared > size) {
      await res.body.cancel().catch(() => undefined)
      throw new StepFailure("download")
    }
    const hash = createHash("sha256")
    const file = await open(dest, "w", 0o600)
    let total = 0
    const reader = res.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > size) {
          await reader.cancel().catch(() => undefined)
          throw new StepFailure("download")
        }
        hash.update(value)
        await file.write(value)
      }
    } catch (error) {
      if (error instanceof StepFailure) throw error
      throw new StepFailure("download")
    } finally {
      await file.close()
    }
    if (total !== size) throw new StepFailure("download")
    return hash.digest("hex")
  }

  async function extract(pkg: string, staging: string, signal: AbortSignal): Promise<string> {
    const member = archiveMember(platform)
    const env = stringEnv(ctx.env)
    const list = await ctx.spawn([tarPath, platform === "win32" ? "-tf" : "-tzf", pkg], { env, timeoutMs: EXTRACT_TIMEOUT_MS, signal, captureStdout: true })
    if (list.timedOut || list.exitCode !== 0) throw new StepFailure("extract")
    const entries = (list.stdout ?? "").split(/\r?\n/).filter((line) => line !== "")
    if (entries.some((entry) => unsafeEntry(entry, member)) || entries.filter((entry) => entry === member).length !== 1) throw new StepFailure("extract")
    const tar =
      platform === "win32" ? [tarPath, "-xf", pkg, "-C", staging, member] : [tarPath, "-xzf", pkg, "--no-same-owner", "-C", staging, member]
    const out = await ctx.spawn(tar, { env, timeoutMs: EXTRACT_TIMEOUT_MS, signal })
    if (out.timedOut || out.exitCode !== 0) throw new StepFailure("extract")
    const top = member.split("/")[0]!
    if ((await readdir(staging)).some((name) => name !== "pkg" && name !== top)) throw new StepFailure("extract")
    const dir = join(staging, member.split("/")[0]!)
    const extracted = join(staging, ...member.split("/"))
    try {
      if (!(await lstat(dir)).isDirectory()) throw new StepFailure("extract")
      if (!(await lstat(extracted)).isFile()) throw new StepFailure("extract")
    } catch (error) {
      throw error instanceof StepFailure ? error : new StepFailure("extract")
    }
    const bin = join(staging, platform === "win32" ? "rudder.exe" : "rudder")
    await rename(extracted, bin)
    await rm(dir, { recursive: true, force: true })
    if (platform !== "win32") await chmod(bin, 0o755)
    return bin
  }

  async function verifySignature(bin: string, signal: AbortSignal): Promise<void> {
    const env = stringEnv(ctx.env)
    if (platform === "darwin") {
      const verify = await ctx.spawn(["/usr/bin/codesign", "--verify", "--strict", bin], { env, timeoutMs: SIGN_TIMEOUT_MS, signal })
      if (verify.timedOut || verify.exitCode !== 0) throw new StepFailure("signature")
      const team = expectedTeamId(ctx.env)
      if (team === "-") return
      const info = await ctx.spawn(["/usr/bin/codesign", "-dv", bin], { env, timeoutMs: SIGN_TIMEOUT_MS, signal })
      if (info.timedOut || info.exitCode !== 0 || !info.stderr.split("\n").some((line) => line.trim() === `TeamIdentifier=${team}`)) throw new StepFailure("signature")
      return
    }
    if (platform === "win32" && WINDOWS_PUBLISHER_THUMBPRINTS.length > 0) {
      const systemRoot = ctx.env.SystemRoot || ctx.env.WINDIR || "C:\\Windows"
      const powershell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      const script = "$s = Get-AuthenticodeSignature -LiteralPath $env:RUDDER_VERIFY_PATH; if ($s.Status -ne 'Valid') { exit 1 }; Write-Output $s.SignerCertificate.Thumbprint"
      const out = await ctx.spawn([powershell, "-NoProfile", "-NonInteractive", "-Command", script], {
        env: { ...env, RUDDER_VERIFY_PATH: bin },
        timeoutMs: SIGN_TIMEOUT_MS,
        signal,
        captureStdout: true,
      })
      const thumb = (out.stdout ?? "").trim().toUpperCase()
      if (out.timedOut || out.exitCode !== 0 || !WINDOWS_PUBLISHER_THUMBPRINTS.some((t) => t.toUpperCase() === thumb)) throw new StepFailure("signature")
    }
  }

  async function probe(bin: string, target: string, signal: AbortSignal): Promise<void> {
    const out = await ctx.spawn([bin, "version", "--json"], { env: stringEnv(ctx.env), timeoutMs: PROBE_TIMEOUT_MS, signal, captureStdout: true })
    if (out.timedOut || out.exitCode !== 0) throw new StepFailure("probe")
    try {
      const parsed = JSON.parse(out.stdout ?? "") as { version?: unknown }
      if (parsed.version !== target) throw new StepFailure("probe")
    } catch (error) {
      throw error instanceof StepFailure ? error : new StepFailure("probe")
    }
  }

  async function apply(target: string, signal: AbortSignal): Promise<ApplyResult> {
    const found = artifactFor(target)
    if (!found) return { kind: "failed", reason: "noArtifact" }
    const { release, artifact } = found
    let staging: string | null = null
    let registered: string | null = null
    try {
      staging = await store.makeStaging()
      registered = staging
      const pkg = join(staging, "pkg")
      const digest = await download(artifact.url, pkg, artifact.size, signal)
      if (digest !== artifact.sha256.toLowerCase()) throw new StepFailure("hash")
      const bin = await extract(pkg, staging, signal)
      await verifySignature(bin, signal)
      await probe(bin, target, signal)
      await rm(pkg, { force: true })
      await store.install(staging, { version: target, schemaEpoch: release.schemaEpoch, sha256: artifact.sha256.toLowerCase(), installedAt: Date.now() })
      staging = null
      await store.switchTo(target, ctx.current ?? "")
      return { kind: "applied" }
    } catch (error) {
      if (error instanceof StepFailure) return { kind: "failed", reason: error.reason }
      if (signal.aborted) return { kind: "failed", reason: "download" }
      return { kind: "failed", reason: (error instanceof Error ? error.message : String(error)).slice(0, 200) }
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      if (registered) store.releaseStaging(registered)
    }
  }

  return {
    kind: "launcher",
    detect: () => (ctx.launcher ?? null) !== null,
    canApply,
    apply,
    manualCommand: (_locale: TerminalLocale) => upgradeCommand(installChannel(ctx.launcher?.seed ?? ctx.execPath)),
  }
}
