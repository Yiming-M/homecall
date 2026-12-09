# HomeCall

**通过你自己的 Tailscale 网络，与家里进行私密视频通话和对讲。**

[English](README.md)

HomeCall 可以把家里的一台 Mac（下文称*主机 Mac*）变成家庭对讲机。用 iPhone、iPad 或另一台 Mac
呼叫家里时，主机 Mac 会通过扬声器响铃，即使前台没有打开浏览器窗口也会响铃。家里有人接听后，双方就可以
进行音视频通话。**语音对讲**会先响一声提示音，然后你的声音会直接从主机 Mac 的扬声器播出，而它的麦克风
和摄像头保持关闭。任何已配对的设备之间也可以互相呼叫。

一切都只在你的 Mac 和你自己的设备上运行。通话、视频和信令都不会离开你的 [Tailscale](https://tailscale.com)
网络（你的 *tailnet*）：没有 HomeCall 云服务，不用注册账号，也不会向互联网暴露任何内容。唯一的例外是唤醒
iPhone 和 iPad App 的推送，见[推送：中继还是自己的 APNs 密钥](#推送中继还是自己的-apns-密钥)。

- 在 iPhone、iPad 和 Mac 上用 Safari 或 Chrome 即可使用，无需在这些设备上安装任何软件。
- App Store 上的 iPhone、iPad 和 Mac 版 HomeCall App 在设备锁屏时也会响铃。
- 可从任意已配对设备控制主机 Mac 的扬声器、麦克风、音量和静音，并让它保持唤醒以便接听来电。
- 支持 11 种语言：English、简体中文、繁體中文、日本語、한국어、Español、Français、Deutsch、
  Português (Brasil)、Italiano、Русский。

## 所需条件

- 一台常驻家里、保持开机的 Mac。Mac mini 最合适；MacBook 只要一直插着电源也可以。
- 主机 Mac 和每台要呼叫它的设备都装好 [Tailscale](https://tailscale.com/download)，并登录同一个 tailnet。
  免费的 Personal 方案就够用。
- 为你的 tailnet 开启 *HTTPS 证书*（Tailscale 管理后台 → **DNS** → **HTTPS Certificates**）。浏览器只在
  HTTPS 页面上允许访问麦克风和摄像头。
- 主机 Mac 上安装 Google Chrome（推荐），用来运行在家处理通话的页面。

## 在主机 Mac 上安装

### 用 Homebrew 安装（推荐）

```bash
brew install --cask yiming-m/homecall/homecall-host
```

从“应用程序”打开 **HomeCall Host**。它会在后台运行 HomeCall 服务器，登录时自动启动，并显示供其他设备
打开的地址。

不想用 Homebrew 的话，也可以从 [Releases](../../releases) 页面下载经过公证的 `.dmg`。

### 从源码安装

需要 Node.js 22.18 或更高版本（`brew install node`）和 Xcode 命令行工具（`xcode-select --install`）。
`coturn`（`brew install coturn`）为可选项，用于在两台设备无法直接连通时中转通话。

```bash
git clone https://github.com/Yiming-M/homecall.git && cd homecall
scripts/homecall install        # 安装依赖，构建原生辅助程序和网页 App，生成 .env
scripts/homecall start          # 在后台运行服务器（日志：scripts/homecall logs）
scripts/homecall serve-on       # 通过 Tailscale Serve 提供仅限 tailnet 的 HTTPS，端口 7443
scripts/homecall autostart-on   # 登录时启动，崩溃后自动重启
scripts/homecall url            # 给其他设备打开的地址，例如 https://your-mac.your-tailnet.ts.net:7443
```

服务器只监听 `127.0.0.1`。Tailscale Serve 会为它提供带有效证书的 HTTPS，且只有你 tailnet 里的设备能访问，
从不使用 Tailscale **Funnel**。配置项保存在 `.env` 中，完整选项见 `.env.example`。

### 家里的接收端页面

打给主机 Mac 的来电会自动通过扬声器响铃。但要进行通话，主机 Mac 还需要在浏览器里打开**接收端页面**：

```bash
scripts/homecall open-receiver  # 以 Chrome App 窗口打开 http://127.0.0.1:47800/home，已自动配对
```

点按一次**激活接收端**，允许声音和麦克风权限，然后让窗口在后台保持打开即可。来电时如果它没有打开，
HomeCall 会自动打开。

## 配对你的设备

每台设备只需用一次性配对码配对一次（8 位字符，10 分钟内有效）。

1. 获取配对码：在主机 Mac 上运行 `scripts/homecall pair`，在接收端页面点按**显示配对码**，或在已配对的
   设备上打开*设备设置 › 配对其他 iPhone、iPad 或 Mac*。
2. 在新设备上连接 Tailscale，然后打开主机 Mac 的地址（`scripts/homecall url`）。
3. 输入配对码和设备名称，点按**配对**。

每台设备都会获得各自的密钥，主机 Mac 只保存其哈希值。网页只能移除它自己所在的设备（*设备设置 › 移除此设备*）；App 会在*已配对的设备*里列出所有设备，
并可移除其中任何一台。在主机 Mac 上，可以用 `scripts/homecall devices` 和 `scripts/homecall revoke <id>`。

### 网页 App

在 Safari 或 Chrome 中打开主机 Mac 的地址。在 iPhone 和 iPad 上，通过**分享 → 添加到主屏幕**可以像 App
一样全屏打开。在浏览器里，设备只有在 HomeCall 打开且处于前台时才会响铃：先点一次**启用**，让页面可以播放
声音。锁屏的 iPhone 或已关闭的标签页不会响铃。

### iPhone、iPad 和 Mac 版 App

App Store 上的 **HomeCall - Private Intercom** 一次购买即可用于 iPhone、iPad 和 Mac。它像普通电话一样响铃，
锁屏时也不例外，还支持 Siri（“用 HomeCall 给‹设备›打电话”）。打开 App，输入主机 Mac 的地址和配对码即可
完成配对。和网页 App 一样，它需要主机 Mac 和 Tailscale 配合使用；它只是客户端，不是服务器。

## 推送：中继还是自己的 APNs 密钥

锁屏状态的 iPhone 或 iPad 只能由 Apple 推送通知服务（APNs）唤醒，而且只能使用为该 App 签名的开发者的密钥。
因此对于 App Store 版 App：

- **HomeCall 推送中继（默认）。** App 把推送令牌登记到中继，只把一个密封的句柄交给你的主机 Mac，这个句柄只有中继能打开。
  呼叫装有 App 的设备时，你的主机 Mac 会请求中继通过 APNs 发送唤醒推送。中继只能看到发送推送所必需的信息：设备的推送令牌、
  随机生成的通话 ID、呼叫方设备 ID（随机的 16 位 ID，或 `home`）、通话类型（视频、语音或对讲）以及时间。它看不到设备名称、
  音频、视频或信令，也不记录令牌、句柄或推送内容；运行中继的 Cloudflare 会记录每个请求的来源 IP 地址。只有 App 和主机 Mac
  连接中继时会经过互联网，其余所有数据都留在你的 tailnet 里。没有 APNs 密钥的主机 Mac 会自动使用中继（`HOMECALL_PUSH_MODE=relay`）。
- **自己的 APNs 密钥。** 如果你自己编写客户端 App 并用自己的 Apple 开发者账号签名，主机 Mac 可以直接用你的密钥向它发送推送，
  无需经过中继。协议见 [docs/protocol.md](docs/protocol.md)，HomeCall App 的源码不公开。在 `.env` 中设置
  `HOMECALL_APNS_KEY_FILE`、`HOMECALL_APNS_KEY_ID`、`HOMECALL_APNS_TEAM_ID`、`HOMECALL_APNS_ENV` 和
  `HOMECALL_APNS_TOPIC`（你的 Bundle ID 后加 `.voip`），详见 [docs/keys.md](docs/keys.md)。APNs 密钥只能唤醒同一团队签名的
  App，因此无法唤醒 App Store 版 App。
- **不用推送。** 网页浏览器收不到推送。既没有中继也没有密钥时，App 只在打开状态下才会响铃。

## 故障排除

先在主机 Mac 上运行 `scripts/homecall status`：它会一次性检查服务器、响铃、接收端页面、音频设备、TURN 中继
和 HTTPS。查看日志请运行 `scripts/homecall logs`。

- **设备显示离线。** 检查那台设备上的 Tailscale 是否已连接，以及主机 Mac 是否处于唤醒状态。然后运行
  `scripts/homecall status`，输出中应该有 HTTPS 一行；如果没有，请运行 `scripts/homecall serve-on`。
- **“此设备未配对（或已移除）。”** 该设备的配对已被移除，或数据文件夹被重置。重新配对即可。
- **家里响铃了，但没人听见。** 检查*设备设置 › 主机 Mac › 响铃设备*；*与扬声器相同*会跟随 macOS 的输出，
  而那可能是显示器或耳机。点按**测试铃声**会显示实际响铃的设备。
- **通话一直停在“正在连接…”。** 请确认接收端页面已打开并激活。通话界面会显示连接路径（*直连 · Tailscale*
  或*经主机 Mac 中继（TURN）*）。可安装 coturn 作为中继后备，并运行一次 `scripts/homecall allow-turn`，
  让 macOS 防火墙放行。
- **主机 Mac 过一会儿就不接听了。** 它进入了睡眠。请保持*防止主机 Mac 进入睡眠*开启（默认开启）。MacBook
  合上盖子后仍会睡眠，除非它插着电源并连接了外接显示器。
- **iPhone App 锁屏时不响铃。** 安装或更新后先打开一次 App，让它注册唤醒推送，并确认主机 Mac 可以访问互联网
  （中继需要联网）。

更多排查方法见 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)（英文）。客户端与服务器的协议见
[docs/protocol.md](docs/protocol.md)（英文）。

## 安全

- 仅在你的 tailnet 内提供 HTTPS，服务器只绑定 `127.0.0.1`。不使用 Funnel，也不开放任何端口。
- 设备使用一次性配对码配对，并获得随机生成的 256 位密钥；服务器只保存其 SHA-256 哈希值。只有通话双方能收到
  该通话的信令。
- 家里的人随时能知道通话状态：每次呼叫主机 Mac 都会响铃，麦克风和摄像头开启时，接收端页面会显示**麦克风使用中**
  和**摄像头使用中**。语音对讲从不会打开主机 Mac 的麦克风或摄像头。
- 不录音也不录像。服务器只在 `data/` 目录中保存已配对设备密钥的哈希值和设置。

安全问题请按 [SECURITY.md](SECURITY.md) 中的说明私下报告。

## 开发

```bash
npm test             # 单元测试和 HTTP/WebSocket 集成测试
npm run typecheck
npm run test:e2e     # 真实服务器加两个无头 Chrome，真实的 WebRTC
```

端到端测试会在空闲端口上启动独立服务器，并关闭对系统的原生修改，因此不会影响正在运行的 HomeCall 实例或你的
音频设置。翻译文件位于 `web/src/i18n/`，以 `en.ts` 为源。

## 许可证

HomeCall 的服务器、网页 App、主机 App 和推送中继采用 GNU Affero 通用公共许可证第 3 版（AGPL-3.0），
详见 [LICENSE](LICENSE)。iPhone、iPad 和 Mac 版 HomeCall App 不在本仓库中。
