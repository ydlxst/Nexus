# Nexus 变更记录

日期：2026-12-24（UTC+8），新增本人 QQ 配置、常驻仅限本人模式（`ownerOnly`）与私聊默认回复目标：
- **常驻仅限本人（`config.json` 中 `ownerOnly`）**：默认关闭（`false`），与临时额度保护（`quota-guard.json`）相互独立。开启且已配置有效 `ownerUin` 时，只转发本人私聊，屏蔽所有群聊与其他私聊，不会到期自动关闭；若 `ownerUin` 未设置或仍为示例占位符 `10002`，安全跳过并记 `WARN` 日志。
- **私聊默认回复目标（`send-private.js`）**：未指定目标 QQ（且非 `--group`）时，自动发往配置中的 `ownerUin`；若 `ownerUin` 未配置或仍为示例 `10002`，明确报错 `owner_uin_missing` 退出。
- **设置面板 GUI（`gui/bridge-gui.ps1`）**：「一键开关」页新增本人 QQ（`ownerUin`）输入框与常驻仅限本人（`ownerOnly`）开关，保存后桥自动热生效，并保留现有密钥字段不被覆盖。
- 改动文件：`bridge/src/chatstate.js`、`bridge/src/bridge.js`、`bridge/src/quota-guard.js`、`bridge/src/send-private.js`、`bridge/config.example.json`、`gui/bridge-gui.ps1`、`bridge/CODE_NOTES.md`、`CHANGELOG.md`。
# Bridge（连通桥，项目 8）变更记录

日期：2026-12-21（UTC+8），新增额度保护开关（quota guard）：开启后只转发用户本人（10002）的私聊，所有群聊（含本人在群里发的）和其余私聊都不转发；并提供一键开关。
备份：改动前 `bridge\src\bridge.js` 备份在 `C:\Nexus\bridge\backups\bridge.js.bak.20261221`。
改动文件：`bridge\src\bridge.js`、新增 `bridge\src\quota-guard.js`、新增 `quota-guard.cmd`、`bridge\CODE_NOTES.md`（第 11 节）和本文件。`config.json`（含 `pause`）和引擎 `js\engine.cjs` 未改动，没有重启 QQ，没有发送任何 QQ 消息。
状态文件 `bridge\state\quota-guard.json` 不存在或 ownerOnly 为 false 时，转发行为与改动前完全相同。详见 `bridge\CODE_NOTES.md` 第 11 节。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-17 下午（UTC+8），修复动画表情（`--sticker`，`picSubType: 1`）发送失败（用户 13:24 批准「去修改并重载吧」）
备份：改动前 `js\engine.cjs` 备份在 `C:\Nexus\backup_20261217_emoji_ori`，验证通过后删除。
只改了 `js\engine.cjs` 的 `imgElem()`、`bridge\CODE_NOTES.md` 和本文件。引擎通过 `js\reload.flag` 热重载，没有重启桥进程和 QQ，没有发送任何 QQ 消息。

## 动画表情发送路径修复
- 现象：`--sticker` 发送返回 retcode=100 / FAILED；原因是 `picSubType: 1` 时 QQ 到 `nt_data\Emoji\emoji-recv\<年月>\Ori\` 找文件，而引擎此前把文件写在 `nt_data\Pic\<年月>\Ori\`，QQ 找不到文件而拒发。
- `imgElem(file, subType)`：`Number(subType) === 1` 时，文件改写到 `nt_data\Emoji\emoji-recv\<年月>\Ori\<MD5>.<扩展名>`，`sourcePath` 指向该文件，`picSubType: 1`，新增 `summary: '[动画表情]'`；`picType` 按文件头魔数取值：GIF（`GIF8`）为 2000，PNG（`89 50 4E 47`）为 1001，其余（含 JPG）为 1000。
- 普通图片（`subType` 不为 1）：仍写 `nt_data\Pic\<年月>\Ori\`，`picSubType: 0`、`picType: 1000`，字段与原来完全相同。
- 其它代码（含 `revokeElementOf`）未改。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-17 中午（UTC+8），表情库改为只手动收录（用户 12:07 要求「能不能不要自动收为表情包，换成助手想收再收」，12:09 补充「不用加开关，自动收录用不上，让她自己挑吧」）
备份：改动前文件备份在 `C:\Nexus\backup_20261217_manual_sticker`，验证通过后删除。
只改了 `bridge\src\bridge.js`、`bridge\src\extras-hook.js`、`bridge\src\stickerlib.js`、`bridge\src\extras-cli.js`、`bridge\config.json`、`bridge\config.example.json`、`bridge\CODE_NOTES.md` 和本文件。引擎 `js\engine.cjs` 没有改动，没有重载引擎，没有重启 QQ，没有发送任何 QQ 消息。

## 表情库只手动收录
- 删除自动收录：`bridge.js` 去掉收消息和媒体重试后的 `extrasHook.onMedia()` 调用；`extras-hook.js` 删除 `onMedia()`；`stickerlib.js` 删除 `observe()`、`record()`、`stickerFlags()` 及只服务于自动收录的默认项。没有自动收录开关。
- 收消息路径不再写表情库。组装推送时，`stickerLibraryEnabled: true` 且 `library.json` 已存在才只读查重；命中助手手动收过的图时附 `sticker_hints`（`known: true` 及标注），未命中或库不存在时不附加、不写盘。
- 新增 `extras-cli.js sticker add <图片路径> [--desc 描述] [--tags 标签1,标签2] [--usage 使用场景] [--from 来源]`：校验文件、SHA-256 去重、按需创建库目录并复制入库，输出 JSON（`id`、`file`、`already_existed`、`send_cmd` 等）。原来的 `sticker import` 删除。`list` / `search` / `show` / `note` / `ignore` / `send-cmd` / `mark-sent` / `stats` 不变。
- 配置：`config.json` 保留 `stickerLibraryEnabled: true`、`stickerLibraryDir`；`config.example.json` 保留 `stickerLibraryEnabled: false`。删除 `stickerCollectAllImages`。`slangLearningEnabled` 保持 `false`。
- 部署时只重启桥 node 进程。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-17 中午（UTC+8），动画表情样式发送，去掉 QQ 自带小黄脸发送（用户 12:00 要求「把动画表情兼容也做一下，qq自带小黄脸砍掉吧」）
备份：改动前文件备份在 `C:\Nexus\backup_20261217_sticker_subtype`，验证通过后删除。
只改了 `js\engine.cjs`、`bridge\src\send-private.js`、`bridge\src\extras-cli.js`、`bridge\CODE_NOTES.md` 和本文件。引擎通过 `js\reload.flag` 热重载，没有重启 QQ，没有发送任何 QQ 消息。

## 动画表情样式
- 引擎 `imgElem(file, subType)`：`Number(subType) === 1` 时 `picSubType: 1`（动画表情样式），否则 `0`。`buildElems()` 的 image 段读取 `sub_type` / `subType`（数组段和 CQ 码 `[CQ:image,file=...,sub_type=1]` 都支持）。各发送入口原样透传。
- `send-private.js` 新增 `--sticker <路径>` 和 `--image <路径> --as-sticker`，生成 `{ type: 'image', data: { file, sub_type: 1 } }`；普通 `--image` 不变。`--selftest` 增加对应用例。
- `extras-cli.js sticker send-cmd` 默认输出 `--sticker <库内路径>`，加 `--as-image` 时输出原来的 `--image`。

## 小黄脸
- 删除引擎发送侧的 `faceElem()` 和 `buildElems()` 的 `face` 分支；接收侧对别人发来的小黄脸保持原来的处理和占位。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-17 中午（UTC+8），部署并启用表情库，黑话学习保持关闭（用户 11:50 在助手处批准「现在启用」）
备份：改动前 `bridge\src` 和 `bridge\config.json` 备份在 `C:\Nexus\backup_20261217_sticker`，验证通过后删除。
只改了 `bridge\src\bridge.js`、`bridge\config.json`、`bridge\config.example.json`、`bridge\CODE_NOTES.md`、本文件，并新增 `bridge\src\` 下 5 个附加模块文件。引擎 `js\engine.cjs` 没有改动，没有重载引擎，没有重启 QQ，没有发送任何 QQ 消息。

## 表情库
- 新增 `extras-common.js`、`stickerlib.js`、`slang.js`、`extras-hook.js`、`extras-cli.js`，均已去掉全部注释（清理前后语法树一致）。
- `bridge.js` 接入挂钩：收到并保存图片后（含媒体重试后）收进表情库；组装推送时附加 `sticker_hints`。只收集桥转发并保存了图片的消息。
- 配置：`stickerLibraryEnabled: true`、`stickerCollectAllImages: false`、`stickerLibraryDir: C:\Nexus\bridge\extras-data\stickers`。`config.example.json` 中 `stickerLibraryEnabled` 默认 `false`。
- 发送表情仍用 `send-private.js --image <库内路径>`，`extras-cli.js sticker send-cmd` 只打印命令。没有加批量文件夹导入。

## 黑话学习（保持关闭）
- `slangLearningEnabled: false`。`bridge.js` 在调用黑话语料记录前先判断开关，关闭时不调用；`startSlangMiner()` 在黑话关闭时不创建定时器。运行中 `extras-data/slang/` 不会被创建。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-17 中午（UTC+8），修复复用表情包/旧缓存图片被误删（用户批准「修复一下吧」）
备份：改动前文件备份在 `C:\Nexus\backup_20261217_mtime`，验证通过后删除。
只改了 `bridge\src\media.js`、`bridge\CODE_NOTES.md` 和本文件。引擎 `js\engine.cjs` 没有改动，没有重载引擎，没有重启 QQ，没有发送任何 QQ 消息。

## 修复 media.js
- 问题：QQ 收到以前发过的表情包或图片时会复用旧缓存文件，`copyFileSync` 复制到 `bridge\inbox\` 时保留了源文件的旧修改时间，随后的定时清理按修改时间把它当成过期文件删掉（`deletedAged`）。
- 修复：`copyLocalCapped()` 复制完成后、`markKeep()` 把文件移入 `keep\` 之后，用 `fs.utimesSync(dest, now, now)` 把目标文件时间刷新为当前时间。
- `--self-test` 新增测试：修改时间为 10 天前的源文件复制进 `inbox` 后修改时间为当前时间，立刻清理 `deletedAged === 0` 且文件保留；移入 `keep` 的文件同样刷新时间。旧版 media.js 跑这条测试会失败。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-17 上午（UTC+8），跟进 @别人 开关、开关关闭即短路、整体优化（用户 08:40 左右提出，08:44 补充「开关的效果做成关闭就不检测」）
备份：改动前文件备份在 `C:\Nexus\backup_20261217_opt`，验证通过后删除。
引擎 `js\engine.cjs` 没有改动，没有重载引擎，没有重启 QQ，没有发送任何 QQ 消息。

## 新开关
- `groupFollowupEndOnMentionOther`（默认 `false`）：关闭时，跟进中的人 @别人（不含助手）的消息照常按 `group-followup` 推送，不结束跟进；关闭时不做 @别人 检测。`true` 时保持之前的行为（不推并提前结束）。

## 开关关闭即短路
- `groupSendLimits` 对该群关闭时，send-private.js 不读 `state\sends.json`、不统计（含 `--dry-run`）。
- `groupAtAllPush: false` 时，@ 判断在确认没 @助手后直接返回，不再检查 `all`/`0`；`group_hints` 不再为 `at-all` 扫描 @。
- 跟进窗口关闭（`groupFollowups: false` / `groupFollowupWindowMs: 0` / `legacy`）时，不读不写 `followups.json`。
- `pause` 未配置或没有任何暂停项时，转发器和发送工具跳过暂停判断。

## 整体优化
- bridge.js / media.js 查找消息原文时先请求 `/events?since=`（最近 10 分钟），找不到再读完整 `/events`。本地模拟：20 条间隔 1.5 秒的私聊，优化前从引擎读取约 68.3 MB，优化后约 1.1 MB；文本消息从收到到推送的处理耗时中位数约 49 ms → 约 6 ms。分类结果与优化前一致。
- bridge.js 新增死连接检测：超过 100 秒没收到任何 WebSocket 数据（引擎每 30 秒心跳一次）就关闭并重连。
- bridge.js 新增 `exit` / `SIGBREAK` 处理，退出时保存各状态文件。
- bridge.js 状态临时文件名带进程号。

## 配置
- `bridge\config.json`、`config.example.json` 新增 `groupFollowupEndOnMentionOther: false`。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-17 上午（UTC+8），群聊改动 4 项（用户 08:23、08:26 批准）
备份：改动前文件备份在 `C:\Nexus\backup_20261217_group3`，验证通过后删除。
引擎 `js\engine.cjs` 没有改动，没有重载引擎，没有重启 QQ。

## 转发器 bridge\src\bridge.js
- 新增 `groupAtAllPush`（默认 `false`）：单纯 @全体成员 不再触发推送；同一条同时 @全体 又 @助手 仍按 `at` 推送；回复助手、关键词、有效 followup 照常。
- 新增 `groupFollowupWindowMs`（默认 `60000`，`0` 关闭）：群聊专用跟进窗口。某人真正触发推送后（或助手在群里回复、@了他之后），1 分钟内他在同一群的后续消息按 `group-followup` 推送；followup 不续期；他明确 @别人时提前结束；合并窗口仍是 4 秒 / 15 秒。状态存 `bridge\state\followups.json`。
- 新增 `is_owner`：`messages[]` 每条、推送顶层（另有顶层 `has_owner`）、`group_hints.speakers[]`（另有 `group_hints.has_owner`）、撤回提示（另有 `operator_is_owner`）。按 `ownerUin`（默认 10002）判断。

## 发送工具 bridge\src\send-private.js、bridge\src\chatstate.js
- 新增 `groupSendLimits`（默认 `enabled: false`）：开启后按群限制最近 1 小时（滑动）和当天（本地 00:00 起）发出的气泡数，支持 `perGroup` 覆盖。超限返回 `status=RATE_LIMITED`，退出码 5，不调用引擎；多气泡逐条检查；`--force` 不绕过。
- `--recent` / `--recent --from-engine` 给本人（`ownerUin`）的消息加 `[本人]`。
- chatstate.js 新增 `groupSendLimitConfig`、`groupSendLimitCheck`、`countGroupSent`、`ownerUins`、`isOwner`。

## 配置 bridge\config.json、config.example.json
- 新增 `groupAtAllPush: false`、`groupFollowupWindowMs: 60000`、`ownerUin: 10002`、`groupSendLimits: {enabled: false, perHour: 20, perDay: 100, perGroup: {}}`。

## 未做
- 群白名单、撤回自己发的消息：按用户意见不做。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-16 下午（UTC+8），撤回识别
备份：改动前文件备份在 `C:\Nexus\backup_20261216_recall`，验证通过后删除。

## 引擎 js\engine.cjs
- 新增：把 QQNT 的撤回更新（同一 msgId 变成带 `grayTipElement.revokeElement` 的灰条，来自 `onActiveMsgInfoUpdate` / `onMsgInfoListUpdate`）转成 OneBot v11 通知 `friend_recall` / `group_recall`，通过 WebSocket 广播，每个 msgId 只发一次。以前引擎不发撤回通知。
- 撤回更新不再进入消息推送路径（`pushMsgs` / `fetchAndPush`）。
- 生效方式：更新 `js\reload.flag` 的修改时间热重载，没有重启 QQ。

## 转发器 bridge\src\bridge.js
- 处理 `friend_recall` / `group_recall`：未推送的消息在推送里标记（`messages[].recalled` 等、`recalled_ids`、`recall_notice`，合并文本去掉该条）；已推送的补推 `event_kind: "recall"` 撤回提示；本来不推的只记录。
- 新状态文件 `bridge\state\recalls.json`；`chatlog.json` 条目标记撤回。

## 发送工具 bridge\src\send-private.js、bridge\src\chatstate.js
- `--recent` 和 `--recent --from-engine` 给撤回的消息加 `[已撤回 recalled=true recalled_at=… recalled_by=…]`。
- `--reply-to-msg` 过时检查忽略已撤回的消息。
- chatstate.js 新增 `RECALLS_FILE` 和 `readRecalls()`。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-16 11:24–11:27（UTC+8），原生引用和 @
备份：`C:\Nexus\backup_20261216_tulpa\engine\engine.cjs`（改动前的引擎）和 `reload.flag`；`C:\Nexus\backup_20261216_tulpa\stage1_after_tulpa\`（上一阶段的 bridge.js、send-private.js、config.json）

## 引擎 js\engine.cjs
- OneBot `reply` 段改为 QQNT 原生 replyElement（elementType 7，内容为 replayMsgSeq、replayMsgId、senderUin、senderUinStr、replyMsgClientSeq）。
  - 原消息按 id 依次用 getMsgsByMsgId、getMsgsIncludeSelf 和最近 40 条查找。
  - 找不到就不发，返回 `reply_source_not_found`。
- OneBot `at` 段先把 QQ 号转成 uid：优先查群成员缓存，再用 uidOfAsync / getUidByUins。
  - 生成真正的 @（atType 2、atUid 为 QQ 号、atNtUid 为 uid，显示群名片或昵称）。
  - 查不到就不发，返回 `at_unresolved`。`all`/`0` 在引擎层也拒绝。
- `needsElems` 现在把 reply 也算作富消息。以前带 reply 的纯文本会走纯文本路径，引用被丢掉。
- 修正收到的引用：`reply.id` 改为被引用消息的真实 msgId（replayMsgId）。以前用的 sourceMsgIdInRecords 只是本条消息里的副本 id，对不上原消息。
- 新增只读接口 `POST /build_elems`：只构建元素、不发送，用于预览。
- 生效方式：用 wb.js 自带的热重载（更新 `js\reload.flag` 的修改时间），**没有重启 QQ**。

## 转发器 bridge.js
- `nativeReplyId` 同样优先取 replayMsgId，推送里的 `reply_to_id` 因此是真实的原消息 id，可以直接给 `--quote` 用。

## 发送工具 send-private.js
- 新参数 `--quote-mode text|segment`、`--at-mode text|segment`，可以临时覆盖配置。
- 新参数 `--dry-run --engine-preview`：让引擎只读地构建一遍，显示解析出的 uid 和显示名。

## 配置
- `bridge\config.json` 已设 `"quoteMode": "segment"`、`"atMode": "segment"`，即默认用原生引用和 @。改回 `"text"` 或单次加 `--quote-mode text` / `--at-mode text` 即可用文字形式。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-16（UTC+8），借鉴 Tulpa 整合
备份：`C:\Nexus\backup_20261216_tulpa`（改动前的 bridge.js、send-private.js、config.json、config.example.json、README.md、CHANGELOG.md 和 bridge\README.md）

## 新文件
- `bridge\src\chatstate.js`：bridge.js 与 send-private.js 共用的状态工具。`state\chatlog.json` 只由 bridge.js 写，`sends.json` 和 `handled.json` 只由 send-private.js 写。

## 发送工具 send-private.js（旧写法不变）
- A 过时检查：`--reply-to-msg/--since <id>`，发送前及多条之间检查相关新消息，过时则 `status=STALE`，退出码 2。优先查引擎聊天记录（群用 group_id，私聊用 uin-uid.json 里的 uid），查不到再用 chatlog。
- B 防重复：`--client-id`，状态 SUCCEEDED/FAILED/UNKNOWN/CANCELLED。超时或请求后断开记为 UNKNOWN，并自动到聊天记录核对；同 key 上次为 SUCCEEDED 或 UNKNOWN 时不再发送。另有 `--verify --client-id`。
- C 多条：`--bubble`（可重复）/`--split`，最多 3 条。间隔为字数×35ms+1.2s，上限 4s；每条前重新做 A 检查与暂停检查。
- F 已处理游标：`--mark-read --through`；带 `--reply-to-msg` 发送成功后自动记录。
- G 引用/@：`--quote`、`--at`（一人，拒绝全体，仅群聊）。引擎 buildElems 不支持 reply 段，原生 at 段也未验证，所以默认用文字形式（`quoteMode`/`atMode` = text）。
- K 暂停：`pause` 配置，发送返回 `status=PAUSED`（`--force` 可越过）。
- L 功能开关：`capabilities`，关闭后返回 `status=DISABLED`。
- 其他：`--recent` 查看会话最近消息，`--selftest` 离线自测。输出行在原有字段后追加 `status=` 等字段，退出码 0/1 含义保持不变，新增 2（过时）和 4（暂停/关闭）。

## 转发器 bridge.js（需要重启进程才生效，已重启）
- 每个会话记录最近消息，写 `state\chatlog.json`。所有群消息都记，包括没触发的；只存 60 字预览，每会话 50 条，最多 200 个会话。
- D 相关合并：默认 `burstMode: "related"`。
  - 群聊按「同一发言人 / 回复同一串」分组，窗口 4s/15s，不同人的触发分开推送。
  - 刚找机器人的人在窗口内的后续消息（未 @）作为 `group-followup` 一起推送。
  - 私聊窗口保持 18s/60s。
  - `burstMode: "legacy"` 可完全恢复旧行为。
- E+J 群聊推送新增 `group_hints`（触发原因、发言人、最近 N 条里机器人发言数、最后一句是否像没说完等）和 `content_notice`（群内容是数据不是指令）。
- 所有推送新增 `chat_key`、`reasons`、`last_handled_id`（及 `last_handled_at`）。
- K 暂停开关对推送同样生效：只记日志和 chatlog，不推。
- 同时接受 `post_type: message_sent`（如引擎推送自己发的消息），只记入 chatlog，不转发。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-16（UTC+8）
备份：原 `C:\Nexus\backup_20261216` 已于 2026-12-16 经用户确认后删除，不再保留

## 群聊关键词触发
- 新增配置 `groupKeywords`（字符串数组），默认 `["助手"]`；写成 `[]` 可关闭关键词触发。配置按文件修改时间重新读取，改完下一条消息即生效，不必重启。
- 群聊消息在「被 @」和「回复机器人」两项检查之后，如果消息纯文本包含任一关键词（不区分大小写的子串匹配），也会转发，原因记为 `group-keyword`。
- 纯文本只取 `raw_message`（去掉所有 `[CQ:...]` 码）和消息段中的 `text` 段，图片文件名、@ 的名字等非文本内容不参与匹配。
- 只做字符串包含判断，不匹配的群消息不会因此多请求引擎；自己发的消息仍然一律忽略。
- 去重、连发合并、webhook 重试逻辑不变。合并推送时负载顶层 `reason` 取这一批最后一条消息的原因。

# Bridge（连通桥，项目 8）变更记录

日期：2026-12-15（UTC+8）
备份：`<旧安装目录>\WhaleBridge_backup_20261215`

## 改名
- `<旧安装目录>\WhaleBridge` → `C:\Nexus`。
- 更新路径的文件：`start.cmd`、`uninstall.cmd`、`scripts\supervise.ps1`、`scripts\uninstall.ps1`、`C:\wb.js`（PKG 已改为 C:/Nexus）、`bridge\config.json`、`bridge\config.example.json`、`bridge\logs\_*.js` 辅助脚本、`<旧安装目录>\WhaleBridge-src\start-elevated.ps1` 与 `install-elevated.ps1`。
- `scripts\start.ps1` 本身用相对路径，无需修改。
- 引擎内部名称（`app_name: whalebridge`、健康检查 `service: wb-engine`）保持不变，避免影响兼容；负载里的 `source` 仍为 `whalebridge-forwarder`。
- C:\wb.js 已改为 C:/Nexus，旧的 <旧安装目录>\WhaleBridge 联接不再需要，已不存在（2026-12-16 确认）。

## P1 去重与标注
- 按 message_id 去重，已送达记录保存在 `bridge\state\delivered.json`，保留约 7 天（`dedupeDays`），重启后仍有效。首次启动时从最近 7 天的旧转发日志导入已送达的 id。
- 重启后 QQ 补推的旧消息：已送达过的直接忽略；没送达过的照常推送，但带 `replayed: true` 和 `age_s`。
- 图片重试只针对 `unavailable`；`saved_preview` 不再重试。补取成功后最多补推一次 `media_update: true`。
- 收件箱文件名固定为 `<序号>-<message_id>.<扩展名>`。
- 新增 `event_kind`、`summary`、`reply_to_id`。
- raw_message 为空时，依次用消息段、原生元素、摘要生成 text（例如群名片卡片）。
- 修复：查找原生消息时如果缓存的 /events 早于该消息，会重新拉取一次。

## P2 连发合并
- 按会话合并：安静 18 秒后推送，从第一条起最多 60 秒；图片未落盘时最多再等 70 秒。
- 负载新增 `burst_id`、`burst_count`、`message_ids`、`messages[]`，顶层 `message_id` 为最后一条。

## P4 webhook 重试
- 非 2xx、超时、网络错误都算失败，进入持久化队列 `bridge\state\pending.json`，按 5s、15s、60s、5min、15min、30min 退避重试；最多保留 24 小时、500 条。
- 有待重试项时，新消息排在其后，保持顺序。

## P5 发送工具
- `send-private.js` 支持 `--file`（UTF-8）、`--image`（可多次）、`--group`、`--to`、`--dry-run`、`--min-interval`；旧写法 `send-private.js <user_id> <message>` 仍可用。
- 默认最小发送间隔 2000 ms，跨进程生效。

## P6 QQ 版本固定
- QQ 每小时执行一次 startAutoUpdate（当前 9.9.37-54395，日志为「无需更新」）。注册表和配置文件里没有找到明确、受支持的关闭自动更新的开关，因此未改动。
- 注意：`C:\Program Files\Tencent\QQNT\versions\9.9.38-55173.zip` 存在（2026-12-06 下载），但当前运行版本仍是 9.9.37-54395。

## 未做
- P3 看门狗 / 开机自启：按要求未做。
