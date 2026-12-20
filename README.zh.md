<p align="right"><a href="README.md">English</a> · <b>中文</b></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.png">
    <img alt="Rudder" src="docs/assets/logo-light.png" width="96" height="96">
  </picture>
</p>

<h1 align="center">Rudder</h1>

<p align="center"><b>口袋里的编程助手</b></p>

<p align="center">端到端加密 · 账号可选 · 不追踪</p>

<p align="center">
  <a href="LICENSE"><img alt="许可证：Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-2ea44f?style=flat-square"></a>
  <img alt="公开安装包：macOS 13+" src="https://img.shields.io/badge/package-macOS%2013%2B-111111?style=flat-square">
  <a href="#安装"><img alt="Homebrew" src="https://img.shields.io/badge/homebrew-rudderagents%2Ftap-f9d094?style=flat-square"></a>
</p>

<p align="center">
  <img alt="Rudder：在 iPhone 上跟进、对话、批准电脑上的编程助手" src="docs/assets/hero-zh.png" width="100%">
</p>

<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#工作方式">工作方式</a> ·
  <a href="#使用">使用</a> ·
  <a href="#代码签名政策">代码签名政策</a> ·
  <a href="#安全">安全</a> ·
  <a href="https://rudderagents.com/zh/privacy/">隐私政策</a> ·
  <a href="#许可证">许可证</a>
</p>

Rudder 让你用 iPhone 操控电脑上的编程助手。本仓库存放跑在电脑上的那一部分——`rudder` 守护进程，以及手机与守护进程共用的通信协议。

守护进程启动你已经在用的命令行编程工具，把会话记录保存在电脑上。你在手机上查看的对话和文件会加密传到手机。各编程工具按自身设置连接模型服务商。

## 安装

### Mac

在运行编程智能体的 Mac 上用 Homebrew 安装电脑端程序，再启动配对：

```sh
brew install rudderagents/tap/rudder
rudder
```

公开安装包适用于 macOS 13（Ventura）或更高版本。Homebrew 会为 Apple 芯片或 Intel 处理器选择对应的已签名、公证的安装包。[Rudder 官网](https://rudderagents.com/zh/)列出各平台 App 的下载状态。

### Linux

目前公开的 Homebrew 安装包适用于 macOS。请在[发布文件列表](https://github.com/rudderagents/homebrew-tap/releases)中查看是否已有适合你系统的 Linux 安装包。

### Windows

Windows x64 和 arm64 安装包（启动器 `rudder.exe` 与种子运行时 `runtime\rudder.exe`）直接在本公开仓库的 GitHub Actions（`.github/workflows/windows.yml`）中构建。正式签名的 Windows 发布包将在 SignPath Foundation 审核通过后上线（详见[代码签名政策](#代码签名政策)）。

安装后，可使用 `rudder install`、`rudder status` 和 `rudder uninstall` 管理登录时启动的计划任务。

## 工作方式

<p align="center"><img alt="Mac 上一行命令，装好就能配对" src="docs/assets/feature-install-zh.png" width="100%"></p>

运行 `rudder`（或 `rudder pair`）打开配对窗口。同一 Wi‑Fi 下，Rudder App 会发现这台电脑；点「连接」，输入终端显示的 6 位码。也可以扫二维码。登录 Rudder 账号后，在电脑上运行一次 `rudder login`，这台电脑就会出现在账号里所有已登录的设备上。

<p align="center"><img alt="锁屏显示命令摘要，完整命令可在 Rudder 中查看" src="docs/assets/feature-approve-zh.png" width="100%"></p>

编程助手要执行命令或改文件时，请求会出现在对话里、锁屏上和灵动岛里。批准、拒绝，或者接着聊。

<p align="center"><img alt="出门在外，中继也读不到" src="docs/assets/feature-relay-zh.png" width="100%"></p>

在同一 Wi-Fi 或 Tailscale tailnet 里，手机直连电脑（`https`/`wss`，端口 7749，App 按指纹钉住自签证书）。这两种直连方式都免费。无法直连时，Rudder Pro 可以通过官方中继查看和回复会话，数据另有一层端到端加密（Noise，密钥来自你的配对），中继只转发它解不开的密文。守护进程发起的每个网络连接都写在 [NETWORK.md](NETWORK.md) 里。

> **仓库范围。** 这里只公开电脑端守护进程（`daemon/`）、启动器（`crates/rudder-launcher/`）和协议定义（`daemon/src/protocol.ts`、`protocol/swift/`，即 Swift 包 `RudderProtocol`），许可证为
> [Apache License 2.0](#许可证)。Rudder iOS App、中继服务和推送网关单独分发。守护进程的网络行为见 [NETWORK.md](NETWORK.md)。

## 使用

```sh
rudder                       # 在当前终端运行，打开配对窗口并显示二维码
rudder login                 # 把这台电脑加入你的 Rudder 账号（打印一个链接，在已登录的设备上确认）
rudder logout                # 从账号里移除这台电脑；已配对的手机照常使用
rudder pair                  # 打开 10 分钟配对窗口并显示新的配对码（仅本机）
rudder devices               # 列出已配对的手机
rudder devices revoke NAME   # 断开某台手机；它需要重新配对
rudder relay on|off          # 是否使用官方中继（默认：开）
rudder attach ID [--now]     # 在本终端接续一个手机会话
```

配对窗口开 10 分钟，或直到有手机配对成功。附近的手机会发现这台电脑，用 6 位码配对（120 秒内有效，输错 3 次作废）；二维码也可用，且一次性有效。如果已经有守护进程在跑，`rudder` 会显示它的新配对码，而不会再起一份。账号是可选的：不登录账号，配对照常可用。

Linux 从源码启动时，保持运行 `bun start` 的终端打开，或用自行配置的服务管理器托管并查看状态。已装 Windows 版时，可以用
`rudder install`、`rudder status`、`rudder uninstall` 管理登录时启动的计划任务。

<details>
<summary><b>macOS 后台模式、文件位置和升级</b></summary>

```sh
rudder install               # 注册用户 LaunchAgent：登录时启动，崩溃后重启
rudder status                # 是否已加载、pid、上次退出、PATH 和日志
rudder uninstall [--purge]   # 移除 LaunchAgent（--purge 同时删除数据和日志）
```


| | |
|---|---|
| LaunchAgent 标签 | `com.zysuccess.rudderd` |
| plist | `~/Library/LaunchAgents/com.zysuccess.rudderd.plist` |
| 日志 | `~/Library/Logs/Rudder/com.zysuccess.rudderd.out.log`、`….err.log` |
| 数据 | `~/Library/Application Support/Rudder`（可用 `RUDDER_HOME` 覆盖） |

`rudder install` 会把登录 shell 的 `PATH` 写进 plist，这样 LaunchAgent 才能找到你的命令行编程工具。用 Homebrew 安装时，plist 跑的是稳定链接（Apple 芯片上是 `/opt/homebrew/bin/rudder`，Intel 上是 `/usr/local/bin/rudder`），而不是带版本号的 `Cellar` 路径，所以升级后仍然有效。再跑一次 `rudder install` 会在当前二进制上重新加载服务。

```sh
brew upgrade rudder && rudder install                  # 升级（让后台模式切到新二进制）
rudder uninstall --purge && brew uninstall rudder      # 全部移除
```

`rudder uninstall` 只去掉 LaunchAgent；除非加 `--purge` 或执行 `brew uninstall`，数据、配对记录和 Homebrew 包都会保留。

</details>

### 固定接口

这些名称在 1.x 内保持稳定，供桌面 App 和脚本使用。

| 接口 | 固定值 |
|---|---|
| LaunchAgent 标签 | `com.zysuccess.rudderd` |
| 数据目录 | `~/Library/Application Support/Rudder/`，可用 `RUDDER_HOME` 覆盖 |
| 本机 socket | `$RUDDER_HOME/rudder.sock`，仅所有者可访问。Windows 使用 `rudder-local.json` |
| 默认端口 | `7749`，可用 `RUDDER_PORT` 覆盖 |

每个数据目录只由一个守护进程服务。已有守护进程能应答时，再运行 `rudder` 会显示新的配对码并以状态码 0 退出。若 socket 能连上但 3 秒内没有应答，命令会报错并以状态码 1 退出。

脚本可以调用 `rudder pair --json`。成功时向标准输出写一行 JSON，包含 `url`、`expiresAt`（Unix 毫秒时间戳）和 `machine`，以状态码 0 退出。失败时向标准错误写一行，标准输出为空，以状态码 1 退出。

### 关掉网络功能

| 变量 | 效果 |
|---|---|
| `RUDDER_RELAY=off`（或 `rudder relay off`） | 不创建中继密钥，也不向外连接中继 |
| `RUDDER_PUSH_GATEWAY=off` | 不发送锁屏通知 |
| `RUDDER_UPDATE_CHECK=off` | 不每日检查是否有新的 Homebrew 版本 |

这三项分别关闭官方中继、推送和更新检查。已加入 Rudder 账号的电脑仍会连接账号服务。运行 `rudder logout` 可将电脑移出账号。

## 校验二进制

每次发布都会列出两个 `.tar.gz` 以及其中 `rudder` 二进制的 SHA-256。

```sh
# 1. 你下载的归档的校验和（与发布说明 / formula 比对）
shasum -a 256 rudder-1.0.0-darwin-arm64.tar.gz

# 2. 签名：Developer ID、hardened runtime、我们的 Team ID
codesign --verify --strict --verbose=2 "$(which rudder)"
codesign -dv --verbose=4 "$(which rudder)" 2>&1 | grep -E 'Identifier|TeamIdentifier|Authority|flags|Timestamp'
#   Identifier=com.zysuccess.rudder
#   TeamIdentifier=RU6YBAV7ZA
#   flags=0x10000(runtime)

# 3. 公证（裸二进制不能 staple 票据；Gatekeeper 会向 Apple 的服务器查询）
spctl --assess -vv --type open --context context:primary-signature "$(which rudder)"
#   expected: accepted, source=Notarized Developer ID
```

唯一的 entitlement 是 `com.apple.security.cs.allow-jit`（[packaging/macos/rudder.entitlements](packaging/macos/rudder.entitlements)），JavaScriptCore 在 hardened runtime 下要靠它才能全速运行。每次发布都从本仓库的 tag 构建：tap 仓（`rudderagents/homebrew-tap`，tag `rudder-v<version>`）上的二进制对应这里的源码 tag `v<version>`。

## 从源码构建

需要在 macOS 上安装 [Bun](https://bun.sh)（按 Bun 1.4 开发）。

```sh
cd daemon
bun install
bun run check                 # typecheck + lint + 测试
bun run src/main.ts           # 与 `rudder` 相同，从这份检出运行
RUDDER_SIGN_IDENTITY=- bun run build    # daemon/dist/ 下的单文件二进制，临时签名（未公证）
```

从仓库根目录测试 Swift 协议包。

```sh
swift test --package-path protocol/swift
```

## 贡献

请见 [CONTRIBUTING.md](CONTRIBUTING.md)。外来补丁需附带 Developer Certificate of Origin（`git commit -s`），并在 Apache License 2.0 下授权给本项目。

## 代码签名政策

免费代码签名由 [SignPath.io](https://signpath.io/) 提供，签名证书由 [SignPath Foundation](https://signpath.org/) 签发。

macOS 发布包使用 Apple Developer ID（`Team ID: RU6YBAV7ZA`）签名并通过 Apple 公证。Windows 二进制在 GitHub Actions（`.github/workflows/windows.yml`）中构建，正在申请接入 SignPath Foundation；未签名的 CI 产物不会作为签名版本分发。签名范围、团队角色与校验方式见 [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md)，隐私条款见[隐私政策](https://rudderagents.com/zh/privacy/)，守护进程的全部外连见 [NETWORK.md](NETWORK.md)。

## 安全

请在本仓库的 **Security** 页选择 **Report a vulnerability** 私下提交漏洞报告。详情见 [SECURITY.md](SECURITY.md)。

## 许可证

守护进程、启动器和协议使用 **Apache License, Version 2.0**（`Apache-2.0`）。完整条款见 [LICENSE](LICENSE)。

“Rudder” 及 Rudder 标识是 Yu Zhu 的商标；本许可证不授予商标权。

发布包随附 Bun 及其链接库的第三方许可证，见包内 `THIRD_PARTY_NOTICES` 或 [packaging/notices](packaging/notices)。

## 星标历史

[![Star History Chart](https://api.star-history.com/svg?repos=rudderagents/rudder&type=Date)](https://www.star-history.com/#rudderagents/rudder&Date)
