# Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

> **Current status.** macOS releases are signed with Apple Developer ID (`Team ID: RU6YBAV7ZA`) and notarized by Apple. Windows binaries are built in GitHub Actions (`.github/workflows/windows.yml`) and are enrolling with SignPath Foundation; unsigned CI artifacts are never distributed as signed releases.

## Open-source scope

Every binary built from this repository (`daemon/`, `crates/rudder-launcher/`, `protocol/swift/`) is licensed under the [Apache License, Version 2.0](LICENSE) (`Apache-2.0`), built strictly from this public repository in GitHub Actions, with zero proprietary code bundled.

Separate companion apps (iOS, iPadOS, watchOS, Mac, Android), the relay service, and the push gateway are closed-source products distributed independently and are not built from this repository or signed under this policy.

## What gets signed

| Platform | Signed files | Unsigned files |
|---|---|---|
| macOS | `bin/rudder`, `libexec/rudder-runtime` (Apple Developer ID, hardened runtime, notarized) | `THIRD_PARTY_NOTICES/` |
| Windows | `rudder.exe`, `runtime/rudder.exe` (SignPath Foundation Authenticode once enrollment completes) | `THIRD_PARTY_NOTICES/` |
| Linux | — | Release tarballs and binaries are currently unsigned and verified via `SHA256SUMS` |

All release artifacts are accompanied by `SHA256SUMS`.

## Team roles

- **Committers and reviewers**: Yu Zhu (`@zhuyu99`). External pull requests require review and Developer Certificate of Origin sign-off (`Signed-off-by`, see [CONTRIBUTING.md](CONTRIBUTING.md)).
- **Approvers**: Yu Zhu (`@zhuyu99`). Every production release signing request requires explicit manual approval by a maintainer.

Multi-factor authentication (MFA) is enforced on GitHub and SignPath accounts used for releases.

## Privacy policy

See the [Rudder Privacy Policy](https://rudderagents.com/privacy/) and the full list of outbound connections in [NETWORK.md](NETWORK.md).

`rudder` sends no analytics, telemetry, or crash reports. Every optional outbound network feature (relay, push notifications, and update checks) can be disabled by the user.

## Verifying signatures

### Windows (once SignPath-signed releases ship)

In PowerShell:

```powershell
Get-AuthenticodeSignature .\rudder.exe
Get-AuthenticodeSignature .\runtime\rudder.exe
```

Expected: `Status : Valid` and a certificate issued to **SignPath Foundation**. Always verify the archive hash against `SHA256SUMS`.

### macOS

See [Verify the binary](README.md#verify-the-binary) for `shasum`, `codesign`, `spctl`, and `gh attestation verify` commands.

## Reporting issues

If you suspect a binary has been tampered with, bears an unexpected signature, or contains a security vulnerability, report it privately following [SECURITY.md](SECURITY.md).
