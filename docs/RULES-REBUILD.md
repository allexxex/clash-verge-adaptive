# Rebuild the adaptive desktop and publisher

Version 0.1.0 builds the GUI and the modified Mihomo core from this repository. Both binaries carry the same version. The Windows manager and the Cloudflare origin are separate projects. The [build guide](BUILD-AND-RELEASE.md) lists the seven targets, prerequisites, and release checks. [User instructions](USAGE.md) cover activation and import.

## Windows x64

Start with a clean Git checkout of the release tag and a Developer PowerShell with the Visual Studio C++ tools and Windows SDK. Use the locked pnpm version, Node.js 26.15.0, Rust 1.100.1 and Go 1.26.12. The Tauri CLI comes from the lockfile.

```powershell
$ErrorActionPreference = 'Stop'
$env:HUSKY = '0'
$env:GOMAXPROCS = '2'
$env:GOAMD64 = 'v1'
$target = 'x86_64-pc-windows-msvc'
pnpm install --frozen-lockfile
if ($LASTEXITCODE) { throw 'Dependency installation failed' }
node scripts/adaptive-release.mjs prepare $target
if ($LASTEXITCODE) { throw 'Resource or core preparation failed' }
pnpm tauri build --target $target --features split-desktop -- --locked
if ($LASTEXITCODE) { throw 'Tauri build failed' }
node scripts/adaptive-release.mjs package $target
if ($LASTEXITCODE) { throw 'Package verification failed' }
```

Preparation verifies the four data files against `scripts/adaptive-release-resources.json`, stages notices, and builds the sidecar from `core/` with `CGO_ENABLED=0`, `with_gvisor`, `-trimpath`, `-buildvcs=false`, and a version injected from `package.json`. The GUI launches that local sidecar. Keep its embedded console and the publisher sources in `core/cmd/subscription-bridge/` and `core/component/subbridge/`. Using the original upstream prebuild script would substitute unrelated executables.

For the second installer, keep the first verified output and run the following in the same build tree.

```powershell
./scripts/adaptive-webview2.ps1 -Target $target
pnpm tauri build --target $target --features split-desktop --config src-tauri/adaptive-fixed.json -- --locked
if ($LASTEXITCODE) { throw 'Fixed runtime build failed' }
node scripts/adaptive-extra.mjs $target
if ($LASTEXITCODE) { throw 'Fixed bundle verification failed' }
```

The fixed installer embeds a pinned Microsoft runtime. The script checks the CAB, its publisher, and the extracted browser. It refuses to overwrite an existing runtime. Repeat in an independent checkout for ARM64.

## Test the core and local service

Use a clean temporary environment. These tests use loopback destinations. The timed publisher test waits for real upload and withdrawal intervals.

```powershell
$core = "./src-tauri/sidecar/verge-mihomo-adaptive-$target.exe"
node scripts/adaptive-smoke-core.mjs $core
node scripts/adaptive-smoke-publisher-control.mjs $core
node scripts/adaptive-smoke-manager.mjs $core
$env:CVA_PUBLISH_INTERVAL_TEST = '1'
node scripts/adaptive-smoke-publisher.mjs $core
```

Compare downloaded packages to the release hashes. Toolchains, embedded text line endings, build directories, signatures, and archive timestamps can affect a rebuild's digest. Retain the release manifest and source commit together. For the historical Windows-only RC, consult [its original build notes](https://github.com/allexxex/clash-verge-adaptive/blob/v0.1.0-rc.3-rules.2/docs/RULES-REBUILD.md).
