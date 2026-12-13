# Building and publishing Clash Verge Adaptive

This repository contains the complete application and its modified Mihomo source in `core/`. It is an experimental downstream distribution. It does not use a stock downloaded Mihomo core. The optional [rule publisher](RULE-PUBLISHING.md) produces Mihomo rule providers and a Shadowrocket remote configuration. The [Cloudflare website](https://github.com/allexxex/adaptive-subscription) and [Windows rule manager](https://github.com/allexxex/adaptive-rule-manager) are built and released from their own repositories. See the [Windows portable rebuild](RULES-REBUILD.md) for this client.

See the repository's [test procedure](https://github.com/allexxex/clash-verge-adaptive/blob/main/ADAPTIVE-TESTING.md) for source checks, artifact verification and manual application acceptance. The earlier Windows VM results apply only to their original package.

## Target matrix

| OS and architecture | Rust target | Installer | Portable archive |
| --- | --- | --- | --- |
| Windows x64 | x86_64-pc-windows-msvc | NSIS setup.exe | zip |
| Windows ARM64 | aarch64-pc-windows-msvc | NSIS setup.exe | zip |
| macOS Apple Silicon | aarch64-apple-darwin | dmg | tar.gz with .app |
| macOS Intel | x86_64-apple-darwin | dmg | tar.gz with .app |
| Linux x64 | x86_64-unknown-linux-gnu | deb, rpm | tar.gz |
| Linux ARM64 | aarch64-unknown-linux-gnu | deb, rpm | tar.gz |
| Linux ARMv7 hard-float | armv7-unknown-linux-gnueabihf | deb, rpm | tar.gz |

This matches the architectures in the [upstream release matrix](https://github.com/clash-verge-rev/clash-verge-rev/releases/tag/v2.5.10). Upstream currently documents Windows 10/11 and macOS 12 or later. Architecture coverage describes build targets and does not claim runtime testing on every machine.

The Windows installer uses the WebView2 bootstrapper. A fixed WebView2 runtime is not bundled. macOS builds use ad-hoc signing and are not notarized by Apple. Linux archives require compatible GTK 3, WebKitGTK 4.1, OpenSSL and Ayatana AppIndicator system libraries. They are relocatable archives, not self-contained AppImages.

## Build locally

Use Node.js 26.15.0, pnpm 12.28.0, Rust 1.100.1 and Go 1.26.12. Windows needs the Visual Studio C++ build tools and Windows SDK. macOS needs Xcode command-line tools. Linux needs the development libraries listed in the release workflow.

Run from this repository root. Replace the target in every command with the appropriate row above.

```sh
pnpm install --frozen-lockfile
node --test scripts/adaptive-release.test.mjs
node scripts/adaptive-release.mjs prepare x86_64-pc-windows-msvc
pnpm tauri build --target x86_64-pc-windows-msvc --features split-desktop -- --locked
node scripts/adaptive-release.mjs package x86_64-pc-windows-msvc
```

On Windows, run these commands in a Developer PowerShell with the required toolchain on PATH. The prepare command verifies the four locked GeoData files and compiles the source in `core/` with `with_gvisor`. It does not invoke the upstream prebuild script or download upstream service executables.

Packages are written to `dist-release/<target>/`. `manifest.json` records source commit, version, architecture and artifact checksums. Packaging checks the actual executable headers and verifies that the bundled core matches the locally compiled core. On macOS, Tauri replaces the Go core's code signature: packaging checks the signature, equal Go build IDs, and equal Mach-O payload and load commands, allowing only signature metadata to change. The manifest records the compiled and bundled core digests separately. The portable archive is reopened to verify its required files.

`scripts/adaptive-release-resources.json` fixes the resource URLs and SHA-256 values. Upstream's `latest` assets are mutable. A changed or missing resource causes the build to fail. A maintainer must review and update the lock, or preserve the exact locked files locally in `src-tauri/resources/`. The script never accepts a mismatched download. Resource sources, license texts and attribution accompany the package.

## GitHub Actions

The manual workflows are `adaptive-release.yml` and `adaptive-smoke.yml`. Inherited upstream workflows have a `.disabled` suffix, including their Telegram, WinGet, updater and asset-cleanup jobs.

Run **Adaptive cross-platform release** with **create_draft** left false for verification. It runs frontend checks, existing adaptive core tests under the race detector, full backend and subscription library tests on Windows x64, both macOS architectures and Linux x64/ARM64, and all seven builds. Windows ARM64 and Linux ARMv7 are cross-compiled. Each target uploads its installers, portable archive and manifest.

After all targets finish, an independent job downloads and verifies the full artifact set against the current source commit and version. Missing targets, missing package kinds, changed bytes and mixed source commits fail the gate.

Run with **create_draft** true to prepare the release assets. The same gates run again. Only the final job receives `contents: write`. It creates a draft prerelease in the current repository and uploads all verified packages and `SHA256SUMS.txt`. It never makes the release public and refuses to replace an existing release version. The tag is `v<package.json version>`. It neither creates an upstream pull request nor publishes to upstream channels.

Before manually publishing the draft, run **Adaptive package acceptance** with the full build's run ID and `target=all`. See the [test procedure](../ADAPTIVE-TESTING.md) for per-platform coverage and gaps. Test the exact Windows installer in an isolated VM, including installation, normal proxy mode, TUN, and coexistence with the original client. Record the tested asset's SHA-256 and review the complete successful build matrix. Publish those same verified draft assets. Rebuilding creates a new candidate that needs validation again.

A green workflow establishes the specific tests and builds above. It does not establish live TUN behavior on every target, compatibility with every proxy subscription, or better Internet performance.

## Using and checking the packages

Extract the entire portable archive. Keep its layout and `portable.flag` intact.

- Windows stores portable data beside the executable in `data/`.
- Linux starts through `start.sh` and stores portable data in `bin/data/`. The launcher checks for missing shared libraries. The `lib/Clash Verge Adaptive/resources/` directory must remain beside `bin/`.
- macOS keeps `portable.flag` beside the `.app` and stores portable data in the neighboring `data/` directory. Keep these files outside the application bundle.

Installers use an independent application identity. Do not copy these files into an upstream Clash installation. Close the existing client before enabling system proxy or TUN in this one.

Import a subscription, select Adaptive, and explicitly choose one supported static node. Leave the ChatGPT/OpenAI proxy-pinning option enabled for normal use. Create new connections and inspect their routes. Adaptive exits must be DIRECT or that selected node. Old connections can remain on the path selected when they started.

Adaptive starts with local persistence enabled and scheduled retests disabled. A previously stored false value stays disabled. Different subscriptions have independent settings. Use a v4-capable core with this desktop. Native smoke tests require a local Go toolchain for the ephemeral TLS fixture. Retest intervals range from 1 to 525600 minutes. Use the same writable portable data directory for upgrades. The network, subscription, full selected node definition and optional label define a learning scope. See [persistent learning acceptance](../ADAPTIVE-TESTING.md#persistent-learning) for validation and storage limits.

The current distribution does not install or manage a privileged system service. Windows TUN requires an elevated launch. Unix TUN currently requires root; launching a graphical application as root can be restricted by the desktop session. That flow has not been validated on all supported Unix desktops and is not a claim of feature parity with the upstream service. Prefer ordinary proxy mode until the platform-specific TUN flow has been validated. Data created by a root launch can require restoring ownership before a later ordinary-user launch; the application does not recursively change ownership itself.

Verify checksums with `Get-FileHash -Algorithm SHA256 <file>` on PowerShell, `shasum -a 256 <file>` on macOS, or `sha256sum <file>` on Linux. Compare with the release's `SHA256SUMS.txt`. When reporting a problem, include the source commit, archive name, OS/architecture, proxy protocol and whether TUN was enabled. Remove subscription credentials and controller secrets from logs.
