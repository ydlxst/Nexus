# Nexus Linux 版：方案设计与原型框架

> **未实测 / Untested**：本文描述的是实验性原型。原型只在模拟 NapCat 与模拟 Webhook 下通过了端到端自测，尚未连接真实 Linux QQ / NapCat。
>
> 本文是设计说明的公开精简版。文中所有 QQ 号、群号均为脱敏示例（机器人 `10001`、主人 `10002`/`20001`、他人 `20002`、群 `30001`），不包含任何密钥或 webhook 地址。

## 1. 目标与范围

目标平台是运行 Linux（Ubuntu 24.04 LTS / Debian 13）的 Linux 终端。Linux 版需要做到：

1. 收到 QQ 消息后，按**与 Windows 版 Nexus 相同的 webhook 负载格式**通知上层 AI / 自动化服务，上层不需要区分消息来自 Windows 版还是 Linux 版。
2. 保留 Windows 版的过滤规则、防重、限流、**手动一键额度锁**、图片与语音处理。
3. 提供本地发送接口，替代 Windows 上的 `send-private.js` 调用方式（命令行仍可包一层）。
4. 用只监听本机的网页设置面板替代 PowerShell GUI。
5. 给本地客户端（例如终端上的显示 / 交互程序）预留本地联动接口。

不在范围内：真正部署、登录真实 QQ、向真实 webhook 发消息、改动 Windows 版。

## 2. Windows 版 Nexus 结构回顾

| 层 | Windows 版 | 作用 |
|---|---|---|
| QQ 客户端 | 官方 Windows NTQQ（Electron） | 登录、收发 |
| 引擎 | `js/engine.cjs`，经引导脚本注入 QQ 主进程，监听 `127.0.0.1:3902` | 把 QQNT 内部消息转成 OneBot v11 事件，提供 OneBot HTTP/WS 动作（含语音条 `record` 段） |
| 转发器 | `bridge/src/bridge.js` | 连引擎 WS，过滤、防重、合并、媒体落盘，POST webhook |
| 发送工具 | `bridge/src/send-private.js` | 调引擎 `send_private_msg` / `send_group_msg`，带幂等、过时检查、语音条 |
| 额度锁 | `bridge/src/quota-guard.js` + `bridge/state/quota-guard.json` | 手动开关，开启时只放行主人私聊 |
| 面板 | `gui/bridge-gui.ps1`（PowerShell + WinForms）+ 托盘 | 状态、开关、规则、日志 |

关键观察：**转发器本身只依赖 OneBot v11，不依赖 Windows**。与平台绑定的是「引擎注入 QQ」和「PowerShell 面板」。所以 Linux 版的核心问题是：Linux 上由谁来提供 OneBot v11 接口。

## 3. 方案对比

### 3.1 方案 A：注入官方 Linux 版 NTQQ（Electron / LiteLoaderQQNT 思路）

做法：在 Linux 版 QQ 的 `resources/app/package.json` 里把 `main` 改成引导脚本（LiteLoaderQQNT 的标准做法），由引导脚本加载移植后的引擎，在 QQ 主进程里拿到 `wrapper.node` 的内核服务，对外提供 OneBot v11。

| 维度 | 评估 |
|---|---|
| 可行性 | 原理上可行：Linux 版 QQ 同样是 Electron + `wrapper.node`，LiteLoaderQQNT 官方安装说明覆盖 Linux。但 Linux 版 QQ 的安装布局（`/opt/QQ`，可能带 `versions/` 目录）、内核接口名和 Windows 版并不保证一致，Windows 版引擎里大量针对 Windows 路径（`nt_qq\\nt_data\\Ptt`、`Tencent Files`）和 Windows 行为的代码需要逐项移植验证。 |
| 维护成本 | **高**。QQ 每次更新都可能覆盖 `package.json` 的 `main`、改变内部接口；需要自己跟进 Linux QQ 版本、Electron 版本和内核接口变化。 |
| 稳定性 | **中低**。注入点在 QQ 主进程内，引擎出错可能影响 QQ 本身；QQ 自动更新后注入失效会导致静默掉线。 |
| 多媒体 / 语音条 | 可做到与 Windows 版一致，但要重新适配 Linux 下的缓存路径和文件权限。 |
| 系统要求 | 需要图形桌面或 Xvfb；系统目录可能没有写权限，LiteLoader 需要设置 `LITELOADERQQNT_PROFILE`。 |
| 优点 | 行为与 Windows 版引擎最接近，可复用其撤回识别、原生引用/@、语音条元素构造。 |

### 3.2 方案 B：NapCatQQ（OneBot v11 HTTP / WebSocket）

做法：用 NapCatQQ 的 Linux 版本（官方提供 Linux 一键脚本、非入侵式 Linux 启动器、Docker 三种部署方式）登录 QQ，由 NapCat 对外提供标准 OneBot v11 的 HTTP API、正向 WS、反向 WS 和 HTTP 事件上报。Nexus Linux 版只做 OneBot 客户端 / 事件接收端。

| 维度 | 评估 |
|---|---|
| 可行性 | **高**。NapCat 官方文档支持 Ubuntu 20+ / Debian 10+，并提供不破坏 QQ 自身文件的 Linux 启动器。 |
| 维护成本 | **低**。QQ 版本适配由 NapCat 项目跟进；Nexus 只依赖公开、稳定的 OneBot v11 协议。 |
| 稳定性 | **较高**。NapCat 可无头运行；出问题时可单独重启 NapCat，不影响 Nexus 进程。 |
| 多媒体 / 语音条 | OneBot v11 标准段：`image`、`record`（语音）、`file`、`video`、`at`、`reply`。NapCat 发送 `record` 时可接收本地文件并自行转码；接收语音时 `record` 段带文件或 URL。与 Windows 版相比，原生引用/@ 的细节取决于 NapCat 的实现，需要实测。 |
| 系统要求 | 非入侵式启动器把缓存放在工作目录；Docker 方式需要额外装 Docker。资源有限的 Linux 终端优先用非 Docker 的 Shell / 启动器方式。 |
| 缺点 | 多一个第三方组件；NapCat 自身的 WebUI 也要确保只监听本机并设置 token。 |

### 3.3 结论

- **默认采用方案 B（NapCatQQ + OneBot v11）**：维护成本低、协议标准化，适合作为 Linux 终端上的长期运行方案。
- **方案 A 保留为可插拔的探测 / 后续适配方向**：先用只读探测确认目标机器上 Linux QQ 的安装布局、是否已有 LiteLoader / NapCat 痕迹，再决定是否值得投入移植 Windows 版引擎。即使将来做成方案 A，它也只是 Adapter 层的另一个实现，上层路由、webhook、面板都不用改。
- 原型已实现：方案 B 的完整 OneBot v11 适配器；方案 A 的只读探测脚本与适配器骨架（发送接口返回 `linux_qq_injection_not_implemented`，不做任何注入）。

## 4. 统一 Adapter 抽象层

```text
                 ┌──────────────────────────────────────────────┐
 QQ ─ NapCat ───▶│ OneBot v11 适配器（HTTP 上报 / 正向 WS / 反向 WS）│─┐
                 └──────────────────────────────────────────────┘ │
                 ┌──────────────────────────────────────────────┐ │ 归一化事件
 Linux QQ 注入 ─▶│ linux-qq 适配器（当前为只读探测骨架）           │─┤
                 └──────────────────────────────────────────────┘ │
                                                                   ▼
        ┌──────────────────────────────────────────────────────────────────┐
        │ 核心路由：自身过滤 → 防重 → 暂停 → 白名单 → 群触发规则 → 额度锁 → 限流 │
        └───────┬───────────────────────┬───────────────────────┬──────────┘
                ▼                       ▼                       ▼
          Webhook 派发          本地客户端事件口            本地发送 API
       （与 Windows 版同格式） （SSE /local/events）    （→ 当前适配器发送）
                ▲
        本地面板（127.0.0.1）
```

适配器接口（核心只依赖这些方法）：

| 方法 | 说明 |
|---|---|
| `start()` / `stop()` | 建立 / 关闭与 QQ 侧的连接 |
| 事件回调 `onEvent(normalized, raw, via)` | 适配器把原始事件归一化后交给核心 |
| `sendPrivate(userId, segments)` / `sendGroup(groupId, segments)` | 发送 OneBot 消息段数组 |
| `getLoginInfo()` | 面板上的连接检查 |
| `status()` | 面板状态展示 |

归一化事件统一为：`kind`（message / recall / meta / ignored）、`message_type`、`user_id`、`group_id`、`message_id`、`self_id`、`sender`、`segments`、`raw_message`、`time`。消息段同时支持数组格式和 CQ 码字符串格式。

切换方式：配置 `adapter` 为 `onebot-v11`（默认）或 `linux-qq-probe`。

## 5. 与 Windows 版 Nexus 的兼容设计

### 5.1 Webhook 负载

- `source` 保持 `whalebridge-forwarder`，上层无需改动。
- 字段与 Windows 版一致：`message_type`、`user_id`、`sender{user_id,nickname,card}`、`text`、`raw_message`、`message_id`、`time`、群聊 `group_id`、`media`、`files`、`links`、`event_kind`、`summary`、`reply_to_id`、`replayed`、`age_s`、`burst_id`、`burst_count`、`message_ids`、`messages[]`（每条含 `is_owner`）、`reason`、`is_owner`、`has_owner`、`chat_key`、`reasons`、`last_handled_id`，群聊另有 `content_notice` 和 `group_hints`。
- 只增不改：新增 `bridge: "nexus-linux"` 和 `adapter` 两个标识字段。
- 原型暂未实现连发合并窗口，因此每条消息单独推送（`burst_count: 1`）。
- 配置了 `webhookAuthorization` 时自动补 `Bearer ` 前缀，与 Windows 版一致。
- 失败重试：进入 `data/state/pending.json`，按 5s / 15s / 1min / 5min / 15min / 30min 退避，最长保留 24 小时；重试前再检查一次额度锁。

### 5.2 过滤规则

| 规则 | 行为 |
|---|---|
| 自身消息 | `user_id` 等于 `selfUin` 或事件 `self_id`，或 `message_sent`，一律不转发，但记下 `message_id` 供「回复机器人」判断 |
| 私聊 | 默认全部转发；配置了 `privateAllowlist` 时只转发名单内的人（主人始终不受白名单限制） |
| 群聊 | 默认只在 @机器人、回复机器人、纯文本含 `groupKeywords` 关键词时转发；触发后同一人 60 秒内的后续消息按 `group-followup` 转发；`groupRequireTrigger: false` 可转发全部群消息 |
| 群白名单 | `groupAllowlist` 非空时只处理名单内的群 |
| 暂停 | `pause.all` / `pause.groups` / `pause.privates` |

### 5.3 防重与限流

- 防重以 `message_type:message_id` 为键，已送达记录写入 `data/state/delivered.json`，按 `dedupeDays`（默认 7 天）清理；进程内另有已见集合，覆盖 webhook 尚未返回时的重复上报。
- `rateLimit.perMinute`（默认 30）限制每分钟转发条数；`rateLimit.ownerBypass`（默认 true）让主人私聊不受限流影响。
- 发送侧 `sendMinIntervalMs`（默认 2000）限制连续发送间隔。

### 5.4 手动一键额度锁

- 状态文件 `data/state/quota-guard.json`，格式与 Windows 版兼容：`{ "ownerOnly": true, "until": <毫秒时间戳，可省略>, "setAt": ... }`。
- 生效条件：`ownerOnly === true`，且没有 `until` 或 `until` 在将来。Linux 版允许省略 `until`，表示一直开启直到手动关闭。
- 放行口径：**只放行主人（`ownerUin`）的私聊；其余私聊和所有群聊全部拦截**。
- 检查点：事件进入路由时、媒体下载完成后真正 POST webhook 前、重试队列发送前、撤回补推时。
- 开关入口：面板按钮、`POST /api/quota-lock`，开关后立即生效。

### 5.5 语音与图片

| 类型 | 处理 |
|---|---|
| 图片 | 从本地路径、`file://`、`base64://` 或 URL 读取，单文件上限 `media.maxBytes`（默认 25MB）；保存到 inbox，按文件魔数判断真实类型 |
| 语音条 | `record` 段落盘；按魔数识别 `silk`、`wav`、`amr`、`ogg`、`mp3`、`pcm`。需要转码时可复用 `voice-tools/voice/bin/silk_decoder`（Linux x64）加 `ffmpeg` |
| 视频 | 不下载，记 `status: "skipped"` |
| 文件 | 只带元数据，`status: "metadata_only"` |
| 发送语音 | `POST /api/send {"voice": "<本地路径>"}`，转成 `record` 段交给 NapCat；语音必须单独成条 |

### 5.6 发送接口

- `POST /api/send`：`{ message_type, user_id | group_id, message | text, image, voice, at, quote, client_id }`。私聊未指定目标时默认发给主人。
- `client_id` 幂等：同一 `client_id` 上次为 `SUCCEEDED` 或 `UNKNOWN` 时不重发。
- 返回 `status`：`SUCCEEDED` / `FAILED` / `UNKNOWN` / `CANCELLED` / `PAUSED`，并带 NapCat 原始 `retcode`。
- 兼容 OneBot 风格路径 `/send_private_msg`、`/send_group_msg`，返回 `{status, retcode, data:{message_id}, msg}`；失败时 `retcode` 统一为 `100`，`msg` 为失败原因。

### 5.7 撤回

- OneBot 通知 `friend_recall` / `group_recall`：若被撤回的消息已经转发过，补推一条 `event_kind: "recall"` 的提示；否则只记录。

## 6. 与本地客户端的联动（预留）

| 接口 | 说明 |
|---|---|
| `GET /local/events?since=<seq>` | SSE 事件流，推送 `qq.message`、`qq.sent`、`qq.recall`、`nexus.quota_lock`，带递增 `seq`，支持断线后按 `since` 补收 |
| `GET /local/recent?since=<seq>` | 轮询方式取最近事件（默认保留 200 条） |
| `localClient.pushDisplayState` | 可选：收到并转发 QQ 消息时，向 `localClient.displayUrl` 的 `POST /api/state {"state":"thinking"}` 推一下状态。默认关闭 |

本地客户端订阅 `/local/events`，自行决定何时切换显示状态。两边都只监听 `127.0.0.1`。

## 7. 网页设置面板与安全

1. 只监听 `127.0.0.1`；非回环地址会被强制改回。
2. **防 DNS rebinding**：`Host` 头必须是 `127.0.0.1`、`localhost` 或 `::1`，否则 403。
3. **防跨站请求（CSRF）**：所有修改类接口必须带自定义头 `X-Nexus-Local: 1`；带 `Origin` 且不是本机来源的请求直接拒绝。
4. **可选令牌**：配置 `apiToken` 后，面板 API、发送 API、本地客户端事件口都需要 `Authorization: Bearer <token>`。
5. **事件入口鉴权**：`onebot.eventToken`（Bearer 或 `access_token` 参数）和 `onebot.eventSecret`（`X-Signature` HMAC-SHA1）可选；`onebot.accessToken` 只用于本服务调用 NapCat。
6. **密钥不外露**：面板读取配置时密钥显示为 `********`，`webhookUrl` 只显示域名；面板只能修改白名单内的非密钥字段。
7. **页面安全头**：CSP 只允许同源资源、`frame-ancestors 'none'`、`nosniff`、`no-referrer`。
8. **配置文件权限**：写入采用临时文件加重命名，权限 `0600`。
9. 如需从其他设备访问面板，建议走 SSH 端口转发，而不是把面板暴露到局域网。

## 8. 原型框架

位置：`linux/`，纯 Node.js，零 npm 依赖（需要 Node ≥ 22）。

| 文件 | 内容 |
|---|---|
| `README.md` | 使用说明、接口列表、NapCat 对接方式 |
| `package.json` | `start` / `test` / `probe` 脚本 |
| `config.example.json` | 脱敏示例配置 |
| `src/server.js` | 主服务：路由、防重、白名单、额度锁、限流、webhook 派发与重试、本地客户端事件口、发送 API、面板 API |
| `src/adapters/onebot-v11.js` | OneBot v11 适配器：CQ 码解析、事件归一化、HTTP API 调用、正向 WS 客户端、反向 WS 服务端 |
| `src/adapters/linux-qq-probe.js` | Linux QQ 只读探测与适配器骨架 |
| `src/web-ui/` | `index.html`、`style.css`、`app.js` |
| `test/selftest.js` | 端到端自测 |

## 9. 后续移植清单（原型尚未覆盖）

1. 连发合并窗口与 `burst` 负载。
2. 群发送上限、发送前过时检查、多气泡发送。
3. 图片尚未落盘时先推送、之后补推 `media_update`。
4. 收件箱清理策略。
5. 表情库、黑话学习等附加模块。
6. systemd 用户服务与 NapCat 的启动顺序、掉线告警。
7. 在装好 Linux QQ 的目标机器上运行只读探测，再决定是否评估方案 A。
8. 连接真实 NapCat / Linux QQ 实测收发。

## 10. 风险与注意

- NapCat 属于第三方项目，使用个人 QQ 做自动化存在被风控的可能，与 Windows 注入方案的风险性质相同；建议使用专门的 QQ 号。
- NapCat 的 WebUI 默认端口也要限制在本机并设置 token。
- 原型只在模拟的 NapCat 和模拟 webhook 下做过自测，**尚未连接真实 NapCat 或真实 QQ（未实测）**。

真实环境中如果出现「收消息正常、发消息失败」，排查步骤见 [../docs/AI_LINUX_QQ_COMPAT_FIX.md](../docs/AI_LINUX_QQ_COMPAT_FIX.md)。
