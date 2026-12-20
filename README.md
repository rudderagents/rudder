<p align="right"><b>English</b> · <a href="README.zh.md">中文</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.png">
    <img alt="Rudder" src="docs/assets/logo-light.png" width="96" height="96">
  </picture>
</p>

<h1 align="center">Rudder</h1>

<p align="center"><b>Your coding agents, anywhere.</b></p>

<p align="center">End-to-end encrypted · Account optional · No tracking</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-2ea44f?style=flat-square"></a>
  <img alt="Public package: macOS 13+" src="https://img.shields.io/badge/package-macOS%2013%2B-111111?style=flat-square">
  <a href="#install"><img alt="Homebrew" src="https://img.shields.io/badge/homebrew-rudderagents%2Ftap-f9d094?style=flat-square"></a>
</p>

<p align="center">
  <img alt="Rudder: follow, chat with and approve your coding agents from your iPhone" src="docs/assets/hero-en.png" width="100%">
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#use">Use</a> ·
  <a href="#code-signing-policy">Code signing policy</a> ·
  <a href="#security">Security</a> ·
  <a href="https://rudderagents.com/privacy/">Privacy</a> ·
  <a href="#license">License</a>
</p>

Rudder lets you steer the coding agents on your computer from your iPhone. This repository holds the part that runs on
your computer: the `rudder` daemon, plus the wire protocol the phone and the daemon speak.

The daemon starts the official coding-agent CLIs you already use, keeps your sessions on your computer, and
sends the conversations and files you open to your phone over an encrypted connection. Each agent connects to its model provider according to its own settings.

> **What is open and what is not.** Only the computer daemon (`daemon/`), launcher (`crates/rudder-launcher/`), and
> protocol definitions (`daemon/src/protocol.ts`, `protocol/swift/` = the `RudderProtocol` Swift package) are published
> here, under the [Apache License 2.0](#license). The Rudder iOS app, relay service and
> push gateway are distributed separately. See [NETWORK.md](NETWORK.md) for what the daemon sends over the network.

## Install

### On a Mac

Install the command on the Mac that runs your coding agents, then start pairing:

```sh
brew install rudderagents/tap/rudder
rudder
```

The public package supports macOS 13 (Ventura) or later. Homebrew selects the signed, notarized binary for Apple silicon or Intel. See the [Rudder website](https://rudderagents.com/) for app availability.

### On Linux

The public Homebrew package currently supports macOS. Check the [release assets](https://github.com/rudderagents/homebrew-tap/releases) for a package for your Linux system.

### On Windows

Windows x64 and arm64 packages (the `rudder.exe` launcher and `runtime\rudder.exe` seed runtime) are built directly from this repository in GitHub Actions (`.github/workflows/windows.yml`). Signed Windows releases will be published once SignPath Foundation enrollment completes (see [Code signing policy](#code-signing-policy)).

Once installed, `rudder install`, `rudder status`, and `rudder uninstall` manage the logon Scheduled Task.

## How it works

<p align="center"><img alt="One command on your Mac, then scan to pair" src="docs/assets/feature-install-en.png" width="100%"></p>

Open a pairing window by running `rudder` (or `rudder pair`). On the same Wi‑Fi, the Rudder app finds this
computer; tap Connect and type the 6-digit code the terminal shows. You can also scan the QR code. With a Rudder
account, run `rudder login` once and the computer appears on every device signed in to that account.

<p align="center"><img alt="The Lock Screen shows a command summary. Open Rudder for the full command." src="docs/assets/feature-approve-en.png" width="100%"></p>

When an agent wants to run a command or edit a file, the request shows up in the chat, on your lock screen and in
the Dynamic Island. Approve, deny, or keep chatting.

<p align="center"><img alt="Away from home, the relay can't read your traffic" src="docs/assets/feature-relay-en.png" width="100%"></p>

On the same Wi-Fi or Tailscale tailnet the phone connects directly (`https`/`wss` on port 7749, with certificate
fingerprint pinning). Both direct routes are free. When neither is available, Rudder Pro lets you read and reply through the official relay. A
pairing-derived, end-to-end encrypted Noise channel lets the relay forward ciphertext. See [NETWORK.md](NETWORK.md).

## Use

```sh
rudder               # run the daemon in this terminal, open a pairing window and show a QR code
rudder login         # add this computer to your Rudder account (prints a link to confirm on a signed-in device)
rudder logout        # remove it from your account; paired phones keep working
```

The pairing window stays open for 10 minutes or until a phone pairs. Nearby phones find the computer and pair with
a 6-digit code (valid 120 seconds, three wrong tries void it), or you can scan the QR code, which is single-use.
If a daemon is already running, `rudder` shows its fresh code instead. An account is optional: pairing without one
works exactly the same, and `rudder login` only adds the computer to the devices you have signed in.

The phone reaches the daemon directly over your LAN or a Tailscale tailnet (`https`/`wss` on port 7749, a
self-signed certificate the app pins by fingerprint), or with Rudder Pro through the end-to-end encrypted Rudder relay when you
are away (see [NETWORK.md](NETWORK.md)).

On Linux, leave the terminal running `bun start` open or use a service manager you configured. Check that terminal or
service manager for its status. On Windows, an installed Windows build uses `rudder install`, `rudder status` and
`rudder uninstall` to manage its logon Scheduled Task.

On macOS, keep it running in the background:

```sh
rudder install       # register a user LaunchAgent: starts at login, restarts after a crash
rudder status        # loaded or not, pid, last exit, PATH and log files
rudder uninstall     # unload it and remove the plist; your data, pairings and the Homebrew package are kept
rudder uninstall --purge   # also delete the data directory (database, TLS key, pairings) and logs
```

| | |
|---|---|
| LaunchAgent label | `com.zysuccess.rudderd` |
| plist | `~/Library/LaunchAgents/com.zysuccess.rudderd.plist` |
| logs | `~/Library/Logs/Rudder/com.zysuccess.rudderd.out.log`, `….err.log` |
| data | `~/Library/Application Support/Rudder` (override with `RUDDER_HOME`) |

`rudder install` records your login shell's `PATH` in the plist so the LaunchAgent can find `claude`, `codex` and
the other CLIs. When installed with Homebrew, the plist runs the stable link — `/opt/homebrew/bin/rudder` on Apple
silicon, `/usr/local/bin/rudder` on Intel — never the versioned `Cellar/rudder/<version>/` path, so it keeps working
across upgrades. Running `rudder install` again (for example after an upgrade) unloads the old service and loads it
again, so the new binary takes over.

Other commands:

```sh
rudder pair                  # open a 10-minute pairing window and show a fresh code (local machine only)
rudder devices               # list paired phones
rudder devices revoke NAME   # disconnect a phone; it must pair again
rudder relay on|off          # use the official relay or not (default: on)
rudder attach ID [--now]     # continue a phone session in this terminal with claude
rudder --version
```

Upgrade:

```sh
brew upgrade rudder
rudder install       # if you use background mode: restart the LaunchAgent on the new binary
```

On macOS, remove the LaunchAgent, data and package with `rudder uninstall --purge && brew uninstall rudder`.
On Linux, stop the daemon and remove the source checkout. The data directory is separate.

### Stable names

Future Rudder desktop apps rely on these names; they will not change within 1.x.

| | |
|---|---|
| LaunchAgent label | `com.zysuccess.rudderd` |
| data directory | `~/Library/Application Support/Rudder/` (override with `RUDDER_HOME`) |
| local socket | `$RUDDER_HOME/rudder.sock`, owner-only (Windows builds use the token channel file `rudder-local.json` instead) |
| default port | `7749` (override with `RUDDER_PORT`) |

Only one daemon serves a data directory. Running `rudder` while one already answers shows that daemon's fresh pairing code and exits 0. If the socket accepts connections but the daemon does not answer within 3 seconds, `rudder` exits 1 with ``rudder is already running for <dataDir> (socket <path>). Stop it first. On macOS or Windows, `rudder status` reports the installed service state.``

`rudder pair --json` is the scripted form of `rudder pair`. On success it prints one line on stdout and exits 0:

```json
{"url":"rudder://pair?...","expiresAt":1790000000000,"machine":"My Mac"}
```

`expiresAt` is epoch milliseconds. On failure it exits 1, prints one line on stderr and leaves stdout empty.

### Turning network features off

| Variable | Effect |
|---|---|
| `RUDDER_RELAY=off` (or `rudder relay off`) | no relay key is created and nothing connects out to the relay |
| `RUDDER_PUSH_GATEWAY=off` | no lock-screen notifications are sent |
| `RUDDER_UPDATE_CHECK=off` | no daily check for a newer Homebrew release |

These settings disable the official relay, push notifications and update checks. A computer added to a Rudder account still contacts the account service. Run `rudder logout` to remove it from the account.

## Verify the binary

Every release lists SHA-256 checksums for the two `.tar.gz` archives and for the `rudder` binaries inside them.

```sh
# 1. checksum of the archive you downloaded (compare with the release notes / the formula)
shasum -a 256 rudder-1.0.0-darwin-arm64.tar.gz

# 2. signature: Developer ID, hardened runtime, our Team ID
codesign --verify --strict --verbose=2 "$(which rudder)"
codesign -dv --verbose=4 "$(which rudder)" 2>&1 | grep -E 'Identifier|TeamIdentifier|Authority|flags|Timestamp'
#   Identifier=com.zysuccess.rudder
#   TeamIdentifier=RU6YBAV7ZA
#   flags=0x10000(runtime)

# 3. notarization (a bare binary cannot carry a stapled ticket; Gatekeeper checks Apple's servers)
spctl --assess -vv --type open --context context:primary-signature "$(which rudder)"
#   expected: accepted, source=Notarized Developer ID
```

The only entitlement is `com.apple.security.cs.allow-jit` ([packaging/macos/rudder.entitlements](packaging/macos/rudder.entitlements)),
which JavaScriptCore needs to run at full speed under the hardened runtime.

Each release is built from a tag in this repository; the binaries attached to the tap release
(`rudderagents/homebrew-tap`, tag `rudder-v<version>`) correspond to the source tag `v<version>` here.

## Build from source

Requires [Bun](https://bun.sh) (the daemon is developed against Bun 1.4) on macOS.

```sh
cd daemon
bun install
bun run check                 # typecheck + lint + tests
bun run src/main.ts           # same as `rudder`, from the checkout
bun run src/main.ts install   # LaunchAgent that runs this checkout

# single-file binaries in daemon/dist/, signed ad hoc (not notarized):
RUDDER_SIGN_IDENTITY=- bun run build
```

Swift protocol package:

```sh
swift test --package-path protocol/swift
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the contribution process and DCO sign-off.

## License

The daemon, launcher, and protocol are licensed under the **Apache License, Version 2.0** (`Apache-2.0`). See
[LICENSE](LICENSE) for the full terms.

The release binaries also contain the Bun runtime and the libraries it links (MIT, and LGPL for JavaScriptCore /
WebKit and tinycc); their licenses ship next to the binary in `THIRD_PARTY_NOTICES` and live in
[packaging/notices](packaging/notices).

"Rudder" and the Rudder logo are trademarks of Yu Zhu; the license does not grant rights to them.

## Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

macOS releases are signed with Apple Developer ID (`Team ID: RU6YBAV7ZA`) and notarized by Apple. Windows binaries are built in GitHub Actions (`.github/workflows/windows.yml`) and are enrolling with SignPath Foundation; unsigned CI artifacts are never distributed as signed releases. See [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md) for signing scope, team roles, and verification steps, [Privacy Policy](https://rudderagents.com/privacy/) for privacy terms, and [NETWORK.md](NETWORK.md) for every outbound connection the daemon makes.

## Security

Please report vulnerabilities privately through GitHub's private vulnerability reporting (the **Security** tab → **Report a vulnerability**) — see [SECURITY.md](SECURITY.md). Do not open
a public issue for security problems.
