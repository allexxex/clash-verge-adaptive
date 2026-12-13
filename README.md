# Clash Verge Adaptive

A community fork of [Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev) with a bundled, modified [Mihomo](https://github.com/MetaCubeX/mihomo) core. This project is independent of both upstream teams.

自适应分流只在 **DIRECT（直连）和你明确选择的一个节点**之间选择。不会扫描订阅中的其他节点，也不会自动切到未选的 NAT 节点。

## Adaptive rule subscriptions

The optional [adaptive subscription website](https://github.com/allexxex/adaptive-subscription) is a separate project with its own releases. It serves routing decisions through private subscription URLs and supports separate user accounts. The [self-hosted Go origin](docs/RULE-PUBLISHING.md) remains a single-publisher alternative. Keep your existing node subscription and manually selected exit on each device. The learning desktop publishes a snapshot after local approval. Clients can poll the same private rule links for updates. Do not share read URLs or use a desktop's direct exceptions on an unrelated network.

For the Windows rules edition, extract the portable package into a private directory. Run the included publishing enable script, start Adaptive, enable persistent learning and open `rule-publisher/admin.url`. Bind the active environment before publishing. [Rebuild instructions](docs/RULES-REBUILD.md) cover the desktop and core separately. The Shadowrocket configuration has syntax and HTTP coverage only. Actual iOS behavior still requires device testing.

## Downloads

[Releases](https://github.com/allexxex/clash-verge-adaptive/releases) contains published packages. A successful build alone does not establish that an operating system, proxy protocol or Internet service works correctly. Read each release's test results and limitations before upgrading.

The [Windows rule manager](https://github.com/allexxex/adaptive-rule-manager) and [subscription website](https://github.com/allexxex/adaptive-subscription) have separate repositories and downloads. The manager connects to a compatible local Adaptive core; the website receives the desktop publisher's rule snapshots. Neither project bundles a second Clash installation.

See the [build and release guide](docs/BUILD-AND-RELEASE.md), [test procedure](ADAPTIVE-TESTING.md) and [bundled data notices](docs/BUILD-RESOURCE-NOTICES.md).

The release pipeline targets the platforms distributed by upstream.

| System | Architectures | Installer | Portable distribution |
| --- | --- | --- | --- |
| Windows | x64, ARM64 | NSIS setup .exe | .zip |
| macOS | Intel, Apple Silicon | .dmg | application archive |
| Linux | x64, ARM64, ARMv7 | .deb, .rpm | application archive |

Portable packages keep their configuration in the included portable layout. Linux archives still require the platform's GTK/WebKit runtime. Windows requires WebView2. macOS packages without an Apple Developer certificate are not notarized. Do not interpret the target matrix as a record of completed device tests.

## 使用

1. 下载与你的系统和 CPU 对应的包。便携包需要完整解压到可写的新目录，不要覆盖原版 Clash。
2. 导入自己的订阅，切换到“自适应”，明确选中一个受支持的具体节点。
3. 保持 ChatGPT/OpenAI 固定走所选代理的选项开启。这些连接直接显示所选代理属于预期行为。
4. 日常使用时只让一个代理客户端控制系统代理或 TUN。测试版使用独立配置目录，但两个客户端同时接管系统网络仍会相互影响。
5. 本发行版不安装或管理原版 Clash 服务。TUN 需要管理员权限。普通代理可在未提权状态下使用。

仅在自适应模式内启用逐目标 TCP 选择。规则、全局、直连模式保持各自含义。UDP 使用选定节点支持的路径，不参与 TCP 竞争。UI 会拒绝当前实现不支持的节点或组合。不要将旧的自适应全局脚本叠加到本客户端。

## 验证与回退

- 关闭旧网页连接后重新访问国内网站、海外网站和 ChatGPT。在连接页查看新连接的规则、链路与决策。
- 普通自适应连接应出现 VERGE-ADAPTIVE，出口只能是 DIRECT 或所选节点。固定代理规则不参加直连竞争。
- 开启 TUN 后确认新连接的入站为 TUN。验证关开 TUN、保存设置后重启，以及退出后的网络恢复。
- 若要回退，退出本客户端并重新打开原版。不需要替换原版内核或配置。

Historical Windows VM tests for the earlier portable test build exercised real TUN interception, fake-IP DNS, restart and one delivery per application request. They do not certify newly packaged installers, macOS, Linux, real subscriptions or ChatGPT availability. Final package test evidence belongs to the corresponding release.

## Scope

The selector measures connection establishment per domain and port. It does not promise lower end-to-end latency or application success. Optional TLS probes use separate connections and require consent. Business payloads are sent only on the selected connection. See [the core design](core/docs/destination-aware-fallback.md) for supported protocols and limits.

New Adaptive selections remember routes locally by default, with no time limit or scheduled retest. An existing false value, including the RC.2 default, stays disabled. Preferences are saved separately per subscription. Changing only the interval preserves open connections. Set a retest interval to compare paths on the next new connection after that interval. The desktop isolates choices by the observed IPv4 gateway network, subscription, selected node definition and optional network label. When identity or node availability is unknown, the selected node is the fallback. Until forwarding has been demonstrated with verified TLS through the selected node, no new direct probe may start. Legacy direct records require a fresh comparison. HTTP and SOCKS5 use a TLS-only check of www.gstatic.com via the chosen node. See [learning and recovery tests](ADAPTIVE-TESTING.md#persistent-learning).

Automatic application and core updates are disabled for this fork until a dedicated, signed update channel is available. Updates must come from this repository's releases.

## Source and licensing

The repository includes both the GUI and the corresponding modified core in core/. See [source provenance](docs/SOURCE-PROVENANCE.md), [GPL-3.0](LICENSE) and [Mihomo's license](core/LICENSE). Original authorship and license notices are retained. Bundled data files retain their upstream attribution and licensing.

Please report fork-specific issues here. No endorsement by the upstream authors is implied, and this fork is not an upstream pull request.
