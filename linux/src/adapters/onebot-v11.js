'use strict';
// OneBot v11 适配器（面向 NapCatQQ）：
//  - 收事件：NapCat 以「HTTP 上报」POST 到本服务的 /onebot/event；或本服务作为客户端连接 NapCat 的正向 WebSocket；
//            或 NapCat 以「反向 WebSocket」连到本服务的 /onebot/ws。
//  - 发消息：调用 NapCat 的 HTTP API（/send_private_msg、/send_group_msg 等）。
// 只用 Node.js 标准库（Node >= 22 自带全局 WebSocket 客户端）。

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

// ---------------- CQ 码 ----------------

function cqEscapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/\[/g, '&#91;').replace(/\]/g, '&#93;');
}
function cqEscapeValue(s) {
  return cqEscapeText(s).replace(/,/g, '&#44;');
}
function cqUnescape(s) {
  return String(s).replace(/&#44;/g, ',').replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&amp;/g, '&');
}

function parseCq(str) {
  const out = [];
  const re = /\[CQ:([a-zA-Z0-9_]+)((?:,[^\]]*)?)\]/g;
  let last = 0;
  let m;
  const s = String(str == null ? '' : str);
  while ((m = re.exec(s))) {
    if (m.index > last) out.push({ type: 'text', data: { text: cqUnescape(s.slice(last, m.index)) } });
    const data = {};
    const parts = m[2] ? m[2].slice(1).split(',') : [];
    for (const p of parts) {
      const eq = p.indexOf('=');
      if (eq < 0) continue;
      data[p.slice(0, eq).trim()] = cqUnescape(p.slice(eq + 1));
    }
    out.push({ type: m[1], data });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ type: 'text', data: { text: cqUnescape(s.slice(last)) } });
  return out;
}

function normalizeSegments(message, rawMessage) {
  if (Array.isArray(message)) {
    return message.filter((s) => s && typeof s === 'object').map((s) => ({ type: String(s.type || ''), data: s.data && typeof s.data === 'object' ? s.data : {} }));
  }
  if (typeof message === 'string') return parseCq(message);
  if (typeof rawMessage === 'string') return parseCq(rawMessage);
  return [];
}

function segmentsToCq(segments) {
  return segments.map((s) => {
    if (s.type === 'text') return cqEscapeText((s.data && s.data.text) || '');
    const kv = Object.entries(s.data || {}).filter(([, v]) => v != null).map(([k, v]) => ',' + k + '=' + cqEscapeValue(v)).join('');
    return '[CQ:' + s.type + kv + ']';
  }).join('');
}

function plainText(segments) {
  return segments.filter((s) => s.type === 'text').map((s) => String((s.data && s.data.text) || '')).join('');
}

function displayText(segments) {
  return segments.map((s) => {
    const d = s.data || {};
    switch (s.type) {
      case 'text': return String(d.text || '');
      case 'at': return '@' + (String(d.qq) === 'all' ? '全体成员' : (d.name || d.qq || ''));
      case 'image': return d.emoji_id || d.summary && d.summary !== '[图片]' ? '[表情]' : '[图片]';
      case 'record': case 'voice': return '[语音]';
      case 'video': return '[视频]';
      case 'file': return '[文件]';
      case 'reply': return '';
      case 'face': return '[表情]';
      case 'json': case 'xml': return '[卡片消息]';
      case 'forward': return '[聊天记录]';
      default: return '[' + s.type + ']';
    }
  }).join('');
}

// ---------------- 事件归一化 ----------------

function normalizeEvent(ev) {
  if (!ev || typeof ev !== 'object') return { kind: 'ignored', why: 'not_object' };
  const post = ev.post_type;
  if (post === 'meta_event') return { kind: 'meta', sub: ev.meta_event_type || '', self_id: ev.self_id };
  if (post === 'notice') {
    if (ev.notice_type === 'friend_recall' || ev.notice_type === 'group_recall') {
      return {
        kind: 'recall',
        notice_type: ev.notice_type,
        message_type: ev.notice_type === 'group_recall' ? 'group' : 'private',
        user_id: ev.user_id != null ? String(ev.user_id) : '',
        group_id: ev.group_id != null ? String(ev.group_id) : '',
        message_id: ev.message_id != null ? String(ev.message_id) : '',
        operator_id: ev.operator_id != null ? String(ev.operator_id) : '',
        time: Number(ev.time) || Math.floor(Date.now() / 1000),
        self_id: ev.self_id != null ? String(ev.self_id) : '',
      };
    }
    return { kind: 'ignored', why: 'notice:' + (ev.notice_type || '') };
  }
  if (post === 'request') return { kind: 'ignored', why: 'request:' + (ev.request_type || '') };
  if (post !== 'message' && post !== 'message_sent') return { kind: 'ignored', why: 'post_type:' + String(post) };
  const mt = ev.message_type === 'group' ? 'group' : (ev.message_type === 'private' ? 'private' : '');
  if (!mt) return { kind: 'ignored', why: 'message_type:' + String(ev.message_type) };
  const segments = normalizeSegments(ev.message, ev.raw_message);
  const sender = ev.sender && typeof ev.sender === 'object' ? ev.sender : {};
  const userId = ev.user_id != null ? String(ev.user_id) : (sender.user_id != null ? String(sender.user_id) : '');
  return {
    kind: 'message',
    post_type: post,
    self_sent: post === 'message_sent',
    message_type: mt,
    self_id: ev.self_id != null ? String(ev.self_id) : '',
    user_id: userId,
    group_id: mt === 'group' && ev.group_id != null ? String(ev.group_id) : '',
    message_id: ev.message_id != null ? String(ev.message_id) : '',
    time: Number(ev.time) || Math.floor(Date.now() / 1000),
    sender: {
      user_id: sender.user_id != null ? String(sender.user_id) : userId,
      nickname: sender.nickname || '',
      card: sender.card || '',
    },
    segments,
    raw_message: typeof ev.raw_message === 'string' ? ev.raw_message : segmentsToCq(segments),
  };
}

// ---------------- HTTP 调用 ----------------

function httpJson(method, urlStr, body, headers, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { resolve({ ok: false, error: 'bad_url', sent: false }); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const h = Object.assign({ 'Accept': 'application/json' }, headers || {});
    if (data) { h['Content-Type'] = 'application/json'; h['Content-Length'] = data.length; }
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const req = lib.request(u, { method, headers: h }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size <= 8 * 1024 * 1024) chunks.push(c); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        finish({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, text: text.slice(0, 2000), sent: true });
      });
    });
    req.setTimeout(timeoutMs || 10000, () => { req.destroy(new Error('timeout')); });
    req.on('error', (err) => {
      // 连接阶段失败：请求没有发出去
      const connFail = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH'].includes(err.code);
      finish({ ok: false, error: err.code || err.message, sent: !connFail && !!req.reusedSocket === false ? false : !connFail, timeout: err.message === 'timeout' });
    });
    if (data) req.write(data);
    req.end();
  });
}

class OneBotV11Adapter {
  constructor(opts, hooks) {
    this.name = 'onebot-v11';
    this.opts = Object.assign({ httpUrl: 'http://127.0.0.1:3000', accessToken: '', wsUrl: '', timeoutMs: 10000 }, opts || {});
    this.hooks = hooks || {};
    this.ws = null;
    this.wsState = this.opts.wsUrl ? 'disconnected' : 'disabled';
    this.reconnectMs = 1000;
    this.reconnectTimer = null;
    this.pending = new Map();
    this.echoSeq = 0;
    this.stopped = false;
    this.lastEventAt = 0;
    this.eventCount = 0;
    this.lastError = '';
  }

  authHeaders() {
    return this.opts.accessToken ? { Authorization: 'Bearer ' + this.opts.accessToken } : {};
  }

  log(level, msg) { if (this.hooks.log) this.hooks.log(level, msg); }

  start() {
    this.stopped = false;
    if (this.opts.wsUrl) this.connectWs();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) { try { this.ws.close(); } catch (_) {} }
  }

  connectWs() {
    if (this.stopped || typeof WebSocket === 'undefined') { if (typeof WebSocket === 'undefined') this.wsState = 'unsupported'; return; }
    let url = this.opts.wsUrl;
    if (this.opts.accessToken) url += (url.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(this.opts.accessToken);
    this.wsState = 'connecting';
    let ws;
    try { ws = new WebSocket(url); } catch (e) { this.wsState = 'error'; this.scheduleReconnect(); return; }
    this.ws = ws;
    ws.addEventListener('open', () => { this.wsState = 'connected'; this.reconnectMs = 1000; this.log('INFO', 'onebot ws connected'); });
    ws.addEventListener('message', (e) => {
      let obj = null;
      try { obj = JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString('utf8')); } catch (_) { return; }
      if (obj && obj.echo != null && this.pending.has(String(obj.echo))) {
        const p = this.pending.get(String(obj.echo));
        this.pending.delete(String(obj.echo));
        p(obj);
        return;
      }
      this.onEvent(obj, 'ws');
    });
    ws.addEventListener('close', () => { this.wsState = 'disconnected'; this.scheduleReconnect(); });
    ws.addEventListener('error', () => { this.lastError = 'ws_error'; });
  }

  scheduleReconnect() {
    if (this.stopped || !this.opts.wsUrl) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connectWs(), this.reconnectMs);
    this.reconnectMs = Math.min(this.reconnectMs * 2, 30000);
  }

  onEvent(raw, via) {
    this.lastEventAt = Date.now();
    this.eventCount++;
    const n = normalizeEvent(raw);
    if (this.hooks.onEvent) return this.hooks.onEvent(n, raw, via || 'http');
    return null;
  }

  async call(action, params) {
    const base = String(this.opts.httpUrl || '').replace(/\/+$/, '');
    const r = await httpJson('POST', base + '/' + action, params || {}, this.authHeaders(), this.opts.timeoutMs);
    if (!r.sent && !r.ok) return { ok: false, status: 'FAILED', error: r.error || 'connect_failed', retcode: null };
    if (r.timeout) return { ok: false, status: 'UNKNOWN', error: 'timeout', retcode: null };
    if (!r.json) return { ok: false, status: r.ok ? 'UNKNOWN' : 'FAILED', error: 'bad_response', http: r.status, retcode: null };
    const ret = Number(r.json.retcode);
    const ok = r.json.status === 'ok' && ret === 0;
    return { ok, status: ok ? 'SUCCEEDED' : (ret === 1 ? 'UNKNOWN' : 'FAILED'), http: r.status, retcode: ret, data: r.json.data, error: ok ? '' : (r.json.wording || r.json.message || r.json.msg || ('retcode_' + ret)) };
  }

  async sendPrivate(userId, segments) {
    return this.call('send_private_msg', { user_id: Number(userId) || userId, message: segments });
  }

  async sendGroup(groupId, segments) {
    return this.call('send_group_msg', { group_id: Number(groupId) || groupId, message: segments });
  }

  async getMsg(messageId) {
    return this.call('get_msg', { message_id: Number(messageId) || messageId });
  }

  async getLoginInfo() {
    return this.call('get_login_info', {});
  }

  status() {
    return { name: this.name, httpUrl: this.opts.httpUrl, ws: this.wsState, events: this.eventCount, lastEventAt: this.lastEventAt, lastError: this.lastError };
  }
}

// ---------------- 反向 WebSocket 服务端（最小 RFC6455 实现） ----------------

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptReverseWs(req, socket, head, onText, authorize) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return; }
  if (authorize && !authorize(req)) { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragments = [];
  let fragOp = 0;
  const sendFrame = (op, payload) => {
    const len = payload.length;
    let header;
    if (len < 126) { header = Buffer.from([0x80 | op, len]); }
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | op; header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | op; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
    try { socket.write(Buffer.concat([header, payload])); } catch (_) {}
  };
  const process = () => {
    while (buf.length >= 2) {
      const b0 = buf[0], b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > 16 * 1024 * 1024) { socket.destroy(); return; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      let payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      if (masked) { const mask = buf.subarray(off, off + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]; }
      buf = buf.subarray(off + maskLen + len);
      if (op === 0x8) { sendFrame(0x8, Buffer.alloc(0)); socket.end(); return; }
      if (op === 0x9) { sendFrame(0xA, payload); continue; }
      if (op === 0xA) continue;
      if (op === 0x1 || op === 0x2 || op === 0x0) {
        if (op !== 0x0) { fragments = [payload]; fragOp = op; } else fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(fragments);
          fragments = [];
          if (fragOp === 0x1 || fragOp === 0x2) { try { onText(full.toString('utf8'), (obj) => sendFrame(0x1, Buffer.from(JSON.stringify(obj)))); } catch (_) {} }
        }
      }
    }
  };
  socket.on('data', (d) => { buf = Buffer.concat([buf, d]); process(); });
  socket.on('error', () => {});
  process();
}

module.exports = {
  OneBotV11Adapter, normalizeEvent, normalizeSegments, parseCq, segmentsToCq, plainText, displayText,
  cqEscapeText, acceptReverseWs, httpJson,
};
