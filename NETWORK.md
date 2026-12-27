# Network connections made by `rudder`

This is the complete list of network traffic the daemon itself starts, taken from the source. Every outbound host
is defined in one of three files: [`daemon/src/config.ts`](daemon/src/config.ts),
[`daemon/src/update-check.ts`](daemon/src/update-check.ts), and [`daemon/src/update/keys.ts`](daemon/src/update/keys.ts). If you find a connection that is not listed here,
please report it (see [SECURITY.md](SECURITY.md)).

The agent CLIs that Rudder starts for you (Claude Code, Codex, Copilot, …) make their own connections to their
vendors; those are governed by those tools, not by this list.

## Inbound

| Listener | Default | Who connects | Notes |
|---|---|---|---|
| HTTPS / WSS `0.0.0.0:7749` | on | your paired phone over LAN or Tailscale | Self-signed certificate generated on first start; the app pins its fingerprint from the pairing QR code. Only the pairing routes are unauthenticated: `POST /v1/pair` (single-use token), `GET /v1/pair/window` and `POST /v1/pair/code/start|exchange|finish|cancel` (accepted only while a pairing window is open; CPace over a secret six-digit code shown only on this computer, valid 120 s, 3 exchanges and 3 invalid points per attempt, 10 attempts per window). Everything else needs a paired device key. Port: `RUDDER_PORT`; address: `RUDDER_HOST`. |
| Bonjour (mDNS) announcement `_rudder._tcp` | only while a pairing window is open (10 minutes, or until a device connects) | devices on the same local network | Instance name = this computer's name; TXT records `v` (protocol version) and `w` (a random window id). No certificate fingerprint, token or account data. |
| Unix socket `RUDDER_HOME/rudder.sock` | on | `rudder pair` / `rudder devices` on the same machine | Owner-only file permissions; never exposed over TCP (Windows uses `rudder-local.json` with a local token). |

`rudder install` and `rudder status` also call the daemon's own `/health` on this machine to confirm it started.

## Outbound

| # | Destination | Purpose | When | What is sent | Turn off |
|---|---|---|---|---|---|
| 1 | `wss://relay.rudderagents.com` (default relay), then the relays returned by #2 | Lets your phone reach this computer when it is not on the same network | At start and kept open, when the relay is on (default) | A WebSocket to `/v1/daemon?slot=<slot id>`, authenticated with this computer's Ed25519 relay key (public key, timestamp, signature). All app traffic inside it is end-to-end encrypted with Noise (`NNpsk0`) between phone and computer; the relay sees only the slot id, connection ids, frame sizes and timing, never plaintext. | `rudder relay off` or `RUDDER_RELAY=off`. `RUDDER_RELAY=wss://your-relay` uses only the relays you list. |
| 2 | `https://api.rudderagents.com/v1/relays?scope=computer` | Fetches the list of relay endpoints (regions) | At start and when the list's TTL expires (retry hourly on failure), only when the relay is on and `RUDDER_RELAY` names no relay of its own | A plain `GET` with `accept: application/json`. No identifiers. The answer is cached in `RUDDER_HOME/relays.json`. | as #1 |
| 3 | `https://api.rudderagents.com/v1/blob/<id>` (or the regional relay node's blob host) | Large file transfer between phone and computer ("blob lane") | Only when the phone asks to receive a file from the computer or send an attachment to it | `PUT` / `GET` of the file **encrypted with AES-256-GCM under a key only the phone and computer hold**, with a one-time bearer token the phone obtained. The server stores ciphertext only. | `RUDDER_BLOB_API=<your server>` overrides the base. Not used unless the phone requests it. |
| 4 | `https://push.rudderagents.com/v1/push` and `/v1/ticket-endpoint` | Lock-screen notifications and Live Activity updates on the phone (via APNs on Apple devices, or FCM on Google-enabled Android builds) | When a session needs your approval or an answer, finishes, fails or resumes, and a paired phone registered for notifications | A gateway *ticket* for that phone (not the raw push token), a collapse id, and the notification **sealed with AES-256-GCM** under the phone's session key. For Live Activities, every word on the card (titles, prompts, tool names, results, machine name) is sealed the same way; only enum words and numbers (phase, counters, timestamps, a fixed set of alert strings) are visible to the gateway and push provider. | `RUDDER_PUSH_GATEWAY=off`, or turn notifications off in the app. |
| 5 | `https://raw.githubusercontent.com/rudderagents/homebrew-tap/main/Formula/rudder.rb` | "A newer version is available" notice | At most once per day, **only when this binary was installed with Homebrew** | A plain `GET` with user agent `rudderd update check`, 3-second timeout. Reads the formula's `version` line. A 404, timeout or malformed answer counts as "no update" and is silent; the answer is cached in `RUDDER_HOME/update-check.json`. | `RUDDER_UPDATE_CHECK=off` |
| 6 | `https://rudderagents.com/windows/latest.json` | Same as #5 for Windows builds | Windows only (not released for 1.0) | A plain `GET`; reads `{"version": …}`. | `RUDDER_UPDATE_CHECK=off` |
| 7 | DNS `100.100.100.100` (Tailscale MagicDNS) | Find this computer's `*.ts.net` name so the phone can use your tailnet | Only when the computer has a Tailscale address; 1-second timeout | A reverse (PTR) lookup of this computer's own tailnet IP. The query stays inside Tailscale. | Not needed if you do not use Tailscale (no Tailscale address → no query). |
| 8 | `https://api.rudderagents.com` (account service) | Account features, only after `rudder login` (or signing in to the Mac app and agreeing) | While this computer is in an account: mailbox polling, the account's device list every 60 seconds and when it changes, and once for `rudder login` / `rudder logout` | `POST /v1/computer-claims` with this computer's account public key; `GET/POST /v1/mailbox` letters sealed with X25519 + AES-256-GCM that the server cannot open; `POST /v1/computers/self/devices` with this computer's public key and a one-time challenge nonce sealed to this computer's key. The server learns which public keys belong to the account, device names and platforms; never session content or this computer's network addresses. | `rudder logout` |
| 9 | `https://rudderagents.com/releases/manifest.json` (plus `.sig` and signed runtime archive URLs listed in the manifest) | Signed release check and automatic runtime updates | Periodically when update checks or automatic updates are enabled | A plain `GET` for the Ed25519-signed manifest and detached signature (`.sig`). When a newer verified release is applicable and automatic updates are enabled, downloads the runtime archive named in the manifest and verifies its SHA-256 digest and platform signature before switching. | Automatic updates setting in the app, or `RUDDER_UPDATE_CHECK=off` |

## What never leaves your computer

- Your code, files and agent transcripts, except: what the phone asks to see (sent over the direct connection or
  end-to-end encrypted through the relay), and files the phone explicitly asks for (encrypted, #3).
- The pairing token (only shown in your terminal and the QR code), the 6-digit code (shown in your terminal and typed on the phone), device keys, and the TLS private key.
- This computer's LAN and Tailscale addresses are sent only to devices it already trusts (inside the pinned connection or an end-to-end sealed letter), never to the account service.
- No analytics, telemetry or crash reporting is sent by the daemon.

## Pairing and accounts

### Six-digit code

While a pairing window is open the phone finds this computer through Bonjour (`_rudder._tcp`), or through your tailnet
name, and asks `GET /v1/pair/window`. A six-digit code then protects the first connection against someone on the
same network:

1. The phone asks for an attempt (`POST /v1/pair/code/start`). The computer draws a random six-digit code and shows it
   only on its own screen (terminal, menu bar or notification). The code is never sent over the network, and nothing
   the phone or anyone else on the network receives lets them compute it.
2. You type the code on the phone. Phone and computer run CPace (draft-irtf-cfrg-cpace-21, ristretto255 with
   SHA-512), a password-authenticated key exchange keyed by the code and bound to the computer's TLS certificate
   fingerprint (`/v1/pair/code/exchange`). The computer answers with a confirmation tag; the phone accepts the computer
   only if the tag matches what you typed, so a look-alike computer or a man in the middle fails here.
3. The phone then proves it knows the code with its own tag (`/v1/pair/code/finish`); only a matching tag gets a
   device key. Both tags are compared in constant time.

Each exchange is one online guess at the code; watching the traffic or recording it gives nothing to try offline. A
code is valid for 120 seconds; one attempt allows 3 exchanges and 3 malformed or invalid points, after which it
ends; one window accepts at most 10 attempts and closes after that, so a window can be guessed with probability of
about 3 in 100,000 at most. The protocol is covered by shared test vectors (the draft's and RFC 9496's, including
encodings that must be refused) in the daemon's tests.

### Devices in your account

A computer that is in an account trusts the devices the account lists: a phone signed in to the same account can
connect without being approved by an already paired phone. This is on by default; an optional approval switch,
stored on this computer where the account service cannot change it, makes new account devices ask a paired phone
first. The computer reads the list every 60 seconds and when it changes. It revokes an account-made pairing only
when the service clearly answers that the device is no longer listed (or that this computer left the account); a
network failure or an unreadable answer never revokes anything. Pairings made without an account do not depend on it.

### What the account service sees

- It can see: the account id, sign-in identities, the public keys, names, platforms and join times of computers and
  devices, Passkey public keys, and the size and time of sealed letters.
- It cannot see: session content, files, this computer's network addresses, pairing tokens or letter plaintext.
- What it can do: add a device to an account, which makes computers with the default settings accept that device.
  Mitigations are the Passkey second step, new-device notices, the approval switch on the computer, and removing a
  device (an account without a Passkey cannot remove devices for 24 hours after a new device signs in).
