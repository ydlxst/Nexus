'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'config.json');
const LOG_DIR = path.join(ROOT, 'logs');
const STATE_DIR = path.join(ROOT, 'state');
const DELIVERED_PATH = path.join(STATE_DIR, 'delivered.json');
const PENDING_PATH = path.join(STATE_DIR, 'pending.json');
const SOURCE_NAME = 'whalebridge-forwarder';
const DEFAULT_SELF_UIN = '10001';
const SELF_CACHE_LIMIT = 200;
const DEFAULT_GROUP_KEYWORDS = ['助手'];
const media = require('./media');
const cs = require('./chatstate');
let extrasHook = null;
try { extrasHook = require('./extras-hook'); } catch (_) { extrasHook = null; }

const selfMsgCache = new Set();

let cachedConfig = null;
let cachedConfigMtime = -1;
let logFileDate = '';
let logFilePath = '';
const logToStdout = process.stdout.isTTY === true;
let backoffMs = 0;
let socket = null;
let reconnectTimer = null;

const WS_IDLE_LIMIT_MS = 100000;
const WS_IDLE_CHECK_MS = 15000;
let lastFrameAt = 0;
let idleTimer = null;
let stopped = false;
let webhookMissingLogged = false;
let selfIds = new Set([DEFAULT_SELF_UIN]);
const MEDIA_RETRY_DELAYS_MS = [3000, 15000, 45000];
let mediaSweepTimer = null;
let queueTimer = null;
let burstSeq = 0;

function ensureLogDir() {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (_) {}
}

function todayStamp() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

function stamp() {
  const d = new Date();
  const pad = (n, w) => String(n).padStart(w || 2, '0');
  return todayStamp() + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
    '.' + pad(d.getMilliseconds(), 3);
}

function log(level, msg) {
  if (level === 'DEBUG') return;
  const day = todayStamp();
  if (day !== logFileDate) {
    ensureLogDir();
    logFileDate = day;
    logFilePath = path.join(LOG_DIR, 'bridge-' + day + '.log');
  }
  const line = '[' + stamp() + '] [' + level + '] ' + msg + '\n';
  try { fs.appendFileSync(logFilePath, line, 'utf8'); } catch (_) {}
  if (logToStdout) {
    try { process.stdout.write(line); } catch (_) {}
  }
}

function eventTimeMs(event) {
  if (!event) return 0;
  const raw = event.time != null ? event.time : (event.msgTime != null ? event.msgTime : event.msg_time);
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 1e14) return Math.floor(n / 1000);
  if (n > 1e12) return Math.floor(n);
  if (n > 1e9) return Math.floor(n * 1000);
  return 0;
}

function previewText(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const n = max || 80;
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function safeUrlHint(url) {
  if (!url) return '(empty)';
  try {
    const u = new URL(url);
    return u.protocol + '//' + u.host + '/…';
  } catch (_) {
    return '(invalid url)';
  }
}

function isHttpUrl(url) {
  return /^https?:\/\//i.test(String(url || '').trim());
}

function authorizationHeader(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (/^Bearer\s+/i.test(s)) return s;
  return 'Bearer ' + s;
}

function loadJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    log('WARN', 'state write failed ' + path.basename(file) + ': ' + (err && err.message ? err.message : 'error'));
    return false;
  }
}

function num(v, dflt, min) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  if (min != null && n < min) return dflt;
  return n;
}

function installRoot() {

  return path.resolve(ROOT, '..');
}

function collectSelfIds(cfg) {
  const ids = new Set();
  const add = (v) => {
    const s = String(v == null ? '' : v).trim();
    if (s) ids.add(s);
  };
  add(cfg.selfUin);
  add(DEFAULT_SELF_UIN);

  const mapFiles = [
    path.join(installRoot(), 'uin-uid.json'),
    path.join(installRoot(), 'js', 'uin-uid.json'),
  ];
  for (const file of mapFiles) {
    const map = loadJsonFile(file, null);
    if (!map || typeof map !== 'object') continue;
    for (const [uin, uid] of Object.entries(map)) {
      if (ids.has(String(uin))) add(uid);
      if (String(uin) === String(cfg.selfUin) || String(uin) === DEFAULT_SELF_UIN) add(uid);
    }
    if (map[cfg.selfUin]) add(map[cfg.selfUin]);
    if (map[DEFAULT_SELF_UIN]) add(map[DEFAULT_SELF_UIN]);
  }
  return ids;
}

function configMtime() {
  try { return fs.statSync(CONFIG_PATH).mtimeMs; } catch (_) { return 0; }
}

function readConfig() {
  const mtime = configMtime();
  if (cachedConfig && mtime === cachedConfigMtime) return cachedConfig;
  const raw = loadJsonFile(CONFIG_PATH, {});
  const defaultToken = path.join(installRoot(), 'js', 'ws_token.txt');
  const cfg = {
    engineWsUrl: String(raw.engineWsUrl || 'ws://127.0.0.1:3902/').trim(),
    engineHttpUrl: String(raw.engineHttpUrl || 'http://127.0.0.1:3902').trim().replace(/\/+$/, ''),
    webhookUrl: String(raw.webhookUrl || raw.webhook_url || '').trim(),
    webhookAuthorization: String(raw.webhookAuthorization || raw.webhookBearer || raw.webhook_authorization || raw.webhook_bearer || '').trim(),
    selfUin: String(raw.selfUin || raw.self_uin || DEFAULT_SELF_UIN).trim() || DEFAULT_SELF_UIN,
    wsTokenFile: String(raw.wsTokenFile || defaultToken).trim(),
    reconnectInitialMs: Number(raw.reconnectInitialMs) > 0 ? Number(raw.reconnectInitialMs) : 1000,
    reconnectMaxMs: Number(raw.reconnectMaxMs) > 0 ? Number(raw.reconnectMaxMs) : 30000,
    webhookTimeoutMs: Number(raw.webhookTimeoutMs) > 0 ? Number(raw.webhookTimeoutMs) : 10000,
    lookupTimeoutMs: Number(raw.lookupTimeoutMs) > 0 ? Number(raw.lookupTimeoutMs) : 3000,
    mediaMaxBytes: Number(raw.mediaMaxBytes) > 0 ? Number(raw.mediaMaxBytes) : media.DEFAULT_MEDIA_MAX_BYTES,
    inboxDir: String(raw.inboxDir || path.join(ROOT, 'inbox')).trim() || path.join(ROOT, 'inbox'),
    inboxMaxAgeMs: Number(raw.inboxMaxAgeMs) > 0 ? Number(raw.inboxMaxAgeMs) : 48 * 60 * 60 * 1000,
    inboxMaxTotalBytes: Number(raw.inboxMaxTotalBytes) > 0 ? Number(raw.inboxMaxTotalBytes) : 200 * 1024 * 1024,
    keepDir: String(raw.keepDir || path.join(ROOT, 'keep')).trim() || path.join(ROOT, 'keep'),
    mediaStateFile: String(raw.mediaStateFile || path.join(ROOT, 'media-state.json')).trim() || path.join(ROOT, 'media-state.json'),
    sweepIntervalMs: Number(raw.sweepIntervalMs) > 0 ? Number(raw.sweepIntervalMs) : media.DEFAULT_SWEEP_INTERVAL_MS,
    eveningSweepHour: (Number(raw.eveningSweepHour) >= 0 && Number(raw.eveningSweepHour) <= 23) ? Number(raw.eveningSweepHour) : media.DEFAULT_EVENING_SWEEP_HOUR,
    eveningSweepTz: String(raw.eveningSweepTz || raw.timeZone || media.DEFAULT_SWEEP_TZ).trim() || media.DEFAULT_SWEEP_TZ,
    cleanupExtraDirs: Array.isArray(raw.cleanupExtraDirs) ? raw.cleanupExtraDirs.map(String) : [],

    dedupeDays: num(raw.dedupeDays, 7, 0.01),
    replayThresholdMs: num(raw.replayThresholdMs, 120000, 1000),
    burstEnabled: raw.burstEnabled === undefined ? true : !!raw.burstEnabled,
    burstQuietMs: num(raw.burstQuietMs, 18000, 0),
    burstMaxMs: num(raw.burstMaxMs, 60000, 1000),
    burstMediaWaitMs: num(raw.burstMediaWaitMs, 70000, 0),
    webhookRetryDelaysMs: Array.isArray(raw.webhookRetryDelaysMs) && raw.webhookRetryDelaysMs.length
      ? raw.webhookRetryDelaysMs.map(Number).filter((n) => n > 0)
      : [5000, 15000, 60000, 300000, 900000, 1800000],
    pendingMaxAgeMs: num(raw.pendingMaxAgeMs, 24 * 3600 * 1000, 60000),
    pendingMaxItems: num(raw.pendingMaxItems, 500, 1),

    groupKeywords: Array.isArray(raw.groupKeywords)
      ? raw.groupKeywords.map((k) => String(k == null ? '' : k).trim()).filter((k) => k)
      : DEFAULT_GROUP_KEYWORDS.slice(),

    burstMode: raw.burstMode === 'legacy' ? 'legacy' : 'related',
    groupBurstQuietMs: num(raw.groupBurstQuietMs, 4000, 0),
    groupBurstMaxMs: num(raw.groupBurstMaxMs, 15000, 1000),
    privateBurstQuietMs: num(raw.privateBurstQuietMs, num(raw.burstQuietMs, 18000, 0), 0),
    privateBurstMaxMs: num(raw.privateBurstMaxMs, num(raw.burstMaxMs, 60000, 1000), 1000),
    groupFollowups: raw.groupFollowups === undefined ? true : !!raw.groupFollowups,

    chatLogEnabled: raw.chatLogEnabled === undefined ? true : !!raw.chatLogEnabled,
    chatLogSize: num(raw.chatLogSize, 50, 10),
    chatLogMaxChats: num(raw.chatLogMaxChats, 200, 10),
    groupHintsEnabled: raw.groupHintsEnabled === undefined ? true : !!raw.groupHintsEnabled,
    groupHintWindow: num(raw.groupHintWindow, 20, 5),

    groupAtAllPush: raw.groupAtAllPush === true,

    groupFollowupWindowMs: num(raw.groupFollowupWindowMs, 60000, 0),

    groupFollowupEndOnMentionOther: raw.groupFollowupEndOnMentionOther === true,
    _raw: raw,
  };
  const selfUinChanged = !cachedConfig || cachedConfig.selfUin !== cfg.selfUin;
  cachedConfig = cfg;
  cachedConfigMtime = mtime;
  if (selfUinChanged || selfIds.size <= 1) selfIds = collectSelfIds(cfg);
  return cfg;
}

function readWsToken(cfg) {
  const files = [];
  if (cfg && cfg.wsTokenFile) files.push(cfg.wsTokenFile);
  files.push(path.join(installRoot(), 'js', 'ws_token.txt'));
  const seen = new Set();
  for (const file of files) {
    const abs = path.resolve(file);
    if (seen.has(abs)) continue;
    seen.add(abs);
    try {
      const token = fs.readFileSync(abs, 'utf8').trim();
      if (token) return token;
    } catch (_) {}
  }
  return '';
}

function publicWsUrl(cfg) {
  try {
    const u = new URL(cfg.engineWsUrl);
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch (_) {
    return 'ws://127.0.0.1:3902/';
  }
}

function connectWsUrl(cfg) {
  const token = readWsToken(cfg);
  const base = cfg.engineWsUrl || 'ws://127.0.0.1:3902/';
  if (!token) return base;
  try {
    const u = new URL(base);
    if (!u.searchParams.get('access_token')) u.searchParams.set('access_token', token);
    return u.toString();
  } catch (_) {
    const sep = base.indexOf('?') >= 0 ? '&' : '?';
    return base + sep + 'access_token=' + encodeURIComponent(token);
  }
}

function rememberSelfMessage(event) {
  const ids = [];
  if (event.message_id != null && event.message_id !== '') ids.push(String(event.message_id));
  if (event.msg_id_exact != null && event.msg_id_exact !== '') ids.push(String(event.msg_id_exact));
  if (event.message_seq != null && event.message_seq !== '') ids.push(String(event.message_seq));
  for (const id of ids) {
    selfMsgCache.delete(id);
    selfMsgCache.add(id);
  }
  while (selfMsgCache.size > SELF_CACHE_LIMIT) {
    const first = selfMsgCache.values().next().value;
    selfMsgCache.delete(first);
  }
}

function isSelfSender(event) {
  const candidates = [
    event.user_id,
    event.sender && event.sender.user_id,
    event.sender && event.sender.uin,
  ];
  for (const c of candidates) {
    if (c != null && selfIds.has(String(c))) return true;
  }
  return false;
}

function asSegments(message) {
  if (Array.isArray(message)) return message;
  return [];
}

function collectAtTargets(event) {
  const ids = new Set();
  for (const seg of asSegments(event.message)) {
    if (!seg || seg.type !== 'at') continue;
    const data = seg.data || {};
    const qq = data.qq != null ? data.qq : data.user_id;
    if (qq != null && String(qq).trim()) ids.add(String(qq).trim());
  }
  const raw = String(event.raw_message || '');
  const re = /\[CQ:at,([^\]]*)\]/gi;
  let m;
  while ((m = re.exec(raw))) {
    const params = m[1];
    const qq = /(?:^|,)qq=([^,\]]+)/i.exec(params);
    if (qq && qq[1].trim()) ids.add(qq[1].trim());
  }
  return ids;
}

function isSelfAt(ats) {
  for (const id of ats) {
    if (selfIds.has(id)) return true;
  }
  return false;
}

function isBotMentioned(event, cfg) {
  const ats = collectAtTargets(event);
  if (isSelfAt(ats)) return true;

  if (!cfg || cfg.groupAtAllPush !== true) return false;
  return ats.has('all') || ats.has('0');
}

function collectReplyIds(event) {
  const ids = [];
  const seen = new Set();
  const push = (v) => {
    const s = String(v == null ? '' : v).trim();
    if (s && !seen.has(s)) { seen.add(s); ids.push(s); }
  };
  for (const seg of asSegments(event.message)) {
    if (seg && seg.type === 'reply' && seg.data) push(seg.data.id);
  }
  const raw = String(event.raw_message || '');
  const re = /\[CQ:reply,([^\]]*)\]/gi;
  let m;
  while ((m = re.exec(raw))) {
    const params = m[1];
    const id = /(?:^|,)id=([^,\]]+)/i.exec(params);
    if (id) push(id[1]);
  }
  return ids;
}

function postJson(url, body, timeoutMs, authorization) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (err) { reject(err); return; }
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const mod = parsed.protocol === 'https:' ? require('https') : http;
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.length,
      'User-Agent': 'bridge-forwarder',
    };
    if (authorization) headers.Authorization = authorization;
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: headers,
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode || 0));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('webhook timeout'));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function engineAction(cfg, action, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(cfg.engineHttpUrl + '/' + action); } catch (err) { reject(err); return; }
    const payload = Buffer.from(JSON.stringify(params || {}), 'utf8');
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': payload.length,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(raw)); } catch (_) { resolve(null); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('engine lookup timeout')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function groupPlainText(event) {
  const parts = [];
  if (event.raw_message != null && String(event.raw_message)) {
    parts.push(String(event.raw_message).replace(/\[CQ:[^\]]*\]/g, ' '));
  }
  if (typeof event.message === 'string') {
    parts.push(event.message.replace(/\[CQ:[^\]]*\]/g, ' '));
  } else {
    for (const seg of asSegments(event.message)) {
      if (seg && seg.type === 'text' && seg.data && seg.data.text != null) parts.push(String(seg.data.text));
    }
  }
  return parts.join('\n');
}

function matchedGroupKeyword(event, cfg) {
  const kws = cfg && Array.isArray(cfg.groupKeywords) ? cfg.groupKeywords : DEFAULT_GROUP_KEYWORDS;
  if (!kws.length) return '';
  const text = groupPlainText(event).toLowerCase();
  if (!text) return '';
  for (const kw of kws) {
    const k = String(kw || '').trim().toLowerCase();
    if (k && text.includes(k)) return String(kw);
  }
  return '';
}

async function repliedToBot(event, cfg) {
  const replyIds = collectReplyIds(event);
  if (!replyIds.length) return false;
  for (const id of replyIds) {
    if (selfMsgCache.has(id)) return true;
  }
  for (const seg of asSegments(event.message)) {
    if (seg && seg.type === 'reply' && seg.data && seg.data.sender_id != null && selfIds.has(String(seg.data.sender_id).trim())) return true;
  }
  for (const id of replyIds) {
    const params = { message_id: id };
    if (event.message_type === 'group' && event.group_id) params.group_id = event.group_id;
    else if (event.user_id) params.user_id = event.user_id;
    try {
      const res = await engineAction(cfg, 'get_msg', params, cfg.lookupTimeoutMs);
      const data = res && (res.data || (res.status === 'ok' ? res.data : null));
      if (!data) continue;
      const sender = data.user_id != null ? data.user_id : (data.sender && data.sender.user_id);
      if (sender != null && selfIds.has(String(sender))) return true;
    } catch (err) {
      log('WARN', 'get_msg failed for reply id=' + id + ': ' + (err && err.message ? err.message : 'error'));
    }
  }
  return false;
}

let eventsCache = { at: 0, list: null };

const EVENTS_RECENT_MS = 10 * 60 * 1000;
let recentEventsCache = { at: 0, since: 0, list: null };

async function engineEvents(cfg) {
  const now = Date.now();
  if (eventsCache.list && now - eventsCache.at < 700) return eventsCache.list;
  try {
    const res = await media.httpGetJson(cfg.engineHttpUrl + '/events', Math.max(cfg.lookupTimeoutMs, 8000));
    const list = (res && Array.isArray(res.events)) ? res.events : [];
    eventsCache = { at: now, list };
    return list;
  } catch (_) {
    return [];
  }
}

async function engineEventsRecent(cfg) {
  const now = Date.now();
  if (recentEventsCache.list && now - recentEventsCache.at < 700) return recentEventsCache.list;
  try {
    const since = now - EVENTS_RECENT_MS;
    const res = await media.httpGetJson(cfg.engineHttpUrl + '/events?since=' + since, Math.max(cfg.lookupTimeoutMs, 8000));
    if (!res || !Array.isArray(res.events)) return null;
    recentEventsCache = { at: now, since, list: res.events };
    return res.events;
  } catch (_) {
    return null;
  }
}

async function findNative(messageId, cfg) {
  const mid = String(messageId || '');
  if (!mid) return null;
  const scan = (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const raw = list[i] && list[i].raw;
      const msgList = raw && raw.msgList;
      if (!Array.isArray(msgList)) continue;
      for (const m of msgList) {
        if (m && String(m.msgId || '') === mid) return m;
      }
    }
    return null;
  };

  let recent = await engineEventsRecent(cfg);
  let hit = recent ? scan(recent) : null;
  if (!hit && recent && recentEventsCache.list === recent && Date.now() - recentEventsCache.at >= 50) {

    recentEventsCache = { at: 0, since: 0, list: null };
    recent = await engineEventsRecent(cfg);
    hit = recent ? scan(recent) : null;
  }
  if (hit) return hit;
  hit = scan(await engineEvents(cfg));
  if (!hit) {

    eventsCache = { at: 0, list: null };
    hit = scan(await engineEvents(cfg));
  }
  return hit;
}

function arkInfo(ark) {
  const out = { app: '', bizsrc: '', prompt: '' };
  try {
    const j = JSON.parse(String((ark && ark.bytesData) || '{}'));
    out.app = String(j.app || '');
    out.bizsrc = String(j.bizsrc || '');
    out.prompt = String(j.prompt || j.desc || '');
    if (!out.prompt && j.meta && typeof j.meta === 'object') {
      for (const v of Object.values(j.meta)) {
        if (v && typeof v === 'object') {
          const t = v.title || v.nickname || v.name || v.desc;
          if (t) { out.prompt = String(t); break; }
        }
      }
    }
  } catch (_) {}
  return out;
}

function grayTipText(g) {
  try {
    if (g && g.jsonGrayTipElement && g.jsonGrayTipElement.json) {
      const s = String(g.jsonGrayTipElement.json);
      const texts = [];
      const re = /"(?:txt|text|content|str)"\s*:\s*"([^"]*)"/g;
      let m;
      while ((m = re.exec(s))) if (m[1]) texts.push(m[1]);
      if (texts.length) return texts.join('');
    }
    if (g && g.xmlElement && g.xmlElement.content) {
      return String(g.xmlElement.content).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    }
  } catch (_) {}
  return '';
}

function nativeText(m) {
  const els = (m && (m.elements || m.msgElements)) || [];
  const parts = [];
  for (const e of els) {
    if (!e) continue;
    if (e.textElement && e.textElement.content != null) parts.push(String(e.textElement.content));
    else if (e.faceElement) parts.push('[face]');
    else if (e.picElement) parts.push('[image]');
    else if (e.marketFaceElement) parts.push('[marketface]');
    else if (e.pttElement) parts.push('[voice]');
    else if (e.videoElement) parts.push('[video]');
    else if (e.fileElement) parts.push('[文件:' + String(e.fileElement.fileName || '') + ']');
    else if (e.arkElement || e.structMsgElement) {
      const info = e.arkElement ? arkInfo(e.arkElement) : { prompt: '' };
      parts.push('[卡片消息' + (info.prompt ? ': ' + info.prompt : '') + ']');
    } else if (e.grayTipElement) {
      const t = grayTipText(e.grayTipElement);
      parts.push('[提示' + (t ? ': ' + t : '') + ']');
    } else if (e.avRecordElement) parts.push('[' + String(e.avRecordElement.text || '通话') + ']');
    else if (e.multiForwardMsgElement || e.forwardElement || e.multiMsgElement) parts.push('[聊天记录]');
  }
  return parts.join('');
}

function segmentText(event) {
  const segs = asSegments(event && event.message);
  const parts = [];
  for (const s of segs) {
    if (!s || typeof s !== 'object') continue;
    const d = s.data || {};
    switch (s.type) {
      case 'text': parts.push(String(d.text != null ? d.text : '')); break;
      case 'at': parts.push('[CQ:at,qq=' + String(d.qq != null ? d.qq : '') + ']'); break;
      case 'face': parts.push('[face]'); break;
      case 'image': parts.push(Number(d.sub_type) === 1 ? '[marketface]' : '[image]'); break;
      case 'record': parts.push('[voice]'); break;
      case 'video': parts.push('[video]'); break;
      case 'file': parts.push('[文件:' + String(d.name || d.file || '') + ']'); break;
      case 'forward': parts.push(String(d.summary || '[聊天记录]')); break;
      case 'reply': break;
      default: if (s.type) parts.push('[' + s.type + ']');
    }
  }
  return parts.join('');
}

function nativeReplyId(m) {
  const els = (m && (m.elements || m.msgElements)) || [];
  for (const e of els) {
    if (e && e.replyElement) {
      const r = e.replyElement;

      const real = String(r.replayMsgId || '');
      const id = (real && real !== '0') ? real : (r.sourceMsgIdInRecords || '');
      if (id) return String(id);
    }
  }
  return '';
}

function classify(event, native, attachments) {
  const els = (native && (native.elements || native.msgElements)) || [];
  const kinds = new Set();
  let summary = '';
  let replyTo = '';
  for (const e of els) {
    if (!e) continue;
    if (e.replyElement) {
      kinds.add('reply');
      const id = e.replyElement.sourceMsgIdInRecords || e.replyElement.replayMsgId || '';
      if (id && !replyTo) replyTo = String(id);
    }
    if (e.picElement) kinds.add('image');
    if (e.marketFaceElement) kinds.add('marketface');
    if (e.faceElement) kinds.add('face');
    if (e.pttElement) kinds.add('voice');
    if (e.videoElement) kinds.add('video');
    if (e.fileElement) { kinds.add('file'); if (!summary) summary = String(e.fileElement.fileName || ''); }
    if (e.arkElement || e.structMsgElement) {
      kinds.add('card');
      if (e.arkElement && !summary) {
        const info = arkInfo(e.arkElement);
        summary = info.prompt || info.app || '';
      }
    }
    if (e.grayTipElement) {
      const g = e.grayTipElement;
      const t = grayTipText(g);
      if (/撤回|recall/i.test(t)) kinds.add('recall');
      else if (/戳|poke|抖/i.test(t)) kinds.add('poke');
      else kinds.add('notice');
      if (!summary && t) summary = t;
    }
    if (e.multiForwardMsgElement || e.forwardElement || e.multiMsgElement) kinds.add('forward');
    if (e.textElement && String(e.textElement.content || '').trim()) kinds.add('text');
  }
  if (!els.length) {
    for (const s of asSegments(event.message)) {
      if (!s || !s.type) continue;
      if (s.type === 'reply') { kinds.add('reply'); if (!replyTo && s.data && s.data.id) replyTo = String(s.data.id); }
      else if (s.type === 'image') kinds.add(Number((s.data || {}).sub_type) === 1 ? 'marketface' : 'image');
      else if (s.type === 'record') kinds.add('voice');
      else if (s.type === 'video') kinds.add('video');
      else if (s.type === 'file') kinds.add('file');
      else if (s.type === 'forward') kinds.add('forward');
      else if (s.type === 'face') kinds.add('face');
      else if (s.type === 'text' && String((s.data || {}).text || '').trim()) kinds.add('text');
    }
    const raw = String(event.raw_message || '');
    if (/\[CQ:reply/i.test(raw)) kinds.add('reply');
    if (/\[image\]/i.test(raw)) kinds.add('image');
    if (/\[video\]/i.test(raw)) kinds.add('video');
    if (/\[voice\]|\[record\]/i.test(raw)) kinds.add('voice');
    if (raw.replace(/\[(image|video|voice|record|face|marketface)\]/gi, '').replace(/\[CQ:[^\]]*\]/gi, '').trim()) kinds.add('text');
    const ids = collectReplyIds(event);
    if (ids.length && !replyTo) replyTo = ids[0];
  }
  if (native) {
    const mt = Number(native.msgType);
    if (mt === 5) kinds.add('file');
    if (!kinds.size && mt === 1) kinds.add('notice');
  }
  if (attachments && Array.isArray(attachments.media)) {
    for (const x of attachments.media) {
      if (x && x.kind === 'video') kinds.add('video');
      if (x && x.kind === 'image') kinds.add('image');
    }
  }
  const order = ['recall', 'poke', 'notice', 'card', 'forward', 'file', 'voice', 'video', 'image', 'marketface', 'reply', 'face', 'text'];
  let kind = 'unknown';
  for (const k of order) {
    if (k === 'reply') continue;
    if (kinds.has(k)) { kind = k; break; }
  }
  if ((kind === 'unknown' || kind === 'text' || kind === 'face') && kinds.has('reply')) kind = 'reply';
  if (!summary) {
    if (kind === 'image' || kind === 'marketface') summary = '[图片]';
    else if (kind === 'video') summary = '[视频]';
    else if (kind === 'voice') summary = '[语音]';
    else if (kind === 'card') summary = '[卡片消息]';
    else if (kind === 'file') summary = '[文件]';
  }
  return { kind, summary, replyTo, kinds: Array.from(kinds) };
}

function decorateMedia(att) {
  const out = { media: [], files: (att && att.files) || [], links: (att && att.links) || [] };
  for (const x of ((att && att.media) || [])) {
    if (!x || typeof x !== 'object') { out.media.push(x); continue; }
    const copy = Object.assign({}, x);
    const cached = (x.status === 'saved' || x.status === 'saved_preview') && !!x.local_path;
    copy.cached = cached;
    if (cached) {
      try { if (!fs.existsSync(x.local_path)) copy.cached = false; } catch (_) {}
    }
    out.media.push(copy);
  }
  return out;
}

function mediaUsable(att) {
  const m = (att && att.media) || [];
  return m.some((x) => x && (x.status === 'saved' || x.status === 'saved_preview') && x.local_path);
}

let delivered = {};

function loadDelivered() {
  const obj = loadJsonFile(DELIVERED_PATH, {});
  delivered = (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  pruneDelivered();
}

function pruneDelivered() {
  const cfg = readConfig();
  const cutoff = Date.now() - cfg.dedupeDays * 86400000;
  for (const [id, v] of Object.entries(delivered)) {
    if (!v || !v.at || v.at < cutoff) delete delivered[id];
  }
}

let deliveredSaveTimer = null;
function saveDeliveredSoon() {
  if (deliveredSaveTimer) return;
  deliveredSaveTimer = setTimeout(() => {
    deliveredSaveTimer = null;
    pruneDelivered();
    writeJsonAtomic(DELIVERED_PATH, delivered);
  }, 300);
}

function saveDeliveredNow() {
  if (deliveredSaveTimer) { clearTimeout(deliveredSaveTimer); deliveredSaveTimer = null; }
  pruneDelivered();
  writeJsonAtomic(DELIVERED_PATH, delivered);
}

let pending = [];
let sending = false;

function loadPending() {
  const arr = loadJsonFile(PENDING_PATH, []);
  pending = Array.isArray(arr) ? arr : [];
}

function savePending() {
  writeJsonAtomic(PENDING_PATH, pending);
}

function markDelivered(ids, ok) {
  const now = Date.now();
  for (const it of ids || []) {
    if (!it || !it.id) continue;
    const prev = delivered[it.id] || {};
    delivered[it.id] = {
      at: prev.at || now,
      ok: ok || !!prev.ok,
      kind: it.kind || prev.kind || '',
      m: prev.m || (it.media ? 1 : 0),
      mu: prev.mu || 0,
    };
    if (it.mediaUpdate) delivered[it.id].mu = 1;
  }
  saveDeliveredSoon();
}

async function sendNow(item) {
  const cfg = readConfig();
  const guardWhy = item ? ownerFilterBlocksPayload(item.payload, cfg._raw) : '';
  if (guardWhy) return { ok: false, status: 0, error: guardWhy, guarded: true, guardReason: guardWhy };
  try {
    applyRecallsToPayload(item.payload);
    if (item.payload && Array.isArray(item.payload.messages) && Array.isArray(item.ids)) {
      for (const e of item.payload.messages) {
        if (!e || !e.recalled) continue;
        const it = item.ids.find((x) => x && String(x.id) === String(e.message_id));
        if (it) it.recallMarked = true;
      }
    }
  } catch (err) { log('WARN', 'recall mark failed: ' + (err && err.message ? err.message : 'error')); }
  if (!isHttpUrl(cfg.webhookUrl)) return { ok: false, status: 0, error: 'webhook not configured' };
  try {
    const t0 = Date.now();
    const status = await postJson(cfg.webhookUrl, item.payload, cfg.webhookTimeoutMs, authorizationHeader(cfg.webhookAuthorization));
    const ok = status >= 200 && status < 300;
    return { ok, status, postMs: Date.now() - t0, error: ok ? '' : 'http ' + status };
  } catch (err) {
    return { ok: false, status: 0, error: err && err.message ? err.message : 'error' };
  }
}

function scheduleQueue(ms) {
  if (stopped) return;
  if (queueTimer) clearTimeout(queueTimer);
  queueTimer = setTimeout(() => { queueTimer = null; drainQueue().catch(() => {}); }, Math.max(0, ms));
}

async function drainQueue() {
  if (sending || stopped) return;
  sending = true;
  try {
    const cfg = readConfig();
    const now = Date.now();
    const before = pending.length;
    pending = pending.filter((p) => now - p.createdAt < cfg.pendingMaxAgeMs);
    if (pending.length !== before) {
      log('WARN', 'pending queue dropped ' + (before - pending.length) + ' expired item(s)');
      savePending();
    }
    pending.sort((a, b) => a.createdAt - b.createdAt);
    for (const item of pending.slice()) {
      const pendingGuardWhy = ownerFilterBlocksPayload(item.payload, readConfig()._raw);
      if (pendingGuardWhy) {
        pending = pending.filter((p) => p !== item);
        savePending();
        log('INFO', pendingGuardWhy + ', pending item dropped ' + item.label);
        continue;
      }
      if (item.nextAt > Date.now()) continue;
      const r = await sendNow(item);
      if (r.guarded) {
        pending = pending.filter((p) => p !== item);
        savePending();
        log('INFO', (r.guardReason || 'quota guard') + ', pending item dropped ' + item.label);
        continue;
      }
      if (r.ok) {
        pending = pending.filter((p) => p !== item);
        savePending();
        markDelivered(item.ids, true);
        afterDelivered(item.ids);
        log('INFO', 'webhook delivered after retry status=' + r.status + ' attempts=' + (item.attempts + 1) + ' ' + item.label);
      } else {
        item.attempts += 1;
        const delays = cfg.webhookRetryDelaysMs;
        const wait = delays[Math.min(item.attempts - 1, delays.length - 1)];
        item.nextAt = Date.now() + wait;
        savePending();
        log('ERROR', 'webhook retry failed (' + r.error + ') attempts=' + item.attempts + ' next_in_ms=' + wait + ' ' + item.label);
      }
    }
  } finally {
    sending = false;
    if (pending.length) {
      const next = Math.min(...pending.map((p) => p.nextAt));
      scheduleQueue(Math.max(500, next - Date.now()));
    }
  }
}

async function postPayload(payload, label, ids) {
  const cfg = readConfig();
  const postGuardWhy = ownerFilterBlocksPayload(payload, cfg._raw);
  if (postGuardWhy) {
    log('INFO', postGuardWhy + ', not forwarded ' + label);
    return;
  }
  if (!isHttpUrl(cfg.webhookUrl)) {
    if (!webhookMissingLogged) {
      log('INFO', 'webhookUrl is not configured yet; staying connected and skipping delivery until config.json is updated');
      webhookMissingLogged = true;
    }
    return;
  }
  webhookMissingLogged = false;
  const item = { qid: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), payload, label, ids, attempts: 0, nextAt: 0, createdAt: Date.now() };
  if (pending.length) {
    item.nextAt = Date.now();
    pending.push(item);
    if (pending.length > cfg.pendingMaxItems) pending.shift();
    savePending();
    log('WARN', 'webhook queued behind ' + (pending.length - 1) + ' pending item(s) ' + label);
    scheduleQueue(0);
    return;
  }
  const r = await sendNow(item);
  if (r.ok) {
    markDelivered(ids, true);
    afterDelivered(ids);
    log('INFO', 'webhook posted status=' + r.status + ' post_ms=' + r.postMs + ' ' + label);
  } else {
    item.attempts = 1;
    const wait = cfg.webhookRetryDelaysMs[0];
    item.nextAt = Date.now() + wait;
    pending.push(item);
    savePending();
    markDelivered(ids, false);
    log('ERROR', 'webhook post failed: ' + r.error + ' queued_for_retry_in_ms=' + wait + ' ' + label);
    scheduleQueue(wait);
  }
}

let chatlog = null;
let chatlogTimer = null;

function loadChatlog() {
  if (!chatlog) chatlog = cs.readChatlog();
  return chatlog;
}

function saveChatlogNow() {
  if (chatlogTimer) { clearTimeout(chatlogTimer); chatlogTimer = null; }
  if (!chatlog) return;
  try { cs.writeJsonAtomic(cs.CHATLOG_FILE, chatlog); } catch (err) {
    log('WARN', 'chatlog write failed: ' + (err && err.message ? err.message : 'error'));
  }
}

function saveChatlogSoon() {
  if (chatlogTimer) return;
  chatlogTimer = setTimeout(() => { chatlogTimer = null; saveChatlogNow(); }, 1000);
  if (chatlogTimer && typeof chatlogTimer.unref === 'function') chatlogTimer.unref();
}

function chatEntryOf(event, self) {
  const id = msgIdOf(event);
  const text = event.message_type === 'group' ? groupPlainText(event) : (segmentText(event) || String(event.raw_message || ''));
  const sender = event.sender || {};
  const e = {
    id,
    seq: Number(event.message_seq) || 0,
    t: eventTimeMs(event) || Date.now(),
    uid: String(event.user_id != null ? event.user_id : (sender.user_id || '')),
    nick: String(sender.card || sender.nickname || ''),
    self: !!self,
    text: previewText(text, 60),
  };
  const r = collectReplyIds(event);
  if (r.length) e.reply_to = r[0];
  const ats = Array.from(collectAtTargets(event));
  if (ats.length) e.at = ats.slice(0, 5);
  if (!e.text) {
    const segs = asSegments(event.message).map((x) => x && x.type).filter(Boolean);
    if (segs.includes('image')) e.text = '[图片]';
    else if (segs.length) e.text = '[' + segs[0] + ']';
  }
  return e;
}

function recordChat(event, self, cfg) {
  if (!cfg.chatLogEnabled) return;
  try {
    const id = msgIdOf(event);
    if (!id) return;
    const cl = loadChatlog();
    const key = convKeyOf(event);
    let list = cl.chats[key];
    if (!list) { list = []; cl.chats[key] = list; }
    if (list.some((x) => x.id === id)) return;
    list.push(chatEntryOf(event, self));
    if (list.length > cfg.chatLogSize) list.splice(0, list.length - cfg.chatLogSize);
    if (self) { cl.selfSeen = cl.selfSeen || {}; cl.selfSeen[key] = true; }

    delete cl.chats[key]; cl.chats[key] = list;
    const keys = Object.keys(cl.chats);
    if (keys.length > cfg.chatLogMaxChats) for (const k of keys.slice(0, keys.length - cfg.chatLogMaxChats)) delete cl.chats[k];
    saveChatlogSoon();
  } catch (err) {
    log('WARN', 'chatlog record failed: ' + (err && err.message ? err.message : 'error'));
  }
}

const TRIGGER_OF_REASON = {
  'group-mention': 'at', 'group-reply-to-bot': 'reply-to-her', 'group-keyword': 'keyword', 'group-followup': 'followup',
};

function botMessagesInWindow(key, list) {
  const cl = loadChatlog();
  if (cl.selfSeen && cl.selfSeen[key]) return { count: list.filter((x) => x.self).length, source: 'chatlog' };
  if (!list.length) return { count: 0, source: 'none' };
  const since = list[0].t;
  const sends = cs.loadJson(cs.SENDS_FILE, {}) || {};
  const recs = sends.records || {};
  let n = 0;
  for (const k of Object.keys(recs)) {
    const r = recs[k];
    if (!r || r.chat !== key || !Array.isArray(r.bubbles)) continue;
    for (const b of r.bubbles) if (b && b.status === cs.STATUS.SUCCEEDED && Number(b.sent_at) >= since) n += 1;
  }
  return { count: n, source: 'sends' };
}

function groupHints(recs, cfg) {
  const last = recs[recs.length - 1];
  const ev = last.event;
  const key = convKeyOf(ev);
  const all = (loadChatlog().chats[key] || []);
  const list = all.slice(-cfg.groupHintWindow);
  const bot = botMessagesInWindow(key, list);
  const triggers = [];
  for (const r of recs) {
    let t = TRIGGER_OF_REASON[r.reason] || 'other';

    if (t === 'at' && cfg.groupAtAllPush === true) { const ats = collectAtTargets(r.event); if (!isSelfAt(ats)) t = 'at-all'; }
    if (!triggers.includes(t)) triggers.push(t);
  }
  const speakers = [];
  for (const r of recs) {
    const s = r.event.sender || {};
    const uid = String(r.event.user_id || '');
    if (!speakers.some((x) => x.user_id === uid)) speakers.push({ user_id: uid, nickname: s.nickname || '', card: s.card || '', is_owner: ownerOf(uid || senderIdOf(r.event)) });
  }
  const others = new Set(list.filter((x) => !x.self).map((x) => x.uid));
  let tail = 0;
  for (let i = all.length - 1; i >= 0 && all[i].self; i--) tail++;
  const lastText = String(last.text || '');
  const hints = {
    trigger: triggers.find((x) => x !== 'followup') || triggers[0] || 'other',
    triggers,
    keyword: recs.map((r) => matchedGroupKeyword(r.event, cfg)).find((k) => k) || '',
    speaker: speakers[speakers.length - 1] || null,
    speakers,
    has_owner: speakers.some((x) => x.is_owner),
    recent_window: list.length,
    recent_from_bot: bot.count,
    recent_from_bot_source: bot.source,
    recent_other_speakers: others.size,
    bot_consecutive_tail: tail,
    last_may_be_unfinished: cs.looksUnfinished(lastText),
    last_very_short: Array.from(lastText.replace(/\s+/g, '')).length <= 2,
  };
  const notes = [];
  if (hints.last_may_be_unfinished) notes.push('最后一句可能没说完，可以先等等后续再回（只是提示）。');
  if (bot.count >= 4 && bot.count > list.length / 2) notes.push('最近你说得比较多，优先让别人接话；被明确追问时照常回。');
  if (hints.trigger === 'keyword') notes.push('只是提到了你的名字，不一定在跟你说话，判断后再决定回不回。');
  if (hints.trigger === 'followup') notes.push('这是刚才找你的人的后续消息（没有再@你）。');
  if (hints.trigger === 'at-all') notes.push('这是@全体成员，不是单独找你。');
  hints.notes = notes;
  return hints;
}

function handledInfo(key) {
  const h = cs.readHandled()[key];
  return h ? { last_handled_id: String(h.through || ''), last_handled_at: h.at || 0, last_handled_by: h.by || '' } : null;
}

function ownerOf(id) {
  try { return cs.isOwner(id, readConfig()._raw); } catch (_) { return false; }
}

function senderIdOf(ev) {
  if (!ev) return '';
  if (ev.user_id != null && ev.user_id !== '') return ev.user_id;
  return ev.sender && ev.sender.user_id != null ? ev.sender.user_id : '';
}

const records = new Map();
const bursts = new Map();

function convKeyOf(event) {
  if (event.message_type === 'group') return 'group:' + String(event.group_id || '');
  return 'private:' + String(event.user_id || '');
}

function msgIdOf(event) {
  return String(event.message_id != null && event.message_id !== '' ? event.message_id : (event.msg_id_exact || ''));
}

function dedupeMediaTwins(att) {
  if (!att || !Array.isArray(att.media) || att.media.length < 2) return att;
  const savedNames = new Set();
  for (const x of att.media) {
    if (x && (x.status === 'saved' || x.status === 'saved_preview') && x.local_path) savedNames.add(String(x.name || ''));
  }
  if (!savedNames.size) return att;
  const kept = att.media.filter((x) => !(x && x.status === 'unavailable' && savedNames.has(String(x.name || ''))));
  if (kept.length === att.media.length) return att;
  return Object.assign({}, att, { media: kept });
}

async function collect(event, cfg) {
  try {
    return dedupeMediaTwins(await media.collectAttachmentsAsync(event, cfg));
  } catch (err) {
    log('WARN', 'attachment collect failed: ' + (err && err.message ? err.message : 'error'));
    return { media: [], files: [], links: [] };
  }
}

function buildText(event, native) {
  const raw = event.raw_message != null ? String(event.raw_message) : '';
  if (raw.trim()) return { text: raw, raw };
  const seg = segmentText(event);
  if (seg.trim()) return { text: seg, raw };
  const nt = native ? nativeText(native) : '';
  if (nt.trim()) return { text: nt, raw };
  return { text: '', raw };
}

function messageEntry(rec) {
  const ev = rec.event;
  const att = decorateMedia(rec.attachments);
  const e = {
    message_id: rec.id,
    time: ev.time || Math.floor(rec.receivedAt / 1000),
    user_id: ev.user_id,
    sender: ev.sender || { user_id: ev.user_id },
    event_kind: rec.kind,
    text: rec.text,
    raw_message: rec.rawText,
    summary: rec.summary || '',
    reply_to_id: rec.replyTo || '',
    replayed: !!rec.replayed,
    age_s: rec.ageS,
    is_owner: ownerOf(senderIdOf(ev)),
  };
  if (att.media && att.media.length) e.media = att.media;
  if (att.files && att.files.length) e.files = att.files;
  if (att.links && att.links.length) e.links = att.links;
  return e;
}

function buildBurstPayload(burst, recs, opts) {
  const last = recs[recs.length - 1];
  const ev = last.event;
  const entries = recs.map(messageEntry);
  const mergedText = entries.map((e) => e.text).filter((t) => String(t || '').length).join('\n');
  const mediaAll = [];
  const filesAll = [];
  const linksAll = [];
  for (const e of entries) {
    for (const x of e.media || []) mediaAll.push(Object.assign({ message_id: e.message_id }, x));
    for (const x of e.files || []) filesAll.push(Object.assign({ message_id: e.message_id }, x));
    for (const x of e.links || []) linksAll.push(x);
  }
  const payload = {
    source: SOURCE_NAME,
    message_type: ev.message_type || '',
    user_id: ev.user_id,
    sender: ev.sender || { user_id: ev.user_id },
    text: mergedText,
    raw_message: mergedText,
    message_id: last.id,
    time: ev.time || Math.floor(last.receivedAt / 1000),
  };
  if (ev.message_type === 'group' && ev.group_id != null && ev.group_id !== 0) payload.group_id = ev.group_id;
  if (mediaAll.length) payload.media = mediaAll;
  if (filesAll.length) payload.files = filesAll;
  if (linksAll.length) payload.links = linksAll;
  payload.event_kind = entries.length === 1 ? last.kind : 'burst';
  payload.summary = entries.length === 1 ? (last.summary || '') : entries.map((e) => e.summary || previewText(e.text, 30)).join(' | ');
  payload.reply_to_id = last.replyTo || '';
  payload.replayed = entries.every((e) => e.replayed);
  payload.age_s = Math.max.apply(null, entries.map((e) => e.age_s || 0));
  payload.burst_id = burst.id;
  payload.burst_count = entries.length;
  payload.message_ids = entries.map((e) => e.message_id);
  payload.messages = entries;
  payload.reason = last.reason;

  payload.is_owner = ownerOf(senderIdOf(ev));
  payload.has_owner = entries.some((e) => e.is_owner);
  if (opts && opts.mediaUpdate) payload.media_update = true;

  const cfg = readConfig();
  const key = convKeyOf(ev);
  payload.chat_key = key;
  payload.reasons = Array.from(new Set(recs.map((r) => r.reason)));
  const h = handledInfo(key);
  payload.last_handled_id = h ? h.last_handled_id : '';
  if (h) payload.last_handled_at = h.last_handled_at;
  if (ev.message_type === 'group') {
    payload.content_notice = cs.CONTENT_NOTICE;
    if (cfg.groupHintsEnabled) {
      try { payload.group_hints = groupHints(recs, cfg); } catch (err) { log('WARN', 'group hints failed: ' + (err && err.message)); }
    }
  }
  if (extrasHook) extrasHook.decoratePayload(payload, recs, cfg._raw, log);
  return payload;
}

function labelOf(payload) {
  return 'type=' + payload.message_type +
    (payload.group_id ? ' group_id=' + payload.group_id : '') +
    ' user_id=' + String(payload.user_id || '') +
    ' id=' + (payload.message_id || '') +
    ' kind=' + payload.event_kind +
    ' burst=' + payload.burst_id + '/' + payload.burst_count +
    (payload.replayed ? ' replayed=1 age_s=' + payload.age_s : '') +
    (payload.media_update ? ' media_update=1' : '') +
    ' text=' + previewText(payload.text);
}

function newBurstId() {
  burstSeq += 1;
  return Date.now().toString(36) + '-' + burstSeq;
}

function getBurst(convKey, key) {
  const k = key || convKey;
  let b = bursts.get(k);
  if (!b || b.flushed) {
    b = { id: newBurstId(), key: k, convKey, recs: [], ids: new Set(), firstAt: 0, lastAt: 0, timer: null, flushing: false, flushed: false };
    bursts.set(k, b);
  }
  return b;
}

function burstWindows(b, cfg) {
  if (cfg.burstMode === 'legacy') return { quiet: cfg.burstQuietMs, max: cfg.burstMaxMs };
  if (String(b.convKey).startsWith('group:')) return { quiet: cfg.groupBurstQuietMs, max: cfg.groupBurstMaxMs };
  return { quiet: cfg.privateBurstQuietMs, max: cfg.privateBurstMaxMs };
}

function openBurst(key) {
  const b = bursts.get(key);
  return b && !b.flushed && !b.flushing ? b : null;
}

function burstKeyOf(event, cfg) {
  const ck = convKeyOf(event);
  if (cfg.burstMode === 'legacy' || event.message_type !== 'group') return ck;
  const replies = collectReplyIds(event);
  if (replies.length) {
    for (const b of bursts.values()) {
      if (b.convKey === ck && !b.flushed && !b.flushing && replies.some((id) => b.ids.has(id))) return b.key;
    }
  }
  return ck + '|u' + String(event.user_id || '');
}

function armBurst(b) {
  const cfg = readConfig();
  if (b.timer) clearTimeout(b.timer);
  const now = Date.now();
  const w = burstWindows(b, cfg);
  const due = Math.min(b.lastAt + w.quiet, b.firstAt + w.max);
  b.timer = setTimeout(() => { b.timer = null; flushBurst(b).catch((err) => log('ERROR', 'burst flush failed: ' + (err && err.message))); }, Math.max(0, due - now));
}

async function addToBurst(rec) {
  const cfg = readConfig();
  const b = getBurst(rec.convKey, burstKeyOf(rec.event, cfg));
  if (!b.recs.length) b.firstAt = Date.now();
  b.recs.push(rec);
  if (rec.id) b.ids.add(rec.id);
  b.lastAt = Date.now();
  rec.burst = b;
  if (!cfg.burstEnabled) {
    if (b.timer) clearTimeout(b.timer);
    b.timer = null;
    await flushBurst(b);
    return;
  }
  armBurst(b);
}

async function flushBurst(b) {
  if (b.flushed || b.flushing) return;
  const cfg = readConfig();
  const unsettled = b.recs.filter((r) => !r.settled);
  if (unsettled.length) {
    const now = Date.now();
    const w = burstWindows(b, cfg);
    const limit = Math.min(b.lastAt + w.quiet, b.firstAt + w.max) + cfg.burstMediaWaitMs;
    if (now < limit) {
      if (b.timer) clearTimeout(b.timer);
      b.timer = setTimeout(() => { b.timer = null; flushBurst(b).catch(() => {}); }, 1000);
      return;
    }
    log('WARN', 'burst ' + b.id + ' media still unsettled after wait; sending anyway');
  }
  b.flushing = true;
  b.flushed = true;
  if (b.timer) { clearTimeout(b.timer); b.timer = null; }
  const recs = b.recs.slice();
  const burstCfgRaw = readConfig()._raw;
  let burstGuardWhy = '';
  for (const r of recs) {
    burstGuardWhy = ownerFilterBlocksEvent(r.event, burstCfgRaw);
    if (burstGuardWhy) break;
  }
  if (burstGuardWhy) {
    b.flushing = false;
    if (bursts.get(b.key) === b) bursts.delete(b.key);
    log('INFO', burstGuardWhy + ', burst not forwarded burst=' + b.id + ' conv=' + b.convKey + ' count=' + recs.length);
    return;
  }
  const payload = buildBurstPayload(b, recs);
  const ids = recs.map((r) => ({ id: r.id, kind: r.kind, media: mediaUsable(r.attachments) }));
  await postPayload(payload, labelOf(payload), ids);
  b.flushing = false;
  if (bursts.get(b.key) === b) bursts.delete(b.key);
  for (const r of recs) r.sentMediaOk = mediaUsable(r.attachments);
}

function scheduleMediaRetry(rec, attempt) {
  if (stopped) return;
  if (attempt >= MEDIA_RETRY_DELAYS_MS.length) {
    rec.settled = true;
    return;
  }
  const wait = MEDIA_RETRY_DELAYS_MS[attempt];
  rec.retryTimer = setTimeout(() => {
    rec.retryTimer = null;
    mediaRetry(rec, attempt + 1).catch((err) => log('ERROR', 'media retry failed: ' + (err && err.message ? err.message : 'error')));
  }, wait);
  log('INFO', 'media retry scheduled in ' + wait + 'ms id=' + rec.id + ' attempt=' + (attempt + 1));
}

async function mediaRetry(rec, attempt) {
  const cfg = readConfig();
  rec.attachments = await collect(rec.event, cfg);
  const stillPending = media.shouldRetryMedia(rec.attachments);
  if (stillPending && attempt < MEDIA_RETRY_DELAYS_MS.length) {
    scheduleMediaRetry(rec, attempt);
    return;
  }
  rec.settled = true;
  const b = rec.burst;
  if (b && !b.flushed) return;
  if (!mediaUsable(rec.attachments)) {
    log('INFO', 'media retry finished without file id=' + rec.id + ' attempts=' + attempt);
    return;
  }
  if (recallOf(rec.id)) {
    log('INFO', 'media update skipped (message recalled) id=' + rec.id);
    return;
  }
  const d = delivered[rec.id];
  if (d && d.mu) return;
  if (rec.sentMediaOk) return;
  const ub = { id: (b ? b.id : newBurstId()) };
  const payload = buildBurstPayload(ub, [rec], { mediaUpdate: true });
  if (d) d.mu = 1;
  rec.sentMediaOk = true;
  await postPayload(payload, labelOf(payload), [{ id: rec.id, kind: rec.kind, media: true, mediaUpdate: true }]);
}

async function handleIncoming(event, reason) {
  const cfg = readConfig();
  const id = msgIdOf(event);
  const now = Date.now();
  const evMs = eventTimeMs(event);
  const ageMs = evMs ? Math.max(0, now - evMs) : 0;
  const ageS = Math.round(ageMs / 1000);
  const replayed = ageMs > cfg.replayThresholdMs;

  if (id && records.has(id)) {
    log('INFO', 'duplicate event ignored (in flight) id=' + id);
    return;
  }
  if (id && delivered[id]) {
    log('INFO', 'duplicate ignored (already delivered) id=' + id + ' age_s=' + ageS + (replayed ? ' replayed=1' : ''));
    return;
  }

  const rec = {
    event, id, convKey: convKeyOf(event), reason, receivedAt: now, evMs, ageS, replayed,
    attachments: { media: [], files: [], links: [] }, kind: 'unknown', summary: '', replyTo: '',
    text: '', rawText: '', native: null, settled: true, attempts: 0, retryTimer: null, burst: null,
  };
  if (id) records.set(id, rec);
  rec.native = await findNative(id, cfg);
  rec.attachments = await collect(event, cfg);
  const c = classify(event, rec.native, rec.attachments);
  rec.kind = c.kind;
  rec.summary = c.summary;
  rec.replyTo = c.replyTo || nativeReplyId(rec.native);
  const t = buildText(event, rec.native);
  rec.text = t.text;
  rec.rawText = t.raw;
  if (!rec.text && rec.summary) rec.text = rec.summary;

  if (media.shouldRetryMedia(rec.attachments)) {
    rec.settled = false;
    scheduleMediaRetry(rec, 0);
  }
  if (id && recallOf(id)) rec.recalled = true;
  log('INFO', 'received id=' + id + ' kind=' + rec.kind + ' conv=' + rec.convKey + ' reason=' + reason +
    (replayed ? ' replayed=1 age_s=' + ageS : '') + ' text=' + previewText(rec.text));
  await addToBurst(rec);
  if (records.size > 2000) {
    const keys = Array.from(records.keys()).slice(0, 1000);
    for (const k of keys) {
      const r = records.get(k);
      if (r && r.burst && r.burst.flushed && r.settled) records.delete(k);
    }
  }
}

const QUOTA_GUARD_PATH = path.join(STATE_DIR, 'quota-guard.json');
let quotaGuardCache = null;
let quotaGuardMtime = -1;
function quotaGuardOn() {
  let mtime = -2;
  try { mtime = fs.statSync(QUOTA_GUARD_PATH).mtimeMs; } catch (_) { mtime = -2; }
  if (mtime !== quotaGuardMtime) {
    quotaGuardMtime = mtime;
    quotaGuardCache = mtime === -2 ? null : loadJsonFile(QUOTA_GUARD_PATH, null);
  }
  const g = quotaGuardCache;
  return !!(g && typeof g === 'object' && g.ownerOnly === true && typeof g.until === 'number' && Date.now() < g.until);
}

let ownerOnlyWarnKey = '';
function persistentOwnerOnlyOn(raw) {
  const st = cs.persistentOwnerOnlyStatus(raw);
  if (st.configured && !st.active) {
    const key = String(raw && raw.ownerUin != null ? raw.ownerUin : '') + '|' + (Array.isArray(raw && raw.ownerUins) ? raw.ownerUins.join(',') : '');
    if (ownerOnlyWarnKey !== key) {
      ownerOnlyWarnKey = key;
      log('WARN', 'ownerOnly is enabled in config.json, but ownerUin is missing or still example placeholder (' + cs.EXAMPLE_OWNER_UIN + '); persistent owner-only filter skipped until a valid ownerUin is configured');
    }
    return false;
  }
  ownerOnlyWarnKey = '';
  return st.active;
}

function activeOwnerFilterReason(raw) {
  if (quotaGuardOn()) return 'quota guard';
  if (persistentOwnerOnlyOn(raw)) return 'owner only';
  return '';
}

function ownerFilterBlocksEvent(event, raw) {
  const r = raw !== undefined ? raw : readConfig()._raw;
  const why = activeOwnerFilterReason(r);
  if (!why) return '';
  if (!event || event.message_type === 'group') return why;
  return cs.isOwner(senderIdOf(event), r) ? '' : why;
}

function ownerFilterBlocksPayload(payload, raw) {
  if (!payload) return '';
  const r = raw !== undefined ? raw : readConfig()._raw;
  const why = activeOwnerFilterReason(r);
  if (!why) return '';
  if (payload.message_type === 'group' || (payload.group_id != null && Number(payload.group_id) !== 0)) return why;
  if (payload.message_type !== 'private') return why;
  const list = Array.isArray(payload.messages) ? payload.messages : null;
  if (list && list.length) {
    return list.every((e) => e && cs.isOwner(e.user_id != null && e.user_id !== '' ? e.user_id : (e.sender && e.sender.user_id), r)) ? '' : why;
  }
  return (payload.is_owner === true || cs.isOwner(payload.user_id, r)) ? '' : why;
}

function quotaGuardBlocksEvent(event) {
  return !!ownerFilterBlocksEvent(event, readConfig()._raw);
}

function quotaGuardBlocksPayload(payload) {
  return !!ownerFilterBlocksPayload(payload, readConfig()._raw);
}

const NO_PAUSE = Object.freeze({ paused: false, scope: '', mode: 'both', send: false, push: false });
function pauseActive(raw) {
  const p = raw && typeof raw.pause === 'object' && raw.pause ? raw.pause : null;
  if (!p) return false;
  if (p.all === true) return true;
  return (Array.isArray(p.groups) && p.groups.length > 0) || (Array.isArray(p.privates) && p.privates.length > 0);
}

async function gate(event, reason, cfg) {
  const type = event.message_type === 'group' ? 'group' : 'private';
  const pi = pauseActive(cfg._raw) ? cs.pauseInfo(cfg._raw, type, type === 'group' ? event.group_id : event.user_id) : NO_PAUSE;
  if (pi.push) {
    log('INFO', 'paused (' + pi.scope + '), not forwarded id=' + msgIdOf(event) + ' conv=' + convKeyOf(event) + ' reason=' + reason);
    return;
  }
  const gateGuardWhy = ownerFilterBlocksEvent(event, cfg._raw);
  if (gateGuardWhy) {
    log('INFO', gateGuardWhy + ', not forwarded id=' + msgIdOf(event) + ' conv=' + convKeyOf(event) + ' reason=' + reason);
    return;
  }

  if (type === 'group' && followupsEnabled(cfg) && (reason === 'group-mention' || reason === 'group-reply-to-bot' || reason === 'group-keyword')) {
    try { startFollowup(followupKey(event), cfg, reason); } catch (err) { log('WARN', 'followup start failed: ' + (err && err.message)); }
  }
  await handleIncoming(event, reason);
}

const followups = new Map();
const FOLLOWUPS_FILE = path.join(STATE_DIR, 'followups.json');
let followupsLoaded = false;

function followupKey(event) { return convKeyOf(event) + '|u' + String(event.user_id || ''); }

function followupsEnabled(cfg) {
  return !!cfg && cfg.burstMode !== 'legacy' && !!cfg.groupFollowups && cfg.groupFollowupWindowMs > 0;
}

function loadFollowups() {
  if (followupsLoaded) return;
  followupsLoaded = true;
  const j = cs.loadJson(FOLLOWUPS_FILE, null);
  const now = Date.now();
  if (j && typeof j === 'object') for (const [k, v] of Object.entries(j)) if (v && Number(v.until) > now) followups.set(k, v);
}

function saveFollowups() {
  const now = Date.now();
  const out = {};
  for (const [k, v] of followups) { if (v.until > now) out[k] = v; else followups.delete(k); }
  try { cs.writeJsonAtomic(FOLLOWUPS_FILE, out); } catch (err) {
    log('WARN', 'followups write failed: ' + (err && err.message ? err.message : 'error'));
  }
}

function startFollowup(key, cfg, why) {
  const win = cfg.groupFollowupWindowMs;
  if (!(win > 0) || cfg.burstMode === 'legacy' || !cfg.groupFollowups) return;
  loadFollowups();
  const now = Date.now();
  followups.set(key, { since: now, until: now + win, why });
  saveFollowups();
  log('INFO', 'group followup window started key=' + key + ' window_ms=' + win + ' why=' + why);
}

function endFollowup(key, why) {
  if (!followupsEnabled(readConfig())) return;
  loadFollowups();
  if (followups.delete(key)) {
    saveFollowups();
    log('INFO', 'group followup window ended key=' + key + ' why=' + why);
  }
}

function followupActive(key) {
  if (!followupsEnabled(readConfig())) return false;
  loadFollowups();
  const v = followups.get(key);
  if (!v) return false;
  if (v.until <= Date.now()) { followups.delete(key); saveFollowups(); return false; }
  return true;
}

function noteSelfGroupMessage(event, cfg) {
  if (!(cfg.groupFollowupWindowMs > 0) || cfg.burstMode === 'legacy' || !cfg.groupFollowups) return;
  const ck = convKeyOf(event);
  const targets = new Set();
  const list = (loadChatlog().chats[ck] || []);
  for (const id of collectReplyIds(event)) {
    const e = list.find((x) => String(x.id) === String(id));
    if (e && e.uid && !e.self && !selfIds.has(String(e.uid))) targets.add(String(e.uid));
  }
  for (const q of collectAtTargets(event)) if (q !== 'all' && q !== '0' && !selfIds.has(q)) targets.add(q);
  for (const uid of targets) startFollowup(ck + '|u' + uid, cfg, 'our-reply-or-at');
}

function isGroupFollowup(event, cfg) {
  if (cfg.burstMode === 'legacy' || !cfg.groupFollowups) return false;
  const ck = convKeyOf(event);
  const fk = ck + '|u' + String(event.user_id || '');
  const inWindow = cfg.groupFollowupWindowMs > 0 && followupActive(fk);
  if (openBurst(fk) || inWindow) {

    if (cfg.groupFollowupEndOnMentionOther === true) {
      const ats = Array.from(collectAtTargets(event)).filter((x) => x !== 'all' && x !== '0');
      if (ats.length && !ats.some((x) => selfIds.has(x))) {
        if (inWindow) endFollowup(fk, 'addressed-someone-else');
        return false;
      }
    }
    return true;
  }
  const replies = collectReplyIds(event);
  if (!replies.length) return false;
  for (const b of bursts.values()) {
    if (b.convKey === ck && !b.flushed && !b.flushing && replies.some((id) => b.ids.has(id))) return true;
  }
  return false;
}

async function maybeForward(event, cfg) {
  if (!event || (event.post_type !== 'message' && event.post_type !== 'message_sent')) return;

  if (event.post_type === 'message_sent' || isSelfSender(event)) {
    rememberSelfMessage(event);

    if (event.message_type === 'group') {
      recordChat(event, true, cfg);
      try { noteSelfGroupMessage(event, cfg); } catch (err) { log('WARN', 'followup note failed: ' + (err && err.message)); }
    }
    return;
  }
  recordChat(event, false, cfg);
  if (extrasHook && cfg._raw && cfg._raw.slangLearningEnabled === true) extrasHook.onIncoming(event, msgIdOf(event), convKeyOf(event), false, cfg._raw, log);

  if (event.message_type === 'private') {
    await gate(event, 'private', cfg);
    return;
  }

  if (event.message_type === 'group') {
    if (isBotMentioned(event, cfg)) {
      await gate(event, 'group-mention', cfg);
      return;
    }
    if (await repliedToBot(event, cfg)) {
      await gate(event, 'group-reply-to-bot', cfg);
      return;
    }

    if (matchedGroupKeyword(event, cfg)) {
      await gate(event, 'group-keyword', cfg);
      return;
    }
    if (isGroupFollowup(event, cfg)) {
      await gate(event, 'group-followup', cfg);
      return;
    }
    return;
  }
}

let recalls = null;

function loadRecalls() {
  if (!recalls) recalls = cs.readRecalls();
  return recalls;
}

function saveRecallsNow() {
  if (!recalls) return;
  const cfg = readConfig();
  const cutoff = Date.now() - cfg.dedupeDays * 86400000;
  for (const [id, v] of Object.entries(recalls.ids)) if (!v || !v.at || v.at < cutoff) delete recalls.ids[id];
  try { cs.writeJsonAtomic(cs.RECALLS_FILE, recalls); } catch (err) {
    log('WARN', 'recalls write failed: ' + (err && err.message ? err.message : 'error'));
  }
}

function recallOf(id) {
  if (!id) return null;
  return loadRecalls().ids[String(id)] || null;
}

function fmtLocal(sec) {
  const n = Number(sec) || 0;
  if (!n) return '';
  const d = new Date(n * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function fmtHms(sec) {
  const s = fmtLocal(sec);
  return s ? s.slice(11) : '';
}

function recallConvKey(ev) {
  if (ev.notice_type === 'group_recall' || (ev.group_id != null && Number(ev.group_id) !== 0)) return 'group:' + String(ev.group_id || '');
  return 'private:' + String(ev.user_id || '');
}

function chatlogEntryOf(key, id) {
  const list = loadChatlog().chats[key] || [];
  return list.find((x) => x && String(x.id) === String(id)) || null;
}

function markChatlogRecalled(key, id, rc) {
  try {
    const e = chatlogEntryOf(key, id);
    if (!e) return false;
    e.recalled = true;
    e.recalled_at = rc.recall_time;
    if (rc.operator_id) e.recalled_by = String(rc.operator_id);
    saveChatlogSoon();
    return true;
  } catch (err) {
    log('WARN', 'chatlog recall mark failed: ' + (err && err.message ? err.message : 'error'));
    return false;
  }
}

function pendingItemsWith(id) {
  return pending.filter((p) => p && Array.isArray(p.ids) && p.ids.some((x) => x && String(x.id) === String(id)));
}

function applyRecallToEntry(e) {
  const rc = recallOf(e && e.message_id);
  if (!rc) return false;
  e.recalled = true;
  e.recalled_at = rc.recall_time;
  e.recalled_time = fmtLocal(rc.recall_time);
  if (rc.operator_id) e.recalled_by = rc.operator_id;
  return true;
}

function applyRecallsToPayload(payload) {
  if (!payload || !Array.isArray(payload.messages) || payload.event_kind === 'recall') return payload;
  let any = false;
  for (const e of payload.messages) if (applyRecallToEntry(e)) any = true;
  if (!any) return payload;
  const kept = payload.messages.filter((e) => !e.recalled);
  const gone = payload.messages.filter((e) => e.recalled);
  const merged = kept.map((e) => e.text).filter((t) => String(t || '').length).join('\n');
  payload.text = merged;
  payload.raw_message = merged;
  payload.recalled_ids = gone.map((e) => String(e.message_id));
  if (payload.burst_count > 1) payload.summary = kept.length ? kept.map((e) => e.summary || previewText(e.text, 30)).join(' | ') : '';
  payload.recall_notice = gone.map((e) =>
    '消息 ' + e.message_id + '「' + previewText(e.text || e.summary || '', 40) + '」已在 ' +
    (fmtHms(e.recalled_at) || '?') + ' 被撤回，不要按这条回复。').join(' ') +
    (kept.length ? '' : ' 本次推送里的消息都已撤回。');
  return payload;
}

function buildRecallNoticePayload(id, rc) {
  const isGroup = String(rc.chat || '').startsWith('group:');
  const target = String(rc.chat || '').split(':')[1] || '';
  const summary = previewText(rc.text || rc.summary || '', 60);
  const who = rc.operator_id ? String(rc.operator_id) + (rc.operator_nick ? '(' + rc.operator_nick + ')' : '') : (rc.operator_nick || '未知');
  const text = '【撤回】' + (isGroup ? '群 ' + target + ' 里' : '对方') + '撤回了一条消息' +
    (summary ? '：「' + summary + '」' : '') + '（原 message_id=' + id + '，撤回时间 ' + (fmtLocal(rc.recall_time) || '?') +
    '，操作人 ' + who + '）。这条不用再回复；如果已经按它回过，以撤回后的情况为准。';
  const payload = {
    source: SOURCE_NAME,
    post_type: 'notice',
    event_kind: 'recall',
    notice_type: rc.notice_type || (isGroup ? 'group_recall' : 'friend_recall'),
    message_type: isGroup ? 'group' : 'private',
    user_id: rc.user_id != null ? rc.user_id : (isGroup ? 0 : Number(target) || target),
    message_id: String(id),
    recalled_message_id: String(id),
    recalled_summary: summary,
    recall_time: rc.recall_time,
    recall_time_text: fmtLocal(rc.recall_time),
    time: rc.recall_time,
    operator_id: rc.operator_id || 0,
    operator_nick: rc.operator_nick || '',
    sender_id: rc.user_id != null ? rc.user_id : 0,
    is_owner: ownerOf(rc.user_id),
    operator_is_owner: ownerOf(rc.operator_id),
    chat_key: rc.chat,
    text,
    raw_message: text,
    reason: 'recall',
  };
  if (isGroup) payload.group_id = Number(target) || target;
  if (rc.wording) payload.recall_wording = rc.wording;
  if (isGroup) payload.content_notice = cs.CONTENT_NOTICE;
  return payload;
}

async function sendRecallNotice(id, rc, why) {
  const cfg = readConfig();
  const isGroup = String(rc.chat || '').startsWith('group:');
  const target = String(rc.chat || '').split(':')[1] || '';
  const pi = pauseActive(cfg._raw) ? cs.pauseInfo(cfg._raw, isGroup ? 'group' : 'private', target) : NO_PAUSE;
  const recallFilterWhy = activeOwnerFilterReason(cfg._raw);
  const guardBlocked = !!recallFilterWhy && (isGroup || !ownerOf(rc.user_id));
  if (pi.push || guardBlocked) {
    rc.notice = pi.push ? 'skipped_paused' : (recallFilterWhy === 'owner only' ? 'skipped_owner_only' : 'skipped_quota_guard');
    saveRecallsNow();
    log('INFO', 'recall notice skipped (' + (pi.push ? 'paused ' + pi.scope : recallFilterWhy) + ') id=' + id + ' chat=' + rc.chat);
    return;
  }
  rc.notice = 'sent';
  rc.notice_why = why;
  saveRecallsNow();
  const payload = buildRecallNoticePayload(id, rc);
  await postPayload(payload, 'type=' + payload.message_type + (isGroup ? ' group_id=' + target : '') +
    ' user_id=' + String(payload.user_id || '') + ' id=' + id + ' kind=recall notice=' + payload.notice_type +
    ' text=' + previewText(payload.text), []);
}

function afterDelivered(ids) {
  for (const it of ids || []) {
    if (!it || !it.id) continue;
    const rc = recallOf(it.id);
    if (!rc || rc.notice) continue;
    if (it.recallMarked) { rc.notice = 'marked_in_push'; saveRecallsNow(); continue; }
    rc.pushed = true;
    sendRecallNotice(it.id, rc, 'recalled_while_posting').catch((err) => log('ERROR', 'recall notice failed: ' + (err && err.message)));
  }
}

async function handleRecall(ev) {
  const id = String(ev.message_id != null && ev.message_id !== '' ? ev.message_id : (ev.msg_id_exact || ''));
  if (!id) { log('WARN', 'recall notice without message_id ignored'); return; }
  const store = loadRecalls();
  if (store.ids[id]) { log('INFO', 'duplicate recall ignored id=' + id); return; }
  const key = recallConvKey(ev);
  const recallTime = Number(ev.time) || Math.floor(Date.now() / 1000);
  const entry = chatlogEntryOf(key, id);
  const rec = records.get(id) || null;
  const rc = {
    at: Date.now(),
    chat: key,
    notice_type: String(ev.notice_type || ''),
    recall_time: recallTime,
    user_id: ev.user_id != null ? ev.user_id : 0,
    operator_id: Number(ev.operator_id) || 0,
    operator_nick: String(ev.operator_nick || ''),
    wording: String(ev.recall_wording || ''),
    text: rec ? previewText(rec.text || rec.summary || '', 80) : (entry ? String(entry.text || '') : ''),
    pushed: false,
    notice: '',
  };
  store.ids[id] = rc;
  const inLog = markChatlogRecalled(key, id, rc);
  if (rec) rec.recalled = true;

  const d = delivered[id];
  const pend = pendingItemsWith(id);
  let state;
  if (d && d.ok) state = 'pushed';
  else if (pend.length) state = 'queued';
  else if (rec && rec.burst && rec.burst.flushed) state = 'posting';
  else if (rec) state = 'waiting';
  else if (d) state = 'queued';
  else state = 'not_forwarded';
  rc.state = state;
  saveRecallsNow();
  log('INFO', 'recall id=' + id + ' notice=' + rc.notice_type + ' chat=' + key + ' state=' + state +
    ' operator=' + rc.operator_id + ' chatlog=' + (inLog ? 1 : 0) + ' text=' + previewText(rc.text));

  if (state === 'pushed') {
    rc.pushed = true;
    await sendRecallNotice(id, rc, 'already_pushed');
  } else if (state === 'queued') {

    rc.notice = 'marked_in_push';
    saveRecallsNow();
  } else if (state === 'waiting') {
    rc.notice = 'marked_in_push';
    saveRecallsNow();
  }

}

function handleFrame(raw) {
  let data;
  try { data = JSON.parse(raw); } catch (_) {
    log('WARN', 'non-JSON WebSocket frame ignored');
    return;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  if (data.post_type === 'notice') {
    if (data.notice_type === 'friend_recall' || data.notice_type === 'group_recall') {
      handleRecall(data).catch((err) => {
        log('ERROR', 'recall handling error: ' + (err && err.stack ? err.stack : err));
      });
    }
    return;
  }
  if (data.post_type !== 'message' && data.post_type !== 'message_sent') return;
  const cfg = readConfig();
  maybeForward(data, cfg).catch((err) => {
    log('ERROR', 'forward error: ' + (err && err.stack ? err.stack : err));
  });
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(cfg) {
  if (stopped) return;
  clearReconnect();
  if (!backoffMs) backoffMs = cfg.reconnectInitialMs;
  else backoffMs = Math.min(cfg.reconnectMaxMs, backoffMs * 2);
  const wait = backoffMs;
  log('INFO', 'reconnecting in ' + wait + 'ms');
  reconnectTimer = setTimeout(() => connect(), wait);
}

function checkIdle() {
  if (stopped || !socket || !lastFrameAt) return;
  const ws = socket;
  if (ws.readyState !== 1) return;
  const idle = Date.now() - lastFrameAt;
  if (idle < WS_IDLE_LIMIT_MS) return;
  log('WARN', 'WebSocket idle for ' + idle + 'ms (no heartbeat), closing dead connection');
  lastFrameAt = Date.now();
  try { ws.close(); } catch (_) {}

  setTimeout(() => {
    if (!stopped && socket === ws) {
      socket = null;
      try { if (typeof ws.terminate === 'function') ws.terminate(); } catch (_) {}
      scheduleReconnect(readConfig());
    }
  }, 5000);
}

function connect() {
  if (stopped) return;
  const cfg = readConfig();
  if (typeof WebSocket !== 'function') {
    log('ERROR', 'this Node build has no built-in WebSocket; need Node 22+');
    process.exit(1);
  }
  if (socket) {
    try { socket.close(); } catch (_) {}
    socket = null;
  }
  const target = publicWsUrl(cfg);
  log('INFO', 'connecting to ' + target + (readWsToken(cfg) ? ' (auth=token file)' : ' (auth=none)'));
  let ws;
  try {
    ws = new WebSocket(connectWsUrl(cfg));
  } catch (err) {
    log('ERROR', 'WebSocket construct failed: ' + (err && err.message ? err.message : 'error'));
    scheduleReconnect(cfg);
    return;
  }
  socket = ws;
  ws.addEventListener('open', () => {
    backoffMs = 0;
    lastFrameAt = Date.now();
    log('INFO', 'WebSocket connected');
    const url = readConfig().webhookUrl;
    if (!isHttpUrl(url)) {
      log('INFO', 'webhookUrl is not configured yet; staying connected and skipping delivery until config.json is updated');
      webhookMissingLogged = true;
    } else {
      log('INFO', 'webhook configured at ' + safeUrlHint(url));
      webhookMissingLogged = false;
    }
  });
  ws.addEventListener('message', (ev) => {
    if (socket === ws) lastFrameAt = Date.now();
    const data = ev && ev.data != null ? ev.data : ev;
    if (typeof data === 'string') handleFrame(data);
    else if (Buffer.isBuffer(data)) handleFrame(data.toString('utf8'));
    else if (data && typeof data.toString === 'function') handleFrame(String(data));
  });
  ws.addEventListener('close', (ev) => {
    const code = ev && ev.code != null ? ev.code : '';
    log('WARN', 'WebSocket closed' + (code !== '' ? ' code=' + code : ''));
    if (socket === ws) socket = null;
    scheduleReconnect(readConfig());
  });
  ws.addEventListener('error', (ev) => {
    const msg = (ev && ev.message) || (ev && ev.error && ev.error.message) || 'socket error';
    log('WARN', 'WebSocket error: ' + msg);
  });
}

async function shutdown() {
  if (stopped) return;
  stopped = true;
  clearReconnect();
  for (const r of records.values()) {
    if (r.retryTimer) { try { clearTimeout(r.retryTimer); } catch (_) {} }
  }

  for (const b of bursts.values()) {
    if (b.timer) { clearTimeout(b.timer); b.timer = null; }
    if (!b.flushed && b.recs.length) {
      for (const r of b.recs) r.settled = true;
      try { await flushBurst(b); } catch (_) {}
    }
  }
  saveStateOnExit();
  if (mediaSweepTimer) {
    try { clearInterval(mediaSweepTimer); } catch (_) {}
    mediaSweepTimer = null;
  }
  if (idleTimer) {
    try { clearInterval(idleTimer); } catch (_) {}
    idleTimer = null;
  }
  if (socket) {
    try { socket.close(); } catch (_) {}
    socket = null;
  }
  log('INFO', 'forwarder stopped');
  setTimeout(() => process.exit(0), 300);
}

let booted = false;
function saveStateOnExit() {
  if (!booted) return;
  try { saveDeliveredNow(); } catch (_) {}
  try { savePending(); } catch (_) {}
  try { saveChatlogNow(); } catch (_) {}
  try { saveRecallsNow(); } catch (_) {}
  try { if (followupsLoaded && followupsEnabled(readConfig())) saveFollowups(); } catch (_) {}
}

process.on('SIGINT', () => { shutdown(); });
process.on('SIGTERM', () => { shutdown(); });
process.on('SIGBREAK', () => { shutdown(); });
process.on('exit', () => { saveStateOnExit(); });
process.on('uncaughtException', (err) => {
  log('ERROR', 'uncaught: ' + (err && err.stack ? err.stack : err));
});
process.on('unhandledRejection', (err) => {
  log('ERROR', 'unhandled rejection: ' + (err && err.stack ? err.stack : err));
});

function runMediaSweep(reason) {
  try {
    const res = media.runScheduledSweep(readConfig());
    const n = (res.deletedViewed || 0) + (res.deletedAged || 0) + (res.deletedCap || 0);
    if (res.evening || n) {
      log('INFO', 'media sweep ' + (res.evening ? 'evening' : reason) + ' deletedViewed=' + (res.deletedViewed || 0) + ' deletedAged=' + (res.deletedAged || 0) + ' deletedCap=' + (res.deletedCap || 0));
    }
  } catch (err) {
    log('WARN', 'media sweep failed: ' + (err && err.message ? err.message : 'error'));
  }
}

function seedDeliveredFromLogs() {

  if (fs.existsSync(DELIVERED_PATH)) return;
  const cfg = readConfig();
  const cutoff = Date.now() - cfg.dedupeDays * 86400000;
  let n = 0;
  let files = [];
  try { files = fs.readdirSync(LOG_DIR).filter((f) => /^bridge-\d{4}-\d{2}-\d{2}\.log$/.test(f)); } catch (_) {}
  for (const f of files) {
    let txt = '';
    try { txt = fs.readFileSync(path.join(LOG_DIR, f), 'utf8'); } catch (_) { continue; }
    for (const line of txt.split(/\r?\n/)) {
      if (!/webhook posted status=2\d\d/.test(line)) continue;
      const tm = /^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/.exec(line);
      const im = / id=(\d+)/.exec(line);
      if (!tm || !im) continue;
      const at = new Date(tm[1] + 'T' + tm[2]).getTime();
      if (!Number.isFinite(at) || at < cutoff) continue;
      const saved = /media_saved=(\d+)/.exec(line);
      const prev = delivered[im[1]];
      delivered[im[1]] = { at: prev ? prev.at : at, ok: true, kind: prev ? prev.kind : '', m: (prev && prev.m) || (saved && Number(saved[1]) > 0 ? 1 : 0), mu: 0, seeded: 1 };
      n++;
    }
  }
  saveDeliveredNow();
  log('INFO', 'delivered store seeded from logs entries=' + n + ' ids=' + Object.keys(delivered).length);
}

function main() {
  if (extrasHook) extrasHook.startSlangMiner(() => readConfig()._raw, log);
  ensureLogDir();
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); } catch (_) {}
  const boot = readConfig();
  try {
    const limits = media.mediaLimits(boot);
    fs.mkdirSync(limits.inboxDir, { recursive: true });
    fs.mkdirSync(limits.keepDir, { recursive: true });
    runMediaSweep('startup');
    mediaSweepTimer = setInterval(() => runMediaSweep('interval'), limits.sweepIntervalMs);
    if (mediaSweepTimer && typeof mediaSweepTimer.unref === 'function') mediaSweepTimer.unref();
  } catch (_) {}
  loadDelivered();
  seedDeliveredFromLogs();

  try {
    const cl = loadChatlog();
    for (const k of Object.keys(cl.chats || {})) for (const e of cl.chats[k]) if (e && e.self && e.id) selfMsgCache.add(String(e.id));
    while (selfMsgCache.size > SELF_CACHE_LIMIT) selfMsgCache.delete(selfMsgCache.values().next().value);
  } catch (_) {}
  loadPending();
  loadRecalls();
  booted = true;
  idleTimer = setInterval(checkIdle, WS_IDLE_CHECK_MS);
  if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
  log('INFO', 'bridge webhook forwarder starting, selfUin=' + boot.selfUin + ' delivered_ids=' + Object.keys(delivered).length + ' pending=' + pending.length +
    ' burst=' + (boot.burstEnabled ? (boot.burstMode === 'legacy' ? 'legacy ' + boot.burstQuietMs + '/' + boot.burstMaxMs + 'ms'
      : 'related group ' + boot.groupBurstQuietMs + '/' + boot.groupBurstMaxMs + 'ms private ' + boot.privateBurstQuietMs + '/' + boot.privateBurstMaxMs + 'ms') : 'off') +
    ' chatlog=' + (boot.chatLogEnabled ? boot.chatLogSize : 'off'));
  if (pending.length) scheduleQueue(1000);
  connect();
}

if (require.main === module) main();

module.exports = {
  classify, nativeText, segmentText, buildBurstPayload, groupPlainText, matchedGroupKeyword, maybeForward, isBotMentioned,

  chatEntryOf, recordChat, groupHints, burstKeyOf, burstWindows, isGroupFollowup, getBurst, startFollowup, followupActive, endFollowup, _followups: followups, readConfig,
  handleRecall, applyRecallsToPayload, buildRecallNoticePayload, recallOf, _recalls: () => recalls, _pending: () => pending,
  _bursts: bursts, _setChatlog: (c) => { chatlog = c; }, _getChatlog: () => chatlog,
};
