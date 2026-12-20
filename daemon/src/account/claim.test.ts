import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACCOUNT_FILE, AccountClaimError, base64UrlDecode, loadComputerKey, readComputerKey, writeAccountFile } from "./claim"

const b = (value: string) => base64UrlDecode(value)

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "rudder-account-"))
  dirs.push(dir)
  return dir
}

test("the computer key is made once, owner-only, and reused", async () => {
  const dir = tmp()
  const first = await loadComputerKey(dir)
  const again = await loadComputerKey(dir)
  expect(again.publicKey).toBe(first.publicKey)
  expect(b(first.publicKey).byteLength).toBe(32)
  expect(statSync(join(dir, "account-key.json")).mode & 0o777).toBe(0o600)
})

test("concurrent first claims all use the same persistent key", async () => {
  const dir = tmp()
  const keys = await Promise.all(Array.from({ length: 16 }, () => loadComputerKey(dir)))
  const winner = await loadComputerKey(dir)
  expect(keys.every((key) => key.publicKey === winner.publicKey && key.privateKey === winner.privateKey)).toBe(true)
})

test("an invalid stored key is reported without replacing the computer identity", async () => {
  const dir = tmp()
  const existing = await loadComputerKey(dir)
  const unrelated = await loadComputerKey(tmp())
  const invalid = JSON.stringify({ ...existing, publicKey: unrelated.publicKey })
  const path = join(dir, "account-key.json")
  writeFileSync(path, invalid)
  await expect(loadComputerKey(dir)).rejects.toThrow("invalid computer account key")
  await expect(loadComputerKey(dir)).rejects.toBeInstanceOf(AccountClaimError)
  expect(readFileSync(path, "utf8")).toBe(invalid)
})

test("readComputerKey tightens loose permissions to 0600 on POSIX and calls restrict on Windows", async () => {
  const dir = tmp()
  const key = await loadComputerKey(dir)
  const path = join(dir, "account-key.json")
  chmodSync(path, 0o644)
  expect(statSync(path).mode & 0o777).toBe(0o644)
  expect(readComputerKey(path, { platform: "darwin" })).toEqual(key)
  expect(statSync(path).mode & 0o777).toBe(0o600)

  const restricted: string[] = []
  expect(readComputerKey(path, { platform: "win32", restrict: (target) => restricted.push(target) })).toEqual(key)
  expect(restricted).toEqual([path])
})

test("writeAccountFile writes account.json atomically via temp file and renameSync with 0600 mode", () => {
  const dir = tmp()
  writeAccountFile(dir, "acct-1", 123)
  writeAccountFile(dir, "acct-2", 456)
  const file = join(dir, ACCOUNT_FILE)
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ accountId: "acct-2", joinedAt: 456 })
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readdirSync(dir)).toEqual([ACCOUNT_FILE])
})
