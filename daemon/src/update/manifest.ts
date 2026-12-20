import { ed25519 } from "@noble/curves/ed25519.js"
import type { ControlState, UpdateLevel } from "./types"

export type Artifact = { url: string; sha256: string; size: number }

/** https:, or http: on a loopback host (acceptance runs serve packages from 127.0.0.1). */
export function isAllowedArtifactUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol === "https:") return true
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
}

export type RudderdRelease = {
  version: string
  protocol: number
  schemaEpoch: number
  /** Lowest app protocol this release still speaks; defaults to `protocol` when the manifest omits it. */
  protocolMin: number
  /** Keyed `<os>-<arch>`; entries that fail validation are dropped, never kept half-valid. */
  artifacts: Record<string, Artifact>
  level: UpdateLevel
  summary: Record<string, string>
  notes: Record<string, string>
  rollout: { percent: number; halted: boolean }
}
export type Manifest = {
  serial: number
  issuedAt: string | null
  rudderd: RudderdRelease | null
  /** `components.windows.enabled === true`; Windows auto-update stays off otherwise. */
  windowsEnabled: boolean
  control: ControlState | null
}

/** True when any pinned key verifies the detached base64 signature over the exact manifest bytes. */
export function verifyManifest(body: Uint8Array, sigB64: string, keys: Uint8Array[]): boolean {
  const sig = Uint8Array.from(Buffer.from(sigB64.trim(), "base64"))
  if (sig.length !== 64) return false
  for (const key of keys) {
    try {
      if (ed25519.verify(sig, body, key)) return true
    } catch {
      // malformed key: try the next one
    }
  }
  return false
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function stringMap(v: unknown): Record<string, string> {
  if (!isRecord(v)) return {}
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val
  return out
}

function parseArtifacts(v: unknown): Record<string, Artifact> {
  if (!isRecord(v)) return {}
  const out: Record<string, Artifact> = {}
  for (const [key, a] of Object.entries(v)) {
    if (!isRecord(a)) continue
    const { url, sha256, size } = a
    if (typeof url !== "string" || !isAllowedArtifactUrl(url)) continue
    if (typeof sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(sha256)) continue
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) continue
    out[key] = { url, sha256: sha256.toLowerCase(), size }
  }
  return out
}

function parseRudderd(v: unknown): RudderdRelease | null {
  if (!isRecord(v) || typeof v.version !== "string" || v.version === "") return null
  const num = (x: unknown, d: number) => (typeof x === "number" && Number.isFinite(x) ? x : d)
  const level: UpdateLevel = v.level === "important" || v.level === "critical" ? v.level : "normal"
  const rollout = isRecord(v.rollout) ? v.rollout : {}
  const protocol = num(v.protocol, 0)
  return {
    version: v.version,
    protocol,
    protocolMin: num(v.protocolMin, protocol),
    artifacts: parseArtifacts(v.artifacts),
    schemaEpoch: num(v.schemaEpoch, 0),
    level,
    summary: stringMap(v.summary),
    notes: stringMap(v.notes),
    rollout: {
      percent: Math.min(100, Math.max(0, num(rollout.percent, 100))),
      halted: rollout.halted === true,
    },
  }
}

/** Lossy per field: a broken field degrades to its default; null only for non-JSON, schema !== 1 or no serial. */
export function parseManifest(body: string): Manifest | null {
  let raw: unknown
  try {
    raw = JSON.parse(body)
  } catch {
    return null
  }
  if (!isRecord(raw) || raw.schema !== 1) return null
  if (typeof raw.serial !== "number" || !Number.isFinite(raw.serial)) return null
  const components = isRecord(raw.components) ? raw.components : {}
  const auto = isRecord(raw.control) && isRecord(raw.control.autoUpdate) ? raw.control.autoUpdate : null
  return {
    serial: raw.serial,
    issuedAt: typeof raw.issuedAt === "string" ? raw.issuedAt : null,
    rudderd: parseRudderd(components.rudderd),
    windowsEnabled: isRecord(components.windows) && components.windows.enabled === true,
    control: auto && typeof auto.enabled === "boolean" ? { autoUpdateEnabled: auto.enabled } : null,
  }
}
