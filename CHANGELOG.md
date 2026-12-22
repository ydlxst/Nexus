# 更新日志（CHANGELOG）

## 1.0.0（首个公开版本）

### 转发与发送

- 基于 [WhaleBridge（鲸桥）](https://github.com/lon960/whalebridge) 的 Windows QQNT 注入引擎和 OneBot 风格本地 HTTP / WebSocket 接口，加上独立的 Node.js webhook 转发进程（`bridge/`）和守护脚本。
- 群聊触发：@机器人账号、回复机器人账号、关键词，以及触发后的跟进窗口；可选 @全体成员 是否推送。
- 合并窗口（按发言人和回复关系分组）、持久重试队列、跨重启去重、撤回识别。
- 发送工具 `send-private.js`：多气泡、原生引用和 @、发前过时检查、`--client-id` 防重复、群发送上限、暂停开关。
- 额度保护 `quota-guard.js`：临时只转发管理员账号的私聊。

### 媒体与语音

- 图片、自定义表情、GIF 的缓存提取与定时清理（`media.js`）；链接只按 URL 做安全分类，不打开。
- 发送 QQ 动画表情样式图片；不再发送 QQ 自带小黄脸。
- 语音条发送（腾讯 SILK v3），以及 Fish Audio → SILK 的命令行工具（`voice-tools/`）。

### 可选扩展

- 手动收录的表情库（`stickerlib.js`）和群黑话学习（`slang.js`），默认关闭。

### 图形界面

- 托盘常驻程序 `gui/bridge-tray.exe` 和按需打开的设置面板 `gui/bridge-gui.ps1`（状态总览、一键开关、群与触发规则、实时日志、Fish Audio 五个页面），极简黑白浅色风格。
- 托盘左键唤出设置面板；关闭设置窗口即释放界面内存，只留托盘。
- 每 7 天自动清理缓存和日志（`gui/clean-cache.js`）。
- Fish Audio 页：API Key 用 Windows DPAPI 加密保存，可管理声线和试听。

### 公开版整理

- 代码里的账号、群号、关键词、声线 ID 等默认值改为从配置文件或环境变量读取。
- 补齐 `LICENSE`、`NOTICE.md`、`README.md`、示例配置和 `.gitignore`。
