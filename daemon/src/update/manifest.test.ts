import { expect, test } from "bun:test"
import { ed25519 } from "@noble/curves/ed25519.js"
import { parseManifest, verifyManifest } from "./manifest"
import { appVersion, RELEASE_VERSION } from "../config"
import { manifestUrl, MANIFEST_URL, releasePubkeys, RELEASE_PUBKEYS } from "./keys"

const r = {
  version: "1.2.0",
  protocol: 3,
  schemaEpoch: 1,
  level: "important",
  summary: { "zh-Hans": "修复", en: "Fixes" },
  rollout: { percent: 50, halted: false },
}
const base = { schema: 1, serial: 7, issuedAt: "2026-12-19T00:00:00Z", components: { rudderd: r }, control: { autoUpdate: { enabled: false } }, appConfig: { x: 1 } }
const json = (o: unknown) => JSON.stringify(o)

test("parses a full manifest and ignores appConfig", () => {
  const m = parseManifest(json(base))!
  expect(m.serial).toBe(7)
  expect(m.rudderd).toMatchObject({ version: "1.2.0", level: "important", rollout: { percent: 50, halted: false }, notes: {} })
  expect(m.control).toEqual({ autoUpdateEnabled: false })
})

test("a broken summary field drops only summary", () => {
  const m = parseManifest(json({ ...base, components: { rudderd: { ...r, summary: 5 } } }))!
  expect(m.rudderd!.summary).toEqual({})
  expect(m.rudderd!.version).toBe("1.2.0")
})

test("null only for non-JSON, wrong schema, or missing serial", () => {
  expect(parseManifest("{nope")).toBeNull()
  expect(parseManifest(json({ ...base, schema: 2 }))).toBeNull()
  expect(parseManifest(json({ ...base, serial: undefined }))).toBeNull()
  const m = parseManifest(json({ schema: 1, serial: 1 }))!
  expect(m.rudderd).toBeNull()
  expect(m.control).toBeNull()
})

test("verify accepts either pinned key and rejects tampering", () => {
  const k1 = ed25519.keygen()
  const k2 = ed25519.keygen()
  const body = new TextEncoder().encode(json(base))
  const sig = Buffer.from(ed25519.sign(body, k2.secretKey)).toString("base64")
  expect(verifyManifest(body, sig, [k1.publicKey, k2.publicKey])).toBe(true)
  expect(verifyManifest(body, sig, [k1.publicKey])).toBe(false)
  expect(verifyManifest(new TextEncoder().encode(json({ ...base, serial: 8 })), sig, [k2.publicKey])).toBe(false)
  expect(verifyManifest(body, "not-base64!!", [k2.publicKey])).toBe(false)
})

test("pinned keys are two 32-byte keys; env overrides", () => {
  expect(RELEASE_PUBKEYS).toHaveLength(2)
  expect(releasePubkeys({})).toHaveLength(2)
  const k = ed25519.keygen()
  const o = releasePubkeys({ RUDDER_UPDATE_PUBKEYS: `${Buffer.from(k.publicKey).toString("base64")},bad` })
  expect(o).toHaveLength(1)
})

test("RUDDER_UPDATE_MANIFEST_URL overrides the pinned manifest URL", () => {
  expect(manifestUrl({})).toBe(MANIFEST_URL)
  expect(manifestUrl({ RUDDER_UPDATE_MANIFEST_URL: "  " })).toBe(MANIFEST_URL)
  expect(manifestUrl({ RUDDER_UPDATE_MANIFEST_URL: "http://127.0.0.1:9/releases/manifest.json" })).toBe("http://127.0.0.1:9/releases/manifest.json")
})

test("RUDDER_TEST_VERSION is honoured only with RUDDER_TLS=0 and a plain dotted version", () => {
  expect(appVersion({})).toBe(RELEASE_VERSION)
  expect(appVersion({ RUDDER_TEST_VERSION: "1.2.0" })).toBe(RELEASE_VERSION)
  expect(appVersion({ RUDDER_TLS: "0", RUDDER_TEST_VERSION: "1.2.0" })).toBe("1.2.0")
  expect(appVersion({ RUDDER_TLS: "0", RUDDER_TEST_VERSION: "x;1" })).toBe(RELEASE_VERSION)
})

test("parseManifest keeps valid artifacts, drops bad ones, reads protocolMin and windows.enabled", () => {
  const good = { url: "https://cdn.test/rudder-1.2.0-darwin-arm64.tar.gz", sha256: "A".repeat(64), size: 1234 }
  const m = parseManifest(
    json({
      ...base,
      components: {
        rudderd: {
          ...r,
          protocolMin: 2,
          artifacts: {
            "darwin-arm64": good,
            "darwin-x64": { ...good, url: "http://example.com/x" },
            "linux-arm64": { ...good, url: "http://127.0.0.1:8080/x" },
            "linux-x64": { ...good, url: "http://localhost:8080/x" },
            "windows-x64": { ...good, sha256: "abc" },
            "windows-arm64": { ...good, size: 0 },
            bogus: { ...good, size: 1.5 },
            junk: "x",
            "file-url": { ...good, url: "file:///etc/passwd" },
          },
        },
        windows: { enabled: true },
      },
    }),
  )!
  expect(Object.keys(m.rudderd!.artifacts).sort()).toEqual(["darwin-arm64", "linux-arm64", "linux-x64"])
  expect(m.rudderd!.artifacts["darwin-arm64"]!.sha256).toBe("a".repeat(64))
  expect(m.rudderd!.protocolMin).toBe(2)
  expect(m.windowsEnabled).toBe(true)
})

test("protocolMin defaults to protocol, windowsEnabled to false, artifacts to empty", () => {
  const m = parseManifest(json(base))!
  expect(m.rudderd!.protocolMin).toBe(3)
  expect(m.rudderd!.artifacts).toEqual({})
  expect(m.windowsEnabled).toBe(false)
  expect(parseManifest(json({ ...base, components: { rudderd: r, windows: { enabled: "yes" } } }))!.windowsEnabled).toBe(false)
})
