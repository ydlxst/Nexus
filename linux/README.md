# Nexus Linux 版（实验性原型）

> [!WARNING]
> **未实测 / Untested**：Linux 版目前是**实验性原型（未实测 / Untested）**。它只在模拟 NapCat 与模拟 Webhook 下跑通了 64 项端到端自测，**尚未连接真实 Linux QQ / NapCat 实测**。接口、字段和返回值在真实环境里可能与本文不同。遇到问题欢迎在 [GitHub Issues](https://github.com/ydlxst/Nexus/issues) 反馈。

Nexus 的 Linux 支持版原型：在 Linux（Ubuntu 24.04 LTS / Debian 13）上接收 QQ 消息，按与 Windows 版 Nexus **相同的 webhook 负载格式**转发给上层 AI / 自动化服务，并提供本地发送接口、给本地客户端订阅的事件口，以及只监听本机的网页设置面板。Windows 版代码（`bin/`、`js/`、`bridge/`、`gui/`）不受本目录影响。

- 纯 Node.js，**零 npm 依赖**，需要 Node.js ≥ 22（正向 WebSocket 用到内置 `WebSocket`）。自测使用的版本：v24。
- 默认 QQ 接入方式：**NapCatQQ 提供的 OneBot v11**。官方 Linux NTQQ 注入目前只有只读探测和适配器骨架，不会做任何注入。
- 设计说明：[DESIGN.md](./DESIGN.md)
- 收消息正常但发消息失败时的排障指南：[../docs/AI_LINUX_QQ_COMPAT_FIX.md](../docs/AI_LINUX_QQ_COMPAT_FIX.md)

## 快速开始

```bash
cd linux
cp config.example.json config.json   # 填写 webhookUrl、selfUin、ownerUin 等；config.json 已被 .gitignore 忽略
node src/server.js                   # 或 npm start
# 面板：http://127.0.0.1:3920/
npm test                             # 端到端自测（模拟 NapCat + 模拟 Webhook）
npm run probe                        # 只读探测本机 Linux QQ 环境
```

也可以用 `node src/server.js --config /path/to/config.json` 指定配置。环境变量 `NEXUS_LINUX_PORT`、`NEXUS_LINUX_HOST` 可覆盖端口和监听地址（非回环地址会被强制改回 127.0.0.1）。

## 目录

```
linux/
├── README.md
├── DESIGN.md
├── package.json
├── config.example.json
├── src/
│   ├── server.js                    主服务
│   ├── adapters/
│   │   ├── onebot-v11.js            OneBot v11（NapCatQQ）适配器
│   │   └── linux-qq-probe.js        Linux QQ 只读探测 + 适配器骨架
│   └── web-ui/                      index.html / style.css / app.js
├── test/selftest.js                 端到端自测
└── data/                            运行时生成：state/（防重、额度锁、重试队列、发送记录）、inbox/（图片、语音副本）
```

## 与 NapCatQQ 对接

任选一种事件通道：

1. **HTTP 上报**：在 NapCat 的网络配置里添加 HTTP 客户端，上报地址填 `http://127.0.0.1:3920/onebot/event`。
2. **反向 WebSocket**：让 NapCat 连接 `ws://127.0.0.1:3920/onebot/ws`。
3. **正向 WebSocket**：在本服务配置 `onebot.wsUrl`，例如 `ws://127.0.0.1:3001`，由本服务主动连接 NapCat，断线自动重连。

发送消息走 NapCat 的 HTTP API：配置 `onebot.httpUrl`（默认 `http://127.0.0.1:3000`）和 `onebot.accessToken`。

NapCat 的 HTTP / WS 服务和它自己的 WebUI 都应只监听本机并设置 token。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/onebot/event` | 接收 OneBot v11 事件（NapCat HTTP 上报） |
| WS | `/onebot/ws` | 接收 OneBot v11 事件（NapCat 反向 WS） |
| POST | `/api/send` | 本地发送：`{user_id \| group_id, message, image, voice, at, quote, client_id}`；私聊不写目标时默认发给主人 |
| POST | `/send_private_msg`、`/send_group_msg` | OneBot 风格发送，返回 `retcode`（失败时统一为 `100`，NapCat 原始 `retcode` 见 `/api/send` 的返回） |
| GET | `/local/events?since=` | 本地客户端事件流（SSE） |
| GET | `/local/recent?since=` | 本地客户端事件轮询 |
| GET | `/api/status` | 运行状态、统计、额度锁状态 |
| GET / POST | `/api/quota-lock` | 查看 / 切换一键额度锁（`{on:true\|false}`、`{action:"toggle"}`，可带 `until`） |
| GET / PUT | `/api/config` | 查看（密钥打码）/ 修改白名单内的非密钥配置 |
| GET | `/api/logs` | 最近收发记录与运行日志 |
| POST | `/api/probe` | 运行 Linux QQ 只读探测 |
| POST | `/api/adapter/check` | 调用 NapCat `get_login_info` 检查连接 |
| GET | `/` | 网页设置面板 |

修改类接口需要请求头 `X-Nexus-Local: 1`（面板会自动带上）；命令行调用示例：

```bash
curl -X POST http://127.0.0.1:3920/api/send -H 'Content-Type: application/json' -H 'X-Nexus-Local: 1' \
  -d '{"user_id":"10002","message":"测试","client_id":"demo-1"}'
curl -X POST http://127.0.0.1:3920/api/quota-lock -H 'Content-Type: application/json' -H 'X-Nexus-Local: 1' -d '{"action":"toggle"}'
```

## 消息处理顺序

自身消息 → 防重 → 暂停 → 白名单 → 群触发规则（@机器人 / 回复机器人 / 关键词 / 跟进）→ 一键额度锁 → 限流 → 媒体落盘 → 额度锁复查 → webhook 派发 + 本地客户端事件。

一键额度锁开启时：**只放行主人私聊，拦截其余私聊和所有群聊**。状态保存在 `data/state/quota-guard.json`，与 Windows 版格式兼容。

## 安全

- 只监听 `127.0.0.1`，拒绝非回环来源和伪造 `Host`。
- 修改类接口要求 `X-Nexus-Local: 1`，并拒绝跨站 `Origin`。
- 可选 `apiToken`、`onebot.eventToken`、`onebot.eventSecret`。
- 面板不显示、不允许修改密钥；日志不含密钥。

## 自测覆盖

自测会启动模拟 webhook、模拟 NapCat HTTP API 和被测服务（全部在 127.0.0.1 随机端口，使用临时目录），覆盖：监听地址与面板、私聊 / 群聊转发与负载字段、防重、额度锁放行 / 拦截、白名单、配置接口与密钥隐藏、图片 / SILK / WAV / 视频 / 文件处理、发送 API 与幂等、本地客户端事件口（轮询与 SSE）、反向 WS、撤回通知、webhook 失败重试、只读探测、日志接口。所有 QQ 号和群号都是脱敏示例。

**自测通过不等于真实环境可用。** 真实 NapCat / Linux QQ 的版本组合、消息段格式、鉴权方式和返回结构都还没有验证过。
