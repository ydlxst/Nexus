# Nexus

Nexus 把 Windows 版 QQ（QQNT）收到的私聊和群聊消息，通过 Webhook 转发给外部 AI 或自动化服务；外部服务再通过命令行或本地接口把回复发回 QQ。它附带一个常驻托盘和设置面板，用来查看运行状态、切换开关和查看日志。

> **基于鲸桥 [WhaleBridge](https://github.com/lon960/whalebridge) 修改和扩展的 Windows QQNT 本地消息桥接、Webhook 转发器、极简设置面板与语音合成工具链。**
>
> *English summary: Nexus is a Windows QQNT local message bridge, Webhook forwarder, lightweight WPF/WinForms settings & tray panel, and optional Fish Audio → Tencent SILK voice toolkit, modified from [WhaleBridge](https://github.com/lon960/whalebridge) (MIT).*

![设置面板「状态总览」页](docs/screenshots/gui-status.png)
*设置面板「状态总览」页（图中为示例数据）：显示桥进程、QQ 引擎连通性、额度保护和待重试队列，可启动、重启或停止桥进程。其余页面见[界面预览](#界面预览)。*

---

## 目录

- [功能特性](#功能特性)
- [整体架构](#整体架构)
- [目录结构](#目录结构)
- [适用模型](#适用模型)
- [使用方法](#使用方法)
- [配置说明](#配置说明)
- [界面预览](#界面预览)
- [重新编译托盘程序](#重新编译托盘程序)
- [Linux 版（实验性，未实测）](#linux-版实验性未实测)
- [许可证与致谢](#许可证与致谢)
- [免责声明](#免责声明)

---

## 功能特性

本项目基于开源项目 **WhaleBridge（鲸桥）** 的注入器与引擎修改扩展，各部分来源划分详见 [NOTICE.md](./NOTICE.md)：

- **继承自鲸桥**：Windows QQNT 内存注入器（`bin/wbinj.exe`、`bin/payload.dll`）、引导模板（`js/wb-template.js`）及基础启动/守护脚本（`scripts/`）。
- **基于鲸桥修改**：`js/engine.cjs`（扩展事件、消息与媒体/语音相关发送能力）、`scripts/uninstall.ps1`。
- **Nexus 新增模块**：
  - **独立 Webhook 转发器（`bridge/src/bridge.js`）**：通过本地回环 WebSocket / HTTP（`127.0.0.1:3902`）连接引擎，支持私聊/群聊消息防抖聚合（burst）、失败指数退避重试队列（`bridge/state/pending.json`）、7 天去重、群关键词触发（`groupKeywords`）与跟进窗口、全局或按会话暂停（`both` / `push` / `send`）。
  - **额度保护（`bridge/src/quota-guard.js` / `quota-guard.cmd`）**：一键切换为仅转发配置的 `ownerUin` 本人私聊，拦截其余私聊与所有群聊，默认截止至下一个周一 00:00（UTC+8）。
  - **统一发送与防误发机制（`bridge/src/send-private.js`）**：支持文本、多气泡拆分、图片、语音（SILK）、引用回复、@ 成员与已读标记，内置发前过期检测（`staleCheckScope`）和可选的群聊每小时/每日限流。
  - **媒体缓存管理（`bridge/src/media.js`）**：自动提取收发图片/表情/视频等媒体并按容量与保留时长自动清理。
  - **可选扩展（默认关闭）**：本地表情库（`bridge/src/stickerlib.js`）与群黑话学习/自动挖掘（`bridge/src/slang.js`），可在面板中一键开关。
  - **极简黑白浅色设置面板与低占用托盘（`gui/`）**：常驻极简托盘 `bridge-tray.exe` + 按需拉起的 WPF 设置窗口 `bridge-gui.ps1`，关闭窗口直接退出界面进程释放内存；内置每 7 天按日历自动清理缓存/日志（`gui/clean-cache.js`）及 Fish Audio API 密钥管理与连通性检测页。
  - **可选语音合成工具（`voice-tools/`）**：命令行调用 Fish Audio TTS 并转为腾讯 SILK v3 格式，支持本地音频直接转码与校验。

---

## 整体架构

```text
QQNT 9.9.37-54395 (Windows x64)
  └── bin\wbinj.exe + bin\payload.dll ──► C:\wb.js ──► js\engine.cjs (127.0.0.1:3902)
                                                               │
                                               WebSocket + HTTP (js\ws_token.txt)
                                                               ▼
                                                 bridge\src\bridge.js (Node.js)
                                                   ├── HTTP POST Webhook ──► 外部 AI / 自动化服务
                                                   ├── bridge\src\send-private.js (命令行回发)
                                                   ├── bridge\state\ (状态、重试队列、额度保护)
                                                   └── bridge\config.json (热加载配置)
                                                               ▲
                                                               │ 原子读写配置与状态
                                                 gui\bridge-tray.exe + gui\bridge-gui.ps1
```

---

## 目录结构

```text
Nexus/
├── bin/                        # 上游鲸桥注入器（wbinj.exe、payload.dll）
├── bridge/                     # Nexus Webhook 转发器与命令行工具
│   ├── src/                    # 转发器、媒体管理、发送器、额度保护、表情库、黑话学习
│   ├── config.example.json     # 转发器配置模板（复制为 bridge/config.json 使用）
│   ├── README.md               # 转发器与 send-private.js 详细文档
│   ├── CODE_NOTES.md           # bridge/src 源码结构与逻辑说明
│   ├── inbox/                  # 接收媒体缓存目录（运行时生成）
│   ├── keep/                   # 保留媒体目录（运行时生成）
│   ├── logs/                   # 转发器日志目录（运行时生成）
│   └── state/                  # 运行状态、pending 队列与额度保护状态（运行时生成）
├── docs/screenshots/           # GUI 界面预览截图
├── gui/                        # 极简托盘与 WPF 设置面板
│   ├── bridge-tray.cs          # WinForms 托盘源码
│   ├── bridge-tray.exe         # 编译好的托盘程序（可自行重编）
│   ├── bridge-gui.ps1          # WPF 五页设置面板
│   ├── fish-gui-bridge.ps1     # Fish Audio 本机 DPAPI 密钥解密与代理调用脚本
│   ├── clean-cache.js          # 缓存与日志定期清理脚本
│   ├── bridge.ico              # 托盘与窗口图标
│   └── README.md               # 面板与自动清理详细说明
├── js/                         # QQNT 注入后加载的内核引擎
│   ├── engine.cjs              # 本地 HTTP / WebSocket 引擎（默认 127.0.0.1:3902）
│   ├── wb-template.js          # C:\wb.js 引导脚本模板
│   ├── ws_token.example.txt    # WebSocket 令牌示例（复制为 js/ws_token.txt 使用）
│   └── reload.flag             # 引擎无状态路由热重载触发文件
├── scripts/                    # PowerShell 启动、守护、卸载与配置脚本
├── voice-tools/                # 可选：Fish Audio → 腾讯 SILK v3 语音工具
│   ├── voice/fish_voice.js     # 语音合成 / 转码 / 校验命令行工具
│   ├── voice/bin/              # silk_encoder、silk_decoder（Linux ELF 二进制）
│   └── README.md               # 语音工具使用说明
├── config.example.json         # 引擎配置模板（复制为 config.json 使用）
├── start.cmd                   # 一键启动引擎、转发器与托盘
├── gui.cmd                     # 启动托盘并打开设置面板
├── quota-guard.cmd             # 命令行切换/查看额度保护
├── uninstall.cmd               # 停止桥进程并移除计划任务
├── LICENSE                     # MIT 许可证（保留上游 WhaleBridge 版权声明）
├── NOTICE.md                   # 上游与第三方声明及文件归属
└── CHANGELOG.md                # 公开版更新日志
```

---

## 适用模型

Nexus 分为**消息桥接/对话侧**与**可选语音合成侧**，两者的模型支持范围严格由代码接口决定：

### 1. 对话 / Agent 侧（模型无关，通过 Webhook 与本地接口解耦）

- **连接接口（基于 `bridge/src/bridge.js` 与 `js/engine.cjs`）**：
  - **收消息（入站）**：`bridge/src/bridge.js` 不内置任何大语言模型 SDK 或 API 密钥，而是将收到的消息以 **HTTP/HTTPS POST JSON**（`Content-Type: application/json; charset=utf-8`，支持自定义 `Authorization` 请求头）推送至 `bridge/config.json` 中配置的 `webhookUrl`。
  - **发消息（出站）**：外部服务可通过在运行主机上调用命令行 `node bridge/src/send-private.js`，或直接请求本机引擎 `http://127.0.0.1:3902` 的 OneBot v11 风格路由子集（`/send_private_msg`、`/send_group_msg`、`/send_msg`、`/health`、`/get_login_info`、`/get_group_list`、`/get_group_member_list`、`/events` 及带 Token 鉴权的 WebSocket `/`）发送回复。
- **实际已验证**：
  - 支持接收标准 HTTP POST JSON Webhook，并能在本机调用 `bridge/src/send-private.js` 回复的外部 AI Agent / Webhook 工作流。
- **同接口理论兼容（未经实测）**：
  - 任何可接收自定义 Webhook JSON 并触发命令行或 HTTP 回调的大模型后端与编排平台（例如自建 OpenAI / Claude / DeepSeek / 本地 Ollama 接口服务、n8n、Dify、LangGraph 等）——**未逐一实测**，需自行适配入站 JSON 字段并调用出站发送接口。
  - 仅依赖上述 OneBot v11 路由子集的轻量客户端——**未实测**；注意 `js/engine.cjs` 未实现完整 OneBot v11 规范（如群管、加群/好友审批、合并转发解析等），依赖完整协议的通用机器人框架可能不兼容。

### 2. 语音合成侧（可选，Fish Audio TTS）

- **连接接口（基于 `gui/bridge-gui.ps1` 与 `voice-tools/voice/fish_voice.js`）**：
  - 通过 `POST <apiBase>/v1/tts`（默认 `https://api.fish.audio`，`Authorization: Bearer <API_KEY>`，HTTP Header 传入 `model` 字段）合成音频，并在连通性检测时请求 `GET /apikey/self` 与 `GET /wallet/self/api-credit`。
- **实际已验证**：
  - Fish Audio `s3-pro-free` 模型（通过 `fish_voice.js` 合成 24000Hz PCM 并转为腾讯 SILK v3 格式）。
- **代码中已列出可选（未经逐一实测）**：
  - GUI 下拉框内置的其他 Fish Audio 模型标识：`s3-pro`、`s2.1-pro-free`、`s2.1-pro`、`s2-pro`、`drama-3`、`s1`（仅作为 `model` Header 透传，**未逐一实测**）。
  - 自定义 `apiBase`（任何完全兼容 Fish Audio `/v1/tts` 接口的代理或兼容端点，**未实测**）。

---

## 使用方法

### 1. 运行环境要求

- **操作系统**：以下步骤针对 **Windows 版**，需要 Windows x64（Windows 11 已验证；Windows 10 1809+ 预期可用）。Windows 版不支持 Linux、macOS 或 32 位 Windows；Linux 请看单独的 [Linux 版（实验性，未实测）](#linux-版实验性未实测)。
- **QQ 版本（强绑定）**：仅在 **Windows QQNT 9.9.37-54395** 上验证通过。请锁定该版本；QQ 更新可能改动 `QQNT.dll` 内部符号导致注入失败；如需使用其他 QQ 版本，可通过阅读 [docs/AI_QQ_COMPAT_FIX.md](./docs/AI_QQ_COMPAT_FIX.md) 自行适配。
- **Node.js 运行时**：项目在 **Node.js v24.22.3（Windows x64）** 下开发验证。
  - 本 Git 仓库不包含 `runtime/` 目录（因 `node.exe` 体积较大）。
  - 你可以：
    1. 从 [Node.js 官网](https://nodejs.org/) 下载 `node-v24.22.3-win-x64.zip`，解压到项目根目录的 `runtime\` 下（确保 `runtime\node.exe` 存在）；或
    2. 在系统 `PATH` 中安装 Node.js 24.x（脚本在找不到 `runtime\node.exe` 时会自动回退到系统 `node`）；或
    3. 直接下载 [Release v1.0.0](https://github.com/ydlxst/Nexus/releases/tag/v1.0.0) 的完整压缩包 [`Nexus-win64-with-node24.zip`](https://github.com/ydlxst/Nexus/releases/download/v1.0.0/Nexus-win64-with-node24.zip)（内含 `runtime/` 及其 `LICENSE`）。
- **PowerShell**：建议使用 PowerShell 7。可以运行 `winget install --id Microsoft.PowerShell --source winget` 安装，或参考[微软官方安装说明](https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows)。`start.cmd` 与 `uninstall.cmd` 默认调用 `pwsh.exe`（需在 PATH 中）；如果没有加入 PATH，请把这两个文件里的 `pwsh.exe` 改成完整路径。设置界面仍由系统自带的 Windows PowerShell 5.1 运行，不用另外安装。
- **权限**：首次将引导脚本写入 `C:\wb.js` 需要管理员权限。

### 2. 下载与放置

将本仓库克隆或解压到本地目录，示例路径为 `C:\Nexus`（若放在其他目录，请同步调整下方路径和 `start.cmd` / `uninstall.cmd` 中的 `-Root` 参数）：

```powershell
git clone https://github.com/ydlxst/Nexus.git C:\Nexus
```

### 3. 创建引导脚本 `C:\wb.js`

以**管理员身份**将 `js\wb-template.js` 复制为 `C:\wb.js`，并把文件里的 `%PKG%` 替换为你的实际目录（使用正斜杠 `/`）：

```js
var PKG = 'C:/Nexus';
```

### 4. 复制并填写配置文件

仓库只提供示例配置，真实配置文件已被 `.gitignore` 忽略。请按顺序创建以下 3 个文件：

1. **引擎配置 `config.json`**（从 `config.example.json` 复制）：
   ```powershell
   Copy-Item C:\Nexus\config.example.json C:\Nexus\config.json
   ```
   修改 `qq_exe`、`qq_cwd`、`self_uin`（你的机器人 QQ 号）和 `data_dir`（如 `C:\\Users\\<你的Windows用户名>\\Documents\\Tencent Files\\<QQ号>`）。
2. **WebSocket 鉴权令牌 `js\ws_token.txt`**（从 `js\ws_token.example.txt` 复制）：
   ```powershell
   Copy-Item C:\Nexus\js\ws_token.example.txt C:\Nexus\js\ws_token.txt
   ```
   将文件内容替换为任意 32 位随机十六进制字符串（无多余空行）。
3. **转发器配置 `bridge\config.json`**（从 `bridge\config.example.json` 复制）：
   ```powershell
   Copy-Item C:\Nexus\bridge\config.example.json C:\Nexus\bridge\config.json
   ```
   至少填写 `webhookUrl`、`webhookAuthorization`（如需要）、`selfUin`、`ownerUin`、`groupKeywords`，并确认 `wsTokenFile`、`inboxDir`、`keepDir`、`mediaStateFile` 与实际安装路径一致。

### 5. 启动、停止与日常操作

- **一键启动**（注入 QQ + 启动转发器 + 启动常驻托盘）：双击 `start.cmd`，或在 PowerShell 运行：
  ```powershell
  pwsh -NoProfile -ExecutionPolicy Bypass -File C:\Nexus\scripts\start.ps1 -Root C:\Nexus
  Start-Process C:\Nexus\gui\bridge-tray.exe -ArgumentList '--tray-only'
  ```
  > `scripts/start.ps1` 是幂等的：如果引擎已在 `127.0.0.1:3902` 响应，不会重启 QQ，只会检查并拉起转发器；如果 QQ 已启动但未注入，默认会重启一次 QQ 以完成注入（可传 `-NoKill` 禁止自动关闭 QQ）。
- **打开设置面板 / 托盘**：双击 `gui.cmd`（打开托盘并立即弹出设置窗口；传 `--tray-only` 仅驻留托盘）。
  - 左键单击/双击托盘图标或右键选「**设置**」：打开或置前设置窗口。
  - 点击设置窗口右上角 `×`：直接退出设置窗口进程释放内存，**托盘与转发器继续在后台运行**。
  - 右键托盘图标选「**关闭**」：优雅停止 `bridge.js`（先保存状态再退出）并暂停/停止守护任务，然后退出托盘，**不会关闭或重启 QQ**。
  - 在设置窗口内保存的配置会自动热生效，无需手动重启桥进程（将黑话学习从关改为开后，自动挖掘定时任务需重启一次桥进程生效）。
- **切换额度保护**：双击 `quota-guard.cmd`，或执行：
  ```bat
  quota-guard.cmd status
  quota-guard.cmd on
  quota-guard.cmd off
  ```

### 6. 验证是否正常工作

1. **检查引擎健康状态**（PowerShell）：
   ```powershell
   Invoke-RestMethod http://127.0.0.1:3902/health
   ```
   返回含 `ok: true` 即表示注入引擎正常在线。
2. **检查设置面板与日志**：打开 `gui.cmd`，在「状态总览」页确认「桥转发进程：运行中」且「QQ 引擎：已连通」，在「实时日志」页查看 `bridge\logs\bridge-YYYY-MM-DD.log` 是否有连接成功记录。
3. **运行离线自测**（无需联网或启动 QQ）：
   ```bat
   node bridge\src\media.js --self-test
   node bridge\src\send-private.js --self-test
   node bridge\src\quota-guard.js status
   ```

### 7. 可选：配置语音合成（Fish Audio → SILK）

`voice-tools/voice/fish_voice.js` 是按需命令行工具，其中 `voice-tools/voice/bin/silk_encoder` 与 `silk_decoder` 为 Linux x64 二进制（适合在 Linux 服务器/沙箱合成 SILK 后传给 Windows 主机发送；在 Windows 上也可以通过设置面板「Fish Audio」页直接做 mp3 试听与额度检测）。

- **设置 API Key 与声线**：
  - 命令行方式：设置环境变量 `FISH_AUDIO_API_KEY`，并通过 `--reference-id <声线ID>` 或环境变量 `FISH_AUDIO_REFERENCE_ID` 指定声线。
  - GUI 方式：在设置面板「Fish Audio」页填写 API Key（由 Windows DPAPI 当前用户加密保存至 `gui\fish-audio.key`，不会写入日志）并添加声线 ID。
- **常用命令**：
  ```bash
  # 查看当前生效的设置来源（不联网）
  node voice-tools/voice/fish_voice.js --show-settings --no-gui-settings

  # 合成文本并转为腾讯 SILK v3
  node voice-tools/voice/fish_voice.js --text "你好，测试语音" --reference-id "<your-reference-id>" --out out.silk

  # 仅将本地 wav/mp3 转为腾讯 SILK v3（不联网）
  node voice-tools/voice/fish_voice.js --encode-only --in input.wav --out out.silk

  # 校验已有 SILK 文件（不联网）
  node voice-tools/voice/fish_voice.js --inspect out.silk
  ```
  更多细节见 [voice-tools/README.md](./voice-tools/README.md)。

### 8. 卸载与清理

1. 双击 `uninstall.cmd`（或运行 `scripts/uninstall.ps1 -Root C:\Nexus`），停止转发进程并删除守护计划任务 `WhaleBridge-supervise`。
2. 如需彻底清理，以管理员身份删除 `C:\wb.js`，并移除安装目录 `C:\Nexus`。

### 9. 常见问题排查

- **`start.cmd` 提示找不到 `pwsh.exe`**：没有安装 PowerShell 7，或它不在 PATH 中。安装 PowerShell 7，或将 `start.cmd` / `uninstall.cmd` 中的 `pwsh.exe` 改为完整路径或 `powershell.exe`。
- **`js/boot.log` 出现 `NO ANCHOR` 或 `/health` 无响应**：QQ 版本与注入锚点不匹配，或 QQ 是手动启动而未经过 `start.ps1` 挂起注入。请确认 QQ 版本为 `9.9.37-54395` 并通过 `start.cmd` 启动。
- **私聊发送返回 `retcode 100`（`cannot resolve ... to a uid`）**：QQNT 私聊按内部 `uid` 寻址，引擎会在 `uin-uid.json` 中从收到的消息动态学习 `QQ号 -> uid` 映射。让对方先给机器人发一条消息后再试即可。
- **收消息正常，但发私聊 `retcode 100`，且不想更新 QQ**：先区分映射未学习、请求字段不对、以及内核发送回调不符合 `result === 0` 这三类。给维护本机的 AI 看的步骤见 [docs/AI_QQ_COMPAT_FIX.md](./docs/AI_QQ_COMPAT_FIX.md)。
- **Linux 版收消息正常但发消息失败**：见 [docs/AI_LINUX_QQ_COMPAT_FIX.md](./docs/AI_LINUX_QQ_COMPAT_FIX.md)（Linux 版尚未实测）。
- **Webhook 推送失败**：检查 `bridge\logs\bridge-YYYY-MM-DD.log`；失败消息会暂存在 `bridge\state\pending.json` 并按 `webhookRetryDelaysMs` 自动指数退避重试。
- **Fish Audio 连通性检测超时**：中国大陆直连 `https://api.fish.audio` 可能不可达，可在 GUI 中配置可用的反向代理 `apiBase`，或在可直连网络环境的机器上使用 `voice-tools/voice/fish_voice.js` 合成。

---

## 配置说明

### 根目录 `config.json`（引擎配置）

| 字段 | 示例值 | 说明 |
| :--- | :--- | :--- |
| `port` | `3902` | 引擎本地回环 HTTP / WebSocket 监听端口 |
| `qq_exe` | `C:\Program Files\Tencent\QQNT\QQ.exe` | 本机 QQNT 可执行文件路径 |
| `qq_cwd` | `C:\Program Files\Tencent\QQNT` | QQNT 工作目录 |
| `self_uin` | `10001` | 机器人 QQ 号（数字） |
| `data_dir` | `C:\Users\<YourUsername>\Documents\Tencent Files\10001` | QQNT 数据目录（用于媒体缓存定位） |
| `ws_token` | `""` | 留空时默认读取 `js\ws_token.txt` |

### `bridge/config.json`（转发器核心配置）

| 字段 | 示例值 | 说明 |
| :--- | :--- | :--- |
| `engineWsUrl` / `engineHttpUrl` | `ws://127.0.0.1:3902/` / `http://127.0.0.1:3902` | 本地引擎地址 |
| `webhookUrl` | `""` | 接收推送消息的 HTTP/HTTPS Webhook 地址 |
| `webhookAuthorization` | `""` | Webhook 请求的 `Authorization` 头（可选） |
| `selfUin` | `"10001"` | 机器人 QQ 号（字符串，用于过滤自身消息） |
| `ownerUin` | `10002` | 本人/管理员 QQ 号（额度保护开启时仅放行该账号私聊） |
| `wsTokenFile` | `C:\Nexus\js\ws_token.txt` | WebSocket 令牌文件路径 |
| `groupKeywords` | `["小助手"]` | 群聊触发关键词数组，留空 `[]` 表示关闭关键词触发 |
| `groupFollowupWindowMs` | `60000` | 群聊触发后的跟进窗口（毫秒），`0` 表示关闭 |
| `pause` | `{ "all": false, "groups": [], "privates": [], "mode": "both" }` | 全局或按群/私聊暂停转发（`both` / `push` / `send`） |
| `groupSendLimits` | `{ "enabled": false, "perHour": 20, "perDay": 100, "perGroup": {} }` | 群聊发送频率限制 |
| `stickerLibraryEnabled` | `false` | 是否启用本地表情库（默认关闭） |
| `slangLearningEnabled` | `false` | 是否启用群黑话学习（默认关闭） |

完整字段说明见 [bridge/README.md](./bridge/README.md) 与 [bridge/CODE_NOTES.md](./bridge/CODE_NOTES.md)。

---

## 界面预览

以下为极简黑白浅色设置面板（`gui/bridge-gui.ps1`）五个页面的实际运行截图（图中为示例数据）：

![状态总览](docs/screenshots/gui-status.png)
*状态总览：实时展示桥进程 PID/内存、QQ 引擎连通性、额度保护与待重试队列，并提供启动/重启/停止桥进程操作。*

![一键开关](docs/screenshots/gui-switch.png)
*一键开关：一键启停额度保护、全局暂停与方向选择，以及表情库、黑话学习与每 7 天自动清理开关。*

![群与触发规则](docs/screenshots/gui-rules.png)
*群与触发规则：管理暂停群/私聊名单、群触发关键词、@全体推送与群聊跟进窗口规则。*

![实时日志](docs/screenshots/gui-logs.png)
*实时日志：按日期切换日志文件、支持关键词过滤与每 2 秒自动跟随，可一键用记事本打开。*

![Fish Audio](docs/screenshots/gui-fish.png)
*Fish Audio：使用 Windows DPAPI 加密保存 API Key，支持后台检测连通性与 API 额度、管理声线及本地试听。*

---

## 重新编译托盘程序

仓库内的 `gui/bridge-tray.exe` 由 `gui/bridge-tray.cs` 直接编译。修改源码后可在 Windows 上使用 .NET Framework 自带的 `csc.exe` 重新编译：

```bat
cd gui
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /optimize+ /win32icon:bridge.ico /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Management.dll /r:Microsoft.CSharp.dll /out:bridge-tray.exe bridge-tray.cs
```

---

## Linux 版（实验性，未实测）

> **未实测 / Untested**：Linux 版目前为**实验性原型**，仅在模拟 NapCat 与模拟 Webhook 下跑通了 64 项端到端自测，**尚未连接真实 Linux QQ / NapCat 实测**，欢迎在 [GitHub Issues](https://github.com/ydlxst/Nexus/issues) 反馈。

`linux/` 目录是 Nexus 的 Linux 支持版原型：默认通过 NapCatQQ 提供的 OneBot v11 收发 QQ 消息，按与 Windows 版相同的 webhook 负载格式转发给上层，并提供本地发送接口、本地客户端事件口和只监听本机的网页设置面板。纯 Node.js，零 npm 依赖，需要 Node.js ≥ 22。

- 使用说明：[linux/README.md](./linux/README.md)
- 设计说明：[linux/DESIGN.md](./linux/DESIGN.md)
- 收消息正常但发消息失败（如 `retcode: 100`、空 `{}`、发送超时、协议字段变化）的检测与修复：[docs/AI_LINUX_QQ_COMPAT_FIX.md](./docs/AI_LINUX_QQ_COMPAT_FIX.md)

Windows 版的同类排障见 [docs/AI_QQ_COMPAT_FIX.md](./docs/AI_QQ_COMPAT_FIX.md)。

---

## 许可证与致谢

- 本项目遵循 [MIT License](./LICENSE)，完整保留上游 [WhaleBridge](https://github.com/lon960/whalebridge) 的原始版权声明与许可全文。
- 详细的文件来源划分、设计参考项目（[Tulpa](https://github.com/fumingyang2004/Tulpa)，MIT，仅借鉴思路未复制代码）以及上游致谢项目（[qq-bridge](https://github.com/Derpyu520/qq-bridge)、[SnowLuma](https://github.com/SnowLuma/SnowLuma)、[NapCat](https://github.com/NapNeko/NapCatQQ)）请参阅 [NOTICE.md](./NOTICE.md)。
- 语音工具附带的 SILK 编解码程序来自 [silk-v3-decoder](https://github.com/kn007/silk-v3-decoder)（MIT），内含 Skype SILK SDK。

---

## 免责声明

1. **项目性质**：本项目旨在作为本地消息桥接、进程通信与桌面自动化技术的学习与研究参考，与腾讯公司（Tencent）及 QQ 官方无任何关联、合作或背书关系。
2. **账号与合规风险**：本项目涉及对桌面客户端进程的内存注入与内部接口调用，该方式可能不符合相关软件的用户服务协议，使用过程中存在账号被限制、冻结或封禁的风险。使用者应自行评估并承担全部风险与后果。
3. **合法使用**：请勿将本项目用于任何违反适用法律法规、发送垃圾信息/骚扰消息、侵犯他人隐私或损害第三方合法权益的行为。因使用者不当使用本项目所产生的一切法律责任与损失均由使用者自行承担，项目作者及贡献者不承担任何直接或间接责任。
4. **侵权与下架联系**：如本项目中的任何内容涉及侵犯您的合法权益或知识产权，请通过本仓库的 **GitHub Issues** 提交说明与相关凭证，核实后我们将尽快处理（包括但不限于修改或移除相关内容）。
