# 第三方声明与来源说明（NOTICE）

本项目（**Nexus**）基于开源项目 [WhaleBridge（鲸桥）](https://github.com/lon960/whalebridge) 修改和扩展而来，遵循 [MIT License](./LICENSE)。

## 1. 上游项目：WhaleBridge

- **仓库**：<https://github.com/lon960/whalebridge>
- **许可证**：MIT License（`Copyright (c) 2026 WhaleBridge contributors`）

### 文件来源划分

- **未修改的上游文件**
  - `bin/payload.dll`
  - `bin/wbinj.exe`
  - `js/wb-template.js`
  - `scripts/patch-config.mjs`
  - `scripts/sanitize-config.mjs`
  - `scripts/start.ps1`
  - `scripts/supervise.ps1`（仅去除 UTF-8 BOM，逻辑与上游一致）
- **基于上游修改的文件**
  - `js/engine.cjs`（在鲸桥引擎基础上扩展了事件、发送与媒体/语音相关能力）
  - `scripts/uninstall.ps1`（小幅文案调整）
- **Nexus 新增文件**
  - `bridge/`（Webhook 转发器、防抖聚合、重试队列、媒体缓存与清理、聊天状态与过期过滤、额度保护、可选表情库与黑话学习、发送工具 `send-private.js` 及技术文档）
  - `gui/`（极简黑白浅色 WPF 设置面板 `bridge-gui.ps1`、WinForms 后台托盘 `bridge-tray.cs` / `bridge-tray.exe`、缓存清理 `clean-cache.js`、Fish Audio 本地桥接 `fish-gui-bridge.ps1`）
  - `voice-tools/`（Fish Audio TTS 转腾讯 SILK v3 工具 `fish_voice.js` 与编解码二进制、使用文档）
  - 根目录快捷脚本（`start.cmd`、`gui.cmd`、`quota-guard.cmd`、`uninstall.cmd`）与公开文档（`README.md`、`CHANGELOG.md`、`NOTICE.md`、`docs/screenshots/`）

## 2. 设计参考：Tulpa

- **仓库**：<https://github.com/fumingyang2004/Tulpa>
- **许可证**：MIT License（`Copyright (c) 2026 Tulpa contributors`）
- **说明**：`bridge/src/slang.js`、`bridge/src/stickerlib.js`、`bridge/src/chatstate.js`、`bridge/src/extras-*.js`、`bridge/src/send-private.js` 在聊天状态管理、表情库与黑话学习等机制上借鉴了 Tulpa 的设计思路；上述文件均为 JavaScript 独立实现，未复制 Tulpa 源代码。

## 3. 上游 WhaleBridge 致谢项目

保留并致谢上游 WhaleBridge README 中列出的相关先驱项目：

- [qq-bridge](https://github.com/Derpyu520/qq-bridge) — 角色、记忆与工具层参考
- [SnowLuma](https://github.com/SnowLuma/SnowLuma) — 早期 OneBot 传输层参考
- [NapCat](https://github.com/NapNeko/NapCatQQ) — `CreateFileW` 重定向思路先驱

## 4. Node.js 运行时（仅 Release 完整包）

- Git 仓库本身不包含 `runtime/` 目录（因 `node.exe` 体积较大）。
- 若在 GitHub Release 中附带含便携版 Node.js（`v24.22.3` Windows x64）的完整压缩包，包内会一并保留完整的 `runtime/LICENSE`（MIT 及 Node.js 第三方依赖许可全文）。

## 5. SILK 编解码程序

- **文件**：`voice-tools/voice/bin/silk_encoder`、`voice-tools/voice/bin/silk_decoder`（Linux x64）
- **来源**：[silk-v3-decoder](https://github.com/kn007/silk-v3-decoder)（MIT License，`Copyright (c) 2020 Karl Chen`），内含 Skype SILK SDK（`Copyright (c) 2006-2012, Skype Limited`，BSD 类许可，不授予专利权）
- **许可证全文**：[voice-tools/voice/bin/LICENSE](./voice-tools/voice/bin/LICENSE)
