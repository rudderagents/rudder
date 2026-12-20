import { afterEach, expect, test } from "bun:test"
import {
  KEYCHAIN_CACHE_MS,
  KEYCHAIN_TIMEOUT_MS,
  keychainWrittenAt,
  keychainWrittenAtAsync,
  parseWrittenAt,
  runKeychainCommand,
  setKeychainProbeForTest,
} from "./keychain"

const SAMPLE_KEYCHAIN_OUT = `keychain: "/Users/x/Library/Keychains/login.keychain-db"
attributes:
    "cdat"<timedate>=0x32303236313230353035323533335A00  "20261205052533Z\\000"
    "mdat"<timedate>=0x32303236313230353036323533335A00  "20261205062533Z\\000"
    "svce"<blob>="gemini"`

const UPDATED_KEYCHAIN_OUT = `keychain: "/Users/x/Library/Keychains/login.keychain-db"
attributes:
    "cdat"<timedate>=0x32303236313230353035323533335A00  "20261205052533Z\\000"
    "mdat"<timedate>=0x32303236313230353037303030305A00  "20261205070000Z\\000"
    "svce"<blob>="gemini"`

afterEach(() => {
  setKeychainProbeForTest(undefined)
})

test("the Keychain item's last write is read in UTC", () => {
  expect(parseWrittenAt(SAMPLE_KEYCHAIN_OUT)).toBe(Date.UTC(2026, 11, 5, 6, 25, 33))
  expect(parseWrittenAt("")).toBe(0)
})

test("keychainWrittenAt returns immediately without blocking event loop and populates cache asynchronously", async () => {
  let calls = 0
  let seenTimeout = 0
  setKeychainProbeForTest(async (_service, timeoutMs) => {
    calls += 1
    seenTimeout = timeoutMs
    await Bun.sleep(200)
    return SAMPLE_KEYCHAIN_OUT
  })

  let ticks = 0
  const timer = setInterval(() => {
    ticks += 1
  }, 10)
  try {
    const start = performance.now()
    const first = keychainWrittenAt("test-slow-service")
    const elapsed = performance.now() - start

    expect(first).toBe(0)
    expect(elapsed).toBeLessThan(5)

    // Concurrent repeated calls while in-flight must return immediately and coalesce into a single probe.
    expect(keychainWrittenAt("test-slow-service")).toBe(0)
    expect(keychainWrittenAt("test-slow-service")).toBe(0)
    expect(calls).toBe(1)
    expect(seenTimeout).toBe(KEYCHAIN_TIMEOUT_MS)

    await Bun.sleep(250)
  } finally {
    clearInterval(timer)
  }

  expect(ticks).toBeGreaterThanOrEqual(10)
  expect(keychainWrittenAt("test-slow-service")).toBe(Date.UTC(2026, 11, 5, 6, 25, 33))
  expect(calls).toBe(1)
})

test("keychainWrittenAtAsync shares in-flight probe and respects 30s cache TTL", async () => {
  let calls = 0
  let output = SAMPLE_KEYCHAIN_OUT
  setKeychainProbeForTest(async () => {
    calls += 1
    await Bun.sleep(30)
    return output
  })

  // Start sync refresh, then await via keychainWrittenAtAsync: single-flight must reuse the same probe.
  expect(keychainWrittenAt("ttl-service")).toBe(0)
  const populated = await keychainWrittenAtAsync("ttl-service")
  expect(populated).toBe(Date.UTC(2026, 11, 5, 6, 25, 33))
  expect(calls).toBe(1)

  // Within 30_000ms cache TTL: no re-probe.
  const nowAfterPopulate = Date.now()
  expect(KEYCHAIN_CACHE_MS).toBe(30_000)
  expect(keychainWrittenAt("ttl-service", nowAfterPopulate + 29_000)).toBe(Date.UTC(2026, 11, 5, 6, 25, 33))
  expect(calls).toBe(1)

  // At >= 30_000ms: returns stale value immediately and refreshes in background.
  output = UPDATED_KEYCHAIN_OUT
  expect(keychainWrittenAt("ttl-service", nowAfterPopulate + 30_500)).toBe(Date.UTC(2026, 11, 5, 6, 25, 33))
  expect(calls).toBe(2)
  const refreshed = await keychainWrittenAtAsync("ttl-service", nowAfterPopulate + 30_500)
  expect(refreshed).toBe(Date.UTC(2026, 11, 5, 7, 0, 0))
  expect(calls).toBe(2)
})

test("runKeychainCommand kills hanging subprocess on timeout", async () => {
  const start = performance.now()
  const out = await runKeychainCommand(["/bin/sleep", "10"], 80)
  const elapsed = performance.now() - start
  expect(out).toBeNull()
  expect(elapsed).toBeLessThan(500)
})

test("transient probe timeout preserves existing non-zero cached timestamp", async () => {
  let calls = 0
  let nextResult: string | null = SAMPLE_KEYCHAIN_OUT
  setKeychainProbeForTest(async () => {
    calls += 1
    return nextResult
  })

  const expected = Date.UTC(2026, 11, 5, 6, 25, 33)
  expect(await keychainWrittenAtAsync("preserve-service")).toBe(expected)
  expect(calls).toBe(1)

  // After TTL expires, a transient null probe must keep the last known non-zero value rather than zeroing it.
  nextResult = null
  const afterTtl = Date.now() + KEYCHAIN_CACHE_MS + 1_000
  expect(await keychainWrittenAtAsync("preserve-service", afterTtl)).toBe(expected)
  expect(calls).toBe(2)
  expect(keychainWrittenAt("preserve-service")).toBe(expected)
})

test("negative clock delta triggers refresh instead of serving stale cache indefinitely", async () => {
  let calls = 0
  let nextResult = SAMPLE_KEYCHAIN_OUT
  setKeychainProbeForTest(async () => {
    calls += 1
    return nextResult
  })

  const initial = Date.UTC(2026, 11, 5, 6, 25, 33)
  const updated = Date.UTC(2026, 11, 5, 7, 0, 0)
  expect(await keychainWrittenAtAsync("skew-service")).toBe(initial)
  expect(calls).toBe(1)

  nextResult = UPDATED_KEYCHAIN_OUT
  const earlierNow = Date.now() - 5_000
  expect(await keychainWrittenAtAsync("skew-service", earlierNow)).toBe(updated)
  expect(calls).toBe(2)
})
