# Clash Verge Adaptive

A community fork of [Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev) with a bundled, modified [Mihomo](https://github.com/MetaCubeX/mihomo) core. This project is independent of both upstream teams.

自适应分流只在 **DIRECT（直连）和你明确选择的一个节点**之间选择。不会扫描订阅中的其他节点，也不会自动切到未选的 NAT 节点。

[下载正式版](https://github.com/allexxex/clash-verge-adaptive/releases/latest) · [完整指南](docs/USAGE.md) · [同步故障排查](docs/USAGE.md#同步故障排查) · [自适应订阅网站](https://github.com/allexxex/adaptive-subscription) · [Windows 规则管理器](https://github.com/allexxex/adaptive-rule-manager)

## 快速上手

**只在电脑上用，做完第 1 步即可。** 想让手机也用上电脑学到的规则，再做第 2、3 步。独立规则管理器按需安装。

### 1. 让电脑开始学习

1. [下载自适应版](https://github.com/allexxex/clash-verge-adaptive/releases/latest)。Windows Intel / AMD 电脑通常选 `x64-setup.exe`。0.1.0 至 0.1.2 用户先备份配置，退出旧版并覆盖安装一次，之后可在首页点「检查更新」。
2. 在「订阅」粘贴**原机场订阅地址**，点「导入」并选中它。打开「代理 → 自适应」，点「全部测速」，再点一个可用节点。阅读探测提示后确认启用。
3. 打开「系统代理」，访问几个网站，在「连接」看新连接走的是直连还是所选节点。学习结果默认重启后保留，复测周期默认「永久」。

### 2. 让电脑自动上传规则

1. 登录管理员提供的订阅网站，或先[自行部署](https://github.com/allexxex/adaptive-subscription)。从「概览」复制**网站基址**，在「我的订阅 → 查看桌面密钥」取出两把密钥。
2. 回到 Clash 的「代理 → 自适应 → 本地规则发布器」，点「开启本机服务 → 打开管理页」。在「发布设置」填基址，**按名称**粘贴写入密钥和读取密钥，勾「开启定时上传」并保存。
3. 在「确认共享范围」核对网络和节点，勾选确认并点「授权当前环境」。有可分享的规则后，点「立即上传规则」，到网站「概览 → 刷新状态」核对同步时间和规则数。

保持 Clash 和本机服务运行，默认每 5 分钟同步一次。可以关闭管理页，无需手动上传文件。

### 3. 让手机或另一台电脑使用规则

在同一账号的「我的订阅」粘贴原机场 HTTPS 订阅地址，点「生成订阅」。选客户端后复制链接或扫码，开启客户端自动更新，建议每 60 分钟一次。**学习电脑继续使用原机场订阅。**

| 接收端 | 如何导入 |
| --- | --- |
| Clash / Mihomo | 添加远程订阅，切到「规则」模式，在「手选代理组」选真实节点。停在 `REJECT` 会拒绝代理连接。 |
| Shadowrocket（小火箭） | 在首页「＋ → Subscribe」添加「1 节点订阅」。再到「配置 → ＋」添加并选中「2 远程规则」，全局路由选「配置」。两项分别开更新。 |
| sing-box | 添加远程配置，导入 JSON 链接，按提示允许 VPN。更新后核对所选节点。 |

生成订阅会让网站读取并加密保存原机场地址。仅使用可信站点，勿分享订阅链接、二维码或密钥。想让原地址只留在本机，可用[本地导出](docs/USAGE.md#仅在本机导出)。

### 怎么确认同步成功？

- **网站看时间**　「定时上传已开启」只说明任务已启用。以「概览」中的最近同步成功时间和规则数为准。规则没变时，版本号可以不变。
- **接收端看出口**　刷新订阅或远程配置，重新连接网站，检查实际出口。「同步状态（仅展示）」可核对用户 ID 和时间，不能当代理节点用。
- **想改一条规则**　Windows 可打开[独立规则管理器](https://github.com/allexxex/adaptive-rule-manager/releases/latest)，在「连接记录」选目标，点「为此目标设置规则」，选「直连」或「代理」并保存。用新连接验证。可分享的手动规则需指定完整域名、TCP 端口、所有程序和永久有效。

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

## 使用注意事项

1. 便携包需要完整解压到可写的新目录，不要覆盖原版 Clash。
2. 保持 ChatGPT/OpenAI 固定走所选代理的选项开启。这些连接直接显示所选代理属于预期行为。
3. 日常使用时只让一个代理客户端控制系统代理或 TUN。自适应版使用独立配置目录，但两个客户端同时接管系统网络仍会相互影响。
4. 本发行版不安装或管理原版 Clash 服务。TUN 需要管理员权限。普通代理可在未提权状态下使用。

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
