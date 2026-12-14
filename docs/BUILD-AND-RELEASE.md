# Building and publishing Clash Verge Adaptive

This repository contains the complete application and its modified Mihomo source in `core/`. Each desktop build compiles the modified core directly from this repository. The optional [rule publisher](RULE-PUBLISHING.md) produces Mihomo rule providers and a Shadowrocket remote configuration. The [Cloudflare website](https://github.com/allexxex/adaptive-subscription) and [Windows rule manager](https://github.com/allexxex/adaptive-rule-manager) are built and released from their own repositories. See the [Windows portable rebuild](RULES-REBUILD.md) for this client.

See the repository's [test procedure](https://github.com/allexxex/clash-verge-adaptive/blob/main/ADAPTIVE-TESTING.md) for source checks, artifact verification and manual application acceptance. The earlier Windows VM results apply only to their original package.

## Target matrix

| OS and architecture | Rust target | Installer | Portable archive |
| --- | --- | --- | --- |
| Windows x64 | x86_64-pc-windows-msvc | Standard and fixed WebView2 NSIS setup.exe | zip |
| Windows ARM64 | aarch64-pc-windows-msvc | Standard and fixed WebView2 NSIS setup.exe | zip |
| macOS Apple Silicon | aarch64-apple-darwin | dmg and updater .app.tar.gz | tar.gz with .app |
| macOS Intel | x86_64-apple-darwin | dmg and updater .app.tar.gz | tar.gz with .app |
| Linux x64 | x86_64-unknown-linux-gnu | deb, rpm | tar.gz |
| Linux ARM64 | aarch64-unknown-linux-gnu | deb, rpm | tar.gz |
| Linux ARMv7 hard-float | armv7-unknown-linux-gnueabihf | deb, rpm | tar.gz |

This matches the architectures in the [upstream release matrix](https://github.com/clash-verge-rev/clash-verge-rev/releases/tag/v2.5.10). Upstream currently documents Windows 10/11 and macOS 12 or later. Architecture coverage describes build targets and does not claim runtime testing on every machine.

The standard Windows installer uses the WebView2 bootstrapper. The second installer uses the [fixed Microsoft WebView2 runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) pinned in `scripts/adaptive-webview2.json`. Its Microsoft signature applies to that runtime. The application itself has no Authenticode certificate. The macOS builds use ad-hoc signing without Apple notarization. Linux requires compatible GTK 3, WebKitGTK 4.1, OpenSSL and Ayatana AppIndicator system libraries. Portable builds are retained as intermediate verification artifacts. Public releases follow the upstream package layout.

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

For production, keep **create_draft** false. Run **Adaptive package acceptance** with the full build ID, `target=all` and, optionally, a reviewed 40-character manager commit for Windows x64. The Windows x64 job installs the SHA-256 pinned 0.1.2 standard package, upgrades it with NSIS /UPDATE and checks the existing test profile after launch. The workflow also tests the fixed-runtime variants on disposable hosted Windows machines, checks the bundled runtime in use, launches both macOS distributions and examines the Linux packages. See the [test procedure](../ADAPTIVE-TESTING.md) for further coverage and limits. The ARMv7 test uses emulation for the core. A manually requested CI preview draft contains test artifacts and must be kept separate from a production release.

### Sign and verify a production release

Check out the exact accepted revision. Download the seven target artifacts into `candidates/<target>/`. Use a clean output directory. The release operator holds the Tauri private key outside the checkout and CI. The matching public verification key is [adaptive-release.pub](adaptive-release.pub). Never put private key material in a command line or release archive. Configure the signing CLI using its documented environment variables only during the signing step.

```powershell
$revision = git rev-parse HEAD
node scripts/adaptive-publication.mjs stage public-output candidates $revision
if ($LASTEXITCODE) { throw 'Candidate validation failed' }
$files = @(node scripts/adaptive-publication.mjs files-to-sign public-output)
if ($LASTEXITCODE -or $files.Count -ne 12) { throw 'Invalid signer inventory' }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
foreach ($file in $files) {
    node node_modules/@tauri-apps/cli/tauri.js signer sign --app-version $version $file
    if ($LASTEXITCODE) { throw 'Signing failed' }
}
node scripts/adaptive-publication.mjs finalize public-output
if ($LASTEXITCODE) { throw 'Signature verification failed' }
node scripts/adaptive-publication.mjs verify public-output
```

`stage` verifies the source commit, manifests, architecture and package bytes. Only the 14 distribution files enter the output directory. Sign all 12 update packages, including fixed WebView2 installers and all six Linux packages. The independent verifier checks the Ed25519 signatures, BLAKE2b digests and trusted filenames and versions, then validates all 17 platform entries in `latest.json`. The four Linux ARM signatures are embedded only in the manifest. Finalization removes those temporary sidecars and retains eight standalone signatures. The app selects the installed package type and architecture. Automatic checks are opt-in. Downloads and installation each require confirmation.

Publish the exact 23 files in `public-output` from a draft targeting the accepted commit. GitHub adds ZIP and tar.gz source archives. Compare every uploaded digest with `public-output.SHA256SUMS.txt` before publication. Include the package digests in the release notes. Anyone with the full set of 23 downloads and this source revision can run the final `verify` command without a private key.

A green workflow establishes the specific tests and builds above. It does not establish live TUN behavior on every target, compatibility with every proxy subscription, or better Internet performance.

## Using and checking the packages

For a portable test build from Actions, extract the entire portable archive. Keep its layout and `portable.flag` intact.

- Windows stores portable data beside the executable in `data/`.
- Linux starts through `start.sh` and stores portable data in `bin/data/`. The launcher checks for missing shared libraries. The `lib/Clash Verge Adaptive/resources/` directory must remain beside `bin/`.
- macOS keeps `portable.flag` beside the `.app` and stores portable data in the neighboring `data/` directory. Keep these files outside the application bundle.

Installers use an independent application identity. Do not copy these files into an upstream Clash installation. Close the existing client before enabling system proxy or TUN in this one.

Import a subscription, select Adaptive, and explicitly choose one supported static node. Leave the ChatGPT/OpenAI proxy-pinning option enabled for normal use. Create new connections and inspect their routes. Adaptive exits must be DIRECT or that selected node. Old connections can remain on the path selected when they started.

Adaptive starts with local persistence enabled and scheduled retests disabled. A previously stored false value stays disabled. Different subscriptions have independent settings. Use a v4-capable core with this desktop. Native smoke tests require a local Go toolchain for the ephemeral TLS fixture. Retest intervals range from 1 to 525600 minutes. Use the same writable portable data directory for upgrades. The network, subscription, full selected node definition and optional label define a learning scope. See [persistent learning acceptance](../ADAPTIVE-TESTING.md#persistent-learning) for validation and storage limits.

The current distribution does not install or manage a privileged system service. Windows TUN requires an elevated launch. Unix TUN currently requires root; launching a graphical application as root can be restricted by the desktop session. That flow has not been validated on all supported Unix desktops and is not a claim of feature parity with the upstream service. Prefer ordinary proxy mode until the platform-specific TUN flow has been validated. Data created by a root launch can require restoring ownership before a later ordinary-user launch; the application does not recursively change ownership itself.

Verify checksums with `Get-FileHash -Algorithm SHA256 <file>` on PowerShell, `shasum -a 256 <file>` on macOS, or `sha256sum <file>` on Linux. Compare with the SHA-256 values in the release notes. When reporting a problem, include the source commit, archive name, OS/architecture, proxy protocol and whether TUN was enabled. Remove subscription credentials and controller secrets from logs.
