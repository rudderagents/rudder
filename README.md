<p align="right"><b>English</b> · <a href="README.zh.md">中文</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.png">
    <img alt="Rudder" src="docs/assets/logo-light.png" width="96" height="96">
  </picture>
</p>

<h1 align="center">Rudder</h1>

<p align="center"><b>100% native SwiftUI cockpit for your coding agents — from Mac to Apple Watch.</b></p>

<p align="center">No Electron bloat · Zero-cloud-dependency LAN &amp; Tailscale · Account optional · End-to-end encrypted</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-2ea44f?style=flat-square"></a>
  <a href="https://rudderagents.com/mac/Rudder.dmg"><img alt="Mac App: macOS 14+" src="https://img.shields.io/badge/Mac%20App-macOS%2014%2B-111111?style=flat-square"></a>
  <a href="https://apps.apple.com/app/id6827806916"><img alt="iPhone: App Store" src="https://img.shields.io/badge/iPhone-App%20Store-0d96f6?style=flat-square"></a>
  <a href="#download"><img alt="Homebrew: rudderagents/tap" src="https://img.shields.io/badge/homebrew-rudderagents%2Ftap-f9d094?style=flat-square"></a>
  <a href="https://rudderagents.com/"><img alt="Website: rudderagents.com" src="https://img.shields.io/badge/website-rudderagents.com-3ee0a6?style=flat-square"></a>
</p>

<p align="center">
  <img alt="Rudder: native Mac workspace and iPhone companion for your coding agents" src="docs/assets/hero-en.webp" width="100%">
</p>

<p align="center">
  <a href="#download">Download</a> ·
  <a href="#features">Features</a> ·
  <a href="#supported-agents">Supported Agents</a> ·
  <a href="#cli-daemon">CLI & Daemon</a> ·
  <a href="#security">Security</a> ·
  <a href="#code-signing-policy">Code signing policy</a> ·
  <a href="https://rudderagents.com/privacy/">Privacy</a> ·
  <a href="#license">License</a>
</p>

Rudder lets you run, review, and steer the coding agents on your computer from a native **Mac** workspace and your **iPhone**. This repository holds the open-source computer side: the `rudder` daemon, the Rust launcher, and the wire protocol shared by every client.

Each coding agent runs locally via the official CLI you already use and connects to its model provider under your own settings. Sessions stay on your computer; conversations and files you open travel over an encrypted connection.

### Why native?

- **100% Native SwiftUI & AppKit** — Mac three-pane workspace, iPhone, iPad, and Apple Watch with instant wake/resume, no Electron memory bloat, and no WebView reconnect stalls.
- **Zero-cloud-dependency LAN & Tailscale** — Local certificate-pinned pairing needs no account and no cloud token minting on the direct path, so local connections stay up even during cloud outages.
- **Apple Watch & Lock Screen Face ID approvals** — Approve commands, answer agent prompts, and send press-to-talk voice replies with a 3-second undo window right from your wrist.

## Download

<table width="100%">
  <tr>
    <th width="33%" align="center">iPhone &amp; Apple Watch</th>
    <th width="34%" align="center">Mac App (Free · Notarized)</th>
    <th width="33%" align="center">Android &amp; Headless CLI</th>
  </tr>
  <tr>
    <td align="center" valign="top">
      <a href="https://apps.apple.com/app/id6827806916">
        <img src="docs/assets/qr-app-store.png" width="144" height="144" alt="Scan to download Rudder on the App Store">
      </a>
      <br>
      <sub>Scan with Camera to download</sub>
      <br><br>
      <a href="https://apps.apple.com/app/id6827806916">
        <img src="docs/assets/badge-app-store-en.svg" height="44" alt="Download on the App Store">
      </a>
      <br>
      <sub>iOS 17+ · Direct LAN &amp; Tailscale free</sub>
    </td>
    <td align="center" valign="top">
      <br>
      <a href="https://rudderagents.com/mac/Rudder.dmg">
        <img alt="Download Rudder for Mac (.dmg)" src="https://img.shields.io/badge/Download-Rudder.dmg-3ee0a6?style=for-the-badge&logo=apple&logoColor=111111">
      </a>
      <br><br>
      <sub>Direct CDN download · <a href="https://github.com/rudderagents/rudder/releases">Release notes</a></sub>
      <br><br>
      <code>brew install --cask rudderagents/tap/rudder</code>
      <br><br>
      <sub>macOS 14+ · Apple silicon &amp; Intel<br>Built-in background daemon · Sparkle auto-updates</sub>
    </td>
    <td align="center" valign="top">
      <br>
      <b>Android</b><br>
      <a href="https://play.google.com/store/apps/details?id=com.zysuccess.rudder">Google Play</a><br>
      <sub>Android 10+ · Direct LAN &amp; Tailscale free</sub>
      <br><br>
      <b>CLI (Homebrew · macOS &amp; Linux)</b><br>
      <code>brew install rudderagents/tap/rudder</code><br>
      <sub>macOS 13+ &amp; Linux x64 / arm64 · Windows see below</sub>
      <br><br>
      <sub><a href="#cli-daemon">See CLI installation &amp; usage →</a></sub>
    </td>
  </tr>
</table>

> **What is open and what is not.** The computer daemon (`daemon/`), launcher (`crates/rudder-launcher/`), and protocol definitions (`daemon/src/protocol.ts`, `protocol/swift/` = the `RudderProtocol` Swift package) are open source under the [Apache License 2.0](#license). **Rudder for Mac** (free companion app, Apple Developer ID signed and notarized, distributed via [`rudderagents.com/mac/Rudder.dmg`](https://rudderagents.com/mac/Rudder.dmg) and [GitHub Releases](https://github.com/rudderagents/rudder/releases)), the **iPhone / Apple Watch** app, **Android** app, relay service, and push gateway are closed-source products distributed separately. See [NETWORK.md](NETWORK.md) for every outbound connection the daemon makes.
>
> **Free vs Pro.** Direct connections over your LAN or Tailscale are free for up to 3 computers and up to 3 concurrent sessions. **Rudder Pro** adds the end-to-end encrypted relay so you can check progress, reply to agents, and approve actions away from your desk without configuring remote networking, plus up to 10 computers, more simultaneous sessions, and extra themes and icons.

## Features

### Native Mac three-pane workspace

Manage multiple projects and parallel coding sessions in a crisp native window with live agent steps, syntax-highlighted code blocks, and per-turn change summaries. Light and dark appearances follow your system setting automatically.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/mac-workspace-en-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/mac-workspace-en.webp">
    <img alt="Rudder for Mac three-pane workspace showing active projects, live steps, and turn change summaries" src="docs/assets/mac-workspace-en.webp" width="100%">
  </picture>
</p>

### Syntax-highlighted diff review & inline comments

Inspect modified files right beside your session, leave inline review feedback, and send comments straight back into the conversation without switching windows.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/mac-diff-en-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/mac-diff-en.webp">
    <img alt="Rudder for Mac diff review inspector beside the active coding session" src="docs/assets/mac-diff-en.webp" width="100%">
  </picture>
</p>

### Live control & Lock Screen approvals on iPhone

<p align="center">
  <img alt="Review commands and approve from chat or the Lock Screen on iPhone" src="docs/assets/feature-approve-en.webp" width="100%">
</p>

When an agent asks to run a command or edit a file, the approval request appears in the conversation, on your Lock Screen, and in the Dynamic Island. Approve, allow for the session, deny, or keep chatting.

### ⌘K jump, menu bar status & model quota telemetry

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      <img alt="Jump anywhere with Command-K and check live status from the macOS menu bar" src="docs/assets/mac-command-en.webp" width="100%">
      <p align="center"><sub>Search sessions and files with ⌘K, and handle quick approvals from the menu bar.</sub></p>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/mac-stats-en-light.webp">
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/mac-stats-en.webp">
        <img alt="Model quota dashboard, daily usage trends, and computer load telemetry" src="docs/assets/mac-stats-en.webp" width="100%">
      </picture>
      <p align="center"><sub>Track model limits, daily token usage, and computer load at a glance.</sub></p>
    </td>
  </tr>
</table>

### Zero-config pairing & E2E-encrypted relay

<p align="center">
  <img alt="Away from home, the relay only forwards end-to-end encrypted ciphertext" src="docs/assets/feature-relay-en.webp" width="100%">
</p>

On the same Wi‑Fi or Tailscale tailnet, your phone discovers the computer (`_rudder._tcp`) and connects directly (`https`/`wss` on port `7749`, pinned to your computer's certificate fingerprint). Pair with a 6-digit code (valid 120 seconds) or scan the single-use QR code. An account is optional: `rudder login` only adds the computer to devices signed in with that account.

When neither direct route is reachable, **Rudder Pro** relays your session through an end-to-end encrypted Noise channel derived from your pairing keys—the relay only forwards ciphertext it cannot read. See [NETWORK.md](NETWORK.md).

## Supported Agents

| Tier | Agents |
|---|---|
| **Integrated (11)** | Claude Code · Codex · Grok · GitHub Copilot · opencode · Kimi · Antigravity · goose · CodeBuddy Code · MiMo Code · ZCode |
| **Experimental (6)** | Cursor · Gemini CLI · Qwen Code · DeepSeek Harness · MiniMax Code *(via ACP)* · pi *(via native RPC)* |

Install and sign in to each agent on your computer; availability and features depend on that agent's version.

<sub>Rudder is an independent product. It is not affiliated with or endorsed by the companies above and does not provide any model. Names and trademarks belong to their respective owners.</sub>

## CLI & Daemon

> On a Mac, the **Rudder desktop app** already bundles the daemon and starts it automatically. Install the standalone CLI below if you prefer terminal-only mode, Linux, or Windows.

### Install by platform

- **macOS (terminal-only)**:
  ```sh
  brew install rudderagents/tap/rudder
  rudder
  ```
  Supports macOS 13 (Ventura) or later. Homebrew selects the signed, notarized binary for Apple silicon or Intel.
- **Linux**: Install with Homebrew (`brew install rudderagents/tap/rudder`, Linux x64 and arm64), download a tarball from [release assets](https://github.com/rudderagents/homebrew-tap/releases), or build from this repository. Leave `rudder` (or `bun start`) running in a terminal or supervise it with your own service manager.
- **Windows**: Windows x64 and arm64 packages (the `rudder.exe` launcher and `runtime\rudder.exe` seed runtime) are built directly from this repository in GitHub Actions (`.github/workflows/windows.yml`). Signed Windows releases will be published once SignPath Foundation enrollment completes (see [Code signing policy](#code-signing-policy)). Once installed, `rudder install`, `rudder status`, and `rudder uninstall` manage the logon Scheduled Task.

### Core commands

```sh
rudder                       # run the daemon in this terminal, open a pairing window and show a QR code
rudder login                 # add this computer to your Rudder account (prints a link to confirm on a signed-in device)
rudder logout                # remove it from your account; paired phones keep working
rudder pair                  # open a 10-minute pairing window and show a fresh code (local machine only)
rudder devices               # list paired phones
rudder devices revoke NAME   # disconnect a phone; it must pair again
rudder relay on|off          # use the official relay or not (default: on)
rudder attach ID [--now]     # continue a phone session in this terminal with claude
rudder --version
```

If a daemon is already running, `rudder` shows its fresh pairing code instead of starting a second instance. The pairing window stays open for 10 minutes or until a phone pairs; the 6-digit code is valid for 120 seconds (three wrong tries void it), and the QR code is single-use.

<details>
<summary><b>macOS LaunchAgent background mode, file paths & upgrades</b></summary>

```sh
rudder install               # register a user LaunchAgent: starts at login, restarts after a crash
rudder status                # loaded or not, pid, last exit, PATH and log files
rudder uninstall             # unload it and remove the plist; data, pairings and Homebrew package are kept
rudder uninstall --purge     # also delete the data directory (database, TLS key, pairings) and logs
```

| | |
|---|---|
| LaunchAgent label | `com.zysuccess.rudderd` |
| plist | `~/Library/LaunchAgents/com.zysuccess.rudderd.plist` |
| logs | `~/Library/Logs/Rudder/com.zysuccess.rudderd.out.log`, `….err.log` |
| data | `~/Library/Application Support/Rudder` (override with `RUDDER_HOME`) |

`rudder install` records your login shell's `PATH` in the plist so the LaunchAgent can find `claude`, `codex`, and other CLIs. When installed via Homebrew, the plist points at the stable link (`/opt/homebrew/bin/rudder` on Apple silicon, `/usr/local/bin/rudder` on Intel) so it survives upgrades. Run `rudder install` again after upgrading to reload the new binary.

```sh
brew upgrade rudder && rudder install                  # upgrade and restart LaunchAgent
rudder uninstall --purge && brew uninstall rudder      # remove everything
```

</details>

<details>
<summary><b>Stable 1.x interface names & scripted pairing (<code>rudder pair --json</code>)</b></summary>

Rudder for Mac and external scripts rely on these names; they will not change within 1.x.

| | |
|---|---|
| LaunchAgent label | `com.zysuccess.rudderd` |
| data directory | `~/Library/Application Support/Rudder/` (override with `RUDDER_HOME`) |
| local socket | `$RUDDER_HOME/rudder.sock`, owner-only (Windows builds use `rudder-local.json`) |
| default port | `7749` (override with `RUDDER_PORT`) |

Only one daemon serves a data directory. If the socket accepts connections but does not answer within 3 seconds, `rudder` exits 1 with an error message identifying the data directory and socket.

`rudder pair --json` is the scripted form of `rudder pair`. On success it prints one JSON line on stdout and exits 0:

```json
{"url":"rudder://pair?...","expiresAt":1790000000000,"machine":"My Mac"}
```

`expiresAt` is epoch milliseconds. On failure it prints one line on stderr, leaves stdout empty, and exits 1.

</details>

<details>
<summary><b>Turning network features off</b></summary>

| Variable | Effect |
|---|---|
| `RUDDER_RELAY=off` (or `rudder relay off`) | no relay key is created and nothing connects out to the relay |
| `RUDDER_PUSH_GATEWAY=off` | no lock-screen notifications are sent |
| `RUDDER_UPDATE_CHECK=off` | disable update checks |

A computer added to a Rudder account still contacts the account service. Run `rudder logout` to remove it from the account.

</details>

### Verify the binary

<details>
<summary><b>Show SHA-256, Developer ID signature & notarization verification commands</b></summary>

Every CLI release lists SHA-256 checksums for the archives and binaries inside them.

```sh
# 1. checksum of the archive you downloaded (compare with the release notes / formula)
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

For the Mac App DMG (`Rudder-1.0.0-mac.dmg`), verify the stapled ticket with:

```sh
shasum -a 256 Rudder-1.0.0-mac.dmg
spctl --assess -vv --type open --context context:primary-signature Rudder-1.0.0-mac.dmg
```

The only CLI entitlement is `com.apple.security.cs.allow-jit` ([packaging/macos/rudder.entitlements](packaging/macos/rudder.entitlements)), which JavaScriptCore needs under the hardened runtime. Each CLI release attached to `rudderagents/homebrew-tap` (tag `rudder-v<version>`) corresponds to source tag `v<version>` in this repository.

</details>

<details>
<summary><b>Build from source (Bun daemon & Swift protocol package)</b></summary>

Requires [Bun](https://bun.sh) (developed against Bun 1.4) on macOS.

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

</details>

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the contribution process and DCO sign-off (`git commit -s`).

## Code signing policy

macOS releases are signed with Apple Developer ID (`Team ID: RU6YBAV7ZA`) and notarized by Apple. Windows binaries are built in GitHub Actions (`.github/workflows/windows.yml`); SignPath Foundation enrollment is in progress, and unsigned CI artifacts are never distributed as signed releases. See [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md) for signing scope, team roles, and verification steps, [Privacy Policy](https://rudderagents.com/privacy/) for privacy terms, and [NETWORK.md](NETWORK.md) for every outbound connection the daemon makes.

## Security

Please report vulnerabilities privately through GitHub's private vulnerability reporting (the **Security** tab → **Report a vulnerability**) — see [SECURITY.md](SECURITY.md). Do not open a public issue for security problems.

## License

The daemon, launcher, and protocol are licensed under the **Apache License, Version 2.0** (`Apache-2.0`). See [LICENSE](LICENSE) for the full terms.

The release binaries also contain the Bun runtime and the libraries it links (MIT, and LGPL for JavaScriptCore / WebKit and tinycc); their licenses ship next to the binary in `THIRD_PARTY_NOTICES` and live in [packaging/notices](packaging/notices).

"Rudder" and the Rudder logo are trademarks of Yu Zhu; the license does not grant rights to them.

Maintainer / Author: **Yu Zhu** ([@zhuyu99](https://github.com/zhuyu99))

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=rudderagents/rudder&type=Date)](https://www.star-history.com/#rudderagents/rudder&Date)
