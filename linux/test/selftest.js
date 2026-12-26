'use strict';
// Nexus Linux 原型 · 端到端本地自测（零依赖）
// 启动：模拟 webhook 接收端、模拟 NapCat OneBot HTTP API、被测服务本体；全部只监听 127.0.0.1 随机端口。
// 所有 QQ 号 / 群号均为脱敏示例。

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { NexusLinux } = require('../src/server');

const SELF = '10001', OWNER = '20001', OTHER = '20002', GROUP = '30001';
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL  ' + name + (detail ? ' :: ' + detail : '')); }
}

function listen(server) { return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))); }
function readBody(req) { return new Promise((r) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => r(Buffer.concat(c).toString('utf8'))); }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(port, method, p, body, headers) {
  const res = await fetch('http://127.0.0.1:' + port + p, { method, headers: Object.assign(body !== undefined ? { 'Content-Type': 'application/json' } : {}, headers || {}), body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json, text, headers: res.headers };
}
const LOCAL = { 'X-Nexus-Local': '1' };

function priv(id, user, text, extra) {
  return Object.assign({ time: Math.floor(Date.now() / 1000), self_id: Number(SELF), post_type: 'message', message_type: 'private', sub_type: 'friend', message_id: id, user_id: Number(user), message: [{ type: 'text', data: { text } }], raw_message: text, sender: { user_id: Number(user), nickname: '示例' + user } }, extra || {});
}
function group(id, user, segments, extra) {
  return Object.assign({ time: Math.floor(Date.now() / 1000), self_id: Number(SELF), post_type: 'message', message_type: 'group', sub_type: 'normal', message_id: id, group_id: Number(GROUP), user_id: Number(user), message: segments, raw_message: '', sender: { user_id: Number(user), nickname: '群友' + user, card: '' } }, extra || {});
}

// 最小 WebSocket 客户端（用于测试反向 WS 事件入口）
function wsSend(port, pathname, text) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const key = crypto.randomBytes(16).toString('base64');
      sock.write('GET ' + pathname + ' HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    let buf = Buffer.alloc(0), upgraded = false;
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!upgraded) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        if (!buf.subarray(0, i).toString().includes('101')) { sock.destroy(); reject(new Error('upgrade failed')); return; }
        upgraded = true;
        const payload = Buffer.from(text);
        const mask = crypto.randomBytes(4);
        const masked = Buffer.from(payload.map((b, j) => b ^ mask[j % 4]));
        let header;
        if (payload.length < 126) header = Buffer.from([0x81, 0x80 | payload.length]);
        else { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2); }
        sock.write(Buffer.concat([header, mask, masked]));
        setTimeout(() => { sock.end(); resolve(); }, 300);
      }
    });
    sock.on('error', reject);
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-linux-selftest-'));
  const hooks = [];
  const hookAuth = [];
  let hookFail = false;
  const hook = http.createServer(async (rq, rs) => {
    const b = await readBody(rq);
    if (hookFail) { rs.writeHead(500); rs.end('fail'); return; }
    try { hooks.push(JSON.parse(b)); } catch (_) { hooks.push({ bad: b }); }
    hookAuth.push(rq.headers.authorization || '');
    rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end('{"ok":true}');
  });
  const hookPort = await listen(hook);

  const sends = [];
  let napcatAuth = [];
  const napcat = http.createServer(async (rq, rs) => {
    const b = await readBody(rq);
    napcatAuth.push(rq.headers.authorization || '');
    let j = {}; try { j = JSON.parse(b || '{}'); } catch (_) {}
    rs.setHeader('Content-Type', 'application/json');
    if (rq.url === '/get_login_info') { rs.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: Number(SELF), nickname: '示例机器人' } })); return; }
    if (rq.url === '/send_private_msg' || rq.url === '/send_group_msg') {
      sends.push({ action: rq.url.slice(1), body: j });
      rs.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 90000 + sends.length } }));
      return;
    }
    rs.end(JSON.stringify({ status: 'failed', retcode: 1404 }));
  });
  const napcatPort = await listen(napcat);

  // 媒体样本
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, 1)]);
  const pngPath = path.join(tmp, 'pic.jpg'); fs.writeFileSync(pngPath, png); // 文件名是 .jpg，实际是 PNG
  const silk = Buffer.concat([Buffer.from([0x02]), Buffer.from('#!SILK_V3'), Buffer.alloc(40, 2)]);
  const silkPath = path.join(tmp, 'v.amr'); fs.writeFileSync(silkPath, silk);
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(32)]);
  const wavPath = path.join(tmp, 'v.wav'); fs.writeFileSync(wavPath, wav);

  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    host: '127.0.0.1', port: 0, adapter: 'onebot-v11', selfUin: SELF, ownerUin: OWNER,
    webhookUrl: 'http://127.0.0.1:' + hookPort + '/hook', webhookAuthorization: 'test-secret',
    onebot: { httpUrl: 'http://127.0.0.1:' + napcatPort, accessToken: 'napcat-token' },
    groupKeywords: ['助手'], sendMinIntervalMs: 0, rateLimit: { enabled: true, perMinute: 30, ownerBypass: true },
    media: { inboxDir: path.join(tmp, 'inbox') },
  }, null, 2));

  const app = new NexusLinux({ configPath, dataDir: path.join(tmp, 'data') });
  const addr = await app.start();
  const P = addr.port;
  console.log('nexus-linux selftest on 127.0.0.1:' + P);

  try {
    console.log('\n[1] 监听与面板');
    check('服务只监听 127.0.0.1', addr.host === '127.0.0.1', JSON.stringify(addr));
    const ui = await req(P, 'GET', '/');
    check('GET / 返回设置面板页面', ui.status === 200 && ui.text.includes('一键额度锁') && /text\/html/.test(ui.headers.get('content-type')));
    check('面板带 CSP 且禁止被嵌入', /frame-ancestors 'none'/.test(ui.headers.get('content-security-policy') || ''));
    check('GET /app.js 与 /style.css 可访问', (await req(P, 'GET', '/app.js')).status === 200 && (await req(P, 'GET', '/style.css')).status === 200);
    const st = await req(P, 'GET', '/api/status');
    check('GET /api/status 正常', st.status === 200 && st.json.ok && st.json.adapter.name === 'onebot-v11');
    const badHost = await new Promise((r) => { const q = http.request({ host: '127.0.0.1', port: P, path: '/api/status', headers: { Host: 'evil.example:' + P } }, (rs) => { rs.resume(); r(rs.statusCode); }); q.end(); });
    check('伪造 Host（DNS rebinding）被拒绝', badHost === 403, 'status=' + badHost);

    console.log('\n[2] 私聊 / 群聊事件与 Webhook 负载');
    let r = await req(P, 'POST', '/onebot/event', priv(101, OWNER, '你好，Nexus'));
    check('主人私聊被转发', r.status === 200 && r.json.result.action === 'forwarded', JSON.stringify(r.json));
    const h1 = hooks[hooks.length - 1] || {};
    check('负载 source 与现网 Nexus 一致', h1.source === 'whalebridge-forwarder', h1.source);
    check('负载含核心字段', h1.message_type === 'private' && String(h1.user_id) === OWNER && h1.text === '你好，Nexus' && h1.message_id === '101' && h1.chat_key === 'private:' + OWNER && Array.isArray(h1.messages) && h1.is_owner === true, JSON.stringify(h1).slice(0, 300));
    check('Webhook 带 Authorization（自动补 Bearer）', hookAuth[hookAuth.length - 1] === 'Bearer test-secret');
    r = await req(P, 'POST', '/onebot/event', priv(102, OTHER, '陌生人私聊'));
    check('额度锁关闭时他人私聊照常转发', r.json.result.action === 'forwarded');
    r = await req(P, 'POST', '/onebot/event', group(201, OTHER, [{ type: 'text', data: { text: '大家早上好' } }]));
    check('群聊未触发（没 @ / 回复 / 关键词）不转发', r.json.result.action === 'ignored_group_no_trigger');
    r = await req(P, 'POST', '/onebot/event', group(202, OTHER, [{ type: 'at', data: { qq: SELF } }, { type: 'text', data: { text: ' 在吗' } }]));
    const hg = hooks[hooks.length - 1] || {};
    check('群聊 @机器人 被转发', r.json.result.action === 'forwarded' && r.json.result.reason === 'group-mention');
    check('群聊负载含 group_id 与 content_notice', String(hg.group_id) === GROUP && typeof hg.content_notice === 'string' && hg.group_hints && hg.group_hints.trigger === 'at');
    r = await req(P, 'POST', '/onebot/event', group(203, OTHER, [{ type: 'text', data: { text: '小助手帮我看看' } }]));
    check('群聊关键词触发转发', r.json.result.action === 'forwarded' && r.json.result.reason === 'group-keyword');
    r = await req(P, 'POST', '/onebot/event', group(204, OTHER, '纯文本 CQ 码写法[CQ:at,qq=' + SELF + '] 你好'));
    check('字符串（CQ 码）格式的群消息也能识别 @', r.json.result.action === 'forwarded');
    r = await req(P, 'POST', '/onebot/event', priv(103, SELF, '机器人自己发的'));
    check('机器人自己的消息不转发', r.json.result.action === 'self_ignored');
    r = await req(P, 'POST', '/onebot/event', { post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: Number(SELF) });
    check('心跳元事件被忽略', r.status === 200);

    console.log('\n[3] 防重');
    const before = hooks.length;
    r = await req(P, 'POST', '/onebot/event', priv(101, OWNER, '你好，Nexus'));
    check('重复 message_id 被忽略', r.json.result.action === 'duplicate' && hooks.length === before);

    console.log('\n[4] 一键额度锁');
    r = await req(P, 'POST', '/api/quota-lock', { on: true });
    check('面板切换需要 X-Nexus-Local 头（防跨站）', r.status === 403, 'status=' + r.status);
    r = await req(P, 'POST', '/api/quota-lock', { on: true }, Object.assign({ Origin: 'http://evil.example' }, LOCAL));
    check('跨站 Origin 的切换请求被拒绝', r.status === 403);
    r = await req(P, 'POST', '/api/quota-lock', { on: true }, LOCAL);
    check('通过面板接口开启额度锁', r.status === 200 && r.json.manualLockOn === true, JSON.stringify(r.json));
    check('状态文件已写入 data/state/quota-guard.json', fs.existsSync(path.join(tmp, 'data', 'state', 'quota-guard.json')));
    let n0 = hooks.length;
    r = await req(P, 'POST', '/onebot/event', priv(104, OWNER, '额度锁下主人私聊'));
    check('额度锁开启：主人私聊放行', r.json.result.action === 'forwarded' && hooks.length === n0 + 1);
    r = await req(P, 'POST', '/onebot/event', priv(105, OTHER, '额度锁下他人私聊'));
    check('额度锁开启：他人私聊拦截', r.json.result.action === 'blocked_quota_lock' && hooks.length === n0 + 1);
    r = await req(P, 'POST', '/onebot/event', group(205, OWNER, [{ type: 'at', data: { qq: SELF } }, { type: 'text', data: { text: ' 主人在群里 @' } }]));
    check('额度锁开启：主人在群里发的消息也拦截', r.json.result.action === 'blocked_quota_lock' && hooks.length === n0 + 1);
    r = await req(P, 'POST', '/onebot/event', group(206, OTHER, [{ type: 'at', data: { qq: SELF } }]));
    check('额度锁开启：他人群聊 @ 拦截', r.json.result.action === 'blocked_quota_lock' && hooks.length === n0 + 1);
    r = await req(P, 'GET', '/api/quota-lock');
    check('GET /api/quota-lock 显示开启', r.json.manualLockOn === true && r.json.active === true);
    r = await req(P, 'POST', '/api/quota-lock', { action: 'toggle' }, LOCAL);
    check('toggle 关闭额度锁', r.json.manualLockOn === false);
    r = await req(P, 'POST', '/onebot/event', priv(106, OTHER, '关闭后又可以了'));
    check('额度锁关闭后他人私聊恢复转发', r.json.result.action === 'forwarded');
    // 外部直接改状态文件（兼容现网 quota-guard.json 语义：until 过期视为关闭）
    fs.writeFileSync(path.join(tmp, 'data', 'state', 'quota-guard.json'), JSON.stringify({ ownerOnly: true, until: Date.now() - 1000 }));
    r = await req(P, 'POST', '/onebot/event', priv(107, OTHER, '过期的锁'));
    check('状态文件 until 已过期时视为未开启', r.json.result.action === 'forwarded');
    fs.writeFileSync(path.join(tmp, 'data', 'state', 'quota-guard.json'), JSON.stringify({ ownerOnly: false }));

    console.log('\n[5] 白名单与限流');
    const cfgNow = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    r = await req(P, 'PUT', '/api/config', { config: { privateAllowlist: [OWNER], webhookAuthorization: 'hack', apiToken: 'hack' } }, LOCAL);
    check('面板可编辑白名单', r.status === 200 && r.json.changed.includes('privateAllowlist'));
    check('面板不能改密钥字段', !r.json.changed.includes('webhookAuthorization') && JSON.parse(fs.readFileSync(configPath, 'utf8')).webhookAuthorization === 'test-secret');
    r = await req(P, 'POST', '/onebot/event', priv(108, OTHER, '不在白名单'));
    check('私聊白名单外的人被拦截', r.json.result.action === 'blocked_whitelist');
    r = await req(P, 'POST', '/onebot/event', priv(109, OWNER, '白名单内'));
    check('白名单内的主人正常转发', r.json.result.action === 'forwarded');
    await req(P, 'PUT', '/api/config', { config: { privateAllowlist: [] } }, LOCAL);
    r = await req(P, 'GET', '/api/config');
    check('GET /api/config 隐藏 webhook 密钥与地址', r.json.config.webhookAuthorization === '********' && !String(r.json.config.webhookUrl).includes('/hook'));

    console.log('\n[6] 图片与语音');
    r = await req(P, 'POST', '/onebot/event', priv(110, OWNER, '', { message: [{ type: 'image', data: { file: pngPath } }, { type: 'record', data: { file: silkPath } }], raw_message: '[图片][语音]' }));
    let hm = hooks[hooks.length - 1] || {};
    const img = (hm.media || []).find((x) => x.kind === 'image') || {};
    const vc = (hm.media || []).find((x) => x.kind === 'voice') || {};
    check('图片保存到 inbox 并带 local_path', img.status === 'saved' && img.local_path && fs.existsSync(img.local_path), JSON.stringify(img));
    check('图片按魔数识别真实类型（.jpg 实为 PNG）', img.format === 'png' && /\.png$/.test(img.local_path || ''));
    check('语音条识别为腾讯 SILK', vc.status === 'saved' && vc.format === 'silk' && vc.tencent_silk === true, JSON.stringify(vc));
    r = await req(P, 'POST', '/onebot/event', priv(111, OWNER, '', { message: [{ type: 'record', data: { file: 'base64://' + wav.toString('base64') } }] }));
    hm = hooks[hooks.length - 1] || {};
    check('WAV 语音识别为 wav', hm.media && hm.media[0].format === 'wav');
    r = await req(P, 'POST', '/onebot/event', priv(112, OWNER, '', { message: [{ type: 'video', data: { file: 'x.mp4' } }, { type: 'file', data: { file: 'notes.docx' } }] }));
    hm = hooks[hooks.length - 1] || {};
    check('视频跳过、文件只带元数据（与现网一致）', hm.media && hm.media[0].reason === 'qq_video_disabled' && hm.files && hm.files[0].status === 'metadata_only');

    console.log('\n[7] 发送 API');
    r = await req(P, 'POST', '/api/send', { user_id: OWNER, message: '回复主人', client_id: 'c-1' }, LOCAL);
    check('私聊发送成功', r.status === 200 && r.json.ok && r.json.status === 'SUCCEEDED' && sends.length === 1 && sends[0].action === 'send_private_msg', r.status + ' ' + r.text);
    check('发送调用带 NapCat access token', napcatAuth[napcatAuth.length - 1] === 'Bearer napcat-token');
    r = await req(P, 'POST', '/api/send', { user_id: OWNER, message: '回复主人', client_id: 'c-1' }, LOCAL);
    check('相同 client_id 不重复发送', r.json.duplicate === true && sends.length === 1);
    r = await req(P, 'POST', '/api/send', { message: '默认发给主人' }, LOCAL);
    check('未指定目标时默认发给主人', r.json.ok && String(sends[sends.length - 1].body.user_id) === OWNER);
    r = await req(P, 'POST', '/api/send', { group_id: GROUP, message: '群里回复', at: OTHER }, LOCAL);
    check('群聊发送成功', r.json.ok && sends[sends.length - 1].action === 'send_group_msg');
    r = await req(P, 'POST', '/api/send', { user_id: OWNER, voice: silkPath }, LOCAL);
    check('发送 SILK 语音条', r.json.ok && sends[sends.length - 1].body.message[0].type === 'record');
    r = await req(P, 'POST', '/api/send', { user_id: OWNER, voice: silkPath, message: '附带文字' }, LOCAL);
    check('语音条与文字混发被拒绝（语音必须单独成条）', r.status === 400 && r.json.error === 'voice_must_be_sent_alone');
    r = await req(P, 'POST', '/api/send', { user_id: OWNER, image: pngPath }, LOCAL);
    check('发送图片', r.json.ok && sends[sends.length - 1].body.message[0].type === 'image');
    r = await req(P, 'POST', '/send_private_msg', { user_id: OWNER, message: 'OneBot 风格调用' }, LOCAL);
    check('兼容 OneBot 风格 /send_private_msg 返回 retcode 0', r.json.retcode === 0 && r.json.status === 'ok');
    r = await req(P, 'POST', '/api/send', { user_id: OWNER, message: 'x' });
    check('发送接口拒绝缺少本地标记的请求', r.status === 403);

    console.log('\n[8] 本地客户端事件口');
    r = await req(P, 'GET', '/local/recent?since=0');
    const types = (r.json.events || []).map((e) => e.type);
    check('GET /local/recent 返回事件', r.status === 200 && types.includes('qq.message') && types.includes('qq.sent') && types.includes('nexus.quota_lock'), types.join(','));
    const sse = await new Promise((resolve) => {
      const q = http.get({ host: '127.0.0.1', port: P, path: '/local/events?since=0' }, (rs) => {
        let buf = '';
        rs.on('data', (d) => { buf += d; if (buf.includes('qq.message')) { rs.destroy(); resolve({ status: rs.statusCode, buf }); } });
        setTimeout(() => { rs.destroy(); resolve({ status: rs.statusCode, buf }); }, 2000);
      });
      q.on('error', () => resolve({ status: 0, buf: '' }));
    });
    check('SSE /local/events 推送历史事件', sse.status === 200 && sse.buf.includes('qq.message'));

    console.log('\n[9] 反向 WebSocket 事件入口');
    n0 = hooks.length;
    await wsSend(P, '/onebot/ws', JSON.stringify(priv(120, OWNER, '通过反向 WS 来的')));
    await sleep(200);
    check('NapCat 反向 WS 上报的私聊被转发', hooks.length === n0 + 1 && hooks[hooks.length - 1].message_id === '120', 'hooks ' + n0 + '->' + hooks.length);

    console.log('\n[10] 撤回通知');
    n0 = hooks.length;
    r = await req(P, 'POST', '/onebot/event', { post_type: 'notice', notice_type: 'friend_recall', self_id: Number(SELF), user_id: Number(OWNER), message_id: 101, time: Math.floor(Date.now() / 1000) });
    check('已转发消息的撤回会补推撤回提示', r.json.result.action === 'recall_forwarded' && hooks[hooks.length - 1].event_kind === 'recall');

    console.log('\n[11] Webhook 失败重试队列');
    hookFail = true;
    r = await req(P, 'POST', '/onebot/event', priv(130, OWNER, 'webhook 暂时挂了'));
    check('Webhook 失败时进入待重试队列', r.json.result.action === 'webhook_failed' && app.pending.length === 1);
    hookFail = false;
    app.pending[0].nextAt = 0;
    await app.drainPending();
    check('重试成功后队列清空并记为已送达', app.pending.length === 0 && hooks[hooks.length - 1].message_id === '130');
    r = await req(P, 'POST', '/onebot/event', priv(130, OWNER, 'webhook 暂时挂了'));
    check('重试送达后的重复事件仍被防重', r.json.result.action === 'duplicate');

    console.log('\n[12] Linux QQ 只读探测');
    r = await req(P, 'POST', '/api/probe', {}, LOCAL);
    check('探测接口返回只读结果', r.status === 200 && r.json.probe.readOnly === true && r.json.probe.verdict.recommendedAdapter === 'onebot-v11');
    const fakeRoot = path.join(tmp, 'fakeQQ');
    fs.mkdirSync(path.join(fakeRoot, 'resources', 'app', 'app_launcher'), { recursive: true });
    fs.writeFileSync(path.join(fakeRoot, 'resources', 'app', 'package.json'), JSON.stringify({ main: './app_launcher/LiteLoader.js' }));
    fs.writeFileSync(path.join(fakeRoot, 'resources', 'app', 'app_launcher', 'LiteLoader.js'), '// marker');
    const before2 = fs.readFileSync(path.join(fakeRoot, 'resources', 'app', 'package.json'), 'utf8');
    const pr = require('../src/adapters/linux-qq-probe').probe({ roots: [fakeRoot] });
    check('探测能识别 LiteLoader 痕迹', pr.verdict.liteLoaderDetected === true && pr.verdict.linuxQqFound === true);
    check('探测不修改被检查的文件', fs.readFileSync(path.join(fakeRoot, 'resources', 'app', 'package.json'), 'utf8') === before2);
    r = await req(P, 'POST', '/api/adapter/check', {}, LOCAL);
    check('NapCat 连接检查可用', r.json.ok === true && r.json.loggedIn === true);

    console.log('\n[13] 日志接口');
    r = await req(P, 'GET', '/api/logs?limit=50');
    check('GET /api/logs 返回最近收发', r.status === 200 && r.json.recent.length > 0);
    check('日志与记录中不含 webhook 密钥', !JSON.stringify(r.json).includes('test-secret') && !JSON.stringify(r.json).includes('napcat-token'));
  } catch (e) {
    fail++; failures.push('exception: ' + (e && e.stack || e));
    console.log('  FAIL  exception: ' + (e && e.stack || e));
  } finally {
    await app.stop();
    hook.closeAllConnections(); napcat.closeAllConnections(); hook.close(); napcat.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\n==== selftest result: ' + pass + ' passed, ' + fail + ' failed, ' + (pass + fail) + ' total ====');
  if (failures.length) console.log(failures.map((f) => ' - ' + f).join('\n'));
  process.exit(fail ? 1 : 0);
}
main();
