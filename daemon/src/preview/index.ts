import { attachBinaryPayload, MAX_BINARY_HEADER_BYTES } from "../binary-frame"
import { DAEMON_PORT } from "../config"
import { eventFrame, type Frame } from "../protocol"
import type { Store } from "../store"
import { BoundedQueue } from "../worker-pool"

export const PREVIEW_MAX_BYTES = 1024 * 1024
export const PREVIEW_MAX_REQUEST_BYTES = 1024 * 1024
export const PREVIEW_TIMEOUT_MS = 10_000
const LSOF_TIMEOUT_MS = 2_000
const MAX_DETECTED_URLS_PER_SESSION = 16
const MAX_TRACKED_PORTS = 64
const MAX_SESSIONS_PER_PORT = 32
const DETECTED_PORT_TTL_MS = 60 * 60_000
const MAX_PREVIEW_HEADERS_BYTES = MAX_BINARY_HEADER_BYTES - 16 * 1024

const META_ENABLED = "local_preview_enabled"
const META_ALLOWED_PORTS = "local_preview_allowed_ports"
const META_DISABLED_PORTS = "local_preview_disabled_ports"

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])
const LOCAL_URL_PATTERN = /\b(https?):\/\/(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(\/[^\s"'`<>)\]}.,;:]*)?/gi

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
  port: number
  path: string
  framework: string
  displayURL: string
}

export type PreviewPortEntry = {
  port: number
  label: string
  framework: string
  path: string
  shared: boolean
  detectedInChat: boolean
  listening: boolean
  sessionIds: string[]
}

export type PreviewPortsSnapshot = {
  enabled: boolean
  maxBytes: number
  ports: PreviewPortEntry[]
}

export type PreviewFetchInput = {
  host?: string
  port: number
  method?: string
  path?: string
  headers?: Record<string, string>
  body?: Uint8Array | null
  preferBinary?: boolean
}

export type PreviewFetchResult = {
  status: number
  statusText: string
  headers: Record<string, string>
  bytes: number
  truncated: boolean
  binary?: boolean
  data?: string
}

export type ValidatedPreviewTarget = {
  host: "127.0.0.1" | "localhost" | "::1"
  port: number
  path: string
  upstreamURL: string
}

type PreviewErrorCode =
  | "preview_disabled"
  | "preview_port_disabled"
  | "preview_forbidden_host"
  | "preview_invalid_port"
  | "preview_invalid_path"
  | "preview_self_port"
  | "preview_unreachable"
  | "invalid"

function previewError(code: PreviewErrorCode, message: string): Error & { code: PreviewErrorCode } {
  return Object.assign(new Error(message), { code })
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
    const port = Number(match[3])
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    if (selfPorts.has(port)) continue
    const rawPath = match[4] || "/"
    const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`
    const key = `${port}:${path}`
    if (seen.has(key)) continue
    seen.add(key)
    const matchIndex = match.index ?? 0
    const lineStart = text.lastIndexOf("\n", matchIndex) + 1
    const rawLineEnd = text.indexOf("\n", matchIndex + match[0].length)
    const lineEnd = rawLineEnd === -1 ? text.length : rawLineEnd
    const context = text.slice(Math.max(lineStart, matchIndex - 80), Math.min(lineEnd, matchIndex + match[0].length + 40))
    out.push({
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
  input: { host?: string; port: unknown; path?: string },
  selfPorts: ReadonlySet<number> = new Set([DAEMON_PORT]),
): ValidatedPreviewTarget {
  const rawHost = (input.host ?? "127.0.0.1").trim().toLowerCase()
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
  if (typeof rawPath !== "string" || !rawPath.startsWith("/") || rawPath.startsWith("//") || /[\r\n]/.test(rawPath)) {
    throw previewError("preview_invalid_path", `invalid preview path: ${String(rawPath)}`)
  }
  const upstreamHost = host === "::1" ? "[::1]" : "127.0.0.1"
  return {
    host,
    port,
    path: rawPath,
    upstreamURL: `http://${upstreamHost}:${port}${rawPath}`,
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

function sanitizeHeaders(raw?: Record<string, string>): Headers {
  const headers = new Headers()
  if (!raw) return headers
  for (const [k, v] of Object.entries(raw)) {
    const lower = k.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower)) continue
    if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) continue
    headers.set(k, v)
  }
  return headers
}

export function parseLsofListeningPorts(output: string): Map<number, string> {
  const ports = new Map<number, string>()
  const lines = output.split("\n")
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim()
    if (!line) continue
    const cols = line.split(/\s+/)
    const cmd = cols[0] || "Process"
    const match = /(?:127\.0\.0\.1|localhost|\[::1\]|\*|\[::\]):(\d+)\s+\(LISTEN\)$/.exec(line)
    if (!match) continue
    const port = Number(match[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    if (!ports.has(port)) ports.set(port, cmd)
  }
  return ports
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

function capResponseHeaders(headers: Headers, bodyBytes: number): Record<string, string> {
  const out: Record<string, string> = { "content-length": String(bodyBytes) }
  let used = Buffer.byteLength(JSON.stringify(out), "utf8")
  const priority = new Set(["content-type", "location", "cache-control", "etag", "last-modified", "content-disposition"])
  const deferred: Array<[string, string]> = []
  const tryAdd = (key: string, value: string) => {
    const delta = Buffer.byteLength(JSON.stringify([key, value]), "utf8") + 2
    if (used + delta > MAX_PREVIEW_HEADERS_BYTES) return
    out[key] = value
    used += delta
  }
  headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (lower === "transfer-encoding" || lower === "content-encoding" || lower === "content-length") return
    if (priority.has(lower)) tryAdd(lower, value)
    else deferred.push([lower, value])
  })
  for (const [key, value] of deferred) tryAdd(key, value)
  return out
}

async function discoverListeningPortsAsync(selfPorts: ReadonlySet<number>): Promise<Map<number, string>> {
  const isWin = process.platform === "win32"
  const cmd = isWin ? ["netstat", "-ano", "-p", "TCP"] : ["lsof", "-nP", "-iTCP", "-sTCP:LISTEN"]
  let proc: ReturnType<typeof Bun.spawn> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let readStdout: Promise<string> | undefined
  try {
    proc = Bun.spawn(cmd, {
      stdout: "pipe",
      stderr: "ignore",
      ...(isWin ? { windowsHide: true } : {}),
    })
    readStdout = new Response(proc.stdout as ReadableStream).text().catch(() => "")
    const timeout = new Promise<string>((_, reject) => {
      timer = setTimeout(() => {
        try {
          proc?.kill("SIGKILL")
        } catch {
          // Process already exited.
        }
        reject(new Error(`${cmd[0]} timeout`))
      }, LSOF_TIMEOUT_MS)
      timer.unref?.()
    })
    const stdout = await Promise.race([readStdout, timeout])
    const found = isWin ? parseNetstatListeningPorts(stdout) : parseLsofListeningPorts(stdout)
    for (const p of selfPorts) found.delete(p)
    return found
  } catch {
    return new Map()
  } finally {
    if (timer) clearTimeout(timer)
    if (readStdout) await readStdout.catch(() => {})
    if (proc) await proc.exited.catch(() => {})
  }
}

type DetectedPortState = {
  framework: string
  path: string
  sessionIds: Set<string>
  lastSeenAt: number
}

export class PreviewService {
  private readonly detectedByPort = new Map<number, DetectedPortState>()
  private readonly readSelfPorts: () => ReadonlySet<number>
  private readonly discoverPorts: (selfPorts: ReadonlySet<number>) => Promise<Map<number, string>>
  private readonly fetchImpl: typeof fetch
  private readonly emitMachineUpsert?: () => void
  private readonly fetchQueue = new BoundedQueue({
    name: "preview-fetch",
    maxConcurrency: 4,
    maxQueue: 16,
    taskTimeoutMs: PREVIEW_TIMEOUT_MS + 2_000,
  })

  constructor(
    private readonly store: Store,
    private readonly broadcast: (frame: Frame) => void,
    options: {
      selfPorts?: ReadonlySet<number> | (() => ReadonlySet<number>)
      discoverPorts?: (selfPorts: ReadonlySet<number>) => Promise<Map<number, string>>
      fetchImpl?: typeof fetch
      emitMachineUpsert?: () => void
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

  forgetSession(sessionId: string): void {
    let changed = this.pruneDetected()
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

  isEnabled(): boolean {
    return this.store.getMeta(META_ENABLED) !== "0"
  }

  isPortShared(port: number, detectedInChat: boolean): boolean {
    const disabled = readPortSet(this.store, META_DISABLED_PORTS)
    if (disabled.has(port)) return false
    const allowed = readPortSet(this.store, META_ALLOWED_PORTS)
    if (allowed.has(port)) return true
    return detectedInChat
  }

  noteSessionOutput(sessionId: string, chunk: string | undefined): void {
    if (!chunk || (!chunk.includes("localhost") && !chunk.includes("127.0.0.1") && !chunk.includes("::1"))) {
      return
    }
    const now = Date.now()
    let changed = this.pruneDetected(now)
    const urls = detectLocalhostUrls(chunk, this.readSelfPorts())
    if (urls.length === 0) {
      if (changed) this.broadcast(eventFrame("preview.ports.updated", { count: this.detectedByPort.size }))
      return
    }
    for (const item of urls) {
      const existing = this.detectedByPort.get(item.port)
      if (!existing) {
        while (this.detectedByPort.size >= MAX_TRACKED_PORTS) {
          const oldestPort = this.detectedByPort.keys().next().value
          if (oldestPort === undefined) break
          this.detectedByPort.delete(oldestPort)
        }
        this.detectedByPort.set(item.port, {
          framework: item.framework,
          path: item.path,
          sessionIds: new Set([sessionId]),
          lastSeenAt: now,
        })
        changed = true
      } else {
        // Refresh LRU order.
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
        if (existing.framework === "Dev server" && item.framework !== "Dev server") {
          existing.framework = item.framework
          changed = true
        }
      }
    }
    if (changed) {
      this.broadcast(eventFrame("preview.ports.updated", { sessionId, count: this.detectedByPort.size }))
    }
  }

  async listPorts(): Promise<PreviewPortsSnapshot> {
    this.pruneDetected()
    const selfPorts = this.readSelfPorts()
    const enabled = this.isEnabled()
    const allowed = readPortSet(this.store, META_ALLOWED_PORTS)
    const disabled = readPortSet(this.store, META_DISABLED_PORTS)
    const listening = await this.discoverPorts(selfPorts)
    const allPorts = new Set<number>([
      ...this.detectedByPort.keys(),
      ...listening.keys(),
      ...allowed,
    ])
    const entries: PreviewPortEntry[] = []
    for (const port of [...allPorts].sort((a, b) => a - b)) {
      if (selfPorts.has(port)) continue
      const detected = this.detectedByPort.get(port)
      const detectedInChat = Boolean(detected)
      const isListening = listening.has(port)
      const shared = !disabled.has(port) && (allowed.has(port) || detectedInChat)
      const procName = listening.get(port)
      const framework = detected?.framework ?? inferFramework(procName ?? "", port)
      const label = detectedInChat ? framework : (procName || framework)
      entries.push({
        port,
        label,
        framework,
        path: detected?.path ?? "/",
        shared,
        detectedInChat,
        listening: isListening,
        sessionIds: detected ? [...detected.sessionIds] : [],
      })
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
      enabledChanged = prev !== params.enabled
    }
    if (params.port !== undefined) {
      const target = validatePreviewTarget({ port: params.port }, selfPorts)
      if (typeof params.shared !== "boolean") throw previewError("invalid", "shared must be a boolean when port is provided")
      const allowed = readPortSet(this.store, META_ALLOWED_PORTS)
      const disabled = readPortSet(this.store, META_DISABLED_PORTS)
      if (params.shared) {
        allowed.add(target.port)
        disabled.delete(target.port)
      } else {
        allowed.delete(target.port)
        disabled.add(target.port)
      }
      writePortSet(this.store, META_ALLOWED_PORTS, allowed)
      writePortSet(this.store, META_DISABLED_PORTS, disabled)
    }
    if (enabledChanged) this.emitMachineUpsert?.()
    this.broadcast(eventFrame("preview.ports.updated", { enabled: this.isEnabled() }))
    return this.listPorts()
  }

  async pushToPhones(params: { sessionId?: string; port: number; path?: string; label?: string }): Promise<{ ok: true; port: number; path: string; pushedAt: number }> {
    if (!this.isEnabled()) {
      throw previewError("preview_disabled", "local preview tunnel is disabled on this computer")
    }
    const target = validatePreviewTarget({ port: params.port, path: params.path }, this.readSelfPorts())
    const allowed = readPortSet(this.store, META_ALLOWED_PORTS)
    const disabled = readPortSet(this.store, META_DISABLED_PORTS)
    allowed.add(target.port)
    disabled.delete(target.port)
    writePortSet(this.store, META_ALLOWED_PORTS, allowed)
    writePortSet(this.store, META_DISABLED_PORTS, disabled)
    const pushedAt = Date.now()
    this.broadcast(eventFrame("preview.push", {
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      port: target.port,
      path: target.path,
      label: params.label ?? this.detectedByPort.get(target.port)?.framework ?? "Dev server",
      pushedAt,
    }))
    this.broadcast(eventFrame("preview.ports.updated", { enabled: this.isEnabled(), port: target.port }))
    return { ok: true, port: target.port, path: target.path, pushedAt }
  }

  async fetch(input: PreviewFetchInput): Promise<PreviewFetchResult> {
    if (!this.isEnabled()) {
      throw previewError("preview_disabled", "local preview tunnel is disabled on this computer")
    }
    this.pruneDetected()
    const target = validatePreviewTarget({ host: input.host, port: input.port, path: input.path }, this.readSelfPorts())
    if (!this.isPortShared(target.port, this.detectedByPort.has(target.port))) {
      throw previewError("preview_port_disabled", `preview port ${target.port} is not shared on this computer`)
    }
    if (input.body && input.body.byteLength > PREVIEW_MAX_REQUEST_BYTES) {
      throw previewError("invalid", `preview request body exceeds ${PREVIEW_MAX_REQUEST_BYTES} bytes`)
    }
    const method = (input.method ?? "GET").trim().toUpperCase()
    const headers = sanitizeHeaders(input.headers)
    headers.set("host", `localhost:${target.port}`)
    const sendBody = method !== "GET" && method !== "HEAD" && input.body && input.body.byteLength > 0
      ? new Uint8Array(input.body)
      : undefined
    return this.fetchQueue.run(async (queueSignal) => {
      const combined = AbortSignal.any([queueSignal, AbortSignal.timeout(PREVIEW_TIMEOUT_MS)])
      let response: Response
      let bytes: Uint8Array
      let truncated: boolean
      try {
        const doFetch = (url: string) =>
          this.fetchImpl(url, {
            method,
            headers,
            ...(sendBody ? { body: sendBody } : {}),
            redirect: "manual",
            signal: combined,
          })
        try {
          response = await doFetch(target.upstreamURL)
        } catch (err) {
          if (target.host === "localhost" && isConnRefusedError(err) && !combined.aborted) {
            response = await doFetch(`http://[::1]:${target.port}${target.path}`)
          } else {
            throw err
          }
        }
        ;({ bytes, truncated } = await readStreamCapped(response.body, PREVIEW_MAX_BYTES))
      } catch (err) {
        throw previewError("preview_unreachable", `localhost:${target.port} is unreachable: ${err instanceof Error ? err.message : String(err)}`)
      }
      const responseHeaders = capResponseHeaders(response.headers, bytes.byteLength)
      if (responseHeaders.location !== undefined) {
        const sanitized = sanitizePreviewLocation(
          responseHeaders.location,
          target.upstreamURL,
          this.readSelfPorts(),
          readPortSet(this.store, META_DISABLED_PORTS),
        )
        if (sanitized === null) delete responseHeaders.location
        else responseHeaders.location = sanitized
      }
      const result: PreviewFetchResult = {
        status: response.status,
        statusText: response.statusText || "",
        headers: responseHeaders,
        bytes: bytes.byteLength,
        truncated,
      }
      if (input.preferBinary) {
        result.binary = true
        return attachBinaryPayload(result, bytes)
      }
      result.data = Buffer.from(bytes).toString("base64")
      return result
    })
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
  selfPorts: ReadonlySet<number>,
  disabled: ReadonlySet<number>,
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
  if (selfPorts.has(port) || disabled.has(port)) return null
  return trimmed
}

async function readStreamCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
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
        if (truncated) {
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
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes: out, truncated }
}
