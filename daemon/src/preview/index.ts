import { homedir, tmpdir } from "node:os"
import { posix as posixPath } from "node:path"
import { attachBinaryPayload, MAX_BINARY_HEADER_BYTES } from "../binary-frame"
import { DAEMON_PORT } from "../config"
import { eventFrame, type Frame } from "../protocol"
import type { Store } from "../store"
import { BoundedQueue } from "../worker-pool"

export const PREVIEW_MAX_BYTES = 1024 * 1024
export const PREVIEW_CHUNK_BYTES = 1024 * 1024
export const PREVIEW_MAX_TOTAL_BYTES = 16 * 1024 * 1024
export const PREVIEW_MAX_REQUEST_BYTES = 1024 * 1024
export const PREVIEW_TIMEOUT_MS = 10_000
const PREVIEW_PROBE_TIMEOUT_MS = 800
const PREVIEW_PROBE_READ_BYTES = 4096
const PREVIEW_PROBE_CACHE_TTL_MS = 10_000
const PREVIEW_PROBE_CACHE_MAX = 64
const PREVIEW_LISTENING_CACHE_TTL_MS = 3_000
const PREVIEW_PROBE_DEBOUNCE_MS = 150
const PREVIEW_MAX_DISCOVERY_PROBES = 6
const PREVIEW_MAX_CHAT_DISCOVERY_PROBES = 6
const PREVIEW_MAX_SESSION_PROBES = 4
const PREVIEW_MAX_DISMISSED_SESSIONS = 128
const PREVIEW_MAX_SCAN_CHARS = 8_192
const PREVIEW_SCAN_OVERLAP_CHARS = 128
const PREVIEW_SCAN_OFFSETS_MAX = 512
const PREVIEW_MAX_TITLE_CHARS = 80
const PREVIEW_SPOOL_MAX_ENTRIES = 8
const PREVIEW_SPOOL_MAX_BYTES = 32 * 1024 * 1024
const PREVIEW_SPOOL_IDLE_TTL_MS = 30_000
const LSOF_TIMEOUT_MS = 2_000
const MAX_ENRICH_PIDS = 64
const MIN_ENRICH_BUDGET_MS = 150
const MAX_DETECTED_URLS_PER_SESSION = 16
const MAX_TRACKED_PORTS = 64
const MAX_SESSIONS_PER_PORT = 32
const DETECTED_PORT_TTL_MS = 60 * 60_000
const MAX_PREVIEW_HEADERS_BYTES = MAX_BINARY_HEADER_BYTES - 16 * 1024
const VIRTUAL_DOMAIN_SUFFIX = ".preview.rudder.local"

const META_ENABLED = "local_preview_enabled"
const META_ALLOWED_PORTS = "local_preview_allowed_ports"
const META_DISABLED_PORTS = "local_preview_disabled_ports"

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])
// Local admin, proxy, database, container, AI, and debugger ports must never be auto-shared from untrusted chat output.
export const SENSITIVE_LOOPBACK_PORTS = new Set([
  2375, 2376, 2379, 2380, 3306, 5432, 5900, 6379, 6443, 7890, 7891, 7897, 8787, 9090, 9091, 9200, 9222, 9229, 9300,
  10808, 10809, 11211, 11434, 27017,
])
const LOCAL_URL_PATTERN = /\b(https?):\/\/(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(\/[^\s"'`<>)\]}.,;:]*)?/gi
const HTML_TITLE_PATTERN = /<title[^>]*>([\s\S]{1,400}?)<\/title>/i
const LSOF_HEX_ESCAPE_PATTERN = /\\x([0-9a-fA-F]{2})/g
const UTF8_ENCODER = new TextEncoder()

// System, sync, chat, database, and proxy daemons (including lsof 9-char truncated names) never represent user web apps.
const KNOWN_NON_WEB_PROCESS_PREFIXES = [
  "controlce",
  "controlcenter",
  "airplayxp",
  "airplayxpchelper",
  "rapportd",
  "sharingd",
  "mdnsrespo",
  "mdnsresponder",
  "identitys",
  "identityservicesd",
  "homed",
  "cloudd",
  "nsurlsess",
  "nsurlsessiond",
  "apsd",
  "symptomsd",
  "wifiagent",
  "bluetooth",
  "universal",
  "loginwind",
  "systemuis",
  "windowser",
  "finder",
  "launchd",
  "cupsd",
  "remoted",
  "usbmuxd",
  "wpsclouds",
  "wpscloudsvr",
  "dropbox",
  "onedrive",
  "googledri",
  "1password",
  "raycast",
  "alfred",
  "spotify",
  "wechat",
  "qq",
  "dingtalk",
  "feishu",
  "lark",
  "slack",
  "discord",
  "telegram",
  "zoom.us",
  "figma_age",
  "adobe",
  "postgres",
  "mysqld",
  "mariadbd",
  "redis-ser",
  "mongod",
  "memcached",
  "clickhous",
  "tailscale",
  "wireguard",
  "clash",
  "mihomo",
  "surge",
  "v2ray",
  "xray",
  "sing-box",
  "syncthing",
  "sshd",
  "hapi",
  "agy",
  "claude-mem",
  "fava",
  "pyghidra",
  "cleanmym",
  "cleanmymac",
  "spokenly",
  "com.macp",
] as const

const CONTAINER_FORWARDER_NAMES = new Set([
  "com.docker.backend",
  "com.docke",
  "docker-proxy",
  "vpnkit",
  "vpnkit-bridge",
  "orbstack",
  "orbstack-helper",
  "gvproxy",
  "rootlesskit",
  "slirp4netns",
])

const GENERIC_RUNTIME_BINARIES = new Set([
  "node",
  "nodejs",
  "bun",
  "deno",
  "python",
  "python3",
  "ruby",
  "php",
  "java",
  "go",
  "npx",
  "uv",
  "env",
  "sh",
  "bash",
  "zsh",
])

const SYSTEM_ARGS_PREFIXES = [
  "/system/",
  "/library/",
  "/usr/libexec/",
  "/sbin/",
  "/usr/sbin/",
  "/applications/",
] as const

const HOME_ARGS_SUBPATHS = [
  "/applications/",
  "/library/",
  "/.bun/install/global/",
  "/.claude/",
  "/.claude-mem/",
  "/.local/share/",
  "/.local/bin/",
  "/.cursor/",
  "/.gemini/",
] as const

const VERSION_MANAGER_RUNTIME_SUBPATHS = [
  "/.local/share/mise/",
  "/.local/share/nvm/",
  "/.nvm/",
  "/.volta/",
  "/.asdf/",
  "/.pyenv/",
  "/.bun/bin/",
  "/.cargo/bin/",
] as const

const SYSTEM_CWD_PREFIXES = [
  "/system",
  "/library",
  "/applications",
] as const

export type ListeningPortInfo = {
  command: string
  pid?: number
  cwd?: string
  args?: string
  enrichmentMissing?: boolean
}

export type ListeningPortEntry = string | ListeningPortInfo

function normalizeListeningEntry(entry: ListeningPortEntry): ListeningPortInfo {
  return typeof entry === "string" ? { command: entry } : entry
}

function normalizePathForCompare(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/")
  if (!trimmed) return ""
  const collapsed = trimmed.replace(/\/{2,}/g, "/")
  const normalized = posixPath.normalize(collapsed)
  const stripped = normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized
  const unprivate = stripped.startsWith("/private/var/") || stripped === "/private/var"
    ? stripped.slice("/private".length)
    : stripped.startsWith("/private/tmp/") || stripped === "/private/tmp"
      ? stripped.slice("/private".length)
      : stripped
  return process.platform === "darwin" || process.platform === "win32" ? unprivate.toLowerCase() : unprivate
}

export function isSameOrSubpath(candidatePath: string, rootPath: string): boolean {
  const candidate = normalizePathForCompare(candidatePath)
  const root = normalizePathForCompare(rootPath)
  if (!candidate || !root) return false
  if (root === "/") return candidate.startsWith("/")
  return candidate === root || candidate.startsWith(`${root}/`)
}

function extractCommandBase(procName: string | undefined): string {
  if (!procName) return ""
  const decoded = decodeLsofCommand(procName).toLowerCase()
  const slashIdx = Math.max(decoded.lastIndexOf("/"), decoded.lastIndexOf("\\"))
  return slashIdx >= 0 ? decoded.slice(slashIdx + 1) : decoded
}

function matchesPrefixList(base: string, prefixes: readonly string[]): boolean {
  if (!base) return false
  return prefixes.some(
    (prefix) =>
      base === prefix
      || base.startsWith(`${prefix}-`)
      || base.startsWith(`${prefix}_`)
      || (prefix.length >= 4 && base.startsWith(prefix)),
  )
}

export function isContainerForwarderProcess(procName: string | undefined): boolean {
  return CONTAINER_FORWARDER_NAMES.has(extractCommandBase(procName))
}

function isGenericRuntimeBinary(token: string): boolean {
  const base = extractCommandBase(token)
  if (GENERIC_RUNTIME_BINARIES.has(base)) return true
  return /^python3\.\d+$/.test(base)
}

const ISOLATED_TOOL_RUNTIME_SUBPATHS = [
  "/.local/share/uv/tools/",
  "/.bun/install/global/",
  "/.claude/",
  "/.claude-mem/",
  "/.cursor/",
  "/.gemini/",
] as const

function isIsolatedToolRuntimePath(rawPath: string, normHome: string): boolean {
  if (!normHome) return false
  const norm = normalizePathForCompare(rawPath)
  const withSlash = norm.endsWith("/") ? norm : `${norm}/`
  return ISOLATED_TOOL_RUNTIME_SUBPATHS.some((sub) => withSlash.startsWith(`${normHome}${sub}`))
}

function isAllowedVersionManagerRuntime(rawPath: string, normHome: string): boolean {
  if (!normHome) return false
  const norm = normalizePathForCompare(rawPath)
  if (!norm) return false
  if (norm === `${normHome}/.local/bin/uv` || norm === `${normHome}/.local/bin/mise`) return true
  const withSlash = norm.endsWith("/") ? norm : `${norm}/`
  return VERSION_MANAGER_RUNTIME_SUBPATHS.some((sub) => withSlash.startsWith(`${normHome}${sub}`))
}

function classifyArgsPaths(
  args: string | undefined,
): { runtimePaths: string[]; nonRuntimePaths: string[] } {
  const runtimePaths: string[] = []
  const nonRuntimePaths: string[] = []
  if (!args) return { runtimePaths, nonRuntimePaths }
  const trimmed = args.trim()
  if (!trimmed) return { runtimePaths, nonRuntimePaths }
  // Scan the full args string so flags (including --flag=/abs/path) before a script path are not dropped.
  const starts = [...trimmed.matchAll(/(?:^|[\s"'=])(\/)/g)]
  for (let i = 0; i < starts.length; i += 1) {
    const startMatch = starts[i]!
    const startPos = (startMatch.index ?? 0) + (startMatch[0].length - 1)
    const nextStart = i + 1 < starts.length ? (starts[i + 1]!.index ?? trimmed.length) : trimmed.length
    let segment = trimmed.slice(startPos, nextStart)
    const flagRel = segment.search(/\s--?[a-zA-Z0-9]/)
    if (flagRel >= 0) segment = segment.slice(0, flagRel)
    segment = segment.trim().replace(/^["']|["']$/g, "")
    if (!segment.startsWith("/")) continue
    const firstWord = segment.split(/\s+/, 1)[0] ?? segment
    if (isGenericRuntimeBinary(firstWord)) {
      runtimePaths.push(firstWord)
    } else {
      nonRuntimePaths.push(segment)
    }
  }
  return { runtimePaths, nonRuntimePaths }
}

function isForbiddenTargetPath(rawPath: string, normHome: string): boolean {
  const norm = normalizePathForCompare(rawPath)
  if (!norm) return false
  const withSlash = norm.endsWith("/") ? norm : `${norm}/`
  for (const prefix of SYSTEM_ARGS_PREFIXES) {
    if (withSlash.startsWith(prefix)) return true
  }
  if (normHome) {
    for (const sub of HOME_ARGS_SUBPATHS) {
      if (withSlash.startsWith(`${normHome}${sub}`)) return true
    }
  }
  return false
}

function hasSystemOrGlobalDaemonPath(
  info: ListeningPortInfo,
  homeDir: string = homedir(),
  tmpDir: string = tmpdir(),
): boolean {
  if (isContainerForwarderProcess(info.command)) return false
  if (info.enrichmentMissing === true) return true
  const normHome = normalizePathForCompare(homeDir)
  const normTmp = normalizePathForCompare(tmpDir)
  const { runtimePaths, nonRuntimePaths } = classifyArgsPaths(info.args)
  if (nonRuntimePaths.some((p) => isForbiddenTargetPath(p, normHome))) return true
  if (runtimePaths.some((p) => isIsolatedToolRuntimePath(p, normHome))) return true
  if (
    nonRuntimePaths.length === 0
    && runtimePaths.some((p) => isForbiddenTargetPath(p, normHome) && !isAllowedVersionManagerRuntime(p, normHome))
  ) {
    return true
  }
  if (info.cwd) {
    const normCwd = normalizePathForCompare(info.cwd)
    if (normCwd === "/") return true
    if (normCwd.startsWith("/var/") && !(normCwd === "/tmp" || normCwd.startsWith("/tmp/") || (normTmp && isSameOrSubpath(normCwd, normTmp)))) {
      return true
    }
    for (const prefix of SYSTEM_CWD_PREFIXES) {
      if (normCwd === prefix || normCwd.startsWith(`${prefix}/`)) return true
    }
    if (normHome) {
      if (normCwd === `${normHome}/library` || normCwd.startsWith(`${normHome}/library/`)) return true
      if (normCwd === `${normHome}/applications` || normCwd.startsWith(`${normHome}/applications/`)) return true
      // Reject hidden dot-directories directly under $HOME (e.g., ~/.claude-mem, ~/.bun, ~/.local).
      if (normCwd.startsWith(`${normHome}/.`)) return true
      if (normCwd === normHome) return true
    }
  }
  return false
}

export function isSystemOrGlobalDaemonProvenance(
  info: ListeningPortInfo,
  homeDir: string = homedir(),
  tmpDir: string = tmpdir(),
): boolean {
  if (isContainerForwarderProcess(info.command)) return false
  if (isKnownNonWebProcess(info.command)) return true
  return hasSystemOrGlobalDaemonPath(info, homeDir, tmpDir)
}

export type PreviewScheme = "http" | "https"

export function isSensitiveLoopbackPort(port: number): boolean {
  return port < 1024 || SENSITIVE_LOOPBACK_PORTS.has(port)
}

function decodeLsofCommand(raw: string): string {
  if (!raw.includes("\\x")) return raw.trim()
  const bytes: number[] = []
  let lastIndex = 0
  for (const match of raw.matchAll(LSOF_HEX_ESCAPE_PATTERN)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) {
      for (const b of UTF8_ENCODER.encode(raw.slice(lastIndex, idx))) bytes.push(b)
    }
    bytes.push(Number.parseInt(match[1] ?? "0", 16))
    lastIndex = idx + match[0].length
  }
  if (lastIndex < raw.length) {
    for (const b of UTF8_ENCODER.encode(raw.slice(lastIndex))) bytes.push(b)
  }
  return Buffer.from(bytes).toString("utf8").trim()
}

export function isKnownNonWebProcess(procName: string | undefined): boolean {
  return matchesPrefixList(extractCommandBase(procName), KNOWN_NON_WEB_PROCESS_PREFIXES)
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
])

export type DetectedPreviewUrl = {
  scheme: PreviewScheme
  port: number
  path: string
  framework: string
  displayURL: string
}

export type PreviewPortEntry = {
  scheme: PreviewScheme
  port: number
  label: string
  framework: string
  path: string
  shared: boolean
  detectedInChat: boolean
  listening: boolean
  sessionIds: string[]
}

export type VerifiedPreviewTarget = {
  scheme: PreviewScheme
  port: number
  path: string
  framework: string
  displayURL: string
  label: string
  title?: string
  listening: true
  verified: true
  verifiedAt: number
}

export type PreviewSessionTargetsSnapshot = {
  enabled: boolean
  targets: VerifiedPreviewTarget[]
}

export type PreviewPortsSnapshot = {
  enabled: boolean
  maxBytes: number
  ports: PreviewPortEntry[]
}

export type PreviewFetchInput = {
  host?: string
  scheme?: string
  port: number
  method?: string
  path?: string
  headers?: Record<string, string>
  body?: Uint8Array | null
  preferBinary?: boolean
  allowChunked?: boolean
  ownerKey?: string
}

export type PreviewFetchChunkInput = {
  streamId: string
  offset?: number
  ownerKey?: string
  preferBinary?: boolean
  cancel?: boolean
}

export type PreviewFetchResult = {
  status: number
  statusText: string
  headers: Record<string, string>
  setCookies?: string[]
  bytes: number
  truncated: boolean
  binary?: boolean
  data?: string
  streamId?: string
  offset?: number
  totalBytes?: number
  hasMore?: boolean
}

export type PreviewFetchChunkResult = {
  ok?: true
  streamId?: string
  offset?: number
  bytes: number
  totalBytes?: number
  hasMore: boolean
  binary?: boolean
  data?: string
}

export type ValidatedPreviewTarget = {
  scheme: PreviewScheme
  host: "127.0.0.1" | "localhost" | "::1"
  port: number
  path: string
  upstreamURL: string
}

type PreviewErrorCode =
  | "preview_disabled"
  | "preview_port_disabled"
  | "preview_port_read_only"
  | "preview_forbidden_host"
  | "preview_invalid_port"
  | "preview_invalid_path"
  | "preview_self_port"
  | "preview_unreachable"
  | "preview_too_large"
  | "forbidden"
  | "invalid"

function previewError(code: PreviewErrorCode, message: string): Error & { code: PreviewErrorCode } {
  return Object.assign(new Error(message), { code })
}

function normalizeScheme(raw: unknown): PreviewScheme {
  return typeof raw === "string" && raw.trim().toLowerCase() === "https" ? "https" : "http"
}

function inferFramework(context: string, port: number): string {
  const lower = context.toLowerCase()
  if (lower.includes("vite")) return "Vite"
  if (lower.includes("next.js") || lower.includes("nextjs") || port === 3000) return "Next.js"
  if (lower.includes("astro") || port === 4321) return "Astro"
  if (lower.includes("storybook") || port === 6006) return "Storybook"
  if (port === 5173 || port === 5174) return "Vite"
  return "Dev server"
}

export function detectLocalhostUrls(text: string, selfPorts: ReadonlySet<number> = new Set([DAEMON_PORT])): DetectedPreviewUrl[] {
  if (!text.includes("localhost") && !text.includes("127.0.0.1") && !text.includes("::1")) {
    return []
  }
  const seen = new Set<string>()
  const out: DetectedPreviewUrl[] = []
  for (const match of text.matchAll(LOCAL_URL_PATTERN)) {
    const scheme = normalizeScheme(match[1])
    const port = Number(match[3])
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    if (selfPorts.has(port)) continue
    const rawPath = match[4] || "/"
    const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`
    const key = `${scheme}:${port}:${path}`
    if (seen.has(key)) continue
    seen.add(key)
    const matchIndex = match.index ?? 0
    const lineStart = text.lastIndexOf("\n", matchIndex) + 1
    const rawLineEnd = text.indexOf("\n", matchIndex + match[0].length)
    const lineEnd = rawLineEnd === -1 ? text.length : rawLineEnd
    const context = text.slice(Math.max(lineStart, matchIndex - 80), Math.min(lineEnd, matchIndex + match[0].length + 40))
    out.push({
      scheme,
      port,
      path,
      framework: inferFramework(context, port),
      displayURL: `localhost:${port}${path === "/" ? "" : path}`,
    })
    if (out.length >= MAX_DETECTED_URLS_PER_SESSION) break
  }
  return out
}

export function validatePreviewTarget(
  input: { host?: string; scheme?: unknown; port: unknown; path?: string },
  selfPorts: ReadonlySet<number> = new Set([DAEMON_PORT]),
): ValidatedPreviewTarget {
  const scheme = normalizeScheme(input.scheme)
  const rawHost = (input.host ?? "localhost").trim().toLowerCase()
  if (!ALLOWED_LOOPBACK_HOSTS.has(rawHost)) {
    throw previewError("preview_forbidden_host", `preview host must be loopback, got ${rawHost || "(empty)"}`)
  }
  const host: ValidatedPreviewTarget["host"] = rawHost === "[::1]" || rawHost === "::1"
    ? "::1"
    : rawHost === "localhost"
      ? "localhost"
      : "127.0.0.1"
  const port = typeof input.port === "number" ? input.port : Number(input.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw previewError("preview_invalid_port", `preview port out of range: ${String(input.port)}`)
  }
  if (selfPorts.has(port)) {
    throw previewError("preview_self_port", `preview cannot target rudderd port ${port}`)
  }
  const rawPath = input.path === undefined || input.path === "" ? "/" : input.path
  if (
    typeof rawPath !== "string"
    || !rawPath.startsWith("/")
    || rawPath.startsWith("//")
    || rawPath.startsWith("/\\")
    || hasControlChar(rawPath)
  ) {
    throw previewError("preview_invalid_path", `invalid preview path: ${String(rawPath)}`)
  }
  const upstreamHost = host === "::1" ? "[::1]" : "127.0.0.1"
  return {
    scheme,
    host,
    port,
    path: rawPath,
    upstreamURL: `${scheme}://${upstreamHost}:${port}${rawPath}`,
  }
}

function readPortSet(store: Store, key: string): Set<number> {
  const raw = store.getMeta(key)
  if (!raw) return new Set()
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    const out = new Set<number>()
    for (const item of parsed) {
      if (typeof item === "number" && Number.isInteger(item) && item >= 1 && item <= 65535) {
        out.add(item)
      }
    }
    return out
  } catch {
    return new Set()
  }
}

function writePortSet(store: Store, key: string, ports: ReadonlySet<number>): void {
  const sorted = [...ports].sort((a, b) => a - b)
  store.setMeta(key, JSON.stringify(sorted))
}

function isLoopbackOrVirtualHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase()
  return ALLOWED_LOOPBACK_HOSTS.has(lower) || lower.endsWith(VIRTUAL_DOMAIN_SUFFIX)
}

function rewriteLoopbackRequestHeader(value: string, target: ValidatedPreviewTarget, isReferer: boolean): string {
  try {
    const parsed = new URL(value.trim())
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return value
    if (!isLoopbackOrVirtualHost(parsed.hostname)) return value
    const origin = `${target.scheme}://localhost:${target.port}`
    return isReferer ? `${origin}${parsed.pathname}${parsed.search}${parsed.hash}` : origin
  } catch {
    return value
  }
}

function sanitizeHeaders(
  raw: Record<string, string> | undefined,
  target: ValidatedPreviewTarget,
  allowOriginHeaders: boolean,
): Headers {
  const headers = new Headers()
  if (!raw) return headers
  for (const [k, v] of Object.entries(raw)) {
    const lower = k.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower)) continue
    if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) continue
    if (lower === "origin") {
      if (!allowOriginHeaders) continue
      headers.set("origin", rewriteLoopbackRequestHeader(v, target, false))
    } else if (lower === "referer") {
      if (!allowOriginHeaders) continue
      headers.set("referer", rewriteLoopbackRequestHeader(v, target, true))
    } else {
      headers.set(k, v)
    }
  }
  return headers
}

export function parseLsofListeningEntries(output: string): Map<number, ListeningPortInfo> {
  const ports = new Map<number, ListeningPortInfo>()
  const lines = output.split("\n")
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim()
    if (!line) continue
    const cols = line.split(/\s+/)
    const cmd = decodeLsofCommand(cols[0] || "Process") || "Process"
    const rawPid = Number(cols[1])
    const pid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : undefined
    const match = /(?:127\.0\.0\.1|localhost|\[::1\]|\*|\[::\]):(\d+)\s+\(LISTEN\)$/.exec(line)
    if (!match) continue
    const port = Number(match[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    if (!ports.has(port)) ports.set(port, pid !== undefined ? { command: cmd, pid } : { command: cmd })
  }
  return ports
}

export function parseLsofListeningPorts(output: string): Map<number, string> {
  const out = new Map<number, string>()
  for (const [port, info] of parseLsofListeningEntries(output)) {
    out.set(port, info.command)
  }
  return out
}

export function parseLsofCwdOutput(output: string): Map<number, string> {
  const map = new Map<number, string>()
  let currentPid: number | undefined
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue
    if (rawLine.startsWith("p")) {
      const pid = Number(rawLine.slice(1))
      currentPid = Number.isInteger(pid) && pid > 0 ? pid : undefined
    } else if (rawLine.startsWith("n") && currentPid !== undefined) {
      const value = rawLine.slice(1).trim()
      if (value) map.set(currentPid, value)
    }
  }
  return map
}

export function parsePsArgsOutput(output: string): Map<number, string> {
  const map = new Map<number, string>()
  for (const rawLine of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(rawLine)
    if (!match) continue
    const pid = Number(match[1])
    const args = match[2]?.trim()
    if (Number.isInteger(pid) && pid > 0 && args) {
      map.set(pid, args)
    }
  }
  return map
}

export function parseNetstatListeningPorts(output: string): Map<number, string> {
  const ports = new Map<number, string>()
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith("TCP")) continue
    const match = /^TCP\s+(?:127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i.exec(line)
    if (!match) continue
    const port = Number(match[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    if (!ports.has(port)) ports.set(port, `PID ${match[2]}`)
  }
  return ports
}

function isConnRefusedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const e = err as { code?: unknown; message?: unknown; cause?: { code?: unknown; message?: unknown } }
  const code = String(e.code ?? e.cause?.code ?? "")
  if (code === "ECONNREFUSED" || code === "ConnectionRefused") return true
  const msg = `${String(e.message ?? "")} ${String(e.cause?.message ?? "")}`
  return /ECONNREFUSED|connection refused|unable to connect/i.test(msg)
}

function extractSetCookies(headers: Headers): string[] {
  const maybeGetSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie
  if (typeof maybeGetSetCookie === "function") {
    const values = maybeGetSetCookie.call(headers)
    return Array.isArray(values) ? values.filter((v) => typeof v === "string" && !/[\r\n]/.test(v)) : []
  }
  const single = headers.get("set-cookie")
  return single && !/[\r\n]/.test(single) ? [single] : []
}

function capResponseHeaders(headers: Headers, bodyBytes: number): { headers: Record<string, string>; setCookies: string[] } {
  const out: Record<string, string> = { "content-length": String(bodyBytes) }
  let used = Buffer.byteLength(JSON.stringify(out), "utf8")
  const priority = new Set(["content-type", "location", "cache-control", "etag", "last-modified", "content-disposition"])
  const deferred: Array<[string, string]> = []
  const tryAdd = (key: string, value: string) => {
    const delta = Buffer.byteLength(JSON.stringify([key, value]), "utf8") + 2
    if (used + delta > MAX_PREVIEW_HEADERS_BYTES) return false
    out[key] = value
    used += delta
    return true
  }
  headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (lower === "transfer-encoding" || lower === "content-encoding" || lower === "content-length" || lower === "set-cookie") {
      return
    }
    if (priority.has(lower)) tryAdd(lower, value)
    else deferred.push([lower, value])
  })
  const setCookies: string[] = []
  for (const cookie of extractSetCookies(headers)) {
    const delta = Buffer.byteLength(JSON.stringify(cookie), "utf8") + 2
    if (used + delta > MAX_PREVIEW_HEADERS_BYTES) break
    setCookies.push(cookie)
    used += delta
  }
  for (const [key, value] of deferred) tryAdd(key, value)
  return { headers: out, setCookies }
}

function boundedSlice(text: string): string {
  if (text.length <= PREVIEW_MAX_SCAN_CHARS) return text
  const half = PREVIEW_MAX_SCAN_CHARS / 2
  return `${text.slice(0, half)}\n${text.slice(-half)}`
}

function extractHtmlTitle(html: string): string | undefined {
  const match = HTML_TITLE_PATTERN.exec(html)
  if (!match?.[1]) return undefined
  const decoded = match[1]
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
  if (!decoded) return undefined
  return decoded.length > PREVIEW_MAX_TITLE_CHARS ? decoded.slice(0, PREVIEW_MAX_TITLE_CHARS) : decoded
}

function isHtmlPrefix(text: string): boolean {
  const trimmed = text.trimStart().slice(0, 64).toLowerCase()
  return trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")
}

async function cancelBodySafely(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return
  try {
    await body.cancel()
  } catch {
    // Best-effort cancellation to release upstream loopback sockets.
  }
}

function loopbackFetchInit(init: RequestInit, scheme: PreviewScheme): RequestInit {
  if (scheme !== "https") return init
  // Only called after validatePreviewTarget restricts host strictly to loopback.
  return Object.assign({}, init, { tls: { rejectUnauthorized: false } }) as RequestInit
}

async function runCommandStdout(cmd: string[], timeoutMs: number, windowsHide = false): Promise<string> {
  if (timeoutMs <= 0) return ""
  let proc: ReturnType<typeof Bun.spawn> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let readStdout: Promise<string> | undefined
  let timedOut = false
  try {
    proc = Bun.spawn(cmd, {
      stdout: "pipe",
      stderr: "ignore",
      ...(windowsHide ? { windowsHide: true } : {}),
    })
    readStdout = new Response(proc.stdout as ReadableStream).text().catch(() => "")
    const timeout = new Promise<string>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        try {
          proc?.kill("SIGKILL")
        } catch {
          // Process already exited.
        }
        reject(new Error(`${cmd[0]} timeout`))
      }, timeoutMs)
      timer.unref?.()
    })
    return await Promise.race([readStdout, timeout])
  } catch {
    return ""
  } finally {
    if (timer) clearTimeout(timer)
    if (timedOut) {
      readStdout?.catch(() => {})
      proc?.exited.catch(() => {})
    } else {
      if (readStdout) await readStdout.catch(() => {})
      if (proc) await proc.exited.catch(() => {})
    }
  }
}

async function discoverListeningPortsAsync(selfPorts: ReadonlySet<number>): Promise<Map<number, ListeningPortInfo>> {
  const isWin = process.platform === "win32"
  const deadline = Date.now() + LSOF_TIMEOUT_MS
  if (isWin) {
    const stdout = await runCommandStdout(["netstat", "-ano", "-p", "TCP"], LSOF_TIMEOUT_MS, true)
    const out = new Map<number, ListeningPortInfo>()
    for (const [port, command] of parseNetstatListeningPorts(stdout)) {
      if (!selfPorts.has(port)) out.set(port, { command })
    }
    return out
  }
  const stdout = await runCommandStdout(["lsof", "+c", "0", "-nP", "-iTCP", "-sTCP:LISTEN"], LSOF_TIMEOUT_MS)
  const found = parseLsofListeningEntries(stdout)
  for (const p of selfPorts) found.delete(p)

  const sortedEntries = [...found.entries()].sort(([a], [b]) => {
    const aCommon = a >= 3000 && a <= 9999 ? 0 : 1
    const bCommon = b >= 3000 && b <= 9999 ? 0 : 1
    if (aCommon !== bCommon) return aCommon - bCommon
    return a - b
  })
  const pidSet = new Set<number>()
  for (const [, info] of sortedEntries) {
    if (info.pid === undefined) continue
    if (isKnownNonWebProcess(info.command) || isContainerForwarderProcess(info.command)) continue
    pidSet.add(info.pid)
    if (pidSet.size >= MAX_ENRICH_PIDS) break
  }
  const remainingMs = deadline - Date.now()
  if (pidSet.size > 0 && remainingMs >= MIN_ENRICH_BUDGET_MS) {
    const pidCsv = [...pidSet].join(",")
    const [cwdOut, argsOut] = await Promise.all([
      runCommandStdout(["lsof", "-a", "-nP", "-p", pidCsv, "-d", "cwd", "-F", "pn"], remainingMs),
      runCommandStdout(["ps", "-p", pidCsv, "-o", "pid=,args="], remainingMs),
    ])
    const cwds = parseLsofCwdOutput(cwdOut)
    const argsByPid = parsePsArgsOutput(argsOut)
    for (const info of found.values()) {
      if (info.pid === undefined) continue
      const cwd = cwds.get(info.pid)
      const args = argsByPid.get(info.pid)
      if (cwd) info.cwd = cwd
      if (args) info.args = args
    }
  }
  // Fail closed when POSIX enrichment could not resolve cwd for a non-exempt process.
  for (const info of found.values()) {
    if (isKnownNonWebProcess(info.command) || isContainerForwarderProcess(info.command)) continue
    if (!info.cwd) info.enrichmentMissing = true
  }
  return found
}

type DetectedPortState = {
  scheme: PreviewScheme
  framework: string
  path: string
  sessionIds: Set<string>
  lastSeenAt: number
}

type ProbeResult = {
  listening: boolean
  isWeb: boolean
  scheme: PreviewScheme
  title?: string
  verifiedAt: number
}

type SpoolEntry = {
  ownerKey: string
  bytes: Uint8Array
  createdAt: number
  lastAccessAt: number
}

export class PreviewService {
  private readonly detectedByPort = new Map<number, DetectedPortState>()
  private readonly probeCache = new Map<string, ProbeResult>()
  private readonly lastLiveStateByPort = new Map<number, boolean>()
  private readonly dismissedBySession = new Map<string, Set<number>>()
  private readonly pendingProbeTimers = new Map<number, ReturnType<typeof setTimeout>>()
  private readonly chunkSpool = new Map<string, SpoolEntry>()
  private spoolSweepTimer: ReturnType<typeof setTimeout> | null = null
  private spoolBytes = 0
  private readonly scanOffsets = new Map<string, number>()
  private cachedEnabled: boolean | null = null
  private cachedAllowedPorts: Set<number> | null = null
  private cachedDisabledPorts: Set<number> | null = null
  private listeningCache: { at: number; ports: Map<number, ListeningPortInfo> } | null = null
  private listeningInFlight: Promise<Map<number, ListeningPortInfo>> | null = null
  private readonly readSelfPorts: () => ReadonlySet<number>
  private readonly discoverPorts: (selfPorts: ReadonlySet<number>) => Promise<Map<number, ListeningPortEntry>>
  private readonly fetchImpl: typeof fetch
  private readonly emitMachineUpsert?: () => void
  private readonly homeDir: string
  private readonly tmpDir: string
  private disposed = false
  private readonly fetchQueue = new BoundedQueue({
    name: "preview-fetch",
    maxConcurrency: 4,
    maxQueue: 16,
    taskTimeoutMs: PREVIEW_TIMEOUT_MS + 2_000,
  })
  private readonly probeQueue = new BoundedQueue({
    name: "preview-probe",
    maxConcurrency: 2,
    maxQueue: 16,
    taskTimeoutMs: 3_000,
  })

  constructor(
    private readonly store: Store,
    private readonly broadcast: (frame: Frame) => void,
    options: {
      selfPorts?: ReadonlySet<number> | (() => ReadonlySet<number>)
      discoverPorts?: (selfPorts: ReadonlySet<number>) => Promise<Map<number, ListeningPortEntry>>
      fetchImpl?: typeof fetch
      emitMachineUpsert?: () => void
      homeDir?: string
      tmpDir?: string
    } = {},
  ) {
    const provided = options.selfPorts
    if (typeof provided === "function") {
      this.readSelfPorts = provided
    } else if (provided) {
      this.readSelfPorts = () => provided
    } else {
      const fallback = new Set([DAEMON_PORT])
      this.readSelfPorts = () => fallback
    }
    this.discoverPorts = options.discoverPorts ?? discoverListeningPortsAsync
    this.fetchImpl = options.fetchImpl ?? fetch
    this.emitMachineUpsert = options.emitMachineUpsert
    this.homeDir = options.homeDir ?? homedir()
    this.tmpDir = options.tmpDir ?? tmpdir()
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.pendingProbeTimers.values()) clearTimeout(timer)
    this.pendingProbeTimers.clear()
    if (this.spoolSweepTimer) {
      clearTimeout(this.spoolSweepTimer)
      this.spoolSweepTimer = null
    }
    this.chunkSpool.clear()
    this.spoolBytes = 0
    this.scanOffsets.clear()
    this.invalidateConfigCache()
    this.probeCache.clear()
    this.lastLiveStateByPort.clear()
    this.dismissedBySession.clear()
    this.listeningCache = null
    this.listeningInFlight = null
    this.fetchQueue.close()
    this.probeQueue.close()
  }

  invalidateConfigCache(): void {
    this.cachedEnabled = null
    this.cachedAllowedPorts = null
    this.cachedDisabledPorts = null
  }

  private getAllowedPorts(): Set<number> {
    if (this.cachedAllowedPorts === null) {
      this.cachedAllowedPorts = readPortSet(this.store, META_ALLOWED_PORTS)
    }
    return this.cachedAllowedPorts
  }

  private getDisabledPorts(): Set<number> {
    if (this.cachedDisabledPorts === null) {
      this.cachedDisabledPorts = readPortSet(this.store, META_DISABLED_PORTS)
    }
    return this.cachedDisabledPorts
  }

  private clearSpoolEntry(streamId: string, entry: SpoolEntry): void {
    this.spoolBytes = Math.max(0, this.spoolBytes - entry.bytes.byteLength)
    this.chunkSpool.delete(streamId)
    if (this.chunkSpool.size === 0 && this.spoolSweepTimer) {
      clearTimeout(this.spoolSweepTimer)
      this.spoolSweepTimer = null
    }
  }

  private armSpoolSweepTimer(): void {
    if (this.disposed || this.chunkSpool.size === 0 || this.spoolSweepTimer) return
    this.spoolSweepTimer = setTimeout(() => {
      this.spoolSweepTimer = null
      if (this.disposed) return
      this.sweepSpool()
      if (this.chunkSpool.size > 0) this.armSpoolSweepTimer()
    }, PREVIEW_SPOOL_IDLE_TTL_MS)
    this.spoolSweepTimer.unref?.()
  }

  dropOwner(ownerKey: string): void {
    for (const [id, entry] of this.chunkSpool) {
      if (entry.ownerKey === ownerKey) this.clearSpoolEntry(id, entry)
    }
  }

  clearSessionScanOffsets(sessionId: string): void {
    const prefix = `${sessionId}\0`
    for (const key of this.scanOffsets.keys()) {
      if (key.startsWith(prefix)) this.scanOffsets.delete(key)
    }
  }

  private pruneDetected(now = Date.now()): boolean {
    let changed = false
    for (const [port, entry] of this.detectedByPort) {
      if (now - entry.lastSeenAt >= DETECTED_PORT_TTL_MS) {
        this.detectedByPort.delete(port)
        changed = true
      }
    }
    return changed
  }

  private sweepSpool(now = Date.now()): void {
    for (const [id, entry] of this.chunkSpool) {
      if (now - entry.lastAccessAt >= PREVIEW_SPOOL_IDLE_TTL_MS) {
        this.clearSpoolEntry(id, entry)
      }
    }
  }

  private storeSpool(ownerKey: string, bytes: Uint8Array, now = Date.now()): string {
    this.sweepSpool(now)
    if (bytes.byteLength > PREVIEW_SPOOL_MAX_BYTES) {
      throw previewError("preview_too_large", `response exceeds ${PREVIEW_SPOOL_MAX_BYTES} byte spool limit`)
    }
    while (
      this.chunkSpool.size >= PREVIEW_SPOOL_MAX_ENTRIES
      || this.spoolBytes + bytes.byteLength > PREVIEW_SPOOL_MAX_BYTES
    ) {
      const oldestKey = this.chunkSpool.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.chunkSpool.get(oldestKey)
      if (oldest) this.clearSpoolEntry(oldestKey, oldest)
      else this.chunkSpool.delete(oldestKey)
    }
    const streamId = crypto.randomUUID()
    this.chunkSpool.set(streamId, { ownerKey, bytes, createdAt: now, lastAccessAt: now })
    this.spoolBytes += bytes.byteLength
    this.armSpoolSweepTimer()
    return streamId
  }

  private collectActiveWorkspaceRoots(): { roots: string[] } {
    const normHome = normalizePathForCompare(this.homeDir)
    const roots: string[] = []
    const seen = new Set<string>()
    for (const rawCwd of this.store.listActiveSessionCwds()) {
      const cwd = rawCwd.trim()
      if (!cwd.startsWith("/")) continue
      const norm = normalizePathForCompare(cwd)
      if (!norm || norm === "/" || (normHome && norm === normHome) || seen.has(norm)) continue
      seen.add(norm)
      roots.push(cwd)
    }
    return { roots }
  }

  private async discoverListeningCached(force = false): Promise<Map<number, ListeningPortInfo>> {
    const now = Date.now()
    if (!force && this.listeningCache && now - this.listeningCache.at < PREVIEW_LISTENING_CACHE_TTL_MS) {
      return this.listeningCache.ports
    }
    if (!force && this.listeningInFlight) return this.listeningInFlight
    const selfPorts = this.readSelfPorts()
    const promise = this.discoverPorts(selfPorts)
      .then((raw) => {
        const normalized = new Map<number, ListeningPortInfo>()
        for (const [port, entry] of raw) {
          if (selfPorts.has(port)) continue
          normalized.set(port, normalizeListeningEntry(entry))
        }
        this.listeningCache = { at: Date.now(), ports: normalized }
        return normalized
      })
      .finally(() => {
        if (this.listeningInFlight === promise) this.listeningInFlight = null
      })
    this.listeningInFlight = promise
    return promise
  }

  private readCachedProbe(port: number, scheme: PreviewScheme): ProbeResult | undefined {
    const cached = this.probeCache.get(`${scheme}:${port}:/:nr`)
    if (cached && Date.now() - cached.verifiedAt < PREVIEW_PROBE_CACHE_TTL_MS) return cached
    return undefined
  }

  private writeProbeCache(key: string, value: ProbeResult): void {
    this.probeCache.delete(key)
    while (this.probeCache.size >= PREVIEW_PROBE_CACHE_MAX) {
      const oldest = this.probeCache.keys().next().value
      if (oldest === undefined) break
      this.probeCache.delete(oldest)
    }
    this.probeCache.set(key, value)
  }

  private recordLiveTransition(port: number, live: boolean): boolean {
    const previous = this.lastLiveStateByPort.get(port)
    this.lastLiveStateByPort.delete(port)
    while (this.lastLiveStateByPort.size >= MAX_TRACKED_PORTS) {
      const oldest = this.lastLiveStateByPort.keys().next().value
      if (oldest === undefined) break
      this.lastLiveStateByPort.delete(oldest)
    }
    this.lastLiveStateByPort.set(port, live)
    if (live && previous === false) {
      for (const dismissed of this.dismissedBySession.values()) {
        dismissed.delete(port)
      }
      return true
    }
    return previous !== undefined && previous !== live
  }

  private clearDismissedPort(port: number, sessionId?: string): void {
    if (sessionId) {
      this.dismissedBySession.get(sessionId)?.delete(port)
      return
    }
    for (const dismissed of this.dismissedBySession.values()) {
      dismissed.delete(port)
    }
  }

  private isDismissed(sessionId: string, port: number): boolean {
    return this.dismissedBySession.get(sessionId)?.has(port) === true
  }

  private upsertDetectedCandidate(
    sessionId: string,
    item: DetectedPreviewUrl,
    now = Date.now(),
    verifiedScheme = false,
  ): boolean {
    const existing = this.detectedByPort.get(item.port)
    let changed = false
    if (!existing) {
      while (this.detectedByPort.size >= MAX_TRACKED_PORTS) {
        const oldestPort = this.detectedByPort.keys().next().value
        if (oldestPort === undefined) break
        this.detectedByPort.delete(oldestPort)
      }
      this.detectedByPort.set(item.port, {
        scheme: item.scheme,
        framework: item.framework,
        path: item.path,
        sessionIds: new Set([sessionId]),
        lastSeenAt: now,
      })
      changed = true
    } else {
      this.detectedByPort.delete(item.port)
      this.detectedByPort.set(item.port, existing)
      existing.lastSeenAt = now
      if (!existing.sessionIds.has(sessionId)) {
        while (existing.sessionIds.size >= MAX_SESSIONS_PER_PORT) {
          const oldestSession = existing.sessionIds.values().next().value
          if (oldestSession === undefined) break
          existing.sessionIds.delete(oldestSession)
        }
        existing.sessionIds.add(sessionId)
        changed = true
      } else {
        existing.sessionIds.delete(sessionId)
        existing.sessionIds.add(sessionId)
      }
      if (item.path !== "/" && existing.path === "/") {
        existing.path = item.path
        changed = true
      }
      if (verifiedScheme) {
        if (existing.scheme !== item.scheme) {
          existing.scheme = item.scheme
          changed = true
        }
      } else if (item.scheme === "https" && existing.scheme === "http") {
        existing.scheme = "https"
        changed = true
      }
      if (existing.framework === "Dev server" && item.framework !== "Dev server") {
        existing.framework = item.framework
        changed = true
      }
    }
    return changed
  }

  private scheduleBackgroundProbe(sessionId: string, port: number, scheme: PreviewScheme): void {
    if (this.disposed || isSensitiveLoopbackPort(port)) return
    if (this.pendingProbeTimers.has(port)) return
    const timer = setTimeout(() => {
      this.pendingProbeTimers.delete(port)
      if (this.disposed || !this.isEnabled()) return
      // Never auto-probe untrusted paths, query strings, or redirects extracted from agent/tool output.
      void this.probeLoopbackWeb(port, scheme, "/", { followRedirects: false }).then((result) => {
        if (this.disposed) return
        if (result.isWeb) {
          this.broadcast(eventFrame("preview.ports.updated", { sessionId, enabled: this.isEnabled(), port }))
        }
      }).catch(() => {
        // Probe failures simply keep the unverified candidate hidden.
      })
    }, PREVIEW_PROBE_DEBOUNCE_MS)
    timer.unref?.()
    this.pendingProbeTimers.set(port, timer)
  }

  forgetSession(sessionId: string): void {
    let changed = this.pruneDetected()
    this.dismissedBySession.delete(sessionId)
    this.clearSessionScanOffsets(sessionId)
    for (const [port, entry] of this.detectedByPort) {
      if (entry.sessionIds.delete(sessionId)) {
        changed = true
        if (entry.sessionIds.size === 0) this.detectedByPort.delete(port)
      }
    }
    if (changed) {
      this.broadcast(eventFrame("preview.ports.updated", { count: this.detectedByPort.size }))
    }
  }

  dismissSessionTarget(sessionId: string, port: number): { ok: true } {
    const cleanSession = sessionId.trim()
    if (!cleanSession) throw previewError("invalid", "sessionId is required")
    const target = validatePreviewTarget({ port }, this.readSelfPorts())
    let set = this.dismissedBySession.get(cleanSession)
    if (!set) {
      while (this.dismissedBySession.size >= PREVIEW_MAX_DISMISSED_SESSIONS) {
        const oldest = this.dismissedBySession.keys().next().value
        if (oldest === undefined) break
        this.dismissedBySession.delete(oldest)
      }
      set = new Set<number>()
    } else {
      this.dismissedBySession.delete(cleanSession)
    }
    this.dismissedBySession.set(cleanSession, set)
    set.add(target.port)
    this.broadcast(eventFrame("preview.ports.updated", { sessionId: cleanSession, port: target.port, dismissed: true }))
    return { ok: true }
  }

  isEnabled(): boolean {
    if (this.cachedEnabled === null) {
      this.cachedEnabled = this.store.getMeta(META_ENABLED) !== "0"
    }
    return this.cachedEnabled
  }

  isPortShared(port: number, detectedInChat: boolean): boolean {
    if (this.getDisabledPorts().has(port)) return false
    if (this.getAllowedPorts().has(port)) return true
    if (isSensitiveLoopbackPort(port)) return false
    return detectedInChat
  }

  noteSessionOutput(sessionId: string, chunk: string | undefined, messageId?: string): void {
    if (!chunk) return
    let target = chunk
    if (messageId) {
      const scanKey = `${sessionId}\0${messageId}`
      const prevOffset = this.scanOffsets.get(scanKey) ?? 0
      if (chunk.length <= prevOffset) {
        if (chunk.length === prevOffset) return
        target = chunk
      } else if (prevOffset > 0) {
        target = chunk.slice(Math.max(0, prevOffset - PREVIEW_SCAN_OVERLAP_CHARS))
      }
      this.scanOffsets.delete(scanKey)
      while (this.scanOffsets.size >= PREVIEW_SCAN_OFFSETS_MAX) {
        const oldest = this.scanOffsets.keys().next().value
        if (oldest === undefined) break
        this.scanOffsets.delete(oldest)
      }
      this.scanOffsets.set(scanKey, chunk.length)
    }
    if (!target.includes("localhost") && !target.includes("127.0.0.1") && !target.includes("::1")) {
      return
    }
    const now = Date.now()
    const pruned = this.pruneDetected(now)
    const urls = detectLocalhostUrls(target, this.readSelfPorts())
    if (urls.length === 0) {
      if (pruned) this.broadcast(eventFrame("preview.ports.updated", { count: this.detectedByPort.size }))
      return
    }
    for (const item of urls) {
      this.upsertDetectedCandidate(sessionId, item, now)
      if (this.isPortShared(item.port, true)) {
        this.scheduleBackgroundProbe(sessionId, item.port, item.scheme)
      }
    }
    if (pruned) {
      this.broadcast(eventFrame("preview.ports.updated", { sessionId, count: this.detectedByPort.size }))
    }
  }

  async probeLoopbackWeb(
    port: number,
    scheme: PreviewScheme = "http",
    path = "/",
    options: { force?: boolean; allowExplicit?: boolean; followRedirects?: boolean; listening?: Map<number, ListeningPortInfo> } = {},
  ): Promise<ProbeResult> {
    const selfPorts = this.readSelfPorts()
    const target = validatePreviewTarget({ scheme, port, path }, selfPorts)
    const followRedirects = options.followRedirects !== false
    const cacheKey = `${target.scheme}:${target.port}:${target.path}:${followRedirects ? "r" : "nr"}`
    const now = Date.now()
    if (!options.force) {
      const cached = this.probeCache.get(cacheKey)
      if (cached && now - cached.verifiedAt < PREVIEW_PROBE_CACHE_TTL_MS) {
        return cached
      }
    }
    const listening = options.listening ?? await this.discoverListeningCached(Boolean(options.force))
    const info = listening.get(target.port)
    if (!info) {
      const dead: ProbeResult = { listening: false, isWeb: false, scheme: target.scheme, verifiedAt: Date.now() }
      this.writeProbeCache(cacheKey, dead)
      this.recordLiveTransition(target.port, false)
      return dead
    }
    const allowed = this.getAllowedPorts()
    if (isSensitiveLoopbackPort(target.port) && !allowed.has(target.port) && !options.allowExplicit) {
      const blocked: ProbeResult = { listening: true, isWeb: false, scheme: target.scheme, verifiedAt: Date.now() }
      this.writeProbeCache(cacheKey, blocked)
      return blocked
    }
    if (!allowed.has(target.port) && !options.allowExplicit) {
      if (isSystemOrGlobalDaemonProvenance(info, this.homeDir, this.tmpDir)) {
        const blocked: ProbeResult = { listening: true, isWeb: false, scheme: target.scheme, verifiedAt: Date.now() }
        this.writeProbeCache(cacheKey, blocked)
        return blocked
      }
    }
    return this.probeQueue.run(async (queueSignal) => {
      const combined = AbortSignal.any([queueSignal, AbortSignal.timeout(PREVIEW_PROBE_TIMEOUT_MS)])
      const fetchOnce = async (current: ValidatedPreviewTarget): Promise<Response> => {
        const init = loopbackFetchInit({
          method: "GET",
          headers: {
            host: `localhost:${current.port}`,
            accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
          },
          redirect: "manual",
          signal: combined,
        }, current.scheme)
        try {
          return await this.fetchImpl(current.upstreamURL, init)
        } catch (err) {
          if (isConnRefusedError(err) && !combined.aborted) {
            const v6URL = `${current.scheme}://[::1]:${current.port}${current.path}`
            return await this.fetchImpl(v6URL, init)
          }
          throw err
        }
      }
      try {
        let current = target
        let response = await fetchOnce(current)
        if (response.status >= 300 && response.status < 400) {
          const rawLocation = response.headers.get("location")
          await cancelBodySafely(response.body)
          let followed = false
          if (followRedirects && rawLocation) {
            const sanitized = sanitizePreviewLocation(rawLocation, current.upstreamURL, (p) => p === target.port)
            if (sanitized) {
              const nextUrl = new URL(sanitized, current.upstreamURL)
              const nextPath = `${nextUrl.pathname || "/"}${nextUrl.search || ""}`
              current = validatePreviewTarget({
                scheme: normalizeScheme(nextUrl.protocol.replace(":", "")),
                port: target.port,
                path: nextPath,
              }, selfPorts)
              response = await fetchOnce(current)
              followed = true
            }
          }
          if (!followed) {
            const nonWeb: ProbeResult = { listening: true, isWeb: false, scheme: current.scheme, verifiedAt: Date.now() }
            this.writeProbeCache(cacheKey, nonWeb)
            this.recordLiveTransition(target.port, false)
            return nonWeb
          }
        }
        const status = response.status
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
        const isDeclaredHtml = contentType.includes("text/html") || contentType.includes("application/xhtml+xml")
        if (status < 200 || status >= 400 || (!isDeclaredHtml && contentType.trim() !== "")) {
          await cancelBodySafely(response.body)
          const nonWeb: ProbeResult = { listening: true, isWeb: false, scheme: current.scheme, verifiedAt: Date.now() }
          this.writeProbeCache(cacheKey, nonWeb)
          this.recordLiveTransition(target.port, false)
          return nonWeb
        }
        const { bytes } = await readStreamCapped(response.body, PREVIEW_PROBE_READ_BYTES, true)
        const snippet = Buffer.from(bytes).toString("utf8")
        const isWeb = isDeclaredHtml ? status < 300 || isHtmlPrefix(snippet) : isHtmlPrefix(snippet)
        const result: ProbeResult = {
          listening: true,
          isWeb,
          scheme: current.scheme,
          ...(isWeb ? { title: extractHtmlTitle(snippet) } : {}),
          verifiedAt: Date.now(),
        }
        this.writeProbeCache(cacheKey, result)
        this.recordLiveTransition(target.port, isWeb)
        return result
      } catch {
        const failed: ProbeResult = { listening: true, isWeb: false, scheme: target.scheme, verifiedAt: Date.now() }
        this.writeProbeCache(cacheKey, failed)
        this.recordLiveTransition(target.port, false)
        return failed
      }
    })
  }

  private collectStoreCandidates(sessionId: string): DetectedPreviewUrl[] {
    const rows = this.store.listMessages(sessionId, { limit: 8 })
    const selfPorts = this.readSelfPorts()
    const out: DetectedPreviewUrl[] = []
    const seen = new Set<number>()
    const addFrom = (raw: string | undefined) => {
      if (!raw || raw.length === 0) return
      for (const found of detectLocalhostUrls(boundedSlice(raw), selfPorts)) {
        if (!seen.has(found.port)) {
          seen.add(found.port)
          out.push(found)
        }
      }
    }
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i]
      if (row?.role !== "assistant" || row.kind === "tool" || row.kind === "reasoning") continue
      addFrom(row.text)
      if (out.length >= PREVIEW_MAX_SESSION_PROBES) break
    }
    return out
  }

  async listSessionTargets(
    sessionId: string,
    options: { refresh?: boolean } = {},
  ): Promise<PreviewSessionTargetsSnapshot> {
    if (!this.isEnabled()) return { enabled: false, targets: [] }
    const cleanSession = sessionId.trim()
    if (!cleanSession) return { enabled: true, targets: [] }
    this.pruneDetected()

    const candidates: DetectedPreviewUrl[] = []
    const seenPorts = new Set<number>()
    const detectedEntries = [...this.detectedByPort.entries()].reverse()
    for (const [port, entry] of detectedEntries) {
      if (!entry.sessionIds.has(cleanSession)) continue
      seenPorts.add(port)
      candidates.push({
        scheme: entry.scheme,
        port,
        path: entry.path,
        framework: entry.framework,
        displayURL: `localhost:${port}${entry.path === "/" ? "" : entry.path}`,
      })
      if (candidates.length >= PREVIEW_MAX_SESSION_PROBES) break
    }

    if (candidates.length === 0) {
      const recovered = this.collectStoreCandidates(cleanSession)
      for (const item of recovered) {
        if (seenPorts.has(item.port)) continue
        seenPorts.add(item.port)
        candidates.push(item)
      }
    }

    const activeCandidates = candidates.filter(
      (candidate) => !this.isDismissed(cleanSession, candidate.port) && this.isPortShared(candidate.port, true),
    )
    if (activeCandidates.length === 0) return { enabled: true, targets: [] }

    const allowedPorts = this.getAllowedPorts()
    const listening = await this.discoverListeningCached(Boolean(options.refresh))
    const eligibleCandidates = activeCandidates.filter((candidate) => {
      if (allowedPorts.has(candidate.port)) return true
      const info = listening.get(candidate.port)
      if (!info) return false
      return !isSystemOrGlobalDaemonProvenance(info, this.homeDir, this.tmpDir)
    })
    if (eligibleCandidates.length === 0) return { enabled: true, targets: [] }

    const probed = await Promise.all(
      eligibleCandidates.map(async (candidate) => {
        const explicitlyAllowed = allowedPorts.has(candidate.port)
        // Probe only "/" without redirect following for unapproved auto-detected ports.
        const probePath = explicitlyAllowed ? candidate.path : "/"
        return {
          candidate,
          probe: await this.probeLoopbackWeb(candidate.port, candidate.scheme, probePath, {
            force: options.refresh,
            followRedirects: explicitlyAllowed,
            listening,
          }),
        }
      }),
    )

    const targets: VerifiedPreviewTarget[] = []
    for (const { candidate, probe } of probed) {
      if (!probe.listening || !probe.isWeb) continue
      const verifiedCandidate: DetectedPreviewUrl = {
        ...candidate,
        scheme: probe.scheme,
      }
      this.upsertDetectedCandidate(cleanSession, verifiedCandidate, Date.now(), true)
      targets.push({
        scheme: probe.scheme,
        port: candidate.port,
        path: candidate.path,
        framework: candidate.framework,
        displayURL: candidate.displayURL,
        label: candidate.framework,
        ...(probe.title ? { title: probe.title } : {}),
        listening: true,
        verified: true,
        verifiedAt: probe.verifiedAt,
      })
    }
    return { enabled: true, targets }
  }

  async listPorts(): Promise<PreviewPortsSnapshot> {
    this.pruneDetected()
    const enabled = this.isEnabled()
    if (!enabled) {
      return { enabled: false, maxBytes: PREVIEW_MAX_BYTES, ports: [] }
    }
    const selfPorts = this.readSelfPorts()
    const allowed = this.getAllowedPorts()
    const disabled = this.getDisabledPorts()
    const listening = await this.discoverListeningCached(false)
    const workspace = this.collectActiveWorkspaceRoots()

    type Candidate = {
      port: number
      procName: string
      detected: DetectedPortState | undefined
      detectedInChat: boolean
      explicitlyAllowed: boolean
      scheme: PreviewScheme
      needsProbe: boolean
      cachedProbe: ProbeResult | undefined
    }

    const admittedDirect: Candidate[] = []
    const chatProbeCandidates: Candidate[] = []
    const discoveryCandidates: Candidate[] = []

    for (const [port, info] of listening) {
      if (selfPorts.has(port)) continue
      const procName = info.command
      const detected = this.detectedByPort.get(port)
      const detectedInChat = Boolean(detected)
      const explicitlyAllowed = allowed.has(port) && !disabled.has(port)
      const scheme: PreviewScheme = detected?.scheme ?? "http"
      const cachedProbe = this.readCachedProbe(port, scheme)
      const item: Candidate = {
        port,
        procName,
        detected,
        detectedInChat,
        explicitlyAllowed,
        scheme,
        needsProbe: false,
        cachedProbe,
      }
      if (explicitlyAllowed) {
        admittedDirect.push(item)
      } else if (detectedInChat && isSensitiveLoopbackPort(port)) {
        // Never auto-probe protected ports extracted from untrusted chat output; still block system/global daemon provenance.
        if (!isSystemOrGlobalDaemonProvenance(info, this.homeDir, this.tmpDir)) {
          admittedDirect.push(item)
        }
      } else if (detectedInChat) {
        if (!isSystemOrGlobalDaemonProvenance(info, this.homeDir, this.tmpDir)) {
          chatProbeCandidates.push(item)
        }
      } else if (
        !isSensitiveLoopbackPort(port)
        && !isSystemOrGlobalDaemonProvenance(info, this.homeDir, this.tmpDir)
      ) {
        const matchesWorkspace = workspace.roots.length === 0
          || !info.cwd
          || isContainerForwarderProcess(procName)
          || workspace.roots.some((root) => isSameOrSubpath(info.cwd!, root))
        if (matchesWorkspace) discoveryCandidates.push(item)
      }
    }

    const selectedChat: Candidate[] = []
    let uncachedChatProbes = 0
    for (const item of chatProbeCandidates) {
      if (item.cachedProbe) {
        if (item.cachedProbe.isWeb) selectedChat.push(item)
        continue
      }
      if (uncachedChatProbes >= PREVIEW_MAX_CHAT_DISCOVERY_PROBES) continue
      uncachedChatProbes += 1
      item.needsProbe = true
      selectedChat.push(item)
    }

    discoveryCandidates.sort((a, b) => {
      const aCommon = a.port >= 3000 && a.port <= 9999 ? 0 : 1
      const bCommon = b.port >= 3000 && b.port <= 9999 ? 0 : 1
      if (aCommon !== bCommon) return aCommon - bCommon
      return a.port - b.port
    })

    const selectedDiscovery: Candidate[] = []
    let uncachedProbes = 0
    for (const item of discoveryCandidates) {
      if (item.cachedProbe) {
        if (item.cachedProbe.isWeb) selectedDiscovery.push(item)
        continue
      }
      if (uncachedProbes >= PREVIEW_MAX_DISCOVERY_PROBES) continue
      uncachedProbes += 1
      item.needsProbe = true
      selectedDiscovery.push(item)
    }

    const toProbe = [...selectedChat, ...selectedDiscovery].filter((item) => item.needsProbe)
    const probedResults = await Promise.all(
      toProbe.map(async (item) => ({
        item,
        probe: await this.probeLoopbackWeb(item.port, item.scheme, "/", {
          followRedirects: false,
          listening,
        }).catch(() => null),
      })),
    )

    const entries: PreviewPortEntry[] = []
    const pushEntry = (item: Candidate, probe: ProbeResult | null | undefined) => {
      const inferred = inferFramework(item.procName, item.port)
      const framework = item.detected?.framework ?? inferred
      const label = item.detectedInChat
        ? framework
        : (inferred !== "Dev server" ? inferred : (probe?.title || item.procName || framework))
      const scheme = probe?.isWeb ? probe.scheme : item.scheme
      entries.push({
        scheme,
        port: item.port,
        label,
        framework,
        path: item.detected?.path ?? "/",
        shared: this.isPortShared(item.port, item.detectedInChat),
        detectedInChat: item.detectedInChat,
        listening: true,
        sessionIds: item.detected ? [...item.detected.sessionIds] : [],
      })
    }

    for (const item of admittedDirect) {
      pushEntry(item, item.cachedProbe)
    }
    for (const item of selectedChat) {
      if (!item.needsProbe && item.cachedProbe?.isWeb) {
        pushEntry(item, item.cachedProbe)
      }
    }
    for (const item of selectedDiscovery) {
      if (!item.needsProbe && item.cachedProbe?.isWeb) {
        pushEntry(item, item.cachedProbe)
      }
    }
    for (const { item, probe } of probedResults) {
      if (probe?.isWeb) pushEntry(item, probe)
    }

    entries.sort((a, b) => {
      if (a.shared !== b.shared) return a.shared ? -1 : 1
      if (a.detectedInChat !== b.detectedInChat) return a.detectedInChat ? -1 : 1
      return a.port - b.port
    })
    return { enabled, maxBytes: PREVIEW_MAX_BYTES, ports: entries }
  }

  async setConfig(params: { enabled?: boolean; port?: number; shared?: boolean }): Promise<PreviewPortsSnapshot> {
    const selfPorts = this.readSelfPorts()
    let enabledChanged = false
    if (params.enabled !== undefined) {
      if (typeof params.enabled !== "boolean") throw previewError("invalid", "enabled must be a boolean")
      const prev = this.isEnabled()
      this.store.setMeta(META_ENABLED, params.enabled ? "1" : "0")
      this.cachedEnabled = params.enabled
      enabledChanged = prev !== params.enabled
    }
    if (params.port !== undefined) {
      const target = validatePreviewTarget({ port: params.port }, selfPorts)
      if (typeof params.shared !== "boolean") throw previewError("invalid", "shared must be a boolean when port is provided")
      const allowed = new Set(this.getAllowedPorts())
      const disabled = new Set(this.getDisabledPorts())
      if (params.shared) {
        allowed.add(target.port)
        disabled.delete(target.port)
        this.clearDismissedPort(target.port)
      } else {
        allowed.delete(target.port)
        disabled.add(target.port)
      }
      writePortSet(this.store, META_ALLOWED_PORTS, allowed)
      writePortSet(this.store, META_DISABLED_PORTS, disabled)
      this.cachedAllowedPorts = allowed
      this.cachedDisabledPorts = disabled
    }
    if (enabledChanged) this.emitMachineUpsert?.()
    this.broadcast(eventFrame("preview.ports.updated", { enabled: this.isEnabled() }))
    return this.listPorts()
  }

  async pushToPhones(params: {
    sessionId?: string
    port: number
    path?: string
    label?: string
    scheme?: string
  }): Promise<{ ok: true; scheme: PreviewScheme; port: number; path: string; pushedAt: number }> {
    if (!this.isEnabled()) {
      throw previewError("preview_disabled", "local preview tunnel is disabled on this computer")
    }
    const existing = this.detectedByPort.get(params.port)
    const scheme = normalizeScheme(params.scheme ?? existing?.scheme)
    const target = validatePreviewTarget({ scheme, port: params.port, path: params.path }, this.readSelfPorts())
    const allowed = new Set(this.getAllowedPorts())
    const disabled = new Set(this.getDisabledPorts())
    allowed.add(target.port)
    disabled.delete(target.port)
    writePortSet(this.store, META_ALLOWED_PORTS, allowed)
    writePortSet(this.store, META_DISABLED_PORTS, disabled)
    this.cachedAllowedPorts = allowed
    this.cachedDisabledPorts = disabled
    this.clearDismissedPort(target.port, params.sessionId)
    if (params.sessionId) {
      this.upsertDetectedCandidate(params.sessionId, {
        scheme: target.scheme,
        port: target.port,
        path: target.path,
        framework: params.label ?? existing?.framework ?? "Dev server",
        displayURL: `localhost:${target.port}${target.path === "/" ? "" : target.path}`,
      })
    }
    const pushedAt = Date.now()
    this.broadcast(eventFrame("preview.push", {
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      scheme: target.scheme,
      port: target.port,
      path: target.path,
      label: params.label ?? existing?.framework ?? "Dev server",
      pushedAt,
    }))
    this.broadcast(eventFrame("preview.ports.updated", { enabled: this.isEnabled(), port: target.port }))
    return { ok: true, scheme: target.scheme, port: target.port, path: target.path, pushedAt }
  }

  async fetch(input: PreviewFetchInput): Promise<PreviewFetchResult> {
    if (!this.isEnabled()) {
      throw previewError("preview_disabled", "local preview tunnel is disabled on this computer")
    }
    this.pruneDetected()
    const detected = this.detectedByPort.get(typeof input.port === "number" ? input.port : Number(input.port))
    const scheme = normalizeScheme(input.scheme ?? detected?.scheme)
    const target = validatePreviewTarget({ host: input.host, scheme, port: input.port, path: input.path }, this.readSelfPorts())
    if (!this.isPortShared(target.port, this.detectedByPort.has(target.port))) {
      throw previewError("preview_port_disabled", `preview port ${target.port} is not shared on this computer`)
    }
    if (input.body && input.body.byteLength > PREVIEW_MAX_REQUEST_BYTES) {
      throw previewError("invalid", `preview request body exceeds ${PREVIEW_MAX_REQUEST_BYTES} bytes`)
    }
    const method = (input.method ?? "GET").trim().toUpperCase()
    const explicitlyAllowed = this.getAllowedPorts().has(target.port)
    if (!explicitlyAllowed && method !== "GET" && method !== "HEAD") {
      throw previewError(
        "preview_port_read_only",
        `only GET and HEAD are allowed on auto-detected preview port ${target.port}; allow it on this computer first`,
      )
    }
    const headers = sanitizeHeaders(input.headers, target, explicitlyAllowed)
    headers.set("host", `localhost:${target.port}`)
    const sendBody = method !== "GET" && method !== "HEAD" && input.body && input.body.byteLength > 0
      ? new Uint8Array(input.body)
      : undefined
    const maxReadBytes = input.allowChunked ? PREVIEW_MAX_TOTAL_BYTES : PREVIEW_MAX_BYTES
    return this.fetchQueue.run(async (queueSignal) => {
      const combined = AbortSignal.any([queueSignal, AbortSignal.timeout(PREVIEW_TIMEOUT_MS)])
      let response: Response
      let bytes: Uint8Array
      let truncated: boolean
      try {
        const doFetch = (url: string) =>
          this.fetchImpl(
            url,
            loopbackFetchInit({
              method,
              headers,
              ...(sendBody ? { body: sendBody } : {}),
              redirect: "manual",
              signal: combined,
            }, target.scheme),
          )
        try {
          response = await doFetch(target.upstreamURL)
        } catch (err) {
          if (target.host === "localhost" && isConnRefusedError(err) && !combined.aborted) {
            response = await doFetch(`${target.scheme}://[::1]:${target.port}${target.path}`)
          } else {
            throw err
          }
        }
        ;({ bytes, truncated } = await readStreamCapped(response.body, maxReadBytes))
      } catch (err) {
        throw previewError("preview_unreachable", `localhost:${target.port} is unreachable: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (input.allowChunked && truncated) {
        throw previewError("preview_too_large", `preview response exceeds ${PREVIEW_MAX_TOTAL_BYTES} bytes`)
      }
      const { headers: responseHeaders, setCookies } = capResponseHeaders(response.headers, bytes.byteLength)
      if (responseHeaders.location !== undefined) {
        const currentSelfPorts = this.readSelfPorts()
        const sanitized = sanitizePreviewLocation(
          responseHeaders.location,
          target.upstreamURL,
          (port) => !currentSelfPorts.has(port) && this.isPortShared(port, this.detectedByPort.has(port)),
        )
        if (sanitized === null) delete responseHeaders.location
        else responseHeaders.location = sanitized
      }
      const isChunked = Boolean(input.allowChunked && bytes.byteLength > PREVIEW_CHUNK_BYTES)
      const slice = isChunked ? bytes.subarray(0, PREVIEW_CHUNK_BYTES) : bytes
      const streamId = isChunked ? this.storeSpool(input.ownerKey ?? "", bytes) : undefined
      const result: PreviewFetchResult = {
        status: response.status,
        statusText: response.statusText || "",
        headers: responseHeaders,
        ...(setCookies.length > 0 ? { setCookies } : {}),
        bytes: slice.byteLength,
        truncated: input.allowChunked ? false : truncated,
        ...(input.allowChunked ? { totalBytes: bytes.byteLength, hasMore: isChunked, ...(streamId ? { streamId, offset: 0 } : {}) } : {}),
      }
      if (input.preferBinary) {
        result.binary = true
        return attachBinaryPayload(result, slice)
      }
      result.data = Buffer.from(slice).toString("base64")
      return result
    })
  }

  fetchChunk(input: PreviewFetchChunkInput): PreviewFetchChunkResult {
    this.sweepSpool()
    const streamId = typeof input.streamId === "string" ? input.streamId.trim() : ""
    if (!streamId) throw previewError("invalid", "streamId is required")
    const entry = this.chunkSpool.get(streamId)
    const callerKey = input.ownerKey ?? ""
    if (input.cancel) {
      if (entry) {
        if (entry.ownerKey !== callerKey) {
          throw previewError("forbidden", "preview stream belongs to another device")
        }
        this.clearSpoolEntry(streamId, entry)
      }
      return { ok: true, bytes: 0, hasMore: false }
    }
    if (!entry) throw previewError("invalid", "preview stream expired or not found")
    if (entry.ownerKey !== callerKey) {
      throw previewError("forbidden", "preview stream belongs to another device")
    }
    const offset = input.offset ?? 0
    if (!Number.isInteger(offset) || offset < 0 || offset > entry.bytes.byteLength) {
      throw previewError("invalid", `preview chunk offset out of range: ${String(input.offset)}`)
    }
    entry.lastAccessAt = Date.now()
    const end = Math.min(entry.bytes.byteLength, offset + PREVIEW_CHUNK_BYTES)
    const slice = entry.bytes.subarray(offset, end)
    const hasMore = end < entry.bytes.byteLength
    if (!hasMore) {
      this.clearSpoolEntry(streamId, entry)
    }
    const result: PreviewFetchChunkResult = {
      streamId,
      offset,
      bytes: slice.byteLength,
      totalBytes: entry.bytes.byteLength,
      hasMore,
    }
    if (input.preferBinary) {
      result.binary = true
      return attachBinaryPayload(result, slice)
    }
    result.data = Buffer.from(slice).toString("base64")
    return result
  }
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function sanitizePreviewLocation(
  raw: string,
  currentURL: string,
  isPortAllowed: (port: number) => boolean,
): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (hasControlChar(trimmed)) return null
  if (trimmed.startsWith("\\") || trimmed.startsWith("/\\") || trimmed.startsWith("//")) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed, currentURL)
  } catch {
    return null
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
  const host = parsed.hostname.toLowerCase()
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") return null
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (!isPortAllowed(port)) return null
  return trimmed
}

async function readStreamCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  ignoreOverflow = false,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!body) return { bytes: new Uint8Array(0), truncated: false }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      if (value.byteLength >= remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining))
          total += remaining
        }
        truncated = value.byteLength > remaining
        if (truncated || ignoreOverflow) {
          try {
            await reader.cancel()
          } catch {
            // Best-effort cancellation on backpressure cap.
          }
          break
        }
        // Check if upstream has any further non-empty bytes before declaring truncated.
        while (true) {
          const next = await reader.read()
          if (next.done) break
          if (next.value && next.value.byteLength > 0) {
            truncated = true
            try {
              await reader.cancel()
            } catch {
              // Best-effort cancellation on backpressure cap.
            }
            break
          }
        }
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  if (chunks.length === 0) return { bytes: new Uint8Array(0), truncated }
  if (chunks.length === 1) return { bytes: chunks[0]!, truncated }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes: out, truncated }
}
