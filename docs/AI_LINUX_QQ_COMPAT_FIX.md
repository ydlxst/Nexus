# 给 AI 的排障指南（Linux 版）：收消息正常、发消息失败

> **未实测 / Untested**：Nexus Linux 版是实验性原型，只在模拟 NapCat 与模拟 Webhook 下通过了端到端自测，尚未连接真实 Linux QQ / NapCat。本文的判断依据是 `linux/src/` 里的代码和 OneBot v11 / NapCatQQ 的公开约定；真实环境中的返回字段可能不同，请以实际抓到的响应为准。

适用对象：在 Linux 上维护 Nexus Linux 版（`linux/`）的 AI 或开发者。读者应当能读文件、跑 shell 命令、用 `curl` 请求本机接口并看日志。

本文只根据仓库里的代码写：`linux/src/server.js`、`linux/src/adapters/onebot-v11.js`、`linux/src/adapters/linux-qq-probe.js`。Windows 版的同类问题见 [AI_QQ_COMPAT_FIX.md](./AI_QQ_COMPAT_FIX.md)，两者的发送链路不同，不要混用步骤。

安装目录按公开仓库的写法记为 `~/Nexus/linux`。文中的 QQ 号、群号都是脱敏示例（机器人 `10001`、测试对象 `10002`、群 `30001`）。

---

## 0. 先确认是不是本文要处理的情况

本文处理的是：

- Nexus Linux 版在运行，NapCat（或其它 OneBot v11 实现）能把消息事件送到 Nexus，Webhook 转发正常。
- 通过 `POST /api/send`、`POST /send_private_msg` 或 `POST /send_group_msg` 发送时失败，表现为下面任意一种：
  - 返回 `retcode: 100`；
  - 返回空对象 `{}` 或无法解析的响应；
  - 发送超时，返回 `status: "UNKNOWN"`；
  - NapCat 日志里出现发送相关的内部调用失败（例如 IPC / 内核调用失败、找不到对应接口）；
  - NapCat 或 Linux QQ 升级后，原本能发的消息开始失败，或事件字段和以前不一样。

如果**收消息也不正常**，先解决事件通道（见 2.2），不要从发送开始查。

先记下版本，后面判断是否版本不匹配时要用：

```bash
node --version
# Linux QQ 版本（按实际安装位置调整）
dpkg -l | grep -i '^ii  linuxqq' ; ls /opt/QQ 2>/dev/null
# NapCat 版本：看 NapCat 启动日志开头，或 NapCat WebUI 的关于页面
cd ~/Nexus/linux && npm run probe     # 只读探测，不修改任何文件
```

---

## 1. 先分清：Nexus 返回的 `retcode: 100` 不等于 NapCat 的 `retcode`

Nexus Linux 版有两种发送入口，返回结构不一样。

### 1.1 OneBot 风格入口会把所有失败都写成 100

`POST /send_private_msg` 和 `POST /send_group_msg` 在 `linux/src/server.js` 里返回：

```json
{ "status": "failed", "retcode": 100, "data": { "message_id": "" }, "msg": "<失败原因或状态>" }
```

这里的 `retcode: 100` 是 Nexus 自己的失败标记，**不是** NapCat 返回的 `retcode`。真正的原因在 `msg` 里，例如 `timeout`、`connect_failed`、`bad_response`、`PAUSED`、`empty_message`、`voice_must_be_sent_alone`、`linux_qq_injection_not_implemented`，或者 NapCat 的 `wording` / `message`。

### 1.2 用 `/api/send` 看 NapCat 的原始返回

`POST /api/send` 返回：

```json
{
  "ok": false,
  "status": "FAILED",
  "retcode": 200,
  "http": 200,
  "message_id": "",
  "error": "<NapCat 的 wording / message，或 timeout / connect_failed / bad_response>",
  "adapter": "onebot-v11"
}
```

- `retcode` 是 NapCat 响应里的原始 `retcode`；连不上、超时或响应不是 JSON 时为 `null`。
- `http` 是 NapCat HTTP API 的 HTTP 状态码。
- `status` 的含义：
  - `SUCCEEDED`：NapCat 返回 `status: "ok"` 且 `retcode: 0`。
  - `UNKNOWN`：超时，或 NapCat 返回 `retcode: 1`（OneBot 约定中表示异步执行），或 HTTP 成功但响应不是 JSON。**消息可能已经发出去了。**
  - `FAILED`：其它失败。
  - `CANCELLED` / `PAUSED`：请求在 Nexus 本地就被拒绝，没有发给 NapCat。

所以分诊时优先调用 `/api/send`，并把完整 JSON 保存下来。

```bash
cd ~/Nexus/linux
curl -sS -X POST http://127.0.0.1:3920/api/send \
  -H 'Content-Type: application/json' -H 'X-Nexus-Local: 1' \
  -d '{"user_id":"10002","message":"nexus-linux-probe 2026-01-01T00:00","client_id":"probe-001"}' | tee /tmp/nexus-send-probe.json
```

这一步会真的尝试发消息。只发给自己或测试号，用一条带时间的短文本，方便事后在聊天记录里核对有没有发出去。带上 `client_id`：如果结果是 `UNKNOWN`，之后用同一个 `client_id` 再调用不会重发，可以避免重复发送。

如果配置了 `apiToken`，请求还要带 `Authorization: Bearer <apiToken>`。不要把 token 写进日志或 Issue。

---

## 2. 逐层检测定位

按顺序做，哪一层失败就停在哪一层。

### 2.1 本地服务状态

```bash
curl -sS http://127.0.0.1:3920/api/status
curl -sS 'http://127.0.0.1:3920/api/logs?limit=50'
```

看：

- `configuredAdapter` 是否为 `onebot-v11`。如果是 `linux-qq-probe`，发送一定失败，错误为 `linux_qq_injection_not_implemented`：这个适配器只是只读探测骨架，不能发送。把 `adapter` 改回 `onebot-v11`。
- `adapter.httpUrl` 是否指向 NapCat 的 HTTP API。
- `adapter.events`、`adapter.lastEventAt`：最近有没有收到事件。收到过说明事件通道通。
- `adapter.ws`、`adapter.lastError`：正向 WS 的连接状态和最近错误。
- 日志里的 `send private status=... retcode=... err=...` 行。
- 如果返回 `status: "PAUSED"`（HTTP 423），是 `pause` 配置暂停了该会话，不是发送链路故障。

### 2.2 OneBot HTTP / WS 连通性与鉴权

直接请求 NapCat，绕开 Nexus：

```bash
# 端口按 NapCat 网络配置里的 HTTP 服务器端口调整
curl -sS -i -X POST http://127.0.0.1:3000/get_login_info \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer <NapCat HTTP 服务器的 token>" \
  -d '{}'
```

| 现象 | 判断 |
|---|---|
| `Connection refused` / `ECONNREFUSED` | NapCat 没启动，或 HTTP 服务器没开，或端口 / 地址和 `onebot.httpUrl` 不一致。Nexus 这时返回 `error: "connect_failed"` 或系统错误码。 |
| HTTP 401 / 403，或响应 `retcode` 为 1401 / 1403 | token 不对。Nexus 用 `onebot.accessToken` 以 `Authorization: Bearer` 调用 NapCat；它必须等于 NapCat HTTP 服务器配置的 token。注意 `onebot.eventToken` 是 NapCat 向 Nexus 上报事件时用的，两者用途不同。 |
| 返回正常 JSON，`status: "ok"` | HTTP API 可用，进入 2.3。 |
| 能连上但返回 HTML 或空内容 | 端口上不是 OneBot HTTP API（可能是 NapCat WebUI 或别的服务）。Nexus 这时返回 `error: "bad_response"`。 |

事件方向（收消息）如果也有问题：

- HTTP 上报：NapCat 的上报地址应为 `http://127.0.0.1:3920/onebot/event`。Nexus 返回 403 且 `retcode: 1403` 表示 `onebot.eventToken` 或 `onebot.eventSecret` 校验失败。
- 反向 WS：NapCat 连接 `ws://127.0.0.1:3920/onebot/ws`，要求 `onebot.reverseWs` 不为 `false`。
- 正向 WS：Nexus 配置 `onebot.wsUrl` 主动连接 NapCat。

### 2.3 `get_version_info` / `get_login_info`

```bash
curl -sS -X POST http://127.0.0.1:3000/get_version_info -H 'Content-Type: application/json' -H "Authorization: Bearer <token>" -d '{}'
curl -sS -X POST http://127.0.0.1:3000/get_login_info  -H 'Content-Type: application/json' -H "Authorization: Bearer <token>" -d '{}'
curl -sS -X POST http://127.0.0.1:3000/get_status      -H 'Content-Type: application/json' -H "Authorization: Bearer <token>" -d '{}'
```

- `get_version_info` 的 `data` 通常包含 OneBot 实现名和版本（NapCat 版本）。记下它，和 NapCat 发布说明里支持的 Linux QQ 版本对照。
- `get_login_info` 应返回当前登录账号的 `user_id`。返回失败说明 QQ 没有登录或已掉线。
- `get_status` 的 `data.online` / `data.good` 为 `false` 时，QQ 侧离线，发送失败不是消息格式问题。

Nexus 面板上的「检查连接」和 `POST /api/adapter/check`（需要 `X-Nexus-Local: 1`）调用的就是 `get_login_info`，可以用来确认 Nexus 到 NapCat 这一段。

### 2.4 最小化发送探针

先绕开 Nexus，直接让 NapCat 发一条纯文本：

```bash
curl -sS -X POST http://127.0.0.1:3000/send_private_msg \
  -H 'Content-Type: application/json' -H "Authorization: Bearer <token>" \
  -d '{"user_id":10002,"message":[{"type":"text","data":{"text":"napcat-probe 00:00"}}]}' | tee /tmp/napcat-send-array.json

# 再用字符串形式（CQ 码）发一次
curl -sS -X POST http://127.0.0.1:3000/send_private_msg \
  -H 'Content-Type: application/json' -H "Authorization: Bearer <token>" \
  -d '{"user_id":10002,"message":"napcat-probe-cq 00:00"}' | tee /tmp/napcat-send-string.json
```

群聊同理，用 `/send_group_msg` 和 `{"group_id":30001, ...}`，只在测试群里做。

然后用 Nexus 的 `/api/send` 发同样的纯文本（见 1.2），对比两边结果。

每次发送后都去 QQ 客户端或聊天记录确认这条文本在不在。**返回失败不等于没发出去，返回成功也不要只凭 `message_id` 下结论。**

### 2.5 区分原因

| 类型 | 怎么认 | 处理方向 |
|---|---|---|
| Nexus 本地拒绝 | `/api/send` 返回 `CANCELLED`（`empty_message`、`target_missing`、`voice_must_be_sent_alone`、`voice_file_not_found`）或 `PAUSED`，`retcode` 为 `null` | 修正请求或暂停配置。请求没有到 NapCat。 |
| 适配器选错 | `adapter` 为 `linux-qq-probe`，`error` 为 `linux_qq_injection_not_implemented` | 改回 `onebot-v11`。 |
| 连接 / 鉴权 | `connect_failed`、`ECONNREFUSED`、HTTP 401/403、`retcode` 1401/1403 | 见 2.2。 |
| 超时 | `status: "UNKNOWN"`，`error: "timeout"`（默认 `onebot.timeoutMs` 为 10000） | 先查聊天记录是否已发出。可能是 NapCat 处理慢、上传媒体慢，或 QQ 侧卡住。不要立刻重发。 |
| NapCat 与 Linux QQ 版本不匹配 | 收消息正常；纯文本直连 NapCat 也失败；NapCat 日志出现内部调用失败、找不到接口、IPC 相关错误；`retcode` 非 0，`data` 为空 `{}` 或 `null`；问题出现在 QQ 或 NapCat 升级之后 | 见 3.1。 |
| QQ 协议风控 / 权限问题 | 纯文本发给自己失败或被拒，NapCat 返回的说明里有发送失败、被限制、权限不足之类的提示；群里机器人被禁言、不是群成员、或短时间发送过多；账号在其它设备上出现异常登录提醒 | 见 3.4。不要反复重试。 |
| 消息段格式问题 | 纯文本能发，带图片、语音、@、引用或自定义 `segments` 时失败；或者数组格式和字符串格式只有一种能成功 | 见 3.2、3.3。 |
| 协议字段变化 | 发送成功但 Nexus 判断为失败或拿不到 `message_id`；或收消息时某些字段缺失。NapCat 响应里的字段名、层级与 OneBot v11 标准（`status`、`retcode`、`data.message_id`）不一致 | 见 3.3。保存原始响应再判断。 |
| 官方 Linux NTQQ 注入偏移失效 | 没有使用 NapCat，而是走注入 / LiteLoader 方式；QQ 更新后收不到消息或发送失败；`npm run probe` 显示 `package.json` 的 `main` 或 LiteLoader 痕迹与更新前不同 | 见 3.5。Nexus Linux 版目前没有实现注入发送。 |

---

## 3. 修复与兜底

### 3.1 NapCat 版本与 Linux NTQQ 版本对齐

1. 记录当前 NapCat 版本、Linux QQ 版本、出问题的时间和最近一次升级时间。
2. 查阅 NapCat 的发布说明，确认该 NapCat 版本支持的 Linux QQ 版本。
3. 如果使用者同意，把两者对齐到 NapCat 支持的组合。更换 QQ 版本前先备份 NapCat 配置和登录数据目录。
4. 对齐后重启 NapCat，重复 2.3 和 2.4 的纯文本探针。
5. 如果不能升级或降级，进入 3.6 的临时绕过。

### 3.2 消息段降级回退

如果纯文本能发、富媒体不能发，按从复杂到简单的顺序降级，每一步只发一条并核对聊天记录：

1. 去掉引用（`reply`）和 @，只发文字。
2. 图片：确认文件路径对 NapCat 进程可见。Nexus 发送图片时使用 `file://<绝对路径>`；如果 NapCat 运行在 Docker 或另一个用户下，它可能读不到这个路径。可以改用 NapCat 能访问的路径，或暂时只发文字说明。
3. 语音：Nexus 要求语音单独成条，并且文件存在。确认文件格式 NapCat 能处理；不行就先改为发文字。
4. 自定义 `segments`：检查每段是否是 `{"type": "...", "data": {...}}`，`type` 是否是 OneBot v11 标准段名。

### 3.3 切换纯文本 / 标准 OneBot v11 段格式

- Nexus 发给 NapCat 的 `message` 是**数组段格式**（`linux/src/adapters/onebot-v11.js` 的 `sendPrivate` / `sendGroup`）。
- 如果 2.4 中字符串格式成功、数组格式失败，说明对方实现对数组格式支持有问题。可以临时让调用方改走能成功的格式，但这需要改 Nexus 代码；改之前先备份 `linux/src/adapters/onebot-v11.js`，并在 Issue 里附上两种格式的原始响应。
- 如果 NapCat 返回成功，但字段和标准不同，导致 Nexus 判断失败：Nexus 只在 `status === "ok" && retcode === 0` 时判定成功。对照保存下来的原始响应，确认是不是成功标志放在了别的字段。不要在没核对聊天记录前把失败改判为成功。
- 最稳妥的兜底是只发纯文本，等格式问题确认后再恢复富媒体。

### 3.4 QQ 协议风控 / 权限问题

- 停止自动重试。短时间内反复发送可能加重限制。
- 在 QQ 客户端里手动给同一个对象发一条，看是否也被拒绝。手动也失败，基本可以确定是账号、权限或风控问题，不是 Nexus 的问题。
- 群聊检查机器人是否在群内、是否被禁言、是否有发言权限。
- 等待一段时间后再用一条测试文本确认，期间不要改代码。

### 3.5 官方 Linux NTQQ 注入方式

Nexus Linux 版的 `linux-qq-probe` 适配器只做只读探测，发送接口固定返回 `linux_qq_injection_not_implemented`。如果使用者在 Linux 上用的是注入或 LiteLoader 方式，并且 QQ 更新后失效：

1. 运行 `npm run probe`，保存输出，确认 QQ 安装位置、`package.json` 的 `main`、LiteLoader / NapCat 痕迹。
2. 不要在排查发送时修改 QQ 的程序文件。
3. 建议切回 NapCatQQ + OneBot v11（`adapter: "onebot-v11"`），这是 Linux 版默认且已在模拟环境自测过的路径。

### 3.6 不强行升级 Linux QQ 时的临时绕过与日志留证

使用者不想更换 Linux QQ 版本时：

1. **留证**：保存以下内容到本机目录，不要直接贴到公开 Issue：
   - `/api/status` 和 `/api/logs` 的输出；
   - `/api/send` 的完整返回；
   - 直连 NapCat 的 `get_version_info`、`get_login_info`、`get_status` 和两种格式发送探针的完整返回；
   - NapCat 日志中对应时间段的内容；
   - `npm run probe` 的输出；
   - 聊天记录里测试文本是否出现的核对结果。
2. **降级发送**：只发纯文本；富媒体改为文字说明或稍后再发。
3. **人工兜底**：必要时由使用者在 QQ 客户端手动发送。
4. **避免重复**：发送结果为 `UNKNOWN` 时，先核对聊天记录；调用方使用固定 `client_id`，Nexus 对上次结果为 `SUCCEEDED` 或 `UNKNOWN` 的同一 `client_id` 不会重发。
5. 对外反馈时，把留证内容脱敏后再附上：去掉真实 QQ 号、群号、昵称、token、webhook 地址和本机用户目录。

### 3.7 安全边界与回滚

1. 改任何文件前先复制备份，例如 `cp linux/src/adapters/onebot-v11.js linux/src/adapters/onebot-v11.js.bak`。`*.bak` 已被 `.gitignore` 忽略。
2. 只改 Linux 版目录 `linux/`，不要改 Windows 版的 `js/`、`bridge/`。
3. 所有探测接口都只应监听 `127.0.0.1`。不要为了排查把 Nexus、NapCat HTTP API 或 NapCat WebUI 暴露到局域网。
4. 测试只发给自己或测试号，每次一条带标记的短文本。
5. 回滚：恢复备份文件，重启 Nexus Linux 版（`node src/server.js`），再跑 `npm test` 确认 64 项自测仍通过。配置改坏时可以用 `config.example.json` 重新生成，再填回本机配置。
6. 不要把 `config.json`、token、真实号码写进公开文档或提交。

---

## 4. 给 AI 的安全操作清单

1. 先保存 `/api/send` 的完整 JSON，再判断原因；不要只看 `/send_private_msg` 的 `retcode: 100`。
2. 按顺序排查：本地服务状态 → OneBot 连通性与鉴权 → `get_version_info` / `get_login_info` / `get_status` → 最小化发送探针 → 区分原因。
3. 任何失败之后，先核对聊天记录，确认消息是否已经发出，再决定是否重试。
4. `UNKNOWN` 表示结果不确定，不要当作失败直接重发。
5. 更换 QQ 或 NapCat 版本、修改 QQ 程序文件之前，必须得到使用者同意。
6. 修复后记录：Linux QQ 版本、NapCat 版本、原因分类、改了什么、成功判定依据。不要把一次未经验证的适配当成所有版本都适用。
7. 结果和脱敏后的留证欢迎提交到 [GitHub Issues](https://github.com/ydlxst/Nexus/issues)，帮助把 Linux 版从「未实测」推进到实测可用。
