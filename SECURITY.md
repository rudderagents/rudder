# Security policy

## Reporting a vulnerability

Please report it privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Include a description, steps to reproduce and the affected version
(`rudder --version`). Do not open a public GitHub issue for security problems.

We aim to acknowledge reports within 3 business days and to keep you updated until a fix ships. Please give us
a reasonable time to release a fix before disclosing publicly.

## Scope

In scope: the `rudder` daemon, the `rudder-launcher` launcher (`crates/rudder-launcher/`), and the protocol in this repository, the release binaries published through
`rudderagents/homebrew-tap`, and Windows CI builds from `.github/workflows/windows.yml` — for example authentication bypass on the pairing or device endpoints, ways for a
network peer or the relay to read or alter session content, path traversal in the file and attachment endpoints,
or signing/notarization problems with the published binaries.

The Rudder iOS, Mac, and Android apps, the relay, and the push gateway are closed source; reports about them are welcome through the same
channel.

## Supported versions

Only the latest release receives security fixes. Upgrade via Rudder for Mac (auto-update or `brew upgrade --cask rudderagents/tap/rudder`) or `brew upgrade rudder`.

## Verifying what you run

See "Verify the binary" in [README.md](README.md) for checksums, `codesign` (Team ID `RU6YBAV7ZA`) and notarization
checks, [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md) for code signing scope and Windows verification,
[NETWORK.md](NETWORK.md) for every connection the daemon makes, and the [Privacy Policy](https://rudderagents.com/privacy/).
