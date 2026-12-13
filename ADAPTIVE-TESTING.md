# Testing Clash Verge Adaptive

Use the build and test tools from [the release guide](docs/BUILD-AND-RELEASE.md). The application and its modified core are both in this repository. Packaging targets and current limitations are described in the [README](README.md).

## Source checks

From the repository root:

```sh
pnpm install --frozen-lockfile
node --test scripts/adaptive-release.test.mjs
pnpm typecheck
pnpm test
```

The release-script tests exercise wrong or incomplete artifact sets, mixed source commits, executable architecture detection, ZIP/TAR contents and tampered checksums. Their binary fixtures are synthetic test data, not runnable application builds.

From `core/`:

```sh
go test -mod=readonly -tags with_gvisor -count=1 ./adapter/outboundgroup ./component/profile/cachefile ./dns ./tunnel -run 'Destination|Locality'
go test -mod=readonly -tags with_gvisor -race -count=1 ./adapter/outboundgroup ./component/profile/cachefile ./dns ./tunnel -run 'Destination|Locality'
```

The race-detector command requires CGO and a supported native C toolchain. The release workflow runs it on Linux x64. These tests cover adaptive connection selection, destination information, restart persistence, network isolation during an in-flight dial, bounded storage, malformed records, failure handling and delivery boundaries. They do not access a user's subscription or prove Internet performance.

Set `MIHOMO_TEST_DESTINATION_NETWORK=1` to additionally require two matching fingerprints from the actual host's existing IPv4 gateway and neighbor tables. This read-only test fails if no complete identity can be observed; the default unit test run skips it. Set `CVA_AUTO_NETWORK=1` when running `node scripts/adaptive-smoke-core.mjs <core>` to exercise automatic network identity and persistent reuse across real core restarts. These checks do not change routes, system proxy settings or TUN.

For native application tests, prepare the bundled resources and a core for the host architecture. For example, on Windows x64:

```sh
node scripts/adaptive-release.mjs prepare x86_64-pc-windows-msvc
pnpm web:build
cargo test --locked -p clash-verge --lib --features split-desktop adaptive
```

Substitute a native target from the release guide on other systems. Build frontend assets before Rust tests because the Tauri build reads the frontend distribution. The tests cover configuration generation, explicit node selection and applicable platform-specific preflight behavior. Passing unit tests does not imply a successful graphical launch.

## Build and artifact verification

Run **Adaptive cross-platform release** with `target=all` and `create_draft=false`. It builds all seven target architectures and their documented package formats. Windows ARM64 and Linux ARMv7 are cross-compiled. Native application tests run on Windows x64, both macOS architectures and Linux x64/ARM64. A single-target diagnostic skips the full release checks and cannot create a draft.

The packaging script records the source commit, version, executable architectures and SHA-256 values. It reopens portable archives and checks the actual application, core, GeoData and portable marker. The final workflow job independently downloads all target artifacts and checks that none are missing or mixed between source revisions.

A workflow configuration is not a test result. The successful run URL, source commit and artifact hashes identify the release that was actually checked. With `create_draft=true`, the last job creates an unpublished draft and uploads the verified files. Complete package acceptance before manually publishing the draft.

## Hosted package acceptance

Run **Adaptive package acceptance** with the numeric release workflow run ID and `target=all`. Use a single target for diagnosis only. The workflow checks the triggering repository, workflow path, main branch, commit, target, version and hashes. It downloads the existing artifacts without rebuilding them. The Windows host running a daily client is never used for installation tests.

- The packaged core runs against temporary loopback DNS, origin, HTTP CONNECT and unused proxy fixtures. A successful run requires both DIRECT and the selected proxy, race and cache decisions, reuse after restart, separate network labels, invalidation when the selected proxy endpoint changes, exactly one delivery per request and no attempts through the unused proxy.
- Windows x64 additionally exercises Wintun with a dedicated benchmark subnet on the hosted VM. The test checks the TUN ingress, explicitly disables TUN before exit and compares routes, adapters, DNS and system proxy settings with the baseline. Use `run_id=core` to diagnose this test directly from source. That diagnostic cannot certify a package.
- On native runners the test launches the portable application and checks its own runtime configuration, mixed port and a loopback HTTP response. It then repeats the launch for the NSIS installation, the application copied from the DMG, or the DEB installed using APT. It checks NSIS uninstallation, macOS signing, Debian package removal, RPM digests and both Linux package payloads.
- The portable restart test seeds a synthetic saved profile in the disposable runner's portable directory. It launches the desktop twice with the same data, checks routing through a local HTTP CONNECT node, and requires the decision to change from `race` to `disk-cache`. It explicitly syncs the core before terminating the process tree. This checks the desktop startup path and saved configuration without clicking controls or testing the normal quit action.
- Windows ARM64 uses a hosted ARM64 machine for package acceptance. Linux ARMv7 runs the core through QEMU user emulation and checks both Linux package payloads. It has no desktop startup or package manager installation test. RPM verification covers metadata and extracted contents only. The launcher test terminates its own process tree and does not prove graceful shutdown or visual rendering.

Preserve both workflow links. Verify each published file against the accepted checksums. A new binary requires a fresh acceptance run.

## Manual application acceptance

Run in a disposable VM or another isolated test environment first. Do not install over a daily Clash installation. Record the exact archive, version, source commit, operating system and CPU architecture.

1. Test the portable package and installer separately. Fully extract the portable archive into a writable directory and retain `portable.flag`. Confirm that portable data stays in the documented location and installed data uses the independent application identity.
2. Start with system proxy and TUN off. Import a test subscription and explicitly select one supported static node in Adaptive mode. Use the configured mixed port to send new requests from a test application.
3. Check that each adaptive connection chooses only DIRECT or the selected node. No unselected NAT, fallback or automatic-group node may receive application traffic.
4. Leave ChatGPT/OpenAI pinning enabled for a live-service test. Pinned connections may display the selected node directly, without an adaptive race. A successful fixture test does not establish that the chosen provider can reach ChatGPT.
5. Change the selected node and create new connections. Switch among rule, global, direct and adaptive modes, then restart the client. Check the restored selection and original subscription behavior. Existing connections retain their earlier routing decision and must be evaluated separately.
6. Verify that the installer and uninstaller preserve the upstream client's files, settings, services and shortcuts. After uninstalling this fork, start the daily client and check its ordinary operation.

### Persistent learning

In the Adaptive dialog, enable **Remember learned routes after restart**. With an active node, the switch saves immediately; otherwise choose a node and confirm any prompt. Persistence is off by default. Leave the optional network label empty for automatic identity, or assign an additional label when testing different environments that share a gateway identity. For an active node, save a label edit with **Apply network label**.

1. Keep the same subscription, selected node and label. Request an unpinned test host, then open a new connection to it. The connection details show `race` or `tls-probe` for a comparison and `cache` for a memory hit.
2. Exit normally and restart from the same writable data directory within 24 hours. A new connection to the original host should show **Restored learned route** (`disk-cache`) once the gateway identity is available. Later connections can show `cache`. Pinned ChatGPT/OpenAI requests bypass learning and are unsuitable for this check.
3. Change networks, or change only the additional label and apply it. The first connection to the test host should compare paths again. Return to the original network/label to check independent reuse.
4. Change the selected node, its credentials or its subscription. Saved choices from the old configuration must not be reused. Disable persistence to return to memory-only learning.

Disk records expire after 24 hours; an in-memory choice is compared again after ten minutes. The disk cache has at most 4,096 slots and may evict a colliding record earlier. Missing gateway neighbor data, IPv6-only access and interfaces without a usable MAC disable reuse until a complete automatic identity is available. Labels add isolation but cannot bypass that requirement. A normal exit waits briefly for queued writes; forced termination can lose the newest updates. The package launch smoke test terminates its own process tree and does not certify the GUI's graceful-exit path.

Use controlled local endpoints to count deliveries when checking the connection-race behavior. An application response by itself does not prove that another endpoint received no duplicate request.

## TUN acceptance

Test TUN only in the isolated environment. This distribution has no privileged system service. Windows requires an elevated application launch. Unix currently requires root, which may be restricted by the graphical desktop environment and has not been validated on every supported desktop.

Check actual TUN ingress in the connection records, DNS behavior, DIRECT and selected-node routing, TUN disable/re-enable, restart with TUN saved as enabled, and cleanup after normal exit. Compare the test machine's adapters and routing tables before and after. Do not infer successful interception from a highlighted switch alone.

Root-created Unix portable data can require restoring ownership before use as an ordinary user. The application does not recursively change ownership. Record failures in that flow rather than treating a successful cross-build as proof of TUN compatibility.

## Historical Windows VM evidence

The earlier package `ClashVerge-Adaptive-TUN-Test-20261213.zip` had a separate isolated Windows VM test covering real TUN interception, fake-IP DNS, mode changes, restart and single application delivery. Those results apply to the earlier package's exact executable hashes.

That package predates the cross-platform release packaging, installer isolation and portable-layout changes in this repository. Its results do not certify the current release executable, newly produced installers, Linux, macOS, real subscriptions, online ChatGPT availability or performance improvements. Current release acceptance needs evidence from the current artifacts.

When reporting a failure, provide the release/run URL, archive name, OS/architecture, selected protocol, mode, TUN state, time and affected host. Remove subscription URLs, passwords, controller secrets and unrelated browsing history from public logs.
