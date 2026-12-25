# 给 AI 的排障指南：收消息正常、发私聊 retcode 100，且不想更新 QQ

适用对象：在本机维护 Nexus 的 AI 或脚本。读者应当能在安装目录里读文件、跑 PowerShell、改 `js/engine.cjs` 并看日志。

本文只根据仓库里的真实代码写：`js/engine.cjs`、`bridge/src/send-private.js`、`js/wb-template.js`。文中的函数名、路由、字段名都来自这些文件。安装目录按公开仓库的写法记为 `C:\Nexus`，QQNT 默认在 `C:\Program Files\Tencent\QQNT`。

Nexus 验证过的 QQ 是 **Windows QQNT 9.9.37-54395**。如果注入和收消息都正常，只有发送失败，而且使用者不想把 QQ 换成这个版本，按下面做。

---

## 0. 先确认是不是本文要处理的情况

本文处理的是：

- `js/boot.log` 里引擎已经加载，`GET http://127.0.0.1:3902/health` 有响应，并且 `online` / `win` 为真（能找到地址匹配 `#/main/message` 的聊天窗口，见 `chatWin()`）。
- 收消息、Webhook 转发正常。
- 发私聊 `/send_private_msg` 返回 `retcode: 100`。

如果 `js/boot.log` 出现 `NO ANCHOR`，或 `/health` 没有响应，那是注入锚点和 QQ 版本对不上，或者 QQ 不是经 `start.ps1` 挂起注入启动的。这不是发送适配问题，先看 README「常见问题排查」。

先记下本机 QQ 版本，后面判断要不要本地适配时用：

```powershell
(Get-Item "C:\Program Files\Tencent\QQNT\QQ.exe").VersionInfo.FileVersion
Get-ChildItem "C:\Program Files\Tencent\QQNT\versions" -Directory | Select-Object Name
```

如果 QQ 不在默认目录，改用根目录 `config.json` 里的 `qq_exe`。

---

## 1. 快速分诊 retcode 100

### 1.1 不要只看 send-private.js 的那一行

`bridge/src/send-private.js` 通过 `postAction()` 向引擎 POST `/send_private_msg`，请求体是 `{ user_id, message }`。它的 `printResult()` 只打印：

```text
http=<状态码> retcode=<retcode> ok=<true|false> status=...
```

**不会打印 `msg`，也不会打印内核返回的 `result`。** 所以分诊时要直接请求引擎，把完整 JSON 存下来。

引擎 HTTP 服务只监听 `127.0.0.1`（`server.listen(PORT, '127.0.0.1')`）。HTTP 路由本身不校验 token；WebSocket 在配置了 token 时才校验 `access_token` 或 `Authorization: Bearer`。

```powershell
$body = @{ user_id = 10002; message = "nexus-compat-probe" } | ConvertTo-Json -Compress
$resp = Invoke-WebRequest -Method Post -Uri "http://127.0.0.1:3902/send_private_msg" -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($body))
$resp.Content
```

把 `10002` 换成测试对象的 QQ 号。这一步会真的尝试发消息。先发给自己或测试号，并且用一条带时间的短文本，方便事后在聊天记录里核对有没有发出去。

也可以看 `js/engine.log`。HTTP 私聊发送结束时会写一行 `SEND-PRIV to=<uid> ok=<true|false> rich=<true|false>`。

### 1.2 两条入口，返回字段不一样

`POST /send_private_msg` 会先命中 `js/engine.cjs` 里靠前的私聊专用分支。后面那个 `/send_group_msg || /send_private_msg || /send_msg` 的共用分支，对 `/send_private_msg` 走不到。

HTTP 私聊专用分支成功或失败时返回：

```json
{
  "status": "failed",
  "retcode": 100,
  "data": { "message_id": "<当前时间戳>", "peerUid": "u_..." },
  "result": {},
  "timeout": false
}
```

注意：这个分支在失败时 `data.message_id` 仍然是 `String(Date.now())`，**不能**用 `message_id` 判断发出去了。要看 `status`、`retcode`，以及 `result`。

内核调用的返回值在顶层 `result`：代码是 `result: (rr || {}).data || rr`。

如果走 WebSocket 的 `send_private_msg`，`handleAction()` 失败时返回的是 `data: { message_id: 0, result: r.data }`，内核返回值在 `data.result`。另外 `wsOnText()` 回包时只带 `status`、`retcode`、`data`、`echo`，以及失败时的 `error`，**不会带 `wording`**。`handleAction()` 里虽然写了 `wording`，WebSocket 调用方看不到它。

### 1.3 三类常见原因

| 类型 | 怎么认 | 处理 |
| --- | --- | --- |
| 还没学到 QQ 号到 `u_` 开头 uid 的映射 | HTTP 返回里有 `msg`，内容含 `cannot resolve <号码> to a uid; send any message to/from that QQ number once so the mapping is learned`。此时还没有调用内核发送，所以没有内核 `result`。 | 让对方先给本账号发一条，或本账号先给对方发一条，让引擎写入 `uin-uid.json`。这不是 QQ 版本问题。 |
| 请求体字段不对，或消息为空 | `msg` 为 `empty message`。私聊专用分支读取的对象字段是 `user_id`、`user`、`peerUid`、`uid`，正文是 `message`，没有 `message` 时才用 `text`。 | 改成 `{ "user_id": <QQ号>, "message": "..." }`。`send-private.js` 自己发的就是 `user_id` 和 `message`，用它发送时一般不是这一类。 |
| 已经调用了内核发送，但成功判定没通过 | `retcode` 为 100，没有上面那种 `msg`，并且顶层 `result` 是空对象 `{}`，或 `result` 里没有 `result: 0`。`timeout` 为 true 时表示 `rpc()` 在超时前没等到对应 `callbackId` 的回调。 | 进入第 2 节。旧版或与 9.9.37-54395 不一致的 NTQQ，内核发送回调的结构可能和引擎写死的判定不一致。 |

成功判定在私聊专用分支里是：

```js
var ok = !!(rr.data && rr.data.result === 0) || (hasPic2 && !!rr.timeout);
```

也就是说，普通文本只有在 `rpc()` 拿到的回调数据里 `result === 0` 时才算成功。回调如果是 `{}`，或者成功标志不在 `result` 这个字段上，引擎就会报 `retcode: 100`。**这不等于消息一定没发出去。** 改任何东西之前，先在 QQ 窗口或历史记录里看测试文本在不在。

看历史可以用：

```powershell
C:\Nexus\runtime\node.exe C:\Nexus\bridge\src\send-private.js --recent 10 --to 10002 --from-engine
```

自己发出的消息会标 `[我]`。如果测试文本已经在记录里，就不要重复发送，先按「其实发出去了，只是判定失败」来改成功判定。

映射是怎么来的，便于排除第一类：`uidOfAsync()` 依次查调用方直接给的 `u_` uid、内存和 `uin-uid.json` 里的 `uinIndex()`、资料缓存 `global.__wbProfiles`，最后才问内核 `nodeIKernelGroupService/getUidByUins`。最后这一步只认识有共同群的人，所以不能当成可靠兜底。

---

## 2. 不更新 QQ 时的修复路线

先备份，再动手：

```powershell
Copy-Item C:\Nexus\js\engine.cjs C:\Nexus\js\engine.cjs.bak-compat
```

只改发送相关代码。收消息走的是 `onMain()` 后半段对 emit 事件的处理，以及 `installTap()` 的旁路记录。不要为了修发送去改这些接收逻辑。

改完 `js/engine.cjs` 后，先做语法检查，再热重载。`js/wb-template.js` 会监视 `js/reload.flag` 的修改时间，变化后重新加载 `js/engine.cjs`，不必重启 QQ：

```powershell
C:\Nexus\runtime\node.exe --check C:\Nexus\js\engine.cjs
(Get-Item C:\Nexus\js\reload.flag).LastWriteTime = Get-Date
Get-Content C:\Nexus\js\boot.log -Tail 5
```

`boot.log` 里应出现 `engine loaded (reload.flag)`。然后再看 `/health`。

### 方案 A（推荐）：对照本机 QQ 的真实发送调用，只改发送适配

引擎发出文本的路径是：

1. `sendOney(chatType, peerUid, text, guildId)` 组装 payload，再调用 `rpc('nodeIKernelMsgService/sendMsg', p)`。
2. 图片、@、引用、语音等走 `sendElems()`，同样是 `nodeIKernelMsgService/sendMsg`，但 payload 是 `[body, null]`，超时 30000 毫秒。纯文本不要先改这一支。
3. `rpc()` 在聊天窗口渲染进程里执行 `ipcImpl.send`，通道名是 `RM_IPCFROM_RENDERER` 加上该窗口的 `webContents.id`。
4. 请求外壳是 `env = { type: 'request', eventName: 'ntApi', callbackId, peerId }`，正文是 `body = { cmdName, cmdType: 'invoke', payload }`。
5. 回调从主进程回到页面时，`patchOne()` 包住的 `webContents.send` 会把 `RM_IPCFROM_MAIN` 开头的消息交给 `onMain()`。`onMain()` 用 `env.callbackId` 找到 `pending` 里的等待者，并把回调数据原样交回去。`rpc()` 成功等到回调时返回 `{ ok: true, data: <回调数据> }`，超时返回 `{ ok: false, timeout: true }`。

`sendOney()` 当前的纯文本 payload 是：

```js
[{
  peer: { chatType: Number(chatType), peerUid: String(peerUid), guildId: guildId || '' },
  msgElements: [{ elementType: 1, elementId: '', textElement: {
    content: String(text), atType: 0, atUid: '', atTinyId: '', atNtUid: ''
  } }],
  msgAttributeInfos: {}
}]
```

私聊的 `chatType` 是 1，`peerUid` 是 `u_` 开头的 uid，不是 QQ 号。

#### A1. 看本机手动发消息时，渲染进程实际发出了什么

引擎已经装了旁路记录 `installTap()`：它在 `RM_IPCFROM_RENDERER2` 到 `RM_IPCFROM_RENDERER19` 上追加监听，只记录 `eventName === 'ntApi'` 的请求。命令名以 `nodeIKernelMsgService/sendMsg` 开头时，payload 最多记 2600 个字符，日志前缀是 `TAP`。

另外 `wrapHandlers()` 会把见过的 `cmdName` 记成 `CMD <名字> [payload 第一项的键]`，可用 `GET /cmdlist` 取出这些名字。

步骤：

1. 记下当前时间，然后在 QQ 窗口里**手动**给测试对象发一条很短的文本。
2. 在 `js/engine.log` 里找这一时刻之后的 `TAP nodeIKernelMsgService/sendMsg`。
3. 对照上面的 `sendOney()` payload：`cmdName` 是否仍是 `nodeIKernelMsgService/sendMsg`，`payload` 是不是数组，`peer.chatType`、`peer.peerUid`、`msgElements[].elementType`、`textElement` 的字段是否一致，有没有多出来的第二项。
4. `GET /cmdlist` 看本机是否出现了别的发送命令名。`GET /debug-ipc` 只列出 `ipcMain` 上各通道的监听器是否已被包装，不能代替 payload 对比。
5. `GET /events` 记录的是 `onMain()` 里作为事件保存下来的主进程推送，不是发送回调的完整返回值。不要把它当成发送结果。

如果手动发送的 `cmdName` 或 payload 和 `sendOney()` 不同，按本机手动发送的结构改 `sendOney()`。图片等富媒体再单独对照 `sendElems()`。

#### A2. 看内核回调到底返回了什么

手动发送的回调不会进入 `pending`，现有日志默认也不保存它的返回值。引擎自己调用时，返回值会出现在 HTTP 响应的顶层 `result` 里。

可以直接看失败响应里的 `result`。如果需要单独调用、绕开成功判定，用已有的调试路由：

```powershell
$rpc = @{
  cmd = "nodeIKernelMsgService/sendMsg"
  payload = @(
    @{
      peer = @{ chatType = 1; peerUid = "u_替换为已解析的uid"; guildId = "" }
      msgElements = @(@{ elementType = 1; elementId = ""; textElement = @{ content = "nexus-compat-probe"; atType = 0; atUid = ""; atTinyId = ""; atNtUid = "" } })
      msgAttributeInfos = @{}
    }
  )
  eventName = "ntApi"
} | ConvertTo-Json -Depth 8 -Compress
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3902/rpc" -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($rpc))
```

`/rpc` 返回 `{ ok, result, timeout }`，这里的 `result` 就是回调数据。uid 必须是 `u_` 开头；可以先从失败的 `/send_private_msg` 响应里取 `data.peerUid`。`/rpc` 同样会真正发送，只对测试对象使用。

还有一个底层入口 `POST /send`，参数是 `chatType`、`peerUid`、`text`，返回 `{ ok, result }`，`ok` 同样要求 `result.result === 0`。它要求调用方直接给 uid。

如果 `result` 是 `{}`，但聊天记录里已经有这条消息，问题在成功判定，不在发送本身。如果记录里没有，再回头看 A1 的命令名和 payload。

如果 `timeout` 为 true，说明 `callbackId` 没有对上。`onMain()` 在 `pending` 非空且对不上时会写 `MISS`。这时不要先改 payload，先确认回调有没有回到 `onMain()`。

#### A3. 按对比结果改，范围要小

只动这些位置，并在备份之外保留一份差异说明：

- 命令名或 payload 不同：改 `sendOney()`，必要时再改 `sendElems()`。
- 消息已经发出，但回调不是 `{ result: 0 }`：只改发送成功判定。HTTP 私聊在专用分支，HTTP 群聊在后面的共用分支，WebSocket 在 `handleAction()`。三处都写了 `r.data.result === 0` 这一类判断。只修私聊时，不要顺手改接收。
- 不要把任意空对象 `{}` 直接当成成功。先用聊天记录证明这次调用确实发出去了，再决定怎样识别这种成功回调。否则真正失败也会被报成成功。
- 不要改 `installTap()`、收消息分支、`uin-uid.json` 的学习逻辑，除非分诊已经证明问题在映射。

改完按上一节热重载，再用测试号调用 `/send_private_msg`，确认：

- 返回 `status: "ok"` 且 `retcode: 0`；
- 测试对象那边或本机聊天记录里只有一条测试消息；
- `js/engine.log` 里对应的 `SEND-PRIV` 为 `ok=true`；
- 收消息仍然正常。

失败就用备份把 `js/engine.cjs` 还原，再热重载。

### 方案 B（过渡）：继续用已注入的引擎，在 QQ 窗口里填字发送

适用：不想改内核 IPC，或者本机旧版的发送接口和 `sendOney()` 差得太多，方案 A 一时对不上。

Nexus **没有**现成的「窗口填字发送」接口。不要退回去用外部截图自动化。引擎已经在 QQ 进程里，并且提供了在聊天窗口里执行页面脚本的调试路由：

- `POST /eval`：在聊天窗口执行 `code`。可用 `wc` 指定 `webContents.id`，不指定时用 `chatWin()`。返回 `{ ok, wc, result }`。
- `GET /debug-dom`：返回聊天窗口 `document.body.innerText` 的末尾一段，用来确认当前打开的是哪个会话、测试文本有没有出现。
- `GET /debug-wins`：列出窗口地址，并探测页面里的 `ipcImpl`、`ipcRenderer`。
- `POST /dragimg`：这是给图片拖放用的，不是文本发送接口。它查找编辑器时用的选择器是 `.ExEditor-qq-msg-editor`。旧版 QQ 上这个选择器不一定还在，先探测再使用。

做法：

1. 收消息、Webhook、映射继续走现有引擎，不要另起一套外部读屏。
2. 在 QQ 里打开要回复的那个会话。编辑器属于当前打开的会话，窗口停在别的聊天时，填进去的字会发到当前会话。
3. 用 `/eval` 探测编辑器是否存在，例如让页面脚本返回 `document.querySelector('.ExEditor-qq-msg-editor')` 是否找到，以及它的标签和是否可编辑。找不到就不要猜别的选择器去点击。
4. 确认当前会话正确后，再用 `/eval` 把文本写入这个编辑器，并触发 QQ 自己的发送操作。具体事件以探测到的编辑器为准。写完用 `/debug-dom` 或聊天记录确认只发出了一条，而且发到了目标会话。
5. 这只是过渡。窗口方案依赖当前界面，不能替代 `/send_private_msg` 的返回值，也不能用来发图片、语音、引用。方案 A 一旦对上，就回到内核发送。

`POST /main` 会在 QQ 主进程里执行传入的代码，权限比 `/eval` 更大。排查发送时不要用它做试验。

---

## 3. 给 AI 的安全操作清单

1. 改 `js/engine.cjs` 之前先复制备份。只改发送段。
2. 测试只发给自己或测试号。每次只发一条带标记的短文本。
3. `retcode: 100` 之后先查聊天记录，确认没发出去，再重试。HTTP 私聊失败时的 `data.message_id` 不能当作已发送的证据。
4. `send-private.js` 的标准输出不够分诊，要保存 `/send_private_msg` 的完整 JSON，并看 `msg`、顶层 `result`、`timeout`。
5. 热重载用 `js/reload.flag`。不要为了让发送适配生效去重启 QQ，除非使用者明确同意。
6. 不要把 token、`config.json`、`uin-uid.json` 里的真实号码写进公开文档或提交。
7. 什么时候建议换成已验证版本，而不是继续本地适配：
   - 注入失败（`NO ANCHOR`）或 `/health` 不通：先解决注入，本地改发送函数解决不了。
   - 使用者愿意对齐版本：已验证版本是 9.9.37-54395。
   - 本机版本和它不同，但接收正常、只有发送判定或发送 payload 不一致：可以留在当前 QQ 版本，按方案 A 做本地适配。
   - 方案 A 对照后发现发送链路差异很大，方案 B 又无法稳定发到正确会话：停下来说明情况，由使用者决定是否更换 QQ 版本。不要反复重试发送。
8. 适配完成后，把本机 QQ 版本、改了哪个函数、成功判定依据，写进本机维护记录。不要把未经验证的适配直接当成所有 QQ 版本都适用。
