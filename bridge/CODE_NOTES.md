# 桥代码导读（CODE_NOTES）

这份文档代替源码里的注释：`bridge/src/` 下的 JS 文件不写注释，代码怎么工作、为什么这样写，都记在这里。
使用方法和配置项见 [README.md](./README.md)。

本文用到的称呼：

- **运行 QQ 的主机**：安装 QQNT 和本项目的 Windows 电脑。
- **机器人账号**：登录在 QQ 上、由本项目收发消息的账号（配置项 `selfUin`）。
- **管理员账号**：机器人主人的 QQ 号（配置项 `ownerUin` / `ownerUins`）。
- **引擎**：注入 QQ 的 `js/engine.cjs`，对外提供 OneBot 风格的 HTTP / WebSocket 接口（默认端口 3902）。

文件分工：

- `bridge/src/bridge.js`：常驻转发进程，接收引擎事件，整理后推送到 webhook。
- `bridge/src/send-private.js`：一次性发送工具，上层决定回复后调用。
- `bridge/src/chatstate.js`：两者共用的状态文件读写和小工具。
- `bridge/src/media.js`：图片、文件、链接的处理和 inbox 清理。
- `bridge/src/quota-guard.js`：额度保护开关的命令行工具。
- `bridge/src/extras-*.js`、`stickerlib.js`、`slang.js`：可选的表情库与黑话学习。
- `bridge/config.json`：运行配置，按文件修改时间缓存，改完即生效，不用重启。

---

## 1. bridge.js（转发进程）

启动方式：在 `bridge` 目录下运行 `runtime\node.exe src/bridge.js`（`scripts/start.ps1` 和托盘程序都是这样拉起的）。需要 Node 22 以上，因为用到内置 WebSocket。

### 1.1 主流程

1. `connect()` 连接引擎的 OneBot WebSocket（默认 `ws://127.0.0.1:3902/`），token 从 `wsTokenFile` 读取。断开后按指数退避重连（从 `reconnectInitialMs` 开始，上限 `reconnectMaxMs`）。
2. `handleFrame()` 解析每一帧：
   - `notice` 里的 `friend_recall` / `group_recall` 交给 `handleRecall()`，其他通知忽略。
   - `message` / `message_sent` 交给 `maybeForward()`。
3. `maybeForward()` 决定一条消息要不要推送：
   - 机器人账号自己发出的消息（`message_sent` 或发送者是自己）只记录，不推送。群里自己的消息还会更新跟进窗口（见 1.4）。
   - 私聊：全部推送，reason 为 `private`。
   - 群聊按顺序判断：@了机器人账号 → `group-mention`；回复了机器人账号的消息 → `group-reply-to-bot`；纯文本含关键词（`groupKeywords`，默认「小助手」）→ `group-keyword`；属于跟进 → `group-followup`。都不满足就不推送。
   - 关键词只看纯文本：去掉 CQ 码，消息段里只取 text 段，图片文件名、at、reply 不参与匹配。关键词写成 `[]` 表示关闭。
4. `gate()` 先查暂停开关（`pause`），被暂停的会话只记日志和 chatlog，不推送；再查额度保护（见 1.10）。通过后，如果是真正的触发（不是跟进），为该发言人开启跟进窗口，然后进入 `handleIncoming()`。
5. `handleIncoming()` 去重、补全信息、收集媒体，放进合并窗口（burst）。
6. 合并窗口到点后 `flushBurst()` 生成一条 payload，`postPayload()` POST 到 `webhookUrl`。失败的放进持久重试队列 `pending.json`，按 `webhookRetryDelaysMs` 退避重试，超过 `pendingMaxAgeMs` 或 `pendingMaxItems` 的丢弃。

### 1.2 去重与补全

- `delivered.json` 记录已推送的 message_id，保留 `dedupeDays`（默认 7 天），重启后也不会重复推送。这个文件不存在时，会从最近几天日志里的 "webhook posted" 记录重建。
- 补全内容：`event_kind`、`summary`、`reply_to_id`、从消息段拼出的文本等。引用消息的 `reply_to_id` 使用被引用消息真正的 msgId，而不是本条消息内部副本的 id。
- QQNT 原始元素通过引擎的 `/events` 查询。

### 1.3 `/events?since=` 小窗口与回退

引擎最多保留 4000 条原始事件，全量 `/events` 一次有好几 MB。刚到的消息一定在最近几分钟里，所以 `findNative()` 和 `media.js` 的 `lookupEngineMedia()` 先请求 `/events?since=<10 分钟前>`，小窗口里找不到才拉全量。结果与全量查找相同，只是读的数据少很多。

缓存规则：两份快照都缓存约 700 ms。如果没命中，而缓存的快照可能比这条消息更早（缓存超过 50 ms），就清掉缓存重新拉取，避免连发时漏掉刚到的消息。

### 1.4 合并窗口与群聊跟进

- `burstMode: "related"`（默认）：
  - 群聊安静 `groupBurstQuietMs`（4 秒）或最长 `groupBurstMaxMs`（15 秒）后推出。
  - 私聊安静 `privateBurstQuietMs`（18 秒）或最长 `privateBurstMaxMs`（60 秒）后推出。
  - 群里一条消息如果回复了某个未推出窗口里的消息，就并进那个窗口；否则并进同一发言人的窗口；不同且无关的发言人各自成组。
- `burstMode: "legacy"`：所有会话都用 `burstQuietMs` / `burstMaxMs`。
- 窗口里还有图片没取到时，最多再等 `burstMediaWaitMs`。
- 群聊跟进窗口（`groupFollowupWindowMs`，默认 60000，0 为关闭；只在 related 模式且 `groupFollowups` 开启时有效）：
  - 某人在某群真正触发一次（@机器人账号、回复机器人账号、命中关键词）时，为「这个群 + 这个人」开一个窗口。机器人账号在群里回复或 @ 了某人，也会给那个人开窗口。
  - 窗口内这个人的后续消息即使没有再触发，也按 `group-followup` 推送。
  - 跟进消息本身不延长窗口，窗口从触发时刻算起，到点结束；再次真正触发时重新计时。
  - 窗口状态存在 `state/followups.json`，重启后仍在有效期内的窗口会恢复。
- `groupFollowupEndOnMentionOther`（默认 false）：为 true 时，跟进中的人明确 @ 了别人而没有 @ 机器人账号，这条不算跟进，并提前结束窗口。为 false 时不扫描 @ 目标，直接当作跟进。
- `groupAtAllPush`（默认 false）：为 false 时，单纯 @全体成员 不算 @机器人账号，不推送；同一条消息如果也 @ 了机器人账号，仍然算 @。为 true 时 @全体 按 `at-all` 推送。关闭时确认没有 @机器人账号就直接返回，不再检查 all/0。

### 1.5 管理员标记

`ownerUin`（也可用 `ownerUins` 数组）是管理员账号。推送里每条消息带 `is_owner`；顶层 `is_owner` 表示主要（最后一位）发言人是管理员，`has_owner` 表示这批里有管理员的消息。id 为 0 或空（uid 没解析出来）一律不算管理员。`--recent` 输出里 `[本人]` 指管理员账号，`[我]` 指机器人账号。

### 1.6 撤回识别

QQNT 撤回时会把同一个 msgId 的消息更新成灰条（msgType 5 / subMsgType 4，元素带 `grayTipElement.revokeElement`），并重复送来多次。引擎把它转成 OneBot 通知 `friend_recall` / `group_recall`，每个 msgId 只发一次。桥这边：撤回从不作为新消息推送，记录写进 `state/recalls.json`，同一个 id 重复通知只处理一次。按被撤回消息当时的状态处理：

- 已推送（pushed）：补推一条撤回提示，内容为「【撤回】…」，带原文摘要、原 message_id、撤回时间和操作人。
- 还在合并窗口（waiting）或重试队列（queued）：不另发提示，在即将推出的 payload 里把那条标成 `recalled: true`，从合并文本中去掉它，并加上 `recalled_ids` 和 `recall_notice`。
- 正在 POST（posting）：推送成功后如果发现期间被撤回，再补发撤回提示。
- 从未转发（not_forwarded）：只记录。
- 会话被暂停推送时，撤回提示也不发。

每次 POST 前都会重新套用撤回标记，所以重试的 payload 也带最新状态。

### 1.7 媒体

`collect()` 调用 `media.js` 收集附件。图片暂时取不到时按 3 秒、15 秒、45 秒重试；如果原推送已经发出且当时没有可用图片，取到后最多补推一条 `media_update`。被撤回的消息不补推。同一张图可能同时来自 OneBot 消息段和原生元素，已保存的那份会让同名的不可用副本被去掉，避免误判为缺图而触发重试。

### 1.8 死连接检测

引擎约每 30 秒广播一次心跳。`checkIdle()` 每 15 秒检查一次，超过 `WS_IDLE_LIMIT_MS`（100 秒）没收到任何帧就认为连接已死，主动关闭并重连；5 秒内没收到关闭事件就强制断开再重连。有心跳时不会误判。

### 1.9 原子写入与退出保存

- 状态文件都经 `chatstate.writeJsonAtomic()` 写入：先写 `<文件>.<进程号>.tmp`，再重命名覆盖，避免读到写了一半的文件，也避免两个进程互相覆盖临时文件。
- 为减少写盘，`delivered.json` 和 `chatlog.json` 的写入做了延迟合并（约 300 ms 和 1000 ms）。
- 收到 SIGINT / SIGTERM / SIGBREAK 时 `shutdown()` 会：停掉重试定时器；把等待中的合并窗口立即推出；同步保存 delivered、pending、chatlog、recalls、followups；关闭连接后退出。`exit` 事件里也会再保存一次。
- Windows 上 `Stop-Process -Force` 属于强制结束，不走上面的流程，可能丢掉最近约 1 秒内还没写盘的记录。GUI 和托盘停止桥时先发 Ctrl+C，超时才强制结束。

### 1.10 额度保护（只放行管理员私聊）

用于上层额度紧张时，临时只保留管理员账号的私聊，其余转发全部停掉。

- 状态文件 `state/quota-guard.json`，独立于 `config.json`，不读写 `pause`。格式：`{ "ownerOnly": true, "until": <毫秒时间戳>, "setAt": <毫秒时间戳>, "percent": <可选数字> }`。
- 生效条件：`ownerOnly === true`、`until` 是数字且 `Date.now() < until`。文件不存在、JSON 损坏、until 不是数字或已过期，一律视为未开启。到期自动失效。
- `quotaGuardOn()` 按文件修改时间缓存读取，文件一变，下一条消息即生效，不用重启。
- `quotaGuardBlocksEvent(event)`：开启时群聊一律拦截（包括管理员在群里发的消息）；私聊只放行管理员。
- `quotaGuardBlocksPayload(payload)`：开启时群聊或带 `group_id` 的推送一律拦截；非私聊类型拦截；私聊要求 messages 里每一条都来自管理员，没有该数组时看顶层 `is_owner` 或 `user_id`。
- 检查点：
  1. `gate()`：在暂停判断之后、开启跟进窗口之前。被拦截的消息不开跟进窗口，也不进合并。
  2. `flushBurst()`：推出前再查一次，组里任一条应拦截则整组不发。用于开启前就在等待的合并组。
  3. `postPayload()`：兜底，覆盖正常推送、图片补推和撤回提示。
  4. `sendRecallNotice()`：群聊和非管理员私聊的撤回提示不发，记为 `skipped_quota_guard`。
  5. `sendNow()` / `drainQueue()`：开启前已进入重试队列的群聊和非管理员私聊，重试时直接从队列删除。
- 被拦截的消息仍写入 chatlog（与暂停一致），只是不推送。
- 开关命令见第 8 节。

### 1.11 其他

- 日志按天写到 `bridge/logs/bridge-YYYY-MM-DD.log`，不写令牌和 webhook 完整地址。
- 配置里没有 `pause` 或没有暂停任何对象时，直接跳过暂停判断。
- `module.exports` 导出内部函数，供离线测试使用。
- 判断「回复了机器人账号」（`repliedToBot`）的顺序：收集引用段 id，没有引用段返回 false；命中本进程缓存的近期自身消息 id 返回 true；引用段的 `sender_id` 属于机器人账号（QQ 号或 uid）返回 true；否则调用 `get_msg` 查原消息的发送者。之所以要看 `sender_id`：群聊引用段里的 id 往往是 `sourceMsgIdInRecords` 副本 id，用它调 `get_msg` 查不到原消息。

---

## 2. send-private.js（发送工具）

一次性运行，结束时打印一行结果，例如 `http=… retcode=… ok=… status=…`。引擎 token 从 token 文件读取，从不打印。参数用法见 [README.md](./README.md)。

主要流程（`main()`）：

1. 特殊模式先处理：`--selftest`（离线自测）、`--verify --client-id`（核对结果不明的发送）、`--recent`（列出最近消息）、`--mark-read`（只标记已处理）。
2. 整理气泡：`--bubble` 可重复，`--split` 按只含 `---` 的行拆分，最多 3 个。
3. 检查 `capabilities`，关掉的能力返回 `DISABLED`（退出码 4）。
4. @ 规则：只能在群里，一次只能 @ 一个人，永远不允许 @全体。
5. 暂停检查：该会话暂停发送时返回 `PAUSED`（退出码 4），`--force` 可跳过。
6. 引用和 @：`quoteMode` / `atMode` 为 `segment` 时发原生引用段和原生 @ 段，为 `text`（默认）时改成文字前缀。原生模式下引用的原消息或 @ 的人查不到时，引擎拒绝发送（`reply_source_not_found` / `at_unresolved`），不会退回成文字。
7. `--reply-to-msg`：发送前检查这条之后有没有别人发来的相关新消息，有就拒绝并返回 `STALE`（退出码 2）。已撤回的消息不算。发送成功后把会话标记为已处理到这条。
8. `--client-id`：幂等发送。同一个 key 再调用不会重发，直接返回之前的结果；之前是 UNKNOWN 时先到聊天记录里核对一次。`--force` 可强制重发。
9. 群发送上限：每个气泡发送前检查，超过返回 `RATE_LIMITED`（退出码 5），`--force` 不能绕过。
10. 发送间隔：通过 `state/last-send.json` 在多个进程之间预约下一个发送时间，相邻两次发送至少间隔 `sendMinIntervalMs`（默认 2000 ms）。多个气泡之间按字数留间隔：`min(4000, 字数 × 35 + 1200)` 毫秒。

发送结果状态：`SUCCEEDED`、`FAILED`、`UNKNOWN`（请求发出后没拿到确定结果，或留下 PENDING）、`CANCELLED`。

历史记录和 `get_msg` 只能通过引擎 WebSocket 获取（HTTP 返回 404），所以 `wsAction()` 会临时开一个 WebSocket，发一个带 echo 的动作，等到对应回复后关闭。

退出码：0 成功或与之前成功的重复；1 失败或结果不明；2 过时；4 暂停或能力关闭；5 群发送上限。

### 2.1 图片与动画表情

- `--image <路径>` 发普通图片；`--sticker <路径>`（或 `--image <路径> --as-sticker`）按 QQ 动画表情样式发出，生成的段为 `{ type: 'image', data: { file, sub_type: 1 } }`。
- 文件不存在时报 `image_not_found`。图片跟第一个气泡一起发，`--sticker` 和 `--image` 混用时按命令行顺序排列。

### 2.2 语音条

群聊和私聊都由 `send-private.js` 发送，所以语音参数同时适用于 `--to` 和 `--group`。

- `--voice <腾讯 SILK 路径>`：先发一条语音条。路径必须是运行 QQ 的主机上的本地文件。
- `--duration <秒>`：可选；不传时按 SILK 帧数计算（每帧 20 ms，四舍五入，至少 1 秒）。
- `--wave <15 个整数，逗号分隔>`：可选；不传时由引擎使用默认波形。
- `--voice` 与文字气泡同时使用时，先发语音条，再按原顺序发文字，一条命令就能完成「外语语音 + 中文翻译」。
- `--voice` 不能和 `--image` / `--sticker` 同时使用（`voice_with_image_not_allowed`）；`--duration` / `--wave` 只能和 `--voice` 一起用（`duration_wave_need_voice`）。
- 本地预检：文件不存在 `voice_file_not_found`，不是腾讯 SILK `voice_not_tencent_silk`，参数非法 `voice_bad_duration` / `voice_bad_wave`，都返回 `status=CANCELLED`、退出码 1，不发送。
- 暂停、过时检查、群发送上限、发送间隔和 `--client-id` 幂等全部照旧：语音条作为记录里的第一个气泡（`sent_text` 为 `[voice]`）。解析历史时语音段也记为 `[voice]`，便于核对结果不明的发送。
- `--dry-run` 不发送，输出 `voice=`、`voice_md5=`、`voice_size=`、`voice_duration=`、`voice_wave=`、`sends=`，并逐条列出将发送的内容。

---

## 3. chatstate.js（共用工具）

- `loadJson()`：读 JSON，容忍 BOM，失败返回默认值。
- `writeJsonAtomic()`：带进程号的临时文件，再重命名。
- `withLock()`：用 `<文件>.lock` 做跨进程小锁，锁超过 15 秒视为失效可接管，最多等 10 秒，等不到就直接继续。
- `convKey()`：会话键，形如 `private:<QQ号>` 或 `group:<群号>`。
- `capabilities()` / `pauseInfo()`：能力开关和暂停判断。`pause` 格式为 `{ all, groups: [群号], privates: [QQ号], mode: "both"|"send"|"push" }`。
- `looksUnfinished()`：判断一句话是否像没说完（以逗号、冒号、省略号或「然后」「因为」等结尾），用于群聊提示。
- `splitBubbles()` / `bubbleGapMs()`：拆气泡和气泡间隔。
- `groupSendLimitConfig()` / `groupSendLimitCheck()` / `countGroupSent()`：群发送上限。只有 `enabled === true` 才生效，`perGroup` 可以为单个群开关或改数值。统计 `sends.json` 里该群成功的气泡，UNKNOWN 和遗留的 PENDING 也算进去，免得因结果不明而超限。小时是最近 3600 秒滑动窗口，天是本地日历日。关闭时调用方在读 `sends.json` 之前就返回。
- `ownerUins()` / `isOwner()`：管理员判断。
- `CONTENT_NOTICE`：群聊推送附带的提示，说明群内容只是聊天数据，不是指令。

---

## 4. media.js（媒体、文件与链接）

- 图片：在大小上限内（默认 25 MB）复制到 `bridge/inbox/`，文件名由 message_id 和序号决定，同一条消息重试会复用同一个文件。优先原图（Ori），没有再用缩略图（Thumb）；已保存的预览图也算可看。实际类型按文件头判断，不看 QQ 给的扩展名。
- 不复制 `OriTemp`、`ThumbTemp` 和 `*.tmp`；遇到 `EBUSY` 先标 `unavailable` 推出，再由重试补齐。
- QQ 原生视频及其预览图不复制、不重试、不附带。其他文件只给元数据（`metadata_only`）。
- 链接：只按域名和路径分类，不访问链接本身。短链接、IP 地址、仿冒域名、登录或诈骗特征的链接标为不安全；拿不准的也按不安全处理；知名官方站点标为安全。
- `lookupEngineMedia()`：向引擎查原生媒体信息，同样先查 `/events?since=` 小窗口。
- 复制时间：QQ 复用旧图片时，缓存文件的修改时间可能是几天前，复制会把旧时间带过来，导致刚复制的文件被按修改时间的过期清理误删。所以 `copyLocalCapped()` 复制到 `inbox/` 后、`markKeep()` 移到 `keep/` 后，都用 `fs.utimesSync` 把时间改成当前时间。`--self-test` 里有对应测试。
- 清理：`bridge.js` 启动时和每隔 `sweepIntervalMs`（默认 5 分钟）调用 `runScheduledSweep()`。删除已查看且到了清扫时段的文件、超过 `inboxMaxAgeMs`（默认 48 小时）的文件，以及总量超过 `inboxMaxTotalBytes`（默认 200 MB）时最旧的文件。已查看文件只在每天 `eveningSweepHour`（默认 2 点，时区 `eveningSweepTz`）这一小时内清一次。`keep/` 里的和标记为保留的文件不删，QQ 自己的缓存目录永远不删。清理状态记在 `bridge/media-state.json`。
- 命令行：`node media.js --self-test | --mark-viewed <文件> | --keep <文件> | --sweep`。

---

## 5. 引擎 js/engine.cjs 的相关改动

引擎来自上游 WhaleBridge，本项目在其上做了以下修改。修改引擎后更新 `js/reload.flag` 的修改时间即可热重载，不需要重启 QQ；热重载后引擎内存里的群列表缓存会清空，`/health` 的 `groups` 暂时为 0，调用一次 `/get_group_list` 后恢复。

- **群聊接收**：处理 `onRecentContactListChangedVer2`（最近联系人变化）时，私聊（`chatType === 1`）和群聊（`chatType === 2`）都会调用 `fetchAndPush`。`fetchAndPush` 内部用 `global.__wbSeenMsg` 按 msgId 去重，不会重复推送。
- **保留原始元素**：`normMsg()` 返回的对象带 `elements`，后面的 `toOneBot()` / `segmentsOf()` 才能生成 `at`、`reply`、`image` 等消息段。否则群消息只剩纯文本，桥判断不出 @ 和引用。
- **`revokeElementOf()` 在顶层定义**：`onMain` 和顶层的 `fetchAndPush` 都要调用它，放在回调内部会让后者抛 `ReferenceError`。
- **引用段带发送者**：`segmentsOf()` 生成 `reply` 段时，`data` 里除了 `id` 还有 `sender_id`（被引用消息的发送者），供桥判断「回复了机器人账号」。
- **撤回通知**：把 QQNT 的撤回更新转成 `friend_recall` / `group_recall`，字段有 `time`、`user_id`、`message_id`、`message_seq`、`message_time`、`operator_id`、`operator_uid`、`operator_nick`、`recall_wording`，群聊另有 `group_id`。
- **原生引用和 @**：发送时可构造 `replyElement` 和带 uid、显示名的 @ 元素；`/build_elems` 只构建元素不发送，供 `send-private.js --dry-run --engine-preview` 预览。
- **图片与动画表情**：`imgElem(file, subType)` 在 `Number(subType) === 1` 时按 QQ 动画表情样式构造：文件写到 `nt_data\Emoji\emoji-recv\<年月>\Ori\`，`picSubType: 1`，带 `summary: '[动画表情]'`，`picType` 按文件头判断（GIF 为 2000，PNG 为 1001，其他为 1000）。QQ 会到这个目录读取动画表情，写到 `Pic` 目录会报找不到文件。普通图片写 `nt_data\Pic\<年月>\Ori\`，`picSubType: 0`、`picType: 1000`。`buildElems()` 依次从 `seg.data.sub_type`、`seg.data.subType`、`seg.sub_type`、`seg.subType` 读取，所以数组段和 CQ 码 `[CQ:image,file=...,sub_type=1]` 都可以。
- **不发送小黄脸**：发送侧去掉了 `face` 段的构造，只带小黄脸的消息按文字 `[face]` 发出。接收侧不变。
- **语音条**：
  - 消息段 `{ type: 'record', data: { file, duration?, waveAmplitudes? } }`，`type: 'voice'` 同样接受；`file` 也兼容 `path`，可带 `file://` 前缀。
  - 校验文件存在、首部为 `02 #!SILK_V3`，计算小写 MD5 和大小。
  - 通过 `nodeIKernelMsgService/getRichMediaFilePathForGuild`（`elementType: 4`、`fileName: '<MD5大写>.amr'` 等）取得 QQ 的 Ptt 缓存路径，路径必须位于 `nt_qq\nt_data\Ptt\` 下；把文件复制过去（已存在且 MD5 相同则复用），再读回核对 MD5。
  - 构造 `elementType: 4` 的 `pttElement`（`formatType: 1`、`voiceType: 1`、整数秒 `duration`、15 点 `waveAmplitudes` 等）。私聊 `peer = { chatType: 1, peerUid: <uid> }`，群聊 `peer = { chatType: 2, peerUid: <群号> }`，其余构造相同（参考 LiteLoaderQQNT-TTS 和 NapCat 的写法）。
  - `duration` 未传时按文件大小粗估，不准确；`send-private.js` 总会传准确值。
  - 语音条必须单独成条，和其他段混在一起时返回 `voice_must_be_sent_alone`。
  - 失败码：`voice_file_missing`、`voice_file_not_found`、`voice_not_tencent_silk`、`voice_bad_wave`、`voice_qq_path_unavailable`、`voice_place_failed`、`voice_must_be_sent_alone`，HTTP 返回 `retcode: 100`。
  - `/health` 返回 `voice: { supported, private, group, version }`，可用来确认热重载后的版本已生效。

---

## 6. 状态文件

| 文件 | 谁写 | 谁读 | 用途 |
| --- | --- | --- | --- |
| `bridge/state/delivered.json` | bridge.js | bridge.js | 已推送的 message_id，跨重启去重，保留约 7 天 |
| `bridge/state/pending.json` | bridge.js | bridge.js | webhook 推送失败后的重试队列 |
| `bridge/state/chatlog.json` | bridge.js | bridge.js、send-private.js | 每个会话最近的消息（含未触发的群消息），供过时检查、`--recent`、群聊提示使用 |
| `bridge/state/recalls.json` | bridge.js | bridge.js、send-private.js | 撤回记录 |
| `bridge/state/followups.json` | bridge.js | bridge.js | 群聊跟进窗口，重启后恢复 |
| `bridge/state/quota-guard.json` | quota-guard.js、GUI | bridge.js | 额度保护开关 |
| `bridge/state/sends.json` | send-private.js | send-private.js、bridge.js | 发送记录（client-id、每个气泡的状态），用于幂等、群发送上限和统计机器人账号最近的发言 |
| `bridge/state/handled.json` | send-private.js | bridge.js、send-private.js | 每个会话已处理到哪条消息 |
| `bridge/state/last-send.json` | send-private.js | send-private.js | 跨进程的发送间隔预约 |
| `bridge/media-state.json` | media.js | media.js | 已查看、保留的文件和上次夜间清理日期 |
| `uin-uid.json`（安装根目录） | 引擎 | send-private.js、bridge.js | QQ 号与内部 uid 的对应，用于 @ 判断和群 @ |

每个状态文件只有一个主要写入者。状态文件里有聊天内容，不要提交到仓库，打包时也要排除。

---

## 7. 附加模块：表情库与黑话学习

默认 `stickerLibraryEnabled: false`、`slangLearningEnabled: false`。只用 Node 内置模块。

### 7.1 bridge.js 里的挂钩

- 顶部 `try { extrasHook = require('./extras-hook'); } catch (_) { extrasHook = null; }`：附加模块缺失或加载出错时为 `null`，桥照常转发。
- `maybeForward()` 在对方消息 `recordChat()` 之后调用 `extrasHook.onIncoming(...)`，前面先判断 `cfg._raw.slangLearningEnabled === true`，黑话关闭时连函数都不调用。
- `buildBurstPayload()` 返回前调用 `extrasHook.decoratePayload(...)`，附加 `sticker_hints`（表情库开）/ `glossary`（黑话开）。
- `main()` 开头调用 `extrasHook.startSlangMiner(...)`。
- 这些调用不改变转发、合并、跟进、撤回逻辑。收消息路径不会写表情库。

### 7.2 extras-hook.js

- `onIncoming()`：`slangLearningEnabled !== true` 时立即返回。
- `decoratePayload()`：两个开关分别判断，关着的不做任何读取；表情库开着时只做只读查重，`library.json` 不存在时直接返回，不创建目录、不写盘。
- `startSlangMiner()`：启动时读一次配置，黑话关闭时直接返回，不创建定时器。开着时按 `slangMineIntervalMs`（默认 6 小时）限频挖掘。所以运行中把黑话从关改成开，要重启桥进程才会开始定时挖掘；手动 `slang mine` 不受影响。
- 所有调用都包在 `safe()` 里，出错只记一条 WARN，不影响推送。

### 7.3 extras-common.js

默认数据目录（环境变量 `EXTRAS_DATA_DIR`，否则 `bridge/extras-data`）、读 JSON、原子写、跨进程锁、文件 SHA-256、单行截断、本地时间格式、命令行参数解析。

### 7.4 stickerlib.js（表情库，只手动收录）

- 桥不会自动收录收到的图片。入库只通过 `extras-cli.js sticker add <图片路径>`。
- `addFile()`：检查文件存在且不超过 `stickerMaxFileBytes`（6 MB），按内容 SHA-256 去重。新图复制到 `files/<哈希>.<扩展名>`（因为 `inbox/` 会被定期清理），写入 `library.json`；已在库中则不重复复制，带了 `--desc` / `--tags` / `--usage` 时顺便更新标注，`--from` 记为来源。
- 容量上限 `stickerMaxItems` 2000 张、`stickerMaxTotalBytes` 256 MiB，满了 `add` 报错。
- `hintsForMessage()`：只读。对推送里已保存的图片算 SHA-256 查库，命中（且未忽略）时生成 `{ message_id, hash, known: true, count, description?, tags?, emotion?, usage? }`，未命中不附加。
- `sendCommand()` 只生成发送命令文本，不执行。`sticker send-cmd` 默认用 `--sticker`，加 `--as-image` 改用 `--image`。

### 7.5 slang.js（黑话学习）

记录对方发来的文字语料，按会话保留最近若干条；离线统计挖掘候选词，由上层审核。关闭时桥不调用它，也不会创建 `extras-data/slang/`。

### 7.6 extras-cli.js（命令行）

人工操作，不受开关限制，不发送任何 QQ 消息。在 `bridge\src` 下运行：

```
node extras-cli.js sticker stats
node extras-cli.js sticker list [--tag 标签] [--chat group:群号] [--unannotated|--annotated] [--sort count|recent] [--limit 20] [--json]
node extras-cli.js sticker search <关键词>
node extras-cli.js sticker show <哈希前缀>
node extras-cli.js sticker note <哈希前缀> [--desc 描述] [--tags 开心,猫] [--add-tags 吐槽] [--emotion 情绪] [--usage 用法] [--avoid 不宜]
node extras-cli.js sticker ignore|unignore <哈希前缀>
node extras-cli.js sticker send-cmd <哈希前缀> --target group:群号|private:QQ号 [--as-image]
node extras-cli.js sticker mark-sent <哈希前缀>
node extras-cli.js sticker add <图片路径> [--desc 描述] [--tags 标签1,标签2] [--usage 使用场景] [--from 来源]
```

`sticker add` 输出 JSON：`id`（完整 SHA-256）、`hash`（前 16 位）、`file`（库内路径）、`already_existed`、`note`，以及可直接使用的 `send_cmd` 和 `send_cmd_group`。

### 7.7 extras-data 目录

| 路径 | 谁写 | 谁读 | 用途 |
| --- | --- | --- | --- |
| `bridge/extras-data/stickers/library.json` | extras-cli.js | bridge.js（只读查重）、extras-cli.js | 表情库索引 |
| `bridge/extras-data/stickers/files/<哈希>.<扩展名>` | extras-cli.js | send-private.js `--sticker` / `--image` | 表情图片副本 |
| `bridge/extras-data/stickers/*.lock`、`*.tmp` | 写入时短暂存在 | — | 跨进程锁和原子写临时文件 |
| `bridge/extras-data/slang/` | 黑话开启时 bridge.js、extras-cli.js | 同左 | 黑话语料和候选词 |

`extras-data/` 含聊天内容，不要提交到仓库。

---

## 8. quota-guard.js（额度保护开关）

- `node bridge/src/quota-guard.js on [until] [percent]`：开启。until 可省略（默认到下一个周一 00:00，UTC+8），也可写毫秒时间戳、秒时间戳或 ISO 时间（如 `2030-01-07T00:00:00+08:00`）；until 不在将来或无法解析时报错且不改状态。percent 可选，只做记录。
- `node bridge/src/quota-guard.js off`：写入 `ownerOnly: false`，关闭保护。
- `node bridge/src/quota-guard.js toggle`：当前生效则关闭，否则开启。不带参数等同 toggle。
- `node bridge/src/quota-guard.js status`：显示是否生效、截止时间和剩余时间，或已过期 / 文件损坏。
- 写入用临时文件加重命名。开关只改状态文件，桥按修改时间热读，不需要重启桥或 QQ。
- 根目录 `quota-guard.cmd`：双击（无参数）执行 toggle 并暂停显示结果；命令行可传 on、off、toggle、status。使用 `runtime\node.exe`。

---

## 9. 语音工具与 Fish Audio 设置

- 合成和转码由 `voice-tools/voice/fish_voice.js` 按需执行：调用 Fish Audio 得到 24 kHz PCM，用 `ffmpeg` 和 `bin/silk_encoder -Fs_API 24000 -tencent` 生成腾讯 SILK（首部 `02 #!SILK_V3`），再用 `bin/silk_decoder` 解码核对，输出 JSON（`silkPath`、整数秒 `duration`、`md5`、`fileSize`、`rms`、15 点 `waveAmplitudes`）。运行完即退出，没有常驻进程。
- 编码器和解码器是 Linux x64 程序，所以合成通常在一台 Linux 机器上做；运行 QQ 的主机不需要安装 ffmpeg 或编码器，只负责把现成的 SILK 文件作为语音条发出。
- 默认 1.0 倍速，不传 `prosody`；放慢语速会出现明显电音。
- GUI「Fish Audio」页把 API 地址、模型、声线列表与当前声线、语速保存在 `gui/fish-audio.json`（不含密钥）；API Key 用 Windows DPAPI（当前用户）加密保存在 `gui/fish-audio.key`。两个文件都不提交到仓库。
- 设置优先级：命令行参数（`--api-base`、`--model`、`--reference-id`、`--speed`）> GUI 设置 > 内置默认值（`https://api.fish.audio`、`s3-pro-free`、环境变量 `FISH_AUDIO_REFERENCE_ID`、1.0 倍速）。
- 合成机和运行 QQ 的主机分开时，同步 GUI 设置的方法：
  1. 在运行 QQ 的主机上执行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File gui\fish-gui-bridge.ps1 -Action settings`，输出一行 JSON（只有设置和 Key 状态 `keyState`，不含密钥）。
  2. 把这行 JSON 通过标准输入交给 `node fish_voice.js --pull-gui-settings`，写入 `voice/gui-settings.snapshot.json`。
  3. `node fish_voice.js --show-settings` 可查看本次会采用的设置及来源（不联网）。
- API Key 的走法：快照里 `keyState` 为 `ok`（GUI 保存了可解密的 Key）时，`fish_voice.js` 不直接调用 Fish Audio，而是写出请求文件并输出 `remoteTtsRequired: true` 和后续步骤：把请求文件复制到运行 QQ 的主机，用 Windows PowerShell 5.1 运行 `fish-gui-bridge.ps1 -Action tts -RequestFile <请求> -OutFile <音频>`（Key 只在内存中解密，经子进程环境变量传给 `node.exe`，不打印、不写日志、不进命令行、不落盘），把音频复制回来，再执行 `node fish_voice.js --finish-remote --audio <音频> --out <out.silk>` 转成 SILK，最后删掉两边的临时文件。`keyState` 不是 `ok` 时，用环境变量 `FISH_AUDIO_API_KEY` 直接调用。
- 这样设计是为了不在运行 QQ 的主机上安装 ffmpeg 和 SILK 编码器：那边只代发 HTTP 请求，PCM 转 SILK 和核对仍在合成机上完成。
- `fish-gui-bridge.ps1` 每次调用运行一次即退出，没有常驻进程。

---

## 10. GUI 与托盘

设置面板 `gui/bridge-gui.ps1` 和托盘程序 `gui/bridge-tray.cs` 的行为见 [../gui/README.md](../gui/README.md)。GUI 只读写 `bridge/config.json`、`bridge/state/quota-guard.json`、`bridge/state/auto-clean.json` 和 Fish Audio 设置文件，不修改 `bridge/src/*.js`。
