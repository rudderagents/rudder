# Relay test fixtures

`pass-vector.json` is a shared, test-only Ed25519 vector (including a private key) used to pin signature bytes across rudderd, the relay Worker, and relay-node. It is not referenced by any production config or runtime path. Secret scanners should allowlist this file.

`verify-pass.ts` and `bytes.ts` are copies of `relay/src/pass.ts` and `relay/src/bytes.ts` so the daemon suite can check a pass when the monorepo `relay/` tree is not present (the public `rudderagents/rudder` repo is daemon-only). A monorepo parity test compares `verify-pass.ts` to `relay/src/pass.ts` when `relay/` exists.

`watch-lane-vector.json` pins the `watch.http` / `watch.pair` frames and results exchanged with the relay, as exact JSON strings. `src/watch/relay-envelope.test.ts` writes it under `WRITE_WATCH_VECTOR=1` and asserts it otherwise; `server/relay/test/fixtures/watch-lane-vector.json` is a copy the relay suite parses.
