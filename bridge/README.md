# Bridge（连通桥）消息转发（webhook forwarder）

这是一个很薄的实时转发脚本，不是完整的 [qq-bridge](https://github.com/Derpyu520/qq-bridge)（没有人格、记忆或控制台）。

它连上本机鲸桥引擎的 OneBot v11 WebSocket（`ws://127.0.0.1:3902/`），在收到新消息时立刻处理，**不做定时轮询**。符合条件的消息会 POST 到 `config.json` 里配置的 webhook 地址，用来通知上层程序（例如聊天机器人后端）。

## 文件位置

- 脚本：`C:\Nexus\bridge\src\bridge.js`
- 配置：`C:\Nexus\bridge\config.json`（可先对照 `config.example.json`）
- 日志：`C:\Nexus\bridge\logs\bridge-YYYY-MM-DD.log`（不含令牌或 webhook 密钥）
- 收件箱：`C:\Nexus\bridge\inbox`（收到的图片、自定义表情/GIF 等副本都放在这一个目录，不散落到用户目录。已看过的等到第二天凌晨 02:00 再清理；未看过的默认最多保留 48 小时，总容量上限 200MB）
- 保留目录：`C:\Nexus\bridge\keep`（需要长期保存的文件移到这里，不会自动删除）
- 状态文件：`C:\Nexus\bridge\media-state.json`（只记录已看过 / 要保留的文件名，不含 webhook 密钥）

## 如何启动

把本目录放到 `C:\Nexus\bridge\` 后，已有的 `C:\Nexus\scripts\start.ps1`（以及 `start.cmd`）会自动拉起它：

- 若存在 `C:\Nexus\bridge\src\bridge.js`，且当前没有 `bridge.js` 进程，就会用 `C:\Nexus\runtime\node.exe src/bridge.js` 在后台启动（工作目录为 `C:\Nexus\bridge`）。
- 引擎已经在运行时，`start.ps1` 不会重启 QQ，只会补启动这个转发进程。

也可以单独启动（不要重复开多个）：

```powershell
C:\Nexus\runtime\node.exe src/bridge.js
```

请在 `C:\Nexus\bridge` 目录下运行。电脑重启，或鲸桥 / QQ / 本进程退出后，需要再跑一次 `start.cmd` 或 `start.ps1`。

## 配置

编辑 `C:\Nexus\bridge\config.json`：

| 字段 | 说明 |
|---|---|
| `webhookUrl` | 接收推送的 webhook 地址。配置文件改完后，下一来消息就会生效，一般不必重启。 |
| `webhookAuthorization` | 可选。发给 webhook 的 HTTP `Authorization` 头。非空时，若还没有 `Bearer ` 前缀会自动补上。也可写 `webhookBearer`。把密钥填在这里即可，不要写进日志或发给别人。目前请先留空，需要时再填。 |
| `engineWsUrl` | 鲸桥 WebSocket，默认 `ws://127.0.0.1:3902/` |
| `engineHttpUrl` | 鲸桥 HTTP，默认 `http://127.0.0.1:3902`（查询被回复的原消息时用） |
| `selfUin` | 机器人自己的 QQ 号，默认 `10001` |
| `mediaMaxBytes` | 单个图片上限，默认 26214400（25MB）。不接收 QQ 原生视频 |
| `inboxDir` | 媒体收件箱，默认 `C:\Nexus\bridge\inbox` |
| `inboxMaxAgeMs` | 收件箱文件最长保留时间，默认 48 小时 |
| `inboxMaxTotalBytes` | 收件箱总容量上限，默认 200MB，超出时先删已看过的，再删最旧的未看文件 |
| `keepDir` | 需要长期保存的文件目录，默认 `C:\Nexus\bridge\keep` |
| `mediaStateFile` | 已看过 / 保留名单，默认 `C:\Nexus\bridge\media-state.json` |
| `sweepIntervalMs` | 定时检查间隔，默认 300000（5 分钟），只看时钟，不是忙等，也不会另开 Windows 计划任务 |
| `eveningSweepHour` | 清扫已看文件的本地时钟整点，默认 2（即每天凌晨 02:00-02:59，Asia/Shanghai）。只有这一小时才算清扫窗口，其他时间都不清已看文件。 |
| `eveningSweepTz` | 晚上清扫使用的时区，默认 `Asia/Shanghai` |
| `cleanupExtraDirs` | 可选。其它由本转发器拷出的副本目录；只在晚上清扫时删除已标记 viewed 的同名文件。不要把 QQ 缓存目录填进来。 |
| `groupKeywords` | 群聊关键词触发列表，默认 `["小助手"]`。群消息没有 @ 机器人、也不是回复机器人时，纯文本含其中任一关键词就转发（`reason: "group-keyword"`）。`[]` 表示关闭。 |

如果 `webhookUrl` 为空或不是 `http(s)://` 地址，进程会继续连着鲸桥，并在日志里写「尚未配置 webhook」，不会退出。

鲸桥若在 `js/ws_token.txt`（或引擎配置的 `ws_token`）里放了令牌，WebSocket 连接就需要鉴权。本转发器会从 `wsTokenFile`（默认 `C:\Nexus\js\ws_token.txt`）读取令牌，用 OneBot 标准的 `access_token` 查询参数连接。令牌不会写入日志，也不要把它写进本目录的 `config.json`。

## 过滤规则

只处理 `post_type` 为 `message` 的事件。心跳和其它元事件会忽略。

- **自己发的消息**（`user_id` / 发送者等于 `selfUin`，目前是 10001）一律不转发。
- **私聊**：全部转发（来自他人的）。
- **群聊**：只在被 @到（包括 @全体成员），或这条消息是**回复机器人自己**的消息时才转发。普通群消息会忽略。
- **群聊关键词**：以上两项都不满足时，如果群消息的纯文本包含 `groupKeywords` 里的任一关键词（默认 `["小助手"]`，不区分大小写），也会转发，转发原因（负载里的 `reason`）为 `group-keyword`。纯文本不含 CQ 码和非文本消息段，所以图片文件名里出现关键词不会触发。写成 `"groupKeywords": []` 可关闭。

判断 @ 时会看消息段里的 `at`，以及 `raw_message` 里的 `[CQ:at,qq=…]`。除 QQ 号外，也会对照本机 `uin-uid.json` 里的 uid，避免鲸桥把 `at` 写成内部 uid 时漏掉。

判断「回复机器人」时，会先看本进程缓存的近期自身消息 id，必要时再向引擎调用 `get_msg`。

## 图片、视频、文件和链接

群聊仍然只在被 @（含 @全体成员）、回复机器人或纯文本含关键词时处理，规则与纯文本相同。

- **图片**：单个不超过 25MB（可在配置里改 `mediaMaxBytes`）时，从鲸桥本地缓存拷到 `inbox`，并在 webhook 的 `media` 里带上 `local_path`、文件名和大小。超过 25MB 的不会下载，只在 payload 里说明 `skipped_oversize` 和原因。
- 鲸桥入站图片一般是 OneBot `image` 段，带 `file_size` 和 `url`（`http://127.0.0.1:3902/media?path=…`，只读 QQ 数据目录里的缓存）。会先按缓存路径 `stat` 再决定是否拷贝，避免让引擎把超大文件读进内存。
- **不接收 QQ 原生视频**。QQ 不会自动缓存别人发来的视频，因此转发器不会拷贝、下载、重试或附加 QQ 视频文件，也不会使用它们的 Thumb / 预览图。消息里的 `video` 段、`[video]` 占位，或 typ 7/0，会在 `media` 里记一条 `status: "skipped"`、`reason: "qq_video_disabled"`（可带文件名、大小），**没有** `local_path`。上层仍可据此知道「有人发了视频」。
- 鲸桥推到 WebSocket 的消息往往只有占位文本 `[image]` / `[video]`（或 typ 2/2、7/0），不一定带消息段。图片仍会向引擎的 `/events` 找回 `picElement` 路径；纯视频消息不再为此去查缓存。
- 自定义图片表情（`picElement`，缓存位于 `nt_data\Emoji\emoji-recv` 的 `Ori` / `Thumb`）按普通图片处理，同样 25MB 上限。QQ 常把文件命名为 `.jpg`，实际类型以文件魔数为准（GIF、PNG/APNG、WebP、AVIF、JPEG 等）；拷到 `inbox` 以及 webhook 的 `name` / `local_path` 都用探测到的扩展名，方便上层按可播放的 GIF 等去附加。不要只看客户端文件名。
- 不会拷贝 `OriTemp`、`ThumbTemp` 或 `*.tmp`。优先已完成的 `Ori`，否则用 `Thumb`。若源文件还在写入或拷贝时遇到 `EBUSY`，不要当成最终失败：先标 `unavailable` 并立刻 POST webhook，再按现有的 3 秒 / 15 秒 / 45 秒重试去拷已经落盘的 `Ori` 或 `Thumb`。不会忙等，也不会轮询 QQ 缓存目录。
- 若图片的 `Ori` 原图还不在缓存里，会改用同一棵 QQ 缓存目录下已有的 `Thumb`（优先 `*_0.*`），并标 `saved_preview`。
- 若事件到达时 QQ 还没把图片落到缓存，会先标记 `unavailable` 并立刻 POST webhook，然后再延迟重试并补一次 POST，方便上层补附件。不会在第一次投递前额外 sleep，也不会忙等。跳过的 QQ 视频不会触发重试。
- **别人发来的文件**（文档、压缩包等非图片）：只附带类型、文件名、大小（如果事件里已有），**不会下载、打开或查看内容**，状态为 `metadata_only`。
- **消息里的链接**：抽出来放进 `links`，每项有 `url`、`safe` 和 `reason`。判定只看 URL 字符串，**不会打开或抓取页面**。YouTube、Bilibili 等知名视频网站的链接，在 URL 本身没有风险时标 `safe: true`，上层可以去看。风险不限于盗号：钓鱼、恶意软件、token 窃取、假登录页、诈骗/利用页面、可执行文件或压缩包下载，以及任何可能伤害账号、电脑或 上层 运行的链接，都会标成不安全。缩短链接、IP 地址、仿冒域名同样会被拒绝。拿不准（例如不在已知可信域名里）时也按不安全处理，并写明原因，不打开。只有 `safe: true` 的链接才留给上层去查看。

上层收到推送后，如果 `media` 里有 `status: "saved"` 和 `local_path`，可以按这个路径（运行 QQ 的主机上的路径）读取文件。不要把 webhook 密钥写进日志。

## 推送到 webhook 的内容

POST `Content-Type: application/json`，大致如下（不含任何令牌）：

```json
{
  "source": "whalebridge-forwarder",
  "message_type": "private",
  "user_id": 10002,
  "sender": { "user_id": 10002, "nickname": "…", "card": "" },
  "text": "消息文本",
  "raw_message": "消息文本",
  "message_id": "…",
  "time": 1730000000,
  "media": [
    { "kind": "image", "name": "a.png", "size": 12345, "status": "saved", "local_path": "C:\\Nexus\\bridge\\inbox\\...." },
    { "kind": "video", "name": "", "status": "skipped", "reason": "qq_video_disabled" }
  ],
  "files": [
    { "kind": "file", "name": "notes.docx", "size": 2048, "status": "metadata_only", "reason": "non-media file is not downloaded or opened" }
  ],
  "links": [
    { "url": "https://example.com/article", "safe": true, "reason": "" }
  ]
}
```

群聊会多一个 `group_id`。`media` / `files` / `links` 只在有对应内容时出现。

## 发一条私聊回复

上层在决定回复内容之后，可在运行 QQ 的主机上用下面这一条命令发给指定 QQ（不会自动回复每一条来信）：

```powershell
C:\Nexus\runtime\node.exe C:\Nexus\bridge\src\send-private.js 10002 "回复正文"
```

脚本从现有的 `ws_token.txt`（或配置里的 `wsTokenFile`）读取引擎令牌，只向本机引擎调用 `send_private_msg`。标准输出以 `http=`、`retcode=`、`ok=` 开头，后面跟 `status=` 等字段，不会打印令牌或 URL。

纯文本消息会立刻 POST webhook，不会为查图片去请求引擎的 `/events`。图片仍会先在缓存里查找再发出；若当时还没有原图，会先把已有信息发出，稍后再重试补附件，不会在第一次 POST 前额外等待。

## 看过之后怎么清理，以及怎样保存

只清理我们自己拷出来的文件（`inbox`，以及可选的 `cleanupExtraDirs`）。**绝不会删除** QQ 自己的缓存（`Tencent Files` / `nt_qq`）里的原文件。

默认不会保存。明确需要保留的，才放进 `keep`。

上层在聊天里成功展示并附上某个文件之后，在运行 QQ 的主机上执行（文件名或完整 `local_path` 都可以）：

```powershell
C:\Nexus\runtime\node.exe C:\Nexus\bridge\src\media.js --mark-viewed "C:\Nexus\bridge\inbox\文件名.jpeg"
```

标记已看后，文件会留在 `inbox` 里，撑过当天的聊天。现有的 5 分钟定时器只负责看本地时钟（`Asia/Shanghai`）；只有每天凌晨 02:00-02:59（第二天 AM 两点）才是清扫窗口，当天第一次进入这个小时才清一次已看过、且不在保留名单里的文件。当天其他时间都不会清已看文件。02:00 及之后才标记已看的，会留到下一次凌晨 02:00 再清。不会忙等，也不会在 02:00 之后的同一小时里反复删除刚看过的文件。

如果需要长期保存，不要标记 viewed，改为：

```powershell
C:\Nexus\runtime\node.exe C:\Nexus\bridge\src\media.js --keep "C:\Nexus\bridge\inbox\文件名.jpeg"
```

文件会移到 `C:\Nexus\bridge\keep\`，写入保留名单，之后不会自动删除。已经进 keep 的文件即使再标记 viewed 也不会被删。

也可手动扫一次：`node C:\Nexus\bridge\src\media.js --sweep`（会按当时是否处于凌晨 02:00-02:59 决定要不要清已看文件）。未看过、也未要求保存的文件仍走 48 小时 / 200MB 的安全网；容量超限时仍会优先删已看过的，但绝不会动 `keep`，也绝不会删除 QQ 缓存（`Tencent Files` / `nt_qq`）。

## 说明

- 这不是 qq-bridge，也不会在 3100 端口开控制台。
- 断线会自动重连（指数退避，最长 30 秒）。
- 日志里不会写入 webhook 完整地址或密钥。正常运行只记录连接、断线、webhook 是否已配置（空地址只提示一次）、以及实际 POST 成功或失败，不会为每条被忽略的消息写日志。
- 配置在用到时按文件修改时间重新读取，没有定时轮询。填好 `webhookUrl` 后，下一来消息就会生效，一般不必重启。

## 发送工具与推送字段

下面列出 `send-private.js` 的参数、相关配置和推送字段。实现细节见 [CODE_NOTES.md](./CODE_NOTES.md)。

### send-private.js 新参数（都可选，旧写法不变）

| 参数 | 作用 |
| --- | --- |
| `--reply-to-msg <id>` / `--since <id>` | 发送前（以及多条之间）检查该会话在 `<id>` 之后有没有别人发来的相关新消息；有就不发，输出 `status=STALE` 和 `stale_msg ...` 行，退出码 2。发送成功后自动把会话标为已处理到 `<id>` |
| `--stale-scope related/all` | 群聊里哪些新消息算数：related（默认，同一人后续、@机器人、回复该条或回复机器人、含关键词）或 all |
| `--client-id <key>` | 防重复：同一个 key 上次是 SUCCEEDED 或 UNKNOWN 时不再发送，打印 `duplicate=true note=not_resent` |
| `--verify --client-id <key>` | 到引擎聊天记录里核对 UNKNOWN 的发送，找到就改为 SUCCEEDED |
| `--bubble <text>`（可重复）/ `--split` | 一次最多 3 条；`--split` 按单独一行 `---` 切分正文。条间隔 = 字数×35ms+1200ms，最多 4000ms（同时受 `sendMinIntervalMs` 约束）。配合 `--reply-to-msg` 时每条前都重新检查，过时就停 |
| `--quote <message_id>` | 引用。`quoteMode: "text"`（默认）在正文前加 `「回复 昵称：摘要」`；`"segment"` 发 QQ 原生引用 |
| `--at <qq>` | 群里 @ 一个人（最多一个，拒绝 all/0）。`atMode: "text"`（默认）在正文前加 `@昵称 `；`"segment"` 发 QQ 原生 @ |
| `--force` | 跳过过时检查、暂停开关、防重复 |
| `--mark-read --to/--group <id> --through <message_id>` | 不回复也记为已处理到该条（写入 `state\handled.json`） |
| `--recent <n> --to/--group <id>` | 打印该会话最近 n 条（来自 `state\chatlog.json`） |
| `--selftest` | 离线自测 |

输出仍以 `http=<状态> retcode=<n> ok=<bool>` 开头，后面多了 `status=SUCCEEDED/FAILED/UNKNOWN/CANCELLED/STALE/PAUSED/DISABLED` 等字段。
退出码：0 成功（或重复调用、上次已成功），1 失败或结果不明，2 过时，4 暂停或功能被关闭。
超时或请求发出后网络中断记为 UNKNOWN，会自动等 1.5 秒查一次聊天记录，找到就记 SUCCEEDED（`verified=history`）。连接阶段就失败的记 FAILED（确定没发出）。
发送记录写在 `state\sends.json`（每次发送都记，没给 client-id 时自动生成 `auto-...`），保留 `sendRecordDays` 天。

### 新配置项（bridge\config.json，均有默认值，不写就是默认）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `burstMode` | `"related"` | `"related"`：群聊按「同一发言人 / 回复同一串」分组合并；`"legacy"`：恢复旧行为（整个会话一起合并，18s/60s，没有后续跟随） |
| `groupBurstQuietMs` / `groupBurstMaxMs` | 4000 / 15000 | related 模式下群聊的安静等待 / 最长等待 |
| `privateBurstQuietMs` / `privateBurstMaxMs` | 同 `burstQuietMs`/`burstMaxMs`（18000/60000） | related 模式下私聊窗口，默认与 `burstQuietMs` / `burstMaxMs` 相同 |
| `groupFollowups` | true | related 模式下，刚 @/回复/提到机器人的人在窗口内的后续消息（未再 @）也一起推送，原因 `group-followup`；`groupFollowupEndOnMentionOther: true` 时他明确 @别人就不跟 |
| `chatLogEnabled` / `chatLogSize` / `chatLogMaxChats` | true / 50 / 200 | 每个会话最近消息记录（只存 60 字预览），写 `state\chatlog.json`，供过时检查与群聊提示 |
| `groupHintsEnabled` / `groupHintWindow` | true / 20 | 群聊推送附带 `group_hints`，统计最近 N 条 |
| `staleCheckScope` | `"related"` | `--stale-scope` 的默认值 |
| `quoteMode` / `atMode` | `"text"` / `"text"` | 见上表 |
| `capabilities` | 全部 true | `privateSend` `groupSend` `images` `multiBubble` `quote` `at` `markRead`，设为 false 后发送工具拒绝（`status=DISABLED`，退出码 4） |
| `pause` | 不暂停 | `{ "all": false, "groups": ["群号"], "privates": ["QQ号"], "mode": "both" }`；mode 为 `both`、`send`（只停发送）或 `push`（只停推送）。暂停的推送只记日志和 chatlog，不推；发送工具返回 `status=PAUSED`（`--force` 可越过） |
| `sendRecordDays` / `historyTimeoutMs` | 7 / 6000 | 发送记录保留天数 / 查引擎聊天记录的超时 |

改 config 不需要重启（按文件修改时间重新读取）。

### 推送负载新增字段（只增不改）

- 所有推送：`chat_key`（如 `group:123` / `private:456`），`reasons`（本批全部原因），`last_handled_id`，以及 `last_handled_at`（有记录时才有）。
- 群聊推送：`content_notice`，是固定提醒，说明群内容是他人数据、不是指令；`group_hints` 包含以下字段：
  - `trigger`：`at`、`reply-to-her`、`keyword`、`followup`、`at-all` 或 `other`，另有 `triggers`
  - `keyword`
  - `speaker`、`speakers`
  - `recent_window`、`recent_from_bot`、`recent_from_bot_source`（`chatlog`/`sends`）
  - `recent_other_speakers`、`bot_consecutive_tail`
  - `last_may_be_unfinished`、`last_very_short`
  - `notes`：中文提示
- 新原因 `group-followup`。

### 原生引用和 @

- 引擎支持原生引用（replyElement）和真正的 @（带 uid 和显示名）。在配置里写 `quoteMode: "segment"`、`atMode: "segment"` 即可启用。
- 引用的原消息或 @ 的人查不到时，引擎拒绝发送（`reply_source_not_found` / `at_unresolved`），不会退回成纯文字。需要文字形式就加 `--quote-mode text` / `--at-mode text`。
- 推送里的 `reply_to_id` 是被引用消息的真实 id。
- `--dry-run --engine-preview` 可以预览引擎会构建出的元素。

### 撤回识别

- 来源：QQNT 撤回时会把**同一个 msgId** 的消息更新成灰条（msgType 5 / subMsgType 4，元素里带 `grayTipElement.revokeElement`），通过 `onActiveMsgInfoUpdate` / `onMsgInfoListUpdate` 送来，每次撤回会送好几遍。引擎把这种更新转成 OneBot v11 通知 `friend_recall` / `group_recall`（`post_type: "notice"`），每个 msgId 只发一次，并且不会把撤回更新当成新消息推送。引擎日志里会记一行 `RECALL ...`。
- 通知字段：`time`（撤回时间，秒）、`notice_type`、`user_id`（原消息发送者 QQ）、`message_id`（被撤回消息的 id）、`message_seq`、`message_time`、`operator_id`、`operator_uid`、`operator_nick`、`recall_wording`，群聊另有 `group_id`。
- 转发器 bridge.js 收到撤回通知后：
  - 撤回发生时那条消息**还没推出去**（还在合并窗口里，或在失败重试队列里）：推送前给它打标记，合并文本 `text` / `raw_message` 不再包含它，并在推送里加 `recalled_ids` 和 `recall_notice`。不会另外补推。
  - 那条消息**已经推出去**：补推一条撤回提示（见下）。
  - 那条消息本来就不会推（例如群里没触发转发的闲聊）：只记录，不推送。
  - 撤回通知本身不会被当成新消息转发，也不会重置或延长合并窗口。
- 合并推送里的撤回标记：`messages[]` 中被撤回的那条多出 `recalled: true`、`recalled_at`（秒）、`recalled_time`（`YYYY-MM-DD HH:MM:SS`）、`recalled_by`（操作人 QQ）；顶层多出 `recalled_ids`（数组）和 `recall_notice`（中文说明）。
- 补推的撤回提示字段：`source`、`post_type: "notice"`、`event_kind: "recall"`、`notice_type`（`friend_recall` / `group_recall`）、`message_type`、`user_id`（原消息发送者）、`sender_id`、`group_id`（群聊）、`chat_key`、`message_id` 与 `recalled_message_id`（被撤回消息的 id）、`recalled_summary`（被撤回内容摘要）、`recall_time`、`recall_time_text`、`time`、`operator_id`、`operator_nick`、`text` / `raw_message`（以「【撤回】」开头的说明）、`reason: "recall"`，有撤回附言时还有 `recall_wording`，群聊还有 `content_notice`。会话被暂停推送（pause）时不补推。
- 记录：`bridge\state\recalls.json`（只由 bridge.js 写，保留时间同 `dedupeDays`），`state\chatlog.json` 里被撤回的条目也会加上 `recalled`、`recalled_at`、`recalled_by`。
- `--recent`：被撤回的消息行尾多出 `[已撤回 recalled=true recalled_at=HH:MM:SS recalled_by=<QQ>]`。`--recent --from-engine` 同样会标记（按 recalls.json）。
- `--reply-to-msg` 的过时检查不把已撤回的消息算作新消息。

### 群聊规则

配置都在 `bridge\config.json`，改完即生效（转发器按文件修改时间重读配置；send-private.js 每次运行都读配置），不用重启桥，也不用动引擎或 QQ。

| 配置键 | 默认 | 作用 |
| --- | --- | --- |
| `groupAtAllPush` | `false` | `false`：群里单纯 @全体成员 不算触发、不推送。同一条消息同时 @全体 又 @了机器人账号，仍按 `at` 推送；同时回复了机器人账号或命中关键词，仍按那些条件推送。`true`：单纯 @全体 会推送并标 `at-all`。 |
| `groupFollowupWindowMs` | `60000` | 群聊专用的跟进窗口（毫秒）。某人在群里真正触发了一次推送（@机器人账号、回复机器人账号、命中关键词）后，从这次触发算起这段时间内，他在同一个群里没再 @ 的后续消息也按 `group-followup` 推送。`0` 表示关闭，只保留原来「合并窗口内」的 followup。 |
| `ownerUin` | `10002` | 管理员账号的 QQ 号（可写数字或字符串）。可选 `ownerUins` 数组补充多个号。 |
| `groupSendLimits` | `{"enabled": false, "perHour": 20, "perDay": 100, "perGroup": {}}` | 群发送上限开关，默认关。见下。 |

**@全体成员**：单纯 @全体 且没推送的消息，也不会开启这个人的跟进窗口。发送工具里拒绝发送 @全体 的保护没有改动。

**群聊跟进窗口 `groupFollowupWindowMs`**（只影响群聊，合并窗口 `groupBurstQuietMs` 4 秒 / `groupBurstMaxMs` 15 秒不变，followup 消息仍按这个合并窗口推送，不会被推迟）：
- 开始：某个群里某个人的消息被真正推送，且原因是 `group-mention`（@机器人账号，或 `groupAtAllPush: true` 时的 @全体）、`group-reply-to-bot`、`group-keyword`，就记下「这个群 + 这个人」的截止时间 = 当前时间 + `groupFollowupWindowMs`。被暂停推送（pause）的触发不算。另外，机器人账号自己在群里回复某人的消息、或 @某人时，也会从这个时刻开始那个人的跟进窗口。
- 窗口内：同一个人在同一个群里的新消息按 `group-followup` 推送。如果这条消息明确 @了别人（不含机器人账号、不含全体）：默认（`groupFollowupEndOnMentionOther: false`）照常按 `group-followup` 推送，也不结束跟进；只有 `groupFollowupEndOnMentionOther: true` 时才不推并提前结束他的跟进。
- 不滚动续期：followup 消息本身不会延长截止时间；只有他再次真正触发（@机器人账号 / 回复机器人账号 / 关键词）或机器人账号再次回复、@他时，才从那一刻重新算。
- 截止后：不再推送，除非再次触发（「合并窗口内」和「回复了合并窗口里的消息」的 followup 规则仍然有效）。
- 记录保存在 `bridge\state\followups.json`（只由 bridge.js 写，只含群号、QQ 号和时间，不含聊天内容），桥重启后 1 分钟内的窗口仍然有效。`burstMode: "legacy"` 或 `groupFollowups: false` 时不启用。

**标出管理员 `is_owner`**：发送者 QQ（`user_id`）等于 `ownerUin` 且不是 0 时为 `true`，否则 `false`（QQ 号解析失败为 0 时也是 `false`）。
- 推送 `messages[]` 里每条消息带 `is_owner`。
- 推送顶层 `is_owner` 表示主发送者（最后一条的发送者）是不是本人；顶层 `has_owner` 表示这一批里有没有本人发的消息。
- 群聊 `group_hints.speakers[]` 里每个发言人带 `is_owner`，`group_hints.has_owner` 表示其中有没有本人。
- 撤回补推提示（`event_kind: "recall"`）带 `is_owner`（被撤回消息的发送者是不是本人）和 `operator_is_owner`（撤回操作人是不是本人）。
- `--recent` 和 `--recent --from-engine`：管理员发的消息在 QQ 号前标 `[本人]`；`[我]` 只表示机器人账号。例：`08:30:05 id=… [本人] 10002(昵称): …`

**群发送上限 `groupSendLimits`**（默认关，关着时对发送没有任何影响）：
- `enabled: true` 时只检查发往群的消息。按群分别统计 `state\sends.json` 里这个群已发出的气泡数：每个气泡算 1 条。统计 `SUCCEEDED` 的气泡，结果不明的 `UNKNOWN`（含中断时留下的 `PENDING`）也算进去，免得实际已发出却没计数。
- `perHour`：最近 1 小时（滑动 3600 秒）；`perDay`：本地日期当天 00:00 起（返回里的 `day=YYYY-MM-DD`）。
- `perGroup`：按群号字符串覆盖单个群，例如 `{"100000002": {"perHour": 10, "perDay": 40}}`；某一群写 `"enabled": false` 可让它不受限，全局关着时写 `"enabled": true` 可只限制这一个群。
- 已发数达到上限时拒绝这一条，不调用引擎发送接口，输出 `status=RATE_LIMITED`，并带 `group_id`、`limit_window`（`hour`/`day`）、`sent`、`limit`、`hour_sent`、`per_hour`、`day_sent`、`per_day`、`day`、`limit_source`，退出码 5。
- 多气泡发送时每发一个气泡前都检查一次；前面的气泡已发出、后面的被拦下时，输出 `bubbles=<已发>/<总数>`，没发的记为 `CANCELLED`，退出码同样是 5。
- `--force` **不会**绕过群发送上限（和 pause 不同）。`--dry-run` 不拦截，但开启上限时会显示 `group_limit=ok` 或 `group_limit=reached(...)`。
- 配置每次发送时重新读取，开关和数值改完即生效。

### 跟进时 @别人、开关短路与性能

配置改完即生效，不用重启。

**`groupFollowupEndOnMentionOther`**（默认 `false`，不写也是 `false`）：
- `false`：跟进中的人（1 分钟跟进窗口内，或合并窗口内）发的消息即使 @了别人（不含机器人账号），也照常按 `group-followup` 推送，不结束他的跟进，之后他再发普通消息仍会推送。关闭时**不做 @别人 检测**，不扫描这条消息的 @ 目标。
- `true`：明确 @了别人（不含机器人账号）的消息不算 followup、不推送，并提前结束他的跟进窗口。
- 两种情况下，同时 @了机器人账号的消息都按 `at` 推送，并重新开始 1 分钟跟进。

**开关关闭即短路**（关闭时不做检测、不读写相关文件）：
- `groupFollowupEndOnMentionOther: false`：跳过 @别人 检测。
- `groupSendLimits` 对某个群关闭时（全局 `enabled: false` 且该群没有 `perGroup.enabled: true`）：发送和 `--dry-run` 都不读 `state\sends.json`，不做小时/天统计。只有这个群的上限确实生效时才读。
- `groupAtAllPush: false`：判断是否 @ 时，确认没有 @机器人账号后直接判定不是 @，不再检查 `all`/`0`；群聊提示里也不会为 `at-all` 扫描 @。
- `groupFollowups: false`、`groupFollowupWindowMs: 0` 或 `burstMode: "legacy"`：不读、不写 `state\followups.json`，不查询、不记录跟进窗口，退出时也不写。
- `pause` 未配置，或 `all` 不为 true 且 `groups`、`privates` 都为空：转发器和发送工具跳过暂停判断。
- 关键词列表为空、`chatLogEnabled: false`、`groupHintsEnabled: false`：在最外层跳过。

**性能与可靠性**：
- 查找消息原文：引擎 `/events` 会返回最多 4000 条原始事件（约 3～4 MB）。转发器先请求 `/events?since=`（最近 10 分钟，通常几十 KB），找不到时再读完整列表，结果与全量查找相同。图片消息的媒体查找（media.js）同样处理。
- 死连接检测：引擎每 30 秒通过 WebSocket 发一次心跳。连接超过 100 秒没有收到任何数据时，判定为死连接并关闭，随后按退避策略重连。
- 退出保存：处理 `exit` 和 `SIGBREAK`，进程退出时同步保存 delivered、pending、chatlog、recalls、followups，防抖中尚未写盘的状态不会丢。正常停止（SIGTERM/SIGINT）会先推送等待中的合并消息再保存。
- 转发器写状态文件的临时文件名带进程号（与 chatstate.js 一致），避免两个进程同时写时互相覆盖临时文件。

## 表情库（可选）

在 `config.json` 里设 `"stickerLibraryEnabled": true` 后启用。桥不会自动收录收到的图片，只有手动执行 `sticker add` 才入库：

```powershell
cd C:\Nexus\bridge\src
C:\Nexus\runtime\node.exe extras-cli.js sticker add <推送里的图片路径> --desc "猫猫大笑" --tags "开心,猫" --usage "对方讲了好笑的事" --from "private:10002"
C:\Nexus\runtime\node.exe extras-cli.js sticker send-cmd <哈希前缀> --target private:10002
```

- 同一张图按内容去重；已在库中时返回 `already_existed: true`，带了标注就顺便更新。
- 推送里命中库中图片时多一个 `sticker_hints` 字段，带描述和标签。
- 发送时 `--sticker <路径>` 按 QQ 动画表情样式发出，`--image <路径>` 按普通图片发出。
- 完整命令列表见 [CODE_NOTES.md](./CODE_NOTES.md) 第 7.6 节。

## 语音条

`send-private.js` 可以发送腾讯 SILK 格式的语音条，私聊和群聊都支持：

```powershell
C:\Nexus\runtime\node.exe C:\Nexus\bridge\src\send-private.js --to 10002 --voice C:\Nexus\voice\hello.silk --wave 69,82,49,1,100,71,59,89,83,53,1,79,38,83,35 --bubble "喂，听得清吗？" --client-id voice-001
C:\Nexus\runtime\node.exe C:\Nexus\bridge\src\send-private.js --group <群号> --voice C:\Nexus\voice\hello.silk --bubble "<中文翻译>" --client-id voice-002
```

- 先发语音条，再发后面的文字。语音条不能和图片同时发。
- 先加 `--dry-run` 可以只检查参数，不发送。
- SILK 文件可以用 [voice-tools](../voice-tools/README.md) 生成。参数和失败码见 [CODE_NOTES.md](./CODE_NOTES.md) 第 2.2 节。
