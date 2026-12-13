# Source provenance

Clash Verge Adaptive is an independent derivative maintained at https://github.com/allexxex/clash-verge-adaptive.

The GUI baseline is Clash Verge Rev commit 41f347eddc79ea70828b05427bbc0482585995a6. Its Git history is retained. The original project is https://github.com/clash-verge-rev/clash-verge-rev.

The complete modified core source is included in core/, based on local Mihomo development commit 7b8aaeacc5e9ad915397189c19cde4ca3019a7a5. The original project is https://github.com/MetaCubeX/mihomo. The module path is retained to preserve internal Go imports. Release builds compile this tree directly, rather than downloading an unmodified Mihomo binary.

Fork changes include a per-destination TCP fallback selector, explicit selection of one proxy alongside DIRECT, optional isolated TLS probes, connection decision reporting, desktop mode integration, private sidecar operation, portable layouts, and independently named packages. The optional publisher exports rule-only Mihomo and Shadowrocket artifacts. The Go origin and the separately maintained Cloudflare website are alternative deployment targets.

The website was extracted from `cloudflare/` at commit `5d615f3516b0035fe1ee9ca3d60047ff185158e4` into [adaptive-subscription](https://github.com/allexxex/adaptive-subscription). Its account management, deployment and release history now belong to that repository. Historical client tags retain the original Worker source. The standalone Windows manager is maintained in [adaptive-rule-manager](https://github.com/allexxex/adaptive-rule-manager); this repository retains the corresponding core integration.

Both projects are distributed under GPL-3.0. Existing copyright and license notices remain in the source. See the root LICENSE and core/LICENSE. Third-party dependencies remain governed by their respective licenses. Data resources are downloaded only from the sources recorded by the release preparation script and checked against its SHA-256 lock.

This is a development prerelease. Package manifests identify the source commit, platform, artifact sizes and checksums. Build/test results are recorded by the release workflow. Builds, unit tests, installer tests and live network tests are separate claims and must be reported separately.
