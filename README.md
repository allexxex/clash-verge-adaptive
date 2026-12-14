# Clash Verge Adaptive

A community fork of [Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev) with a bundled, modified [Mihomo](https://github.com/MetaCubeX/mihomo) core. This project is independent of both upstream teams.

自适应分流只在 **DIRECT（直连）和你明确选择的一个节点**之间选择。不会扫描订阅中的其他节点，也不会自动切到未选的 NAT 节点。

[下载正式版](https://github.com/allexxex/clash-verge-adaptive/releases/latest) · [安装和使用](docs/USAGE.md) · [自适应订阅网站](https://github.com/allexxex/adaptive-subscription) · [Windows 规则管理器](https://github.com/allexxex/adaptive-rule-manager)

## 在不同设备间同步规则

1. 在学习电脑上安装对应系统的客户端。导入原机场订阅，选择「自适应」和一个可用节点，开启学习持久化。复测周期选择「永久」，已保存的结果就不会按时间到期。
2. 在「自适应」的「本地规则发布器」中选择「开启本机服务 → 打开管理页」，绑定网络和节点。填入[自适应订阅网站](https://github.com/allexxex/adaptive-subscription)中自己账号的站点地址与读写密钥，授权当前环境，勾选「开启定时上传」并保存。保持客户端运行，有可分享的规则后就会自动上传，无需到网站提交文件。想马上验证，可点「立即上传规则」。可选用[独立规则管理器](https://github.com/allexxex/adaptive-rule-manager/releases)检查出口和修改本机规则。
3. 在接收端登录网站，选择「规则订阅 → 导入原机场订阅」。浏览器在本地生成引用原机场和个人规则的 Mihomo 配置。导入后手选节点，节点与规则各自定时更新。小火箭分别导入节点订阅和远程配置。配置含私密链接，请勿分享。

**查看同步状态**　新版站点提供独立的「同步状态（仅展示）」组，显示同步用户 ID、最近成功的北京时间和规则版本。已有 Mihomo 用户需要重新合并接入示例或导出配置。小火箭可另加状态订阅。请保留原机场和手选节点，不要选用展示项。[操作与验证](docs/USAGE.md#在节点列表里查看同步状态)

实际代理节点来自原机场。需要保留旧分组、DNS 或脚本时，请先备份，参考[手动合并与发布说明](docs/RULE-PUBLISHING.md)。电脑关机后，其他设备仍可获取最后一次成功上传的规则。

## Adaptive rule subscriptions

The optional [adaptive subscription website](https://github.com/allexxex/adaptive-subscription) is a separate project with its own releases. It serves routing decisions through private subscription URLs and supports separate user accounts. The [self-hosted Go origin](docs/RULE-PUBLISHING.md) remains a single-publisher alternative. Keep your existing node subscription and manually selected exit on each device. The learning desktop publishes a snapshot after local approval. Clients can poll the same private rule links for updates. Do not share read URLs or use a desktop's direct exceptions on an unrelated network.

On Windows, macOS or Linux, open the Adaptive dialog and enable the local publisher. Open its dashboard, then bind the network and selected node before authorizing uploads. The [rebuild instructions](docs/RULES-REBUILD.md) cover the bundled core and desktop. Shadowrocket links and response formats have automated coverage. Background refresh still needs an iPhone test.

## Downloads

[Releases](https://github.com/allexxex/clash-verge-adaptive/releases) contains published packages. A successful build alone does not establish that an operating system, proxy protocol or Internet service works correctly. Read each release's test results and limitations before upgrading.

The [Windows rule manager](https://github.com/allexxex/adaptive-rule-manager) and [subscription website](https://github.com/allexxex/adaptive-subscription) have separate repositories and downloads. The manager connects to a compatible local Adaptive core; the website receives the desktop publisher's rule snapshots. Neither project bundles a second Clash installation.

See the [build and release guide](docs/BUILD-AND-RELEASE.md), [test procedure](ADAPTIVE-TESTING.md) and [bundled data notices](docs/BUILD-RESOURCE-NOTICES.md).

The release pipeline targets the platforms distributed by upstream.

| System | Architectures | Installer | Additional download |
| --- | --- | --- | --- |
| Windows | x64, ARM64 | NSIS setup .exe | Fixed WebView2 setup .exe |
| macOS | Intel, Apple Silicon | .dmg | .app.tar.gz |
| Linux | x64, ARM64, ARMv7 | .deb | .rpm |

The 14 installation and application packages are accompanied by eight Tauri updater signatures and `latest.json`. See [the signing guide](docs/BUILD-AND-RELEASE.md) for verification. Windows packages lack an Authenticode certificate for the app. macOS applications have ad-hoc signatures and lack Apple notarization.

## 使用

1. 下载与你的系统和 CPU 对应的包。便携包需要完整解压到可写的新目录，不要覆盖原版 Clash。
2. 导入自己的订阅，切换到“自适应”，明确选中一个受支持的具体节点。
3. 保持 ChatGPT/OpenAI 固定走所选代理的选项开启。这些连接直接显示所选代理属于预期行为。
4. 日常使用时只让一个代理客户端控制系统代理或 TUN。自适应版使用独立配置目录，但两个客户端同时接管系统网络仍会相互影响。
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

Upgrading from 0.1.0–0.1.2? Install the matching package from [this fork’s Releases](https://github.com/allexxex/clash-verge-adaptive/releases/latest) once. From 0.1.3, use **Check for updates** in Settings or on the home page. Optional startup and daily checks are off by default. The app fetches the stable release from this repository, verifies the package, filename and version with [the fork’s public key](docs/adaptive-release.pub), and waits for confirmation before installing and restarting. The adaptive core ships with the desktop. Portable builds require manual updates. Provider and routing-rule refresh schedules are independent.

## Source and licensing

The repository includes both the GUI and the corresponding modified core in core/. See [source provenance](docs/SOURCE-PROVENANCE.md), [GPL-3.0](LICENSE) and [Mihomo's license](core/LICENSE). Original authorship and license notices are retained. Bundled data files retain their upstream attribution and licensing.

Please report fork-specific issues here. No endorsement by the upstream authors is implied, and this fork is not an upstream pull request.
