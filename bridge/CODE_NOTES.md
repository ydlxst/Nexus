# 桥代码导读（CODE_NOTES）

这份文档代替源码里的注释。\`bridge/src/\` 下的 JS 已去掉全部注释，代码逻辑没有变（清理前后语法树一致）。
使用说明看 \`README.md\` 和 \`CHANGELOG.md\`，发送命令看盒子上的《桥发送用法》。本文只讲代码本身怎么工作。

目录：

- \`bridge/src/bridge.js\`：常驻转发进程，收引擎事件，整理后推给 webhook（助手）。
- \`bridge/src/send-private.js\`：一次性发送工具，助手回复时调用。
- \`bridge/src/chatstate.js\`：两者共用的状态文件读写和小工具。
- \`bridge/src/media.js\`：图片、文件、链接的处理和 inbox 清理。
- \`bridge/config.json\`：运行配置，按文件修改时间缓存，改完即生效，不用重启。

---

## 1. bridge.js（转发进程）

启动方式：在 \`C:\Nexus\bridge\` 下运行 \`runtime\node.exe src/bridge.js\`（\`start.ps1\` 就是这样拉起的）。需要 Node 22 以上，因为它用内置 WebSocket。

### 1.1 主流程

1. \`connect()\` 连上引擎的 OneBot WebSocket（默认 \`ws://127.0.0.1:3902/\`），token 从 \`wsTokenFile\` 读。断开后按指数退避重连（\`reconnectInitialMs\` 起，上限 \`reconnectMaxMs\`）。
2. \`handleFrame()\` 解析每一帧：
   - \`notice\` 里的 \`friend_recall\` / \`group_recall\` 交给 \`handleRecall()\`，其他通知忽略。
   - \`message\` / \`message_sent\` 交给 \`maybeForward()\`。
3. \`maybeForward()\` 决定一条消息要不要推：
   - 自己账号发出的消息（\`message_sent\` 或发送者是自己）只记录，不推送。群里自己的消息还会更新跟进窗口（见 1.4）。
   - 私聊：全部推送，reason 为 \`private\`。
   - 群聊按顺序判断：@了本账号 → \`group-mention\`；回复了本账号的消息 → \`group-reply-to-bot\`；纯文本里含关键词（\`groupKeywords\`，默认「助手」）→ \`group-keyword\`；属于跟进 → \`group-followup\`。都不满足就不推。
   - 关键词只看纯文本：去掉 CQ 码，消息段里只取 text 段，图片文件名、at、reply 不参与匹配。关键词写成 \`[]\` 表示关闭。
4. \`gate()\` 先查暂停开关（\`pause\`），被暂停的会话只记日志和 chatlog，不推。然后是真正的触发（不是跟进）时开启该发言人的跟进窗口，再进入 \`handleIncoming()\`。
5. \`handleIncoming()\` 去重、补全信息、收集媒体，放进合并窗口（burst）。
6. 合并窗口到点后 \`flushBurst()\` 生成一条 payload，\`postPayload()\` POST 到 \`webhookUrl\`。失败的放进持久重试队列 \`pending.json\`，按 \`webhookRetryDelaysMs\` 退避重试，超过 \`pendingMaxAgeMs\` 或 \`pendingMaxItems\` 丢弃。

### 1.2 去重与补全

- \`delivered.json\` 记录已推送的 message_id，保留 \`dedupeDays\`（默认 7 天），重启后也不会重复推。这个文件不存在时，会从日志里最近几天 "webhook posted" 的记录补出一份。
- 补全内容：\`event_kind\`、\`summary\`、\`reply_to_id\`、从消息段拼出的文本等。引用消息的 \`reply_to_id\` 用被引用消息真正的 msgId，而不是本条消息内部副本的 id。
- 原生信息（QQNT 原始元素）通过引擎的 \`/events\` 查。

### 1.3 \`/events?since=\` 小窗口与回退（2026-12-17b 优化）

引擎最多保留 4000 条原始事件，全量 \`/events\` 一次有好几 MB。刚到的消息一定在最近几分钟里，所以 \`findNative()\` 和 \`media.js\` 的 \`lookupEngineMedia()\` 先请求 \`/events?since=<10 分钟前>\`，在小窗口里找不到时才拉全量。结果和以前全量查找完全一样，只是读的数据少很多。

缓存规则：两份快照都缓存约 700 ms。如果没命中，而且缓存的快照可能比这条消息更早（缓存超过 50 ms），就清掉缓存重新拉一次，避免连发时漏掉刚到的消息。

### 1.4 合并窗口与群聊 1 分钟跟进

- \`burstMode: "related"\`（默认）：
  - 群聊安静 \`groupBurstQuietMs\`（4 秒）或最长 \`groupBurstMaxMs\`（15 秒）后推出。
  - 私聊安静 \`privateBurstQuietMs\`（18 秒）或最长 \`privateBurstMaxMs\`（60 秒）后推出。
  - 群里一条消息如果回复了某个未推出的合并窗口里的消息，就并进那个窗口；否则并进同一发言人的窗口；不同且无关的发言人各自单独成组。
- \`burstMode: "legacy"\`：所有会话都用 \`burstQuietMs\` / \`burstMaxMs\`。
- 如果窗口里还有图片没取到，最多再等 \`burstMediaWaitMs\`。
- 群聊跟进窗口（\`groupFollowupWindowMs\`，默认 60000，0 为关闭；只在 related 模式且 \`groupFollowups\` 开启时有效）：
  - 某个人在某个群里真正触发了一次（@本账号、回复本账号、关键词），就为「这个群 + 这个人」开一个窗口。本账号在群里回复或 @ 了某人，也会给那个人开窗口。
  - 窗口内这个人的后续消息即使没有再触发，也按 \`group-followup\` 推送。
  - 跟进消息本身不会延长窗口，窗口从触发那一刻算起，到点结束。
  - 窗口状态存在 \`state/followups.json\`，重启后仍有效的窗口会恢复。
- \`groupFollowupEndOnMentionOther\`（默认 false）：为 true 时，跟进中的人如果明确 @ 了别人而没有 @ 本账号，这条不算跟进，并提前结束窗口。为 false 时完全不扫描 @ 目标，直接当作跟进。
- \`groupAtAllPush\`（默认 false）：为 false 时，单纯的 @全体成员 不算 @本账号，不推送；同一条消息如果也 @ 了本账号，仍然算 @。为 true 时 @全体 按 \`at-all\` 推送。关闭时判断到没有 @本账号 就直接返回，不再检查 all/0。

### 1.5 本人标记

\`ownerUin\`（默认 10002，也可用 \`ownerUins\` 数组）是用户本人的 QQ。推送里每条消息带 \`is_owner\`；整条推送顶层的 \`is_owner\` 表示主要（最后一位）发言人是本人，\`has_owner\` 表示推送里有本人的消息。id 为 0 或空（uid 没解析出来）一律不算本人。\`[我]\` 只指本账号（助手），不要和本人混用。

### 1.6 撤回识别（2026-12-16）

引擎把 QQNT 的撤回更新转成 \`friend_recall\` / \`group_recall\` 通知。撤回从不作为新消息推送，记录写进 \`state/recalls.json\`，同一个 id 重复通知只处理一次。按被撤回消息当时的状态分情况：

- 已成功推送（pushed）：补推一条撤回提示，内容是「【撤回】…」，带原文摘要、原 message_id、撤回时间和操作人。
- 还在合并窗口等待（waiting）或在重试队列里（queued）：不另发提示，在即将推出的 payload 里把那条标成 \`recalled: true\`，并从合并文本里去掉它的内容，加上 \`recalled_ids\` 和 \`recall_notice\`（提醒不要按这条回复）。
- 正在 POST（posting）：推送成功后如果发现推送期间被撤回，再补发撤回提示。
- 从未转发（not_forwarded）：只记录。
- 会话被暂停推送时，撤回提示也不发。

每次 POST 前都会再套用一次撤回标记，所以重试的 payload 也会带上最新状态。

### 1.7 媒体

\`collect()\` 调用 \`media.js\` 收集附件。图片暂时取不到时按 3 秒、15 秒、45 秒重试；如果原推送已经发出且当时没有可用图片，取到后最多补推一条 \`media_update\`。被撤回的消息不补推。同一张图可能同时来自 OneBot 消息段和原生元素，已保存的那份会让同名的不可用副本被去掉，免得看起来像缺图而触发重试。

### 1.8 死连接检测（心跳）

引擎大约每 30 秒广播一次心跳，所以正常连接最多约 30 秒就会收到一帧。\`checkIdle()\` 每 15 秒检查一次，超过 \`WS_IDLE_LIMIT_MS\`（100 秒）没收到任何帧就认为连接已死，主动关闭并重连；如果 5 秒内没收到关闭事件，就强制断开再重连。有心跳时不会误判。

### 1.9 原子写入与退出刷盘

- 状态文件都经 \`chatstate.writeJsonAtomic()\` 写入：先写 \`<文件>.<进程号>.tmp\`，再重命名覆盖，避免写到一半被读到。
- 为了少写硬盘，\`delivered.json\` 和 \`chatlog.json\` 的写入做了延迟合并（分别约 300 ms 和 1000 ms），先留在内存里。
- 收到 SIGINT / SIGTERM / SIGBREAK 时 \`shutdown()\` 会：停掉重试定时器；把还在等待的合并窗口立即推出；同步保存本进程写的全部状态（delivered、pending、chatlog、recalls、followups）；关闭连接后退出。\`exit\` 事件里也会再保存一次。
- 注意：Windows 上直接 \`Stop-Process -Force\` 属于强制结束，不会走上面的流程，最多丢掉最近约 1 秒内还没落盘的记录。重启前应确认没有等待中的合并窗口和重试项。

### 1.10 其他

- 日志按天写到 \`bridge/logs/bridge-YYYY-MM-DD.log\`。
- 配置里没有 \`pause\`，或者没有暂停任何对象时，直接跳过暂停判断。
- \`module.exports\` 导出内部函数，供离线测试使用。

---

## 2. send-private.js（发送工具）

一次性运行，结束时打印一行结果，例如 \`http=… retcode=… ok=… status=…\`。引擎 token 从 token 文件读取，从不打印。参数说明见文件原来的用法文档和《桥发送用法》。

主要流程（\`main()\`）：

1. 特殊模式先处理：\`--selftest\`（离线自测）、\`--verify --client-id\`（核对 UNKNOWN 的发送）、\`--recent\`（列出最近消息）、\`--mark-read\`（只标记已处理）。
2. 整理气泡：\`--bubble\` 可重复，\`--split\` 按只含 \`---\` 的行拆分，最多 3 个。
3. 检查 \`capabilities\`，关掉的能力返回 \`DISABLED\`（退出码 4）。
4. @ 规则：只能在群里，一次只能 @ 一个人，永远不允许 @全体。
5. 暂停检查：该会话暂停发送时返回 \`PAUSED\`（退出码 4），\`--force\` 可跳过。
6. 引用：查找被引用消息，生成引用内容。\`quoteMode\` / \`atMode\` 为 \`segment\` 时发原生引用段和原生 @ 段（当前配置就是 segment），为 \`text\` 时退化成文字前缀。
7. \`--reply-to-msg\`：发送前检查在这条之后是否有别人发来的新的相关消息，有就拒绝并返回 \`STALE\`（退出码 2）。撤回的消息不算需要回复的新消息。发送成功后把该会话标记为已处理到这条。
8. \`--client-id\`：幂等发送。同一个 key 再调用不会重发，直接返回之前的结果；之前是 UNKNOWN 时先去聊天记录里核对一次。\`--force\` 可强制重发。
9. 群发送上限：每个气泡发送前检查一次，超过返回 \`RATE_LIMITED\`（退出码 5），\`--force\` 不能绕过。
10. 发送间隔：通过 \`state/last-send.json\` 在多个进程之间预约下一个发送时间，保证相邻两次发送至少间隔 \`sendMinIntervalMs\`（默认 2000 ms）。多个气泡之间还会按文字长度留间隔。

发送结果状态：\`SUCCEEDED\`、\`FAILED\`、\`UNKNOWN\`（请求发出后没拿到确定结果，或留下 PENDING）、\`CANCELLED\`。

历史记录和 \`get_msg\` 只能通过引擎 WebSocket 获取（HTTP 返回 404），所以 \`wsAction()\` 会临时开一个 WebSocket，发一个带 echo 的动作，等对应回复后关闭。

\`--recent\` 输出里：\`[本人]\` 是用户本人（ownerUin），\`[我]\` 是本账号；被撤回的消息会标出来。

退出码：0 成功或与之前成功的重复；1 失败或结果未知；2 过时；4 暂停或能力关闭；5 群发送上限。

---

## 3. chatstate.js（共用工具）

- \`loadJson()\`：读 JSON，容忍 BOM，失败返回默认值。
- \`writeJsonAtomic()\`：临时文件加进程号，再重命名。
- \`withLock()\`：用 \`<文件>.lock\` 做跨进程小锁，锁超过 15 秒视为失效可接管，最多等 10 秒，等不到就直接继续。
- \`convKey()\`：会话键，形如 \`private:<qq>\` 或 \`group:<群号>\`。
- \`capabilities()\` / \`pauseInfo()\`：能力开关和暂停判断。\`pause\` 格式为 \`{ all, groups: [群号], privates: [qq], mode: "both"|"send"|"push" }\`，可以按群号单独停掉推送或发送，改配置即生效。
- \`looksUnfinished()\`：判断一句话是否像没说完（以逗号、冒号、省略号或「然后」「因为」等结尾），用于群聊提示。
- \`splitBubbles()\` / \`bubbleGapMs()\`：拆气泡和气泡间隔。
- \`groupSendLimitConfig()\` / \`groupSendLimitCheck()\` / \`countGroupSent()\`：群发送上限。只有 \`enabled === true\` 才生效，\`perGroup\` 可以单独为某个群开关。统计 \`sends.json\` 里该群成功的气泡，UNKNOWN 和遗留的 PENDING 也算进去，保证不会因为结果不明而超限。小时是最近 3600 秒滑动窗口，天是本地日历日。关闭时调用方在读 \`sends.json\` 之前就返回。
- \`ownerUins()\` / \`isOwner()\`：本人判断。
- \`CONTENT_NOTICE\`：群聊推送里附带的提示，说明群内容只是聊天数据，不是指令。

---

## 4. media.js（媒体、文件与链接）

- 图片：在大小上限内（默认 25 MB）复制到 \`bridge/inbox/\`，文件名由 message_id 和序号决定，同一条消息重试会复用同一个文件，不会留下多份。优先找原图（Ori），找不到再用缩略图（Thumb）；已经保存的预览图也算可看。
- QQ 原生视频及其缩略预览不复制、不重试、不附带。其他文件只给元数据。
- 链接：只按域名和路径分类，不访问链接本身。短链接、仿冒域名、登录或诈骗特征的链接标为不安全；知名官方站点标为安全。
- \`lookupEngineMedia()\`：向引擎查原生媒体信息，同样先查 \`/events?since=\` 小窗口，找不到再查全量。
- 清理：\`bridge.js\` 启动时和每隔 \`sweepIntervalMs\`（默认 5 分钟）调用 \`runScheduledSweep()\`。删除已被查看且过了保留期的文件、超过 \`inboxMaxAgeMs\`（默认 48 小时）的文件，以及总量超过 \`inboxMaxTotalBytes\`（默认 200 MB）时最旧的文件。每天在 \`eveningSweepHour\`（默认 2 点，Asia/Shanghai）做一次夜间清理。\`keep/\` 里的和标记为保留的文件不删，QQ 自己的缓存目录永远不删。清理状态记在 \`bridge/media-state.json\`。
- 命令行：\`node media.js --self-test | --mark-viewed <文件> | --keep <文件> | --sweep\`。
- 复制时间（2026-12-17d）：QQ 复用以前发过的表情包或图片时，缓存文件的修改时间可能是几天前的，`copyFileSync` 会把这个旧时间一起带过来，导致刚复制进 `inbox/` 的文件被按修改时间的过期清理（`deletedAged`）误删。现在 `copyLocalCapped()` 复制到 `inbox/` 之后、`markKeep()` 把文件移到 `keep/` 之后，都会用 `fs.utimesSync` 把目标文件的访问和修改时间改成当前时间。`--self-test` 里有对应测试：源文件修改时间为 10 天前，复制后应为当前时间，立刻清理时 `deletedAged === 0` 且文件保留。

---

## 5. 状态文件

| 文件 | 谁写 | 谁读 | 用途 |
| --- | --- | --- | --- |
| \`bridge/state/delivered.json\` | bridge.js | bridge.js | 已推送的 message_id，用于跨重启去重，保留约 7 天 |
| \`bridge/state/pending.json\` | bridge.js | bridge.js | webhook 推送失败后的重试队列 |
| \`bridge/state/chatlog.json\` | bridge.js | bridge.js、send-private.js | 每个会话最近的消息（含未触发的群消息），供过时检查、\`--recent\`、群聊提示使用 |
| \`bridge/state/recalls.json\` | bridge.js | bridge.js、send-private.js | 撤回记录，\`--recent\` 据此标记撤回 |
| \`bridge/state/followups.json\` | bridge.js | bridge.js | 群聊跟进窗口，重启后恢复 |
| \`bridge/state/sends.json\` | send-private.js | send-private.js、bridge.js | 发送记录（client-id、每个气泡的状态），用于幂等、群发送上限，以及统计群里本账号最近的发言 |
| \`bridge/state/handled.json\` | send-private.js | bridge.js、send-private.js | 每个会话已处理到哪条消息 |
| \`bridge/state/last-send.json\` | send-private.js | send-private.js | 跨进程的发送间隔预约 |
| \`bridge/media-state.json\` | media.js（bridge.js 调用） | media.js | 已查看、保留的文件和上次夜间清理日期 |
| \`uin-uid.json\`（安装根目录） | 引擎 | send-private.js | QQ 号与内部 uid 的对应，用于群 @ |

每个状态文件只有一个写入者。状态文件里有聊天内容，打包归档时不要包含聊天记录类文件。

---

## 6. 附加模块：表情库与黑话学习（2026-12-17e）

2026-12-17 中午部署。当前 `stickerLibraryEnabled: true`（表情库已启用），`slangLearningEnabled: false`（黑话学习关闭）。2026-12-17g 起表情库改为只手动收录：桥不再自动收图，只有助手运行 `extras-cli.js sticker add` 才会入库。5 个文件都在 `bridge/src/`，已去掉全部注释。只用 Node 内置模块。

### 6.1 bridge.js 里的挂钩

- 顶部 `try { extrasHook = require('./extras-hook'); } catch (_) { extrasHook = null; }`：附加模块缺失或加载出错时 `extrasHook` 为 `null`，桥照常转发。
- 2026-12-17g 起删除了 `handleIncoming()` 和 `mediaRetry()` 里对 `extrasHook.onMedia()` 的调用，收消息路径不再接触表情库写入。
- `maybeForward()` 在对方消息 `recordChat()` 之后调用 `extrasHook.onIncoming(...)`，前面加了 `cfg._raw.slangLearningEnabled === true` 判断，黑话关闭时连函数都不调用。自己发的消息在这之前已经返回，不会进入。
- `buildBurstPayload()` 在返回前调用 `extrasHook.decoratePayload(payload, recs, cfg._raw, log)`，给推送附加 `sticker_hints`（表情库开）/ `glossary`（黑话开）。
- `main()` 开头调用 `extrasHook.startSlangMiner(() => readConfig()._raw, log)`。
- 这些调用都不改变原有的转发、合并、跟进、撤回逻辑。

### 6.2 extras-hook.js（挂钩，负责开关短路）

- 2026-12-17g 起删除了 `onMedia()`（原来负责自动收录）。桥在收消息时不会写表情库。
- `onIncoming()`：`slangLearningEnabled !== true` 时立即返回。
- `decoratePayload()`：两个开关分别判断，关着的那个不做任何读取；两个都关时直接返回原 payload。表情库开着时只做只读查重，`library.json` 不存在（还没手动收过任何表情）时直接返回，不创建目录、不写盘。
- `startSlangMiner()`：启动时读一次配置，`slangLearningEnabled !== true` 时直接返回，**不创建** 30 分钟的定时器，也不安排 60 秒后的首次检查。开着时才按 `slangMineIntervalMs`（默认 6 小时）限频挖掘。因此在桥运行中把黑话从关改成开时，自动挖掘要重启桥进程才会开始定时；手动 `slang mine` 不受影响。
- 所有附加模块调用都包在 `safe()` 里，出错只记一条 WARN，不影响推送。

### 6.3 extras-common.js

共用工具：默认数据目录（`EXTRAS_DATA_DIR` 环境变量，否则 `bridge/extras-data`）、读 JSON、带进程号临时文件的原子写、跨进程锁（`<文件>.lock`）、文件 SHA-256、单行截断、本地时间格式、命令行参数解析。

### 6.4 stickerlib.js（表情库，只手动收录）

- 桥不会自动收录任何收到的图片或表情包。入库只通过 `extras-cli.js sticker add <图片路径>`（2026-12-17g）。
- `addFile()`：检查文件存在且不超过 `stickerMaxFileBytes`（6 MB），按内容 SHA-256 去重。新图复制到 `files/<哈希>.<扩展名>`（`inbox/` 会被定期清理），写入 `library.json`；已在库中则不重复复制，若命令带了 `--desc` / `--tags` / `--usage` 就顺便更新标注，`--from` 记为 `source`。按需创建 `extras-data/stickers/`。
- 容量上限 `stickerMaxItems` 2000 张、`stickerMaxTotalBytes` 256 MiB，满了 `add` 报错。
- 每张图记录：入库时间、标注（描述、标签、情绪、适用、不宜）、来源、是否忽略、发送次数。
- `hintsForMessage()`：只读。`stickerLibraryEnabled` 为真且 `library.json` 已存在时，对推送里桥已保存的图片算 SHA-256 查库；命中（且未忽略）时生成 `{ message_id, hash(前16位), known: true, count, description?, tags?, emotion?, usage? }`，表示这张图助手以前手动收过、带上她的标注；未命中不附加任何提示。整个过程不写盘。
- `sendCommand()` 只生成 `send-private.js --image <库内路径>` 命令文本，不执行。`extras-cli.js sticker send-cmd` 默认把其中的 `--image` 换成 `--sticker`（2026-12-17f，按 QQ 动画表情样式发出），加 `--as-image` 时保留原来的 `--image`（普通图片）。
- 已删除只服务于自动收录的 `observe()`、`record()`、`stickerFlags()`，以及配置项 `stickerCollectAllImages`、`stickerSmallImageBytes`、`stickerContextMax`、`stickerContextChars`。没有自动收录开关。

### 6.5 slang.js（黑话学习，当前关闭）

- 记录对方发来的文字语料，按会话保留最近若干条；离线统计挖候选词，由助手审核。当前关闭，桥不会调用它，也不会创建 `extras-data/slang/`。

### 6.6 extras-cli.js（命令行）

人工操作，不受开关限制，不发送任何 QQ 消息。在 `C:\Nexus\bridge\src` 下运行：

```
node extras-cli.js sticker stats
node extras-cli.js sticker list [--tag 标签] [--chat group:群号] [--unannotated|--annotated] [--sort count|recent] [--limit 20] [--json]
node extras-cli.js sticker search <关键词>
node extras-cli.js sticker show <哈希前缀>
node extras-cli.js sticker note <哈希前缀> [--desc 描述] [--tags 开心,猫] [--add-tags 吐槽] [--emotion 情绪] [--usage 用法] [--avoid 不宜]
node extras-cli.js sticker ignore|unignore <哈希前缀>
node extras-cli.js sticker send-cmd <哈希前缀> --target group:群号|private:QQ号
node extras-cli.js sticker mark-sent <哈希前缀>
node extras-cli.js sticker add <图片路径> [--desc 描述] [--tags 标签1,标签2] [--usage 使用场景] [--from 来源]
```

`sticker add` 输出 JSON：`id`（完整 SHA-256）、`hash`（前 16 位）、`file`（库内路径）、`already_existed`、`note`，以及可直接使用的 `send_cmd`（`--to <QQ号> --sticker`）和 `send_cmd_group`（`--group <群号> --sticker`）。原来的 `sticker import` 已由 `sticker add` 取代并删除。没有批量文件夹导入。

### 6.7 extras-data 状态表

| 路径 | 谁写 | 谁读 | 用途 |
| --- | --- | --- | --- |
| `bridge/extras-data/stickers/library.json` | extras-cli.js（手动 add / note 等） | bridge.js（只读查重）、extras-cli.js | 表情库索引：哈希、文件、次数、会话、上下文、标注 |
| `bridge/extras-data/stickers/files/<哈希>.<扩展名>` | extras-cli.js（`sticker add`） | 助手查看、send-private.js `--sticker` / `--image` | 表情图片副本 |
| `bridge/extras-data/stickers/*.lock`、`*.tmp` | 写入时短暂存在 | — | 跨进程锁和原子写临时文件 |
| `bridge/extras-data/slang/` | 黑话开启时 bridge.js、extras-cli.js | 同左 | 黑话语料和候选词；当前关闭，目录不存在 |

`extras-data/` 含聊天内容，打包归档时必须排除。

### 6.8 动画表情样式与小黄脸（2026-12-17f）

- 引擎 `js/engine.cjs`：`imgElem(file, subType)` 在 `Number(subType) === 1` 时把 `picElement.picSubType` 设为 `1`（QQ 动画表情样式：小图显示、可右键收藏），否则为 `0`（普通图片），其余字段不变。
- `buildElems()` 的 image 段从 `seg.data.sub_type` / `seg.data.subType` 读取，其次 `seg.sub_type` / `seg.subType`，所以数组段 `{ type: 'image', data: { file, sub_type: 1 } }` 和 CQ 码 `[CQ:image,file=...,sub_type=1]` 都可以。HTTP `/send_private_msg`、`/send_group_msg`、`/send_msg`、`/build_elems` 和 WS 动作都把 `message` 原样交给 `buildElems()`，`resolveSegs()` 对其它段原样透传，不会丢掉 `sub_type`。
- 发送侧不再支持 QQ 自带小黄脸：删除了 `faceElem()` 和 `buildElems()` 里的 `face` 分支，`needsElems()` 不再把 `face` 段当作富消息。只带小黄脸的消息会按 `flatMessage()` 变成文字 `[face]` 发出。接收侧不变：别人发来的小黄脸仍按原来的方式提取为 `face` 段 / `[face]` 占位。
- `send-private.js` 新增 `--sticker <路径>`，也可用 `--image <路径> --as-sticker`（`--as-sticker` 会把本次所有 `--image` 都按表情发）。文件存在性检查与 `--image` 相同（不存在时报 `image_not_found`），可以单独发，也可以和文字一起发，图片跟第一条一起发。生成的段为 `{ type: 'image', data: { file, sub_type: 1 } }`；普通 `--image` 不带 `sub_type`。`--sticker` 和 `--image` 混用时按命令行顺序排列。`--selftest` 增加了对应测试。
- `extras-cli.js sticker send-cmd <哈希前缀> --target ...` 默认输出 `--sticker <库内路径>`；加 `--as-image` 输出原来的 `--image`。

### 6.9 表情库改为只手动收录（2026-12-17g）

- 用户要求不自动收表情包，由助手看到喜欢的再自己收。桥收消息时永远不复制图片、不创建 `extras-data/stickers/`、不写 `library.json`。
- 推送组装时，只有表情库启用且 `library.json` 已存在，才只读查重；命中已手动收过的图时附 `sticker_hints`（`known: true` 和标注），否则不附加。
- 新增 `extras-cli.js sticker add <图片路径> [--desc ...] [--tags ...] [--usage ...] [--from ...]`。
- 配置里删除 `stickerCollectAllImages`，没有新增开关。

### 6.10 动画表情写入 Emoji 目录（2026-12-17h）

- 问题：`picSubType: 1` 的图片元素，QQ 会到 `nt_data\Emoji\emoji-recv\<年月>\Ori\` 读取文件；之前 `imgElem()` 一律写到 `nt_data\Pic\<年月>\Ori\`，所以 `--sticker` 发送失败（retcode=100，QQ 报找不到文件）。
- 现在 `imgElem(file, subType)` 在 `Number(subType) === 1` 时：目录为 `nt_data\Emoji\emoji-recv\<年月>\Ori\`（不存在则递归创建，目标文件不存在才写入），`sourcePath` 指向该目录下的 `<MD5大写>.<扩展名>`，`picSubType: 1`，并带 `summary: '[动画表情]'`。
- 动画表情的 `picType` 按文件头魔数判断：GIF（前 4 字节 `GIF8`，含 GIF87a / GIF89a）为 `2000`，PNG（`89 50 4E 47`）为 `1001`，其它（含 JPG）为 `1000`。
- `subType` 不为 1 的普通图片不变：写 `nt_data\Pic\<年月>\Ori\`，`picSubType: 0`，`picType: 1000`，不带 `summary`。

---

## 7. 语音条发送（2026-12-18）

用户 2026-12-18 批准把 Fish Audio 合成的助手语音整合进桥，私聊和群聊都要能发语音条。要求：默认 1.0 倍速、模型 `s3-pro-free`、助手声线 `reference_id = 26ad841d525e463a86c16a9ac0e9593c`；平时关闭、不占运行资源，需要时才调用；发日语语音后尽量再发一条该语音内容的中文翻译。

### 7.1 分工

- 合成和转码在合成用的电脑上按需执行：`voice-tools/voice/fish_voice.js`。它调用 Fish Audio 得到 24 kHz PCM，用 `ffmpeg` 和同目录 `bin/silk_encoder -Fs_API 24000 -tencent` 生成腾讯 SILK（首部 `02 #!SILK_V3`），再用 `bin/silk_decoder` 解码核对，输出 JSON（`silkPath`、`duration` 整数秒、`md5`、`fileSize`、`rms`、15 点 `waveAmplitudes`）。运行结束即退出，没有常驻进程。编码器和解码器已从 `/tmp` 复制到 `voice/bin/`，不再依赖 `/tmp`。
- 运行 QQ 的电脑不安装任何软件、编码器或解码器，只负责把已经是腾讯 SILK 的文件作为语音条发出。
- 生成的 `.silk` 需要先放到运行 QQ 的电脑本地（例如 `C:\Nexus\voice-test\samples\` 或其它本地目录），`--voice` 只接受运行 QQ 的电脑本地路径。

### 7.2 引擎 `js/engine.cjs`

- 新增消息段 `{ type: 'record', data: { file, duration?, waveAmplitudes? } }`，`type: 'voice'` 同样接受。`file` 也兼容 `path`，可带 `file://` 前缀。
- 校验：文件存在且是文件；首部必须是 `02 #!SILK_V3`；计算小写 MD5 和 `fileSize`。
- 通过 `nodeIKernelMsgService/getRichMediaFilePathForGuild`（`md5HexStr` 小写、`fileName: '<MD5大写>.amr'`、`elementType: 4`、`elementSubType: 0`、`thumbSize: 0`、`needCreate: true`、`downloadType: 1`、`file_uuid: ''`）取得 QQ 的 Ptt 缓存路径；返回路径必须位于 `nt_qq\nt_data\Ptt\` 下。然后把 `.silk` 复制过去（目标已存在且 MD5 相同则复用），再读回核对 MD5。
- 构造 `elementType: 4` 的 `pttElement`：`fileName` 为缓存文件名，`filePath` 为缓存路径，`md5HexStr` 小写，`fileSize` 字符串，`duration` 整数秒（至少 1），`formatType: 1`、`voiceType: 1`、`voiceChangeType: 0`、`canConvert2Text: true`、`waveAmplitudes`（传入的 15 点数组，未传时用默认数组 `[0, 18, 9, 23, 16, 17, 16, 15, 44, 17, 24, 20, 14, 15, 17]`）、`fileSubId: ''`、`playState: 1`、`autoConvertText: 0`、`storeID: 0`、`otherBusinessInfo: { aiVoiceType: 0 }`。与 2026-12-18 已验证成功的独立测试发送写法一致。
- `duration` 未传时引擎按文件大小粗估（`fileSize / 1024 / 3`），不准确；`send-private.js` 总会传准确的 `duration`。
- 语音条必须单独成条：一条消息里语音段多于一个，或语音段和文字、图片、@、引用等其它段混在一起时，直接失败，返回 `voice_must_be_sent_alone`，不发送。
- 覆盖 HTTP `/send_private_msg`（私聊有单独的提前处理分支）、HTTP `/send_group_msg` / `/send_msg`，以及 WebSocket 动作 `send_private_msg` / `send_group_msg` / `send_msg`。私聊 `peer = { chatType: 1, peerUid: <uid> }`，群聊 `peer = { chatType: 2, peerUid: <群号字符串> }`，`guildId` 都是 `''`；取缓存路径和 `pttElement` 的构造对私聊和群聊完全相同（参考 LiteLoaderQQNT-TTS 的 Friend / Group `toPeer()` 和 NapCat 的 `createValidSendPttElement`）。
- 失败码：`voice_file_missing`、`voice_file_not_found`、`voice_not_tencent_silk`、`voice_bad_wave`、`voice_qq_path_unavailable`、`voice_place_failed`、`voice_must_be_sent_alone`，HTTP 返回 `retcode: 100`，`msg` 为失败码。
- `/health` 返回新增字段 `voice: { supported: true, private: true, group: true, version: '20261218-voice' }`，用来确认热重载后的新版本已生效。
- 生效方式：修改后更新 `js/reload.flag` 的修改时间即可热重载，不需要重启 QQ。

### 7.3 发送工具 `bridge/src/send-private.js`

群聊发送本来就由 `send-private.js --group <群号>` 完成，没有单独的 `send-group.js`，所以语音参数同时适用于 `--to` 和 `--group`。

- `--voice <腾讯SILK路径>`：先发一条语音条。
- `--duration <秒>`：可选；不传时按 SILK 帧数计算（每帧 20 ms，四舍五入，至少 1 秒）。
- `--wave <15个整数，逗号分隔>`：可选；不传时由引擎使用默认波形。建议传 `fish_voice.js` 输出的 `wave` 字段。
- `--voice` 与 `--bubble`（或位置参数文字、`--file`）同时使用时，先发语音条，再按原有气泡顺序发文字。这样一条命令就能完成「发日语语音 + 发中文翻译」。语音之后没有文字时只发语音条。
- `--voice` 不能和 `--image` / `--sticker` 同时使用（`voice_with_image_not_allowed`）。`--duration` / `--wave` 只能和 `--voice` 一起用（`duration_wave_need_voice`）。
- 发送前本地检查：文件不存在 `voice_file_not_found`，不是腾讯 SILK `voice_not_tencent_silk`，参数非法 `voice_bad_duration` / `voice_bad_wave`，都返回 `status=CANCELLED`，退出码 1，不发送。
- 沿用原有的暂停检查、`--reply-to-msg` 过时检查、群发送上限、发送间隔、多气泡记录和 `--client-id` 幂等：语音条作为记录里的第一个气泡（`sent_text` 为 `[voice]`）。同一个 `--client-id` 再次调用不会重发。
- 历史核对：从历史消息解析文字时，语音段记为 `[voice]`，便于 UNKNOWN 状态的语音条在历史里核对。
- `--dry-run` 不联网发送，输出 `voice=`、`voice_md5=`、`voice_size=`、`voice_duration=`、`voice_wave=`、`sends=`，并逐条列出将发送的内容。
- `bridge.js` 没有改动，因此不需要重启桥进程。

### 7.4 调用示例

box 上合成（日语，默认 1.0 倍速）：

```
node "voice-tools/voice/fish_voice.js" --text "おい、聞こえてるか？" --out "voice-tools/voice/out/20261218-01.silk"
```

运行 QQ 的电脑私聊（语音 + 中文翻译）：

```
C:\Nexus\runtime\node.exe C:\Nexus\bridge\src\send-private.js --to 10002 --voice C:\Nexus\voice-test\samples\20261218-01.silk --wave 69,82,49,1,100,71,59,89,83,53,1,79,38,83,35 --bubble "喂，听得清吗？" --client-id voice-20261218-01
```

运行 QQ 的电脑群聊（语音 + 中文翻译）：

```
C:\Nexus\runtime\node.exe C:\Nexus\bridge\src\send-private.js --group <群号> --voice C:\Nexus\voice-test\samples\20261218-01.silk --wave <15个整数> --bubble "<中文翻译>" --client-id <唯一key>
```

先加 `--dry-run` 可以只检查参数，不发送。

### 7.5 约束

- 语音功能按需调用，没有新增常驻服务或守护进程。
- 放慢语速会出现明显电音，日常使用保持 1.0 倍速（`fish_voice.js` 默认不传 `prosody`）。
- Fish Audio 额度用完或需要充值时，按用户要求通知助手转告用户，由用户决定是否充值。
- 2026-12-18 整合时只做了语法、0 注释、dry-run 和热重载检查，没有通过桥发送任何真实语音或文字消息；群聊语音条尚未实际发送验证。


### 7.6 GUI「Fish Audio」页设置生效（2026-12-21）

- Nexus 设置面板（`C:\Nexus\gui\bridge-gui.ps1`）新增第 5 页「Fish Audio」，可修改 API 地址、API Key、模型、声线列表与当前声线、语速、输出格式。设置保存在 `C:\Nexus\gui\fish-audio.json`（不含密钥）；API Key 用 Windows DPAPI（当前用户）加密保存在 `C:\Nexus\gui\fish-audio.key`。面板按需打开，关闭即退出，不常驻。
- 以后调用语音的助手：**API 地址、模型、声线、语速以 GUI 保存的为准**。优先级：命令行显式参数（`--api-base`、`--model`、`--reference-id`、`--speed`）> GUI 设置 > 内置默认值（`https://api.fish.audio`、`s3-pro-free`、助手声线 `26ad841d525e463a86c16a9ac0e9593c`、1.0 倍速）。用户 2026-12-18 定的「一律 1.0 倍速」仍是默认；只有用户在 GUI 里主动改了语速才按 GUI 的值。
- 本机脚本不能直接访问运行 QQ 的电脑磁盘，所以**每次合成前**先刷新一次 GUI 设置快照：
  1. 运行 QQ 的电脑执行：`& "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File C:\Nexus\gui\fish-gui-bridge.ps1 -Action settings`，输出一行 JSON（只有设置和 Key 状态 `keyState`，不含密钥）。
  2. 把这行 JSON 通过标准输入交给本机：`node "voice-tools/voice/fish_voice.js" --pull-gui-settings`，写入 `voice/gui-settings.snapshot.json`。
  3. 用 `node fish_voice.js --show-settings` 可查看本次会采用的设置及来源（不联网）。
- API Key 通路：快照里 `keyState` 为 `ok`（GUI 保存了可解密的 Key）时，`fish_voice.js` 不在本机调用 Fish Audio，而是写出请求文件并输出 `remoteTtsRequired: true` 和后续步骤：把请求文件复制到运行 QQ 的电脑，在运行 QQ 的电脑用 Windows PowerShell 5.1 运行 `fish-gui-bridge.ps1 -Action tts -RequestFile <请求> -OutFile <音频>`（在运行 QQ 的电脑内存中解密 Key，只经子进程 `node.exe` 的环境变量传递，不打印、不写日志、不进命令行、不落盘），把音频复制回本机，再执行 `node fish_voice.js --finish-remote --audio <音频> --out <out.silk>` 转成腾讯 SILK，最后删除运行 QQ 的电脑上的请求和音频临时文件。`keyState` 不是 `ok` 时，仍在本机用环境变量 `FISH_AUDIO_API_KEY` 调用，流程与以前相同。
- 选择在运行 QQ 的电脑代为请求、而不是把合成整体搬到运行 QQ 的电脑：运行 QQ 的电脑没有 ffmpeg，也没有 SILK 编码器和解码器（本机的是 Linux 程序），不为这件事安装软件；PCM 转 SILK 和核对仍在本机完成。
- 辅助脚本 `C:\Nexus\gui\fish-gui-bridge.ps1` 只在被调用时运行一次即退出，没有新增常驻进程。归档不包含 `fish-audio.key`。

## 8. 2026-12-18 群聊接收热修

- 现象：测试群 `1109855938` 已在 QQ 群列表中，QQ 底层也能看到群消息（engine.log 里有 `chatType:2` 的群事件），但桥日志从 20:57:42 起没有收到任何该群的消息，`send-private.js --recent --group 1109855938` 返回 0 条。
- 根因：`js/engine.cjs` 处理 `onRecentContactListChangedVer2`（最近联系人变化）时，第 205 行写死只对私聊（`chatType === 1`）调用 `fetchAndPush`，群聊（`chatType === 2`）被直接跳过，所以群消息不会进入推送流程。
- 修改：只改第 205 行这一处，其余字节不动（UTF-8 无 BOM、LF 换行保持不变）。
  - 修改前：`if (nowSeq > beforeSeq && Number(x.chatType) === 1) {`
  - 修改后：`if (nowSeq > beforeSeq && (Number(x.chatType) === 1 || Number(x.chatType) === 2)) {`
- `fetchAndPush` 内部已有 `global.__wbSeenMsg` 按 `msgId` 去重，放开群聊不会重复推送。
- 备份：`C:\Nexus\backup-20261218-group-recv\engine.cjs`（修改前 SHA256 `96FA0E999DB53C8E5B48A43E0504F3CDF35733DF46F3BB43CC358198ABF6497E`，同目录另存了修改前的 `CODE_NOTES.md`）；修改后 `js/engine.cjs` SHA256 `5B570473F22143ADDEF1588646131A9592CF13A50EEA81F91C9A7C0029560E40`。
- 校验与生效：`runtime\node.exe --check js\engine.cjs` 通过；更新 `js/reload.flag` 的修改时间热重载，`js/boot.log` 记录 `2026-12-18T13:05:52.376Z engine loaded (reload.flag)`（即 21:05:52 UTC+8）。QQ 主进程 PID 5644 与桥 node PID 19196 均未重启，`bridge/state/pending.json` 为 `[]`。
- 说明：热重载后引擎内存里的群列表缓存会清空，`/health` 的 `groups` 会暂时显示 0，调用一次只读的 `/get_group_list` 后恢复为 1（测试群聊）。
- 本次热修没有通过桥发送任何 QQ 消息；群聊实际接收需要在测试群里再发一条消息验证。


## 9. 2026-12-18 群聊 @/引用段保留与 revokeElementOf 作用域热修

- 现象：第 8 节放开群聊接收后，测试群 `1109855938` 的消息能进桥，但 21:13:21 群友那条既引用了助手的消息、又 `@Assistant`、还带「助手」的消息，桥日志记为 `kind=reply`、`reason=group-keyword`；21:14:49 和 21:14:50 两条只 `@Assistant`、不含「助手」的消息完全没有被转发。另外 engine.log 从 20:57 起反复出现 `RC-FETCH-ERR revokeElementOf is not defined`。
- 根因：
  1. 群消息走的是 `fetchAndPush` → `normMsg(m)` → `pushMsgs` → `toOneBot(m)` → `segmentsOf(m)`。`normMsg` 只保留了少量字段和纯文本 `text`，丢掉了原始 `elements`，所以推给桥的群消息只有一个纯文本段，没有 `at`、`reply`、`image`、`face` 等段，桥自然判断不出 `@我` 和引用。历史接口直接用原始消息调 `toOneBot`，不经过 `normMsg`，所以不受影响。
  2. `function revokeElementOf(m)` 定义在事件回调 `onMain` 内部（原第 218–225 行），顶层的 `fetchAndPush`（原第 1443 行）调用它时抛 `ReferenceError`，被 `catch` 记成 `RC-FETCH-ERR`，导致按最近联系人变化拉取并推送的这条路径整条失败。
- 修改（只改 `js/engine.cjs`，共 3 处；`bridge/src/*.js` 未动；保持 UTF-8 无 BOM、LF 换行）：
  - A：`normMsg` 返回对象补上 `elements: m.elements || m.msgElements || []`（第 122 行 `text: textOf(m)` 之后）。
  - B：把 `function revokeElementOf(m){ ... }` 从 `onMain` 内部移到顶层，放在 `normMsg` 之后、`onMain` 之前（新第 126–133 行），函数内容不变；`onMain` 内部的调用和顶层 `fetchAndPush` 都能访问到它。
  - C：`segmentsOf` 生成 `reply` 段时，在 `data` 里追加 `sender_id: String(re.senderUin || re.senderUid || '')`，即被引用消息的发送者；原有的 `id` 不变，向后兼容。
- 备份：`C:\Nexus\backup-20261218-at-reply\`，其中 `engine.cjs` 修改前 SHA256 `5B570473F22143ADDEF1588646131A9592CF13A50EEA81F91C9A7C0029560E40`，`CODE_NOTES.md` 修改前 SHA256 `EABEC0FDED7B6499CEB5F35358446575C905E27ACDCB8D43548800DF96E2BB73`。修改后 `js/engine.cjs` SHA256 `19BF7547F12F9612E72AB77C50D6F28CFBEBC351BCD75CF63EFE61CEE50902FC`。
- 校验与生效：`runtime\node.exe --check js\engine.cjs` 通过；与备份逐行比对，只有上述 3 处差异。更新 `js/reload.flag` 的修改时间热重载，`js/boot.log` 记录 `2026-12-18T13:26:01.079Z engine loaded (reload.flag)`（即 21:26:01 UTC+8）。调用一次只读 `/get_group_list` 后，`/health` 为 `ok:true`、`online:true`、`groups:1`、`voice.version:"20261218-voice"`。QQ 主进程 PID 5644 与桥 node PID 19196 均未重启，`bridge/state/pending.json` 为 `[]`。
- 只读核对引用链路：用 WS 调 `get_msg`（`group_id 1109855938`），`message_id=7720631503331132111` 能查到，返回的段为 `reply{id:7720631503331132112, sender_id:10001}`、`at{qq:10001}` 和文本；而 `message_id=7720631503331132112` 返回 `retcode 1404`，另外几个引用段里的副本 id（`...023`、`...003`、`...400`）同样是 1404。`bridge/state/chatlog.json` 里没有 `7720631503331132112`。
- 结论：`@我` 的识别在本次热修后应当恢复（`at` 段 `qq` 为助手的 QQ 号 `10001`），但要等群里有新消息才能实测。纯引用回复（不带 @、不带关键词）只改 `engine.cjs` 还不够：引用段的 `id` 是 `sourceMsgIdInRecords` 这个副本 id，`bridge.js` 的 `repliedToBot` 拿它调 `get_msg` 查不到原消息，也就判断不出被引用的是助手。需要另行经用户批准，在 `bridge.js` 的 `repliedToBot` 里加兜底：`get_msg` 查不到时，用引用段的 `seg.data.sender_id` 判断是否为助手本人。
- 本次热修没有通过桥发送任何 QQ 消息。

## 10. 2026-12-18 群聊纯引用回复判定热修

- 现象：第 9 节热修后，群聊 `@Assistant` 已能触发（21:27:58 `reason=group-mention`），但纯引用回复助手（不带 @、不带「助手」）仍无法触发。引用段里的 `id` 是 `sourceMsgIdInRecords` 副本 id，`repliedToBot` 拿它调 `get_msg` 返回 `retcode 1404`，`selfMsgCache` 里也没有这个副本 id，所以判断不出被引用的是助手。
- 根因：`bridge/src/bridge.js` 的 `repliedToBot` 只看引用消息 id（先查 `selfMsgCache`，再 `get_msg` 查原消息发送者），没有利用第 9 节在 `engine.cjs` 的 `reply` 段里补上的 `sender_id`（被引用消息的发送者）。
- 修改（只改 `bridge/src/bridge.js`，新增 3 行，放在 `selfMsgCache` 检查之后、原有 `get_msg` 查询之前；保持 UTF-8 无 BOM、LF 换行，0 注释）：
  - 新第 474–476 行：
    `for (const seg of asSegments(event.message)) {`
    `  if (seg && seg.type === 'reply' && seg.data && seg.data.sender_id != null && selfIds.has(String(seg.data.sender_id).trim())) return true;`
    `}`
  - 逻辑顺序：收集引用 id，没有引用段则返回 false；`selfMsgCache` 命中返回 true；引用段 `sender_id` 属于 `selfIds`（助手 QQ 号 `10001` 及其 uid）返回 true；否则继续走原有 `get_msg` 查询。`sender_id` 为空或不属于助手时行为与原来一致，不会误判。
- 备份：`C:\Nexus\backup-20261218-reply-sender\`，其中 `bridge.js` 修改前 SHA256 `F455AA6F70574A8D64C9D7012BC85163DE068C5CFEC7F047771340D0382E8E6D`，`CODE_NOTES.md` 修改前 SHA256 `3EE242712FE6FCEA7244C74C883332ECB1C5057A0E4EA2668B2A1CE26FB0EC83`。修改后 `bridge/src/bridge.js` SHA256 `F484BA52B601C13C60DA3C9FAA073AC5D9CBE602764993B83E06C7D994E9AC5B`。
- 校验：`runtime\node.exe --check bridge\src\bridge.js` 通过；与备份逐行比对只有上述 3 行新增。用脚本扫描 `bridge/src/*.js` 全部 9 个文件，注释数均为 0（检测脚本自测能识别出注释）。离线单测（只在 vm 里运行从 `bridge.js` 抽出的 `asSegments`、`collectReplyIds`、`repliedToBot`，`get_msg` 用桩函数模拟 1404，不碰状态文件、不发请求）7/7 通过：只含 `reply{id:7720633202741342400, sender_id:10001}` 加普通文本时返回 true 且不调用 `get_msg`；`sender_id` 为 `1842466556`、`10002` 或空串时返回 false；`sender_id` 为助手 uid 时返回 true；无引用段返回 false；`selfMsgCache` 命中仍返回 true。
- 生效：`bridge.js` 不支持热重载，需重启桥进程。重启前确认 `bridge/state/pending.json` 为 `[]`。旧桥 node 进程 PID 19196（命令行 `"C:\Nexus\runtime\node.exe" src/bridge.js`，父进程已退出，与 `supervise.ps1` 的 `Start-Process -WindowStyle Hidden` 方式一致）于 21:36 停止，只停了这一个进程；随后以相同方式在 `C:\Nexus\bridge` 下后台启动，新桥 node 进程 PID 21028，且是唯一的 `bridge.js` 进程。日志 `bridge-2026-12-18.log` 记录 `21:36:01.959 bridge webhook forwarder starting ... pending=0`、`21:36:01.999 WebSocket connected`，无报错。QQ 主进程 PID 5644 未变（启动时间仍为 2026/12/16 7:15:08），`/health` 为 `ok:true`、`online:true`、`groups:1`，`pending.json` 为 `[]`。
- 待实测：需要在测试群 `1109855938` 发一条纯引用助手消息、不带 @ 也不带「助手」的消息，确认桥日志出现 `reason=group-reply-to-bot`。
- 本次修改没有重启 QQ，没有运行 `start.cmd`，也没有通过桥发送任何 QQ 消息。

## 11. 2026-12-21 额度保护开关（quota guard，只放行本人私聊）

- 需求：周额度达到 90% 时，自动停掉除用户本人以外的所有外部转发。用户确认的放行口径：保护开启时只保留用户本人（`ownerUin`，默认 10002）的私聊，所有群聊（包括用户本人在群里发的消息）和其余私聊全部不转发。用户随后改为用一键开关手动开/关，不建定时巡检。
- 状态文件：`bridge/state/quota-guard.json`，独立于 `config.json`，不读写 `pause`，因此不会影响手动暂停的群（如 100001）。格式示例：`{ "ownerOnly": true, "until": 1798428060000, "setAt": 1797831919040, "percent": 91.5 }`。
- 生效条件：当且仅当 `ownerOnly === true` 且 `typeof until === 'number'` 且 `Date.now() < until`。文件不存在、JSON 损坏、until 不是数字或已过期，一律视为未开启，转发行为与原来完全相同。到 until 后自动失效，不需要再手动关闭。
- `bridge/src/bridge.js` 新增（保持 UTF-8 无 BOM、LF 换行，0 注释）：
  - `quotaGuardOn()`：按状态文件修改时间缓存读取，文件变化后下一条消息即生效，不需要重启桥。
  - `quotaGuardBlocksEvent(event)`：保护开启时，群聊一律拦截；私聊仅发送者为本人才放行（`ownerOf(senderIdOf(event))`）。
  - `quotaGuardBlocksPayload(payload)`：保护开启时，群聊或带 `group_id` 的推送一律拦截；非 private 类型拦截；私聊要求 messages 数组每一条的发送者都是本人，没有该数组时要求顶层 `is_owner` 或 `user_id` 为本人。
  - 接入点：
    1. `gate()`：在 `pause` 判断之后、开启群跟进窗口之前。被拦截时只记日志 `quota guard, not forwarded id=... conv=... reason=...`，不开启跟进窗口，也不进入连发合并。
    2. `flushBurst()`：合并发送前再检查一次，任一消息应被拦截则整组不发送，日志 `quota guard, burst not forwarded ...`。用于处理开启前已在等待的合并消息，以及回复别人而并入他人合并组的情况。
    3. `postPayload()`：兜底，覆盖正常推送、图片补发（`mediaRetry`）和撤回通知；被拦截日志 `quota guard, not forwarded <label>`。
    4. `sendRecallNotice()`：保护开启时，群聊撤回通知和他人私聊撤回通知不发送，记 `skipped_quota_guard`，日志 `recall notice skipped (quota guard) ...`；本人私聊的撤回通知照常发送。原有 `pause` 判断不变。
    5. 另外 `sendNow()` 和 `drainQueue()`：保护开启前已进入重试队列（`pending.json`）的群聊和非本人私聊，在重试时直接从队列删除，日志 `quota guard, pending item dropped ...`；本人私聊的重试照常。
  - 被拦截的消息仍会照常写入 chatlog（与暂停时一致），只是不推送给 webhook。
- 一键开关 `bridge/src/quota-guard.js`（0 注释）：
  - `node bridge/src/quota-guard.js on [until] [percent]`：开启。until 可省略（默认下一次周一 11:21 UTC+8）、毫秒时间戳、秒时间戳或 ISO 时间（如 2026-12-28T11:21:00+08:00）；until 不在将来或无法解析时报错且不改状态。percent 可选，仅记录。
  - `node bridge/src/quota-guard.js off`：写入 ownerOnly 为 false，关闭保护。
  - `node bridge/src/quota-guard.js toggle`：当前生效则关闭，否则开启（默认到下一次周一 11:21 UTC+8）。不带参数等同 toggle。
  - `node bridge/src/quota-guard.js status`：显示是否生效、截止时间和剩余时间，或已过期/文件损坏。
  - 写入采用临时文件加重命名。开关只改状态文件，桥按修改时间热读，不需要重启桥或 QQ。
- `C:\Nexus\quota-guard.cmd`（ASCII、CRLF）：双击（无参数）执行 toggle 并 pause 显示结果；命令行可传 on、off、toggle、status。使用 `C:\Nexus\runtime\node.exe`。
- 命令行示例：`C:\Nexus\quota-guard.cmd status`、`C:\Nexus\quota-guard.cmd on`、`C:\Nexus\quota-guard.cmd off`；或 `C:\Nexus\runtime\node.exe C:\Nexus\bridge\src\quota-guard.js status`。

### 2026-12-22 设置面板浅色极简风格与托盘左键唤出

- `C:\Nexus\gui\bridge-gui.ps1` 改为极简浅色黑白风格（白底圆角卡片、黑底胶囊主按钮、拨片开关、定制下拉框/列表/细滚动条与白底日志框），功能与配置读写不变。
- `C:\Nexus\gui\bridge-tray.cs`（重编 `bridge-tray.exe`）新增托盘左键单击唤出/置前设置窗口（复用 `OpenSettings` 并防抖避免双击重复触发），右键菜单不变。

### 2026-12-24 本人 QQ 配置、常驻仅限本人与默认回复目标

- `bridge/src/chatstate.js`（0 注释）：
  - 移除真实 QQ 硬编码默认主人（`DEFAULT_OWNER_UIN = ''`），定义示例占位符常量 `EXAMPLE_OWNER_UIN = '10002'`。
  - 新增 `normValidOwnerUin(v)`、`configuredOwnerUins(raw)`、`primaryOwnerUin(raw)`、`ownerOnlyEnabled(raw)`、`persistentOwnerOnlyStatus(raw)`。
  - 当 `ownerUin` / `ownerUins` 未配置、为 `0` 或仍为示例占位符 `10002` 时，视为未配置有效本人 QQ。
- `bridge/src/bridge.js`（0 注释）：
  - 新增常驻「仅限本人」过滤（配置项 `ownerOnly: true/false`，默认 `false`），与临时额度保护（`bridge/state/quota-guard.json`）相互独立、互不破坏。
  - 新增 `persistentOwnerOnlyOn(raw)`、`activeOwnerFilterReason(raw)`、`ownerFilterBlocksEvent(event, raw)`、`ownerFilterBlocksPayload(payload, raw)`，覆盖 `gate`、`flushBurst`、`postPayload`、`sendNow`、`drainQueue`、`sendRecallNotice` 六处转发路径；依赖 `readConfig()` 按文件修改时间热加载，改完 `config.json` 无需重启桥即可生效。
  - 安全降级：若 `ownerOnly: true` 但未配置有效 `ownerUin`（空/无效/示例 `10002`），跳过过滤并打一次 `WARN` 日志，不会静默拦截所有消息。
- `bridge/src/quota-guard.js`（0 注释）：
  - `status` 输出不再硬编码 QQ 号，改为动态读取 `bridge/config.json` 的 `ownerUin`，并在 `ownerOnly: true` 时附带显示常驻状态。
- `bridge/src/send-private.js`（0 注释）：
  - 新增 `resolveTarget(a, newStyle, cfgRaw)`：发送私聊、拉取记录或标记已读时若未指定 `--to` / `--group`（或位置 QQ 号），默认回退到 `primaryOwnerUin(cfg.raw)`；显式指定目标时完全保持原有行为；若 `ownerUin` 缺失或仍为示例 `10002`，明确报错 `owner_uin_missing` 并以退出码 1 退出，避免错发。
  - `--selftest` 补充默认目标与常驻 `ownerOnly` 单元测试。
- `gui/bridge-gui.ps1`：
  - 在「一键开关」页顶部新增「本人 QQ 与常驻仅限本人」卡片（`TxtOwnerUin`、`ChkOwnerOnly`、`BtnOwnerSave`、`TxtOwnerHint`），保存通过 `Save-JsonPatch` 仅写入 `ownerUin` 与 `ownerOnly`，不动密钥字段；状态页与侧边栏同步展示常驻仅限本人状态。
- `bridge/config.example.json`：补充 `ownerOnly: false`，并将示例占位符脱敏为 `selfUin: "10001"`、`ownerUin: 10002`、`groupKeywords: ["助手"]`。

### 发送失败且不更新 QQ

收消息正常、`/send_private_msg` 返回 `retcode 100` 时，分诊和免更新 QQ 的本地适配步骤见 [`docs/AI_QQ_COMPAT_FIX.md`](../docs/AI_QQ_COMPAT_FIX.md)。
