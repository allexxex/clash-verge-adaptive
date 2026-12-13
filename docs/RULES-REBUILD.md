# Rebuilding the Windows portable rules edition

This document describes the Windows x64 portable desktop application. The desktop GUI retains version `0.1.0-rc.3-local.2`; the modified Mihomo sidecar for this rules edition is `0.1.0-rc.3-rules.2`. These are separate version numbers.

The local delivery can reuse the previously built `0.1.0-rc.3-local.2` GUI and replace only its sidecar, resources, and accompanying files in a **new staging directory**. That is an assembly from an existing GUI artifact, not a fresh GUI build. The alternative below rebuilds the GUI from the supplied desktop source. Neither route promises a reproducible GUI hash.

The previous GUI build completed on Windows x64 using the same desktop source, allowing for line-ending differences. It used an unoptimized Rust release profile and cached dependencies. Its build log does not establish a clean-machine build of this edition, an installer build, or runtime acceptance of the new sidecar.

## Prerequisites and source contents

Use a Developer PowerShell with Visual Studio C++ build tools and the Windows SDK available. Use these repository-pinned tools:

- Node.js `26.15.0` and pnpm `12.28.0`.
- Rust `1.100.1`, selected by `rust-toolchain.toml`, with target `x86_64-pc-windows-msvc`.
- Go `1.26.12` and Git.

The installed application requires Windows WebView2. This portable layout does not include a fixed WebView2 runtime.

Start from the complete source snapshot for this edition. Preserve `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `.cargo/`, `src/`, `src-tauri/`, `crates/`, `core/`, `scripts/`, and the license and documentation files. In particular, preserve the rule-publisher Go source and `core/cmd/subscription-bridge/web/`, which is embedded into the core. Generated frontend bindings and i18n types are included in the source snapshot.

Do not substitute the baseline Git commit for a snapshot containing additional working-tree changes. A `git archive HEAD` made before those changes are committed omits them. A source archive should identify its exact contents with a file manifest and checksums.

Dependencies are locked, but not fully vendored. A clean machine needs access to the package registries and pinned Git dependencies, or a complete compatible dependency cache. Do not copy the previous local builder's absolute paths, `CARGO_NET_OFFLINE=true`, or `--offline` flag into a clean-machine procedure. If using a custom Rust installation, set its intended `RUSTUP_HOME` and `CARGO_HOME` before invoking a rustup shim; otherwise it can select or download a different installation.

## Prepare resources and build the rules sidecar

Run from the extracted repository root. These commands do not start the application or change system proxy settings.

```powershell
$ErrorActionPreference = 'Stop'
$env:HUSKY = '0'
rustup target add x86_64-pc-windows-msvc
if ($LASTEXITCODE -ne 0) { throw 'Rust target installation failed' }
pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'Frontend dependency installation failed' }
node scripts/adaptive-release.mjs prepare x86_64-pc-windows-msvc
if ($LASTEXITCODE -ne 0) { throw 'Resource preparation failed' }
```

The preparation script verifies or downloads four data files into `src-tauri/resources/`, copies license notices, and compiles a sidecar from `core/`. It does not require downloaded upstream Mihomo or service executables. Do not use the inherited `pnpm prebuild` command for this edition.

The preparation script obtains its initial core version from `package.json`, which still identifies the GUI. Build the rules sidecar with its explicit version and replace the prepared sidecar before building or assembling the desktop package:

```powershell
$env:CGO_ENABLED = '0'
$env:GOOS = 'windows'
$env:GOARCH = 'amd64'
$env:GOTOOLCHAIN = 'local'

go -C core build -mod=readonly -tags with_gvisor -trimpath -buildvcs=false -ldflags '-s -w -X github.com/metacubex/mihomo/constant.Version=0.1.0-rc.3-rules.2' -o ../verge-mihomo-adaptive.exe .
if ($LASTEXITCODE -ne 0) { throw 'Rules sidecar build failed' }

Copy-Item -LiteralPath ./verge-mihomo-adaptive.exe -Destination ./src-tauri/sidecar/verge-mihomo-adaptive-x86_64-pc-windows-msvc.exe
```

The `-o` path is relative to `core/` because of `go -C core`; the resulting executable is at the repository root. The target-suffixed copy is required by Tauri. Do not run `prepare` again afterward without rebuilding and copying the explicitly versioned sidecar again.

`scripts/adaptive-release-resources.json` locks the resource URLs and SHA-256 digests. All four URLs refer to MetaCubeX/meta-rules-dat commit `93afdc161ceed68002ce53e9108f5b071a74c5c6`:

| Packaged file | Upstream file |
| --- | --- |
| `Country.mmdb` | `country.mmdb` |
| `ASN.mmdb` | `GeoLite2-ASN.mmdb` |
| `geoip.dat` | `geoip.dat` |
| `geosite.dat` | `geosite.dat` |

Exact previously verified files may be placed in `src-tauri/resources/` before preparation; matching hashes avoid their download. Missing or mismatched files must not be accepted silently. Network availability and continued availability of the pinned upstream objects are not guaranteed.

## Choose the GUI artifact

For the existing-GUI route, take `clash-verge-adaptive.exe` from the complete, verified `0.1.0-rc.3-local.2` portable delivery. Check it against that delivery's recorded checksum. Never take a running user's executable or replace files in an installed Clash directory. Set `$gui` to the verified artifact's full path, then continue to staging below.

For a fresh GUI build, keep the prepared resources and target-suffixed rules sidecar in place, then run:

```powershell
pnpm i18n:types
if ($LASTEXITCODE -ne 0) { throw 'i18n type generation failed' }
pnpm web:build
if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed' }

cargo build --locked --release -p clash-verge --features split-desktop,custom-protocol --bin clash-verge
if ($LASTEXITCODE -ne 0) { throw 'Desktop GUI build failed' }

$targetRoot = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path (Get-Location) 'target' }
$gui = Join-Path $targetRoot 'release/clash-verge.exe'
```

This direct Cargo command builds the GUI executable; it does not produce an NSIS installer. The staging step renames it to `clash-verge-adaptive.exe`.

To use the previous local test build's resource-saving profile, set the following variables **before** the Cargo command. They intentionally disable optimization and must not be presented as a performance build:

```powershell
$env:CARGO_PROFILE_RELEASE_DEBUG = '0'
$env:CARGO_PROFILE_RELEASE_STRIP = 'debuginfo'
$env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = '64'
$env:CARGO_PROFILE_RELEASE_LTO = 'false'
$env:CARGO_PROFILE_RELEASE_OPT_LEVEL = '0'
$env:CARGO_BUILD_JOBS = '2'
$env:CARGO_INCREMENTAL = '0'
```

Toolchain versions, dependency artifacts, environment, signing, and build metadata can change executable bytes. A new GUI build requires its own checksum and acceptance record even when the source is unchanged.

## Assemble a new portable directory

Use a new directory, not an existing installation or daily portable profile. Set `$gui` as described above. The following staging example refuses to reuse an existing output folder:

```powershell
$stage = Join-Path (Get-Location) 'dist-rules-windows-x64'
if (Test-Path -LiteralPath $stage) { throw 'Choose a new staging directory' }
New-Item -ItemType Directory -Path (Join-Path $stage 'resources') | Out-Null

Copy-Item -LiteralPath $gui -Destination (Join-Path $stage 'clash-verge-adaptive.exe')
Copy-Item -LiteralPath ./verge-mihomo-adaptive.exe -Destination $stage
New-Item -ItemType File -Path (Join-Path $stage 'portable.flag') | Out-Null

$lock = Get-Content -LiteralPath ./scripts/adaptive-release-resources.json -Raw | ConvertFrom-Json
foreach ($item in $lock.files) {
    $resource = Join-Path ./src-tauri/resources $item.name
    if ((Get-FileHash -LiteralPath $resource -Algorithm SHA256).Hash.ToLowerInvariant() -ne $item.sha256) {
        throw "Resource checksum mismatch: $($item.name)"
    }
    Copy-Item -LiteralPath $resource -Destination (Join-Path $stage 'resources')
}
foreach ($name in 'BUILD-RESOURCE-NOTICES.md', 'BUILD-LICENSE-META-RULES.txt', 'BUILD-LICENSE-CC-BY-SA-4.0.txt') {
    Copy-Item -LiteralPath (Join-Path ./docs $name) -Destination (Join-Path $stage 'resources')
}
Copy-Item -LiteralPath ./LICENSE -Destination (Join-Path $stage 'LICENSE-Clash-Verge.txt')
Copy-Item -LiteralPath ./core/LICENSE -Destination (Join-Path $stage 'LICENSE-Mihomo.txt')
Copy-Item -LiteralPath ./scripts/adaptive-release-resources.json -Destination (Join-Path $stage 'RESOURCE-SOURCES.json')
Copy-Item -LiteralPath ./scripts/rule-publisher/enable.cmd, ./scripts/rule-publisher/disable.cmd -Destination $stage
Copy-Item -LiteralPath ./docs/RULES-REBUILD.md -Destination $stage
```

Keep the GUI, sidecar, `portable.flag`, resources, and helper scripts together. The publisher is opt-in; use the packaged `enable.cmd` and `disable.cmd` according to the delivery's usage instructions, with the test application closed. Do not include personal `data/`, publisher databases, `admin.url`, read/write tokens, proxy subscriptions, or browser profiles in a public archive.

Record hashes for the staged files and final archive. Reopen the archive, extract it into another new directory, and compare every extracted file with the staged copy. Running `verge-mihomo-adaptive.exe -v` checks the core's advertised version, but is not a routing, GUI, or publisher acceptance test. Verify the exact assembled archive in an isolated environment before distributing it.

## Public-source and installer boundaries

- The regular `adaptive-release.mjs package` and `verify` commands currently require `git rev-parse HEAD`. A plain source ZIP without `.git` cannot use them unchanged. Do not fabricate a Git identity to bypass this check. Use a reviewed source-manifest-aware packaging path, or the explicit portable assembly above with honest provenance.
- The regular packager also expects the target's installer to have been built. Direct Cargo compilation does not satisfy that requirement. A Windows installer uses `pnpm tauri build --target x86_64-pc-windows-msvc --features split-desktop -- --locked` after preparation and the versioned core replacement. This is a separate build and acceptance task; the old local GUI log is not evidence that this edition's installer passed.
- Preserve the application and core GPLv3 texts, the data-resource attribution, and the bundled CC-BY-SA-4.0 text. The recorded data notices identify their upstream constituent sources and MaxMind attribution. Dependency licenses remain separate. The inherited, unused SF-Pro font is excluded from release source archives.
- A source rebuild is not a bit-for-bit reproducibility claim. This procedure does not claim a fresh-machine build was performed, that macOS or Linux runtime behavior was tested, that an installer was accepted, or that the application is signed or notarized.
