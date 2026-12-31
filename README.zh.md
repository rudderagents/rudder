<p align="right"><a href="README.md">English</a> · <b>中文</b></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.png">
    <img alt="Rudder" src="docs/assets/logo-light.png" width="96" height="96">
  </picture>
</p>

<h1 align="center">Rudder</h1>

<p align="center"><b>100% 原生 SwiftUI 打造的编码 Agent 驾驶舱 —— 从 Mac 到 Apple Watch。</b></p>

<p align="center">告别 Electron 内存暴涨 · 局域网与 Tailscale 直连不靠云端 · 账号可选 · 端到端加密</p>

<p align="center">
  <a href="LICENSE"><img alt="许可证：Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-2ea44f?style=flat-square"></a>
  <a href="https://rudderagents.com/mac/Rudder.dmg"><img alt="Mac App：macOS 14+" src="https://img.shields.io/badge/Mac%20App-macOS%2014%2B-111111?style=flat-square"></a>
  <a href="https://apps.apple.com/app/id6827806916"><img alt="iPhone：App Store" src="https://img.shields.io/badge/iPhone-App%20Store-0d96f6?style=flat-square"></a>
  <a href="#下载客户端"><img alt="Homebrew：rudderagents/tap" src="https://img.shields.io/badge/homebrew-rudderagents%2Ftap-f9d094?style=flat-square"></a>
  <a href="https://rudderagents.com/zh/"><img alt="官网：rudderagents.com" src="https://img.shields.io/badge/website-rudderagents.com-3ee0a6?style=flat-square"></a>
</p>

<p align="center">
  <img alt="Rudder：原生 Mac 工作区与 iPhone 伴侣，随时接续你的编码 Agent" src="docs/assets/hero-zh.webp" width="100%">
</p>

<p align="center">
  <a href="#下载客户端">下载客户端</a> ·
  <a href="#核心功能">核心功能</a> ·
  <a href="#支持的编码-agent">支持的 Agent</a> ·
  <a href="#命令行安装与使用">命令行</a> ·
  <a href="#安全">安全</a> ·
  <a href="#代码签名政策">代码签名政策</a> ·
  <a href="https://rudderagents.com/zh/privacy/">隐私政策</a> ·
  <a href="#许可证">许可证</a>
</p>

Rudder 让你在原生 **Mac** 工作区和 **iPhone** 上运行、审阅并继续操控电脑里的编码 Agent。本仓库存放开源的电脑端组件——`rudder` 守护进程、Rust 启动器，以及各端共用的通信协议。

各编码 Agent 仍通过你已在电脑上安装的官方命令行工具运行，按各自设置连接模型服务商。会话记录保存在电脑本地；你在手机上查看的对话和文件会经加密传输。

### 为什么坚持原生？

- **100% 原生 SwiftUI & AppKit**：Mac 三栏工作区、iPhone、iPad 与 Apple Watch 秒开秒恢复，告别 Electron 内存暴涨与 WebView 切后台重连转圈。
- **局域网与 Tailscale 直连零云依赖**：本地证书指纹配对无需账号、无需云端签发令牌，即使云端中继故障，直连链路依然在线。
- **Apple Watch 与锁屏 Face ID 审批**：在手腕和锁屏直接批准命令、回答 Agent 提问，并支持按住语音回复与 3 秒撤回确认。

## 下载客户端

<table width="100%">
  <tr>
    <th width="33%" align="center">iPhone 与 Apple Watch</th>
    <th width="34%" align="center">Mac App（免费 · 已公证）</th>
    <th width="33%" align="center">Android 与命令行端</th>
  </tr>
  <tr>
    <td align="center" valign="top">
      <a href="https://apps.apple.com/app/id6827806916">
        <img src="docs/assets/qr-app-store.png" width="144" height="144" alt="扫码在 App Store 下载 Rudder">
      </a>
      <br>
      <sub>相机扫码下载</sub>
      <br><br>
      <a href="https://apps.apple.com/app/id6827806916">
        <img src="docs/assets/badge-app-store-zh.svg" height="44" alt="在 App Store 下载">
      </a>
      <br>
      <sub>iOS 17+ · 局域网与 Tailscale 直连免费</sub>
    </td>
    <td align="center" valign="top">
      <br>
      <a href="https://rudderagents.com/mac/Rudder.dmg">
        <img alt="下载 Rudder for Mac (.dmg)" src="https://img.shields.io/badge/下载-Rudder.dmg-3ee0a6?style=for-the-badge&logo=apple&logoColor=111111">
      </a>
      <br><br>
      <sub>官网直链下载 · <a href="https://github.com/rudderagents/rudder/releases">版本说明</a></sub>
      <br><br>
      <code>brew install --cask rudderagents/tap/rudder</code>
      <br><br>
      <sub>macOS 14+ · 通用支持 Apple 芯片与 Intel<br>内置后台守护进程 · Sparkle 自动更新</sub>
    </td>
    <td align="center" valign="top">
      <br>
      <b>Android</b><br>
      <a href="https://play.google.com/store/apps/details?id=com.zysuccess.rudder">Google Play</a><br>
      <sub>Android 10+ · 局域网与 Tailscale 直连免费</sub>
      <br><br>
      <b>命令行端（Homebrew · macOS 与 Linux）</b><br>
      <code>brew install rudderagents/tap/rudder</code><br>
      <sub>macOS 13+ 与 Linux x64 / arm64 · Windows 见下文</sub>
      <br><br>
      <sub><a href="#命令行安装与使用">查看命令行安装与使用 →</a></sub>
    </td>
  </tr>
</table>

> **仓库范围。** 本仓库仅以 [Apache License 2.0](#许可证) 开源电脑端守护进程（`daemon/`）、启动器（`crates/rudder-launcher/`）和协议定义（`daemon/src/protocol.ts`、`protocol/swift/`，即 Swift 包 `RudderProtocol`）。**Mac 版 Rudder**（免费闭源客户端，经 Apple Developer ID 签名与公证，可从 [`rudderagents.com/mac/Rudder.dmg`](https://rudderagents.com/mac/Rudder.dmg) 或 [GitHub Releases](https://github.com/rudderagents/rudder/releases) 下载）、**iPhone / Apple Watch** App、**Android** App、中继服务和推送网关单独分发。守护进程发起的全部外连见 [NETWORK.md](NETWORK.md)。
>
> **免费与 Pro。** 局域网和 Tailscale 直连免费，支持最多 3 台电脑、同时运行 3 个会话。**Rudder Pro** 提供端到端加密出门中继，离开电脑也能查看进度、回复 Agent、批准操作，省去自行配置远程网络的步骤，并支持最多 10 台电脑、更多同时运行的会话及更多主题与图标。

## 核心功能

### 原生 Mac 三栏工作区

三栏浮岛布局，并行管理多项目多会话，同屏呈现执行步骤、语法高亮代码与本轮改动摘要。深色与浅色外观自动跟随系统设置。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/mac-workspace-zh-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/mac-workspace-zh.webp">
    <img alt="Rudder Mac 版三栏工作区，显示多项目会话、执行步骤与本轮改动摘要" src="docs/assets/mac-workspace-zh.webp" width="100%">
  </picture>
</p>

### 代码差异审阅与行内批注

在会话旁直接对比语法高亮差异，就地添加行内意见并一键发回对话，无需切换窗口。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/mac-diff-zh-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/mac-diff-zh.webp">
    <img alt="Rudder Mac 版代码差异审阅面板与正在进行的会话" src="docs/assets/mac-diff-zh.webp" width="100%">
  </picture>
</p>

### iPhone 实时跟进与锁屏审批

<p align="center">
  <img alt="在 iPhone 会话或锁屏上查看命令摘要并批准或拒绝" src="docs/assets/feature-approve-zh.webp" width="100%">
</p>

编码 Agent 要执行命令或改文件时，请求会出现在对话里、锁屏上和灵动岛里。批准、本会话总是允许、拒绝，或者接着聊。

### ⌘K 全局跳转、菜单栏与模型额度仪表盘

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      <img alt="使用 Command-K 全局跳转，在菜单栏随时掌握进度与快捷审批" src="docs/assets/mac-command-zh.webp" width="100%">
      <p align="center"><sub>⌘K 秒搜会话与文件，不切换主窗也能在菜单栏快速审批。</sub></p>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/mac-stats-zh-light.webp">
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/mac-stats-zh.webp">
        <img alt="模型额度进度、每日用量趋势与本机负载仪表盘" src="docs/assets/mac-stats-zh.webp" width="100%">
      </picture>
      <p align="center"><sub>模型额度、每日用量趋势与本机负载，一屏尽览。</sub></p>
    </td>
  </tr>
</table>

### 零配置配对与端到端加密中继

<p align="center">
  <img alt="出门在外，中继只转发端到端加密的密文" src="docs/assets/feature-relay-zh.webp" width="100%">
</p>

在局域网或 Tailscale tailnet 里，手机会自动发现电脑（`_rudder._tcp`）并直连（`https`/`wss`，端口 `7749`，App 按指纹钉住自签证书）。支持 6 位码配对（120 秒内有效）或扫一次性二维码。账号是可选的：运行 `rudder login` 只是把这台电脑加入账号，便于在其他已登录设备上找到。

无法直连时，**Rudder Pro** 通过官方中继查看和回复会话，数据另有一层端到端加密（Noise，密钥来自你的配对），中继只转发它解不开的密文。详见 [NETWORK.md](NETWORK.md)。

## 支持的编码 Agent

| 支持层级 | 列表 |
|---|---|
| **已接入（11）** | Claude Code · Codex · Grok · GitHub Copilot · opencode · Kimi · Antigravity · goose · CodeBuddy Code · MiMo Code · ZCode |
| **实验性支持（6）** | Cursor · Gemini CLI · Qwen Code · DeepSeek Harness · MiniMax Code *（ACP）* · pi *（原生 RPC）* |

请先在电脑上安装并登录对应 Agent；可用性与功能取决于其版本。

<sub>Rudder 是独立开发的产品，与上述各家公司没有关联，也不提供任何模型。相关名称和商标归各自所有者所有。</sub>

## 命令行安装与使用

> 在 Mac 上，**Rudder 桌面 App** 已内置守护进程并自动启动。仅在需要纯命令行模式、Linux 或 Windows 时安装下方 CLI。

### 按平台安装

- **macOS（纯命令行）**：
  ```sh
  brew install rudderagents/tap/rudder
  rudder
  ```
  适用于 macOS 13（Ventura）或更高版本。Homebrew 会为 Apple 芯片或 Intel 处理器选择对应的已签名、公证的安装包。
- **Linux**：可通过 Homebrew 安装（`brew install rudderagents/tap/rudder`，支持 Linux x64 / arm64），也可在[发布文件列表](https://github.com/rudderagents/homebrew-tap/releases)下载对应压缩包或从本仓库构建。从源码或二进制启动时，保持运行终端或用自行配置的服务管理器托管。
- **Windows**：Windows x64 和 arm64 安装包（启动器 `rudder.exe` 与种子运行时 `runtime\rudder.exe`）直接在本公开仓库的 GitHub Actions（`.github/workflows/windows.yml`）中构建。正式签名的 Windows 发布包将在 SignPath Foundation 审核通过后上线（详见[代码签名政策](#代码签名政策)）。安装后，可使用 `rudder install`、`rudder status` 和 `rudder uninstall` 管理登录时启动的计划任务。

### 常用命令

```sh
rudder                       # 在当前终端运行，打开配对窗口并显示二维码
rudder login                 # 把这台电脑加入你的 Rudder 账号（打印一个链接，在已登录的设备上确认）
rudder logout                # 从账号里移除这台电脑；已配对的手机仍可正常使用
rudder pair                  # 打开 10 分钟配对窗口并显示新的配对二维码（仅本机）
rudder devices               # 列出已配对的手机
rudder devices revoke NAME   # 断开某台手机；它需要重新配对
rudder relay on|off          # 是否使用官方中继（默认：开）
rudder attach ID [--now]     # 在本终端接续一个手机会话
rudder --version
```

如果守护进程已在运行，`rudder` 会直接显示新的配对二维码，不会重复启动。配对窗口开 10 分钟，或直到有手机配对成功；6 位码 120 秒内有效（输错 3 次作废），二维码一次性有效。

<details>
<summary><b>macOS 后台模式（LaunchAgent）、文件位置与升级</b></summary>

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

`rudder install` 会把登录 shell 的 `PATH` 写进 plist，确保 LaunchAgent 找到你的命令行工具。用 Homebrew 安装时，plist 运行的是稳定链接（Apple 芯片上是 `/opt/homebrew/bin/rudder`，Intel 上是 `/usr/local/bin/rudder`），升级后仍然有效。再次运行 `rudder install` 即可加载新版本。

```sh
brew upgrade rudder && rudder install                  # 升级（让后台模式切到新二进制）
rudder uninstall --purge && brew uninstall rudder      # 全部移除
```

</details>

<details>
<summary><b>固定接口与脚本配对（<code>rudder pair --json</code>）</b></summary>

Mac 版 Rudder 和脚本依赖以下名称，在 1.x 内保持稳定。

| 接口 | 固定值 |
|---|---|
| LaunchAgent 标签 | `com.zysuccess.rudderd` |
| 数据目录 | `~/Library/Application Support/Rudder/`，可用 `RUDDER_HOME` 覆盖 |
| 本机 socket | `$RUDDER_HOME/rudder.sock`，仅所有者可访问。Windows 使用 `rudder-local.json` |
| 默认端口 | `7749`，可用 `RUDDER_PORT` 覆盖 |

每个数据目录只由一个守护进程服务。若 socket 能连上但 3 秒内没有应答，命令会报错并以状态码 1 退出。

`rudder pair --json` 成功时向标准输出写一行 JSON，包含 `url`、`expiresAt`（Unix 毫秒时间戳）和 `machine`，以状态码 0 退出。失败时向标准错误写一行，标准输出为空，以状态码 1 退出。

</details>

<details>
<summary><b>关闭网络功能</b></summary>

| 变量 | 效果 |
|---|---|
| `RUDDER_RELAY=off`（或 `rudder relay off`） | 不创建中继密钥，也不向外连接中继 |
| `RUDDER_PUSH_GATEWAY=off` | 不发送锁屏通知 |
| `RUDDER_UPDATE_CHECK=off` | 关闭更新检查 |

已加入 Rudder 账号的电脑仍会连接账号服务。运行 `rudder logout` 可将电脑移出账号。

</details>

### 校验二进制

<details>
<summary><b>展开 SHA-256、Developer ID 签名与公证校验命令</b></summary>

每次 CLI 发布都会列出归档以及其中二进制的 SHA-256。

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

校验 Mac App DMG（`Rudder-1.0.0-mac.dmg`）：

```sh
shasum -a 256 Rudder-1.0.0-mac.dmg
spctl --assess -vv --type open --context context:primary-signature Rudder-1.0.0-mac.dmg
```

唯一的 CLI entitlement 是 `com.apple.security.cs.allow-jit`（[packaging/macos/rudder.entitlements](packaging/macos/rudder.entitlements)），JavaScriptCore 在 hardened runtime 下需要靠它全速运行。每次 CLI 发布在 tap 仓（`rudderagents/homebrew-tap`，tag `rudder-v<version>`）上的二进制对应本仓库源码 tag `v<version>`。

</details>

<details>
<summary><b>从源码构建（Bun 守护进程与 Swift 协议包）</b></summary>

需要在 macOS 上安装 [Bun](https://bun.sh)（按 Bun 1.4 开发）。

```sh
cd daemon
bun install
bun run check                 # typecheck + lint + 测试
bun run src/main.ts           # 与 `rudder` 相同，从这份检出运行
RUDDER_SIGN_IDENTITY=- bun run build    # daemon/dist/ 下的单文件二进制，临时签名（未公证）
```

从仓库根目录测试 Swift 协议包：

```sh
swift test --package-path protocol/swift
```

</details>

## 贡献

请见 [CONTRIBUTING.md](CONTRIBUTING.md)。外来补丁需附带 Developer Certificate of Origin（`git commit -s`），并在 Apache License 2.0 下授权给本项目。

## 代码签名政策

macOS 发布包使用 Apple Developer ID（`Team ID: RU6YBAV7ZA`）签名并通过 Apple 公证。Windows 二进制在 GitHub Actions（`.github/workflows/windows.yml`）中构建；正在申请接入 SignPath Foundation，未签名的 CI 产物不会作为签名版本分发。签名范围、团队角色与校验方式见 [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md)，隐私条款见[隐私政策](https://rudderagents.com/zh/privacy/)，守护进程的全部外连见 [NETWORK.md](NETWORK.md)。

## 安全

请在本仓库的 **Security** 页选择 **Report a vulnerability** 私下提交漏洞报告。详情见 [SECURITY.md](SECURITY.md)。

## 许可证

守护进程、启动器和协议使用 **Apache License, Version 2.0**（`Apache-2.0`）。完整条款见 [LICENSE](LICENSE)。

“Rudder” 及 Rudder 标识是 Yu Zhu 的商标；本许可证不授予商标权。

发布包随附 Bun 及其链接库的第三方许可证，见包内 `THIRD_PARTY_NOTICES` 或 [packaging/notices](packaging/notices)。

## 星标历史

[![Star History Chart](https://api.star-history.com/svg?repos=rudderagents/rudder&type=Date)](https://www.star-history.com/#rudderagents/rudder&Date)
