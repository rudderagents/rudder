// Run a native acceptance test against a private 50,000-row daemon and the production-paced Node relay.
import assert from "node:assert/strict"
import { createHash, generateKeyPairSync } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startRelayNode } from "../../../server/relay-node/src/server"
import { signAccessToken } from "../../../server/relay/src/jwt"
import { createFakeAdapter } from "../../src/adapter/fake"
import { identityFrom } from "../../src/relay/identity"
import { startServer } from "../../src/server"
import { Store } from "../../src/store"

const command = Bun.argv.slice(2)
assert.ok(command.length, "Pass the native test command and its arguments")
const folder = mkdtempSync(join(tmpdir(), "rudder-directory-native-"))
const store = new Store(join(folder, "fixture.sqlite"))
const digest = createHash("sha256")
const titles = ["繁體中文與測試", "日本語テスト", "café Grüße", "العربية", "🎛️🛶", "한국어 목록"]
const count = 50_000
store.db.transaction(() => {
  for (let n = 0; n < count; n++) {
    const id = n.toString().padStart(6, "0") + "-目🛶"
    const title = titles[n % titles.length]!.repeat(n % 32 + 1)
    const row = store.createSession({ id, title, agent: "fake" })
    digest.update(`${id}\t${title}\t${row.version}\n`)
  }
})()
store.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()
const identity = identityFrom(generateKeyPairSync("ed25519").privateKey)
const signing = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
const key = Buffer.from(await crypto.subtle.exportKey("raw", signing.publicKey)).toString("base64url")
const relay = startRelayNode({ keys: JSON.stringify({ fixture: key }) })
const daemon = startServer({
  store, adapter: createFakeAdapter(), workspaceRoot: folder, host: "127.0.0.1", port: 0,
  relay: { bases: [relay.url], identity },
})
try {
  const origin = `http://127.0.0.1:${daemon.server.port}`
  const response = await fetch(origin + "/v1/pair", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: daemon.pairLink().token, name: "directory-scale" }),
  })
  assert.equal(response.status, 200)
  const { sessionKey, deviceId } = await response.json() as { sessionKey: string; deviceId: string }
  const { token } = await signAccessToken(signing.privateKey, "fixture", {
    sub: "directory-scale", tier: "pro", slots: [identity.slotId], ttlSeconds: 900, aud: new URL(relay.url).host,
  }, Date.now())
  const fixture = {
    origin, sessionKey, deviceId, slot: identity.slotId, relay: relay.url, token, count, digest: digest.digest("hex"),
    epoch: store.directoryEpoch(), version: store.sessionVersion(), watermark: daemon.hub.lastEventId,
  }
  console.info(`directory scale count=${count} digest=${fixture.digest} version=${fixture.version} watermark=${fixture.watermark}`)
  const context = JSON.stringify(fixture)
  const child = Bun.spawn(command, {
    env: { ...process.env, RUDDER_DIRECTORY_SCALE: context, TEST_RUNNER_RUDDER_DIRECTORY_SCALE: context },
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  })
  process.exitCode = await child.exited
} finally {
  daemon.stopRelay()
  relay.stop()
  daemon.hub.close()
  daemon.server.stop(true)
  await daemon.service.shutdown()
  store.db.close()
  rmSync(folder, { recursive: true, force: true })
}
