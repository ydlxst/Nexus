'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const cs = require('./chatstate');

const BRIDGE_ROOT = path.resolve(__dirname, '..');
const INSTALL_ROOT = path.resolve(BRIDGE_ROOT, '..');
const CONFIG_PATH = path.join(BRIDGE_ROOT, 'config.json');
const DEFAULT_TOKEN_FILE = path.join(INSTALL_ROOT, 'js', 'ws_token.txt');
const STATE_DIR = path.join(BRIDGE_ROOT, 'state');
const LAST_SEND_FILE = path.join(STATE_DIR, 'last-send.json');
const DEFAULT_MIN_INTERVAL_MS = 2000;
const MAX_BUBBLES = 3;
const S = cs.STATUS;

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

function readConfig() {
  const raw = loadJson(CONFIG_PATH, {}) || {};
  const min = Number(raw.sendMinIntervalMs);
  return {
    engineHttpUrl: String(raw.engineHttpUrl || 'http://127.0.0.1:3902').trim().replace(/\/+$/, '') || 'http://127.0.0.1:3902',
    engineWsUrl: String(raw.engineWsUrl || 'ws://127.0.0.1:3902/').trim() || 'ws://127.0.0.1:3902/',
    wsTokenFile: String(raw.wsTokenFile || DEFAULT_TOKEN_FILE).trim() || DEFAULT_TOKEN_FILE,
    sendMinIntervalMs: Number.isFinite(min) && min >= 0 ? min : DEFAULT_MIN_INTERVAL_MS,
    selfUin: String(raw.selfUin || raw.self_uin || '10001').trim(),
    groupKeywords: Array.isArray(raw.groupKeywords) ? raw.groupKeywords.map((k) => String(k || '').trim()).filter(Boolean) : ['助手'],
    quoteMode: raw.quoteMode === 'segment' ? 'segment' : 'text',
    atMode: raw.atMode === 'segment' ? 'segment' : 'text',
    staleCheckScope: raw.staleCheckScope === 'all' ? 'all' : 'related',
    sendRecordDays: Number(raw.sendRecordDays) > 0 ? Number(raw.sendRecordDays) : 7,
    historyTimeoutMs: Number(raw.historyTimeoutMs) > 0 ? Number(raw.historyTimeoutMs) : 6000,
    caps: cs.capabilities(raw),
    raw,
  };
}

function readToken(cfg) {
  const files = [];
  if (cfg && cfg.wsTokenFile) files.push(cfg.wsTokenFile);
  files.push(DEFAULT_TOKEN_FILE);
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

function usage(code) {
  process.stderr.write(
    'usage: node send-private.js [user_id] <message>  (omit user_id / --to to default to config ownerUin)\n' +
    '   or: node send-private.js [--to <qq> | --group <group_id>] [--file <utf8.txt>] [--image <path>]... [--sticker <path>]... [--as-sticker] [--dry-run] [--min-interval <ms>]\n' +
    '         [--reply-to-msg <id>] [--client-id <key>] [--bubble <text>]... [--split] [--quote <id>] [--at <qq>] [--force] [message...]\n' +
    '         [--voice <tencent-silk-path>] [--duration <sec>] [--wave <15 ints, comma separated>]  (voice first, then --bubble / message as text)\n' +
    '   or: node send-private.js --mark-read (--to <qq> | --group <id>) --through <message_id>\n' +
    '   or: node send-private.js --recent <n> (--to <qq> | --group <id>)\n' +
    '   or: node send-private.js --verify --client-id <key>\n'
  );
  process.exit(code);
}

function parseArgs(argv) {
  const out = {
    to: '', group: '', file: '', images: [], asSticker: false, dryRun: false, minInterval: null, words: [],
    replyTo: '', staleScope: '', clientId: '', bubbles: [], split: false, quote: '', ats: [], force: false,
    markRead: false, through: '', recent: 0, verify: false, selftest: false,
    voice: '', duration: '', wave: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') usage(0);
    else if (a === '--to' || a === '--user') out.to = String(argv[++i] || '').trim();
    else if (a === '--group') out.group = String(argv[++i] || '').trim();
    else if (a === '--file') out.file = String(argv[++i] || '').trim();
    else if (a === '--image') out.images.push({ path: String(argv[++i] || '').trim(), sticker: false });
    else if (a === '--sticker') out.images.push({ path: String(argv[++i] || '').trim(), sticker: true });
    else if (a === '--as-sticker') out.asSticker = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--min-interval') out.minInterval = Number(argv[++i]);
    else if (a === '--reply-to-msg' || a === '--since') out.replyTo = String(argv[++i] || '').trim();
    else if (a === '--stale-scope') out.staleScope = String(argv[++i] || '').trim();
    else if (a === '--client-id') out.clientId = String(argv[++i] || '').trim();
    else if (a === '--bubble') out.bubbles.push(String(argv[++i] || ''));
    else if (a === '--split') out.split = true;
    else if (a === '--quote') out.quote = String(argv[++i] || '').trim();
    else if (a === '--at') out.ats.push(String(argv[++i] || '').trim());
    else if (a === '--force') out.force = true;
    else if (a === '--mark-read') out.markRead = true;
    else if (a === '--through') out.through = String(argv[++i] || '').trim();
    else if (a === '--recent') out.recent = Number(argv[++i]) || 10;
    else if (a === '--verify') out.verify = true;
    else if (a === '--selftest' || a === '--self-test') out.selftest = true;
    else if (a === '--voice') out.voice = String(argv[++i] || '').trim();
    else if (a === '--duration') out.duration = String(argv[++i] || '').trim();
    else if (a === '--wave') out.wave = String(argv[++i] || '').trim();
    else if (a === '--from-engine') out.fromEngine = true;
    else if (a === '--engine-preview') out.enginePreview = true;
    else if (a === '--quote-mode') out.quoteMode = String(argv[++i] || '').trim();
    else if (a === '--at-mode') out.atMode = String(argv[++i] || '').trim();
    else out.words.push(a);
  }
  if (out.asSticker) for (const im of out.images) im.sticker = true;
  return out;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function postAction(engineHttpUrl, token, action, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(engineHttpUrl + '/' + action); } catch (err) { const e = new Error('bad engine'); e.phase = 'connect'; reject(e); return; }
    if (token && !parsed.searchParams.get('access_token')) {
      parsed.searchParams.set('access_token', token);
    }
    const payload = Buffer.from(JSON.stringify(params || {}), 'utf8');
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.length,
    };
    if (token) headers.Authorization = 'Bearer ' + token;
    let connected = false;
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode || 0, json });
      });
      res.on('error', (err) => { err.phase = 'after_request'; reject(err); });
    });
    req.on('socket', (sock) => {
      if (sock.connecting === false) connected = true;
      else sock.once('connect', () => { connected = true; });
    });
    req.setTimeout(timeoutMs || 35000, () => req.destroy(new Error('timeout')));
    req.on('error', (err) => { err.phase = connected ? 'after_request' : 'connect'; reject(err); });
    req.write(payload);
    req.end();
  });
}

function isOk(status, json) {
  return !!(json && (json.status === 'ok' || json.retcode === 0) && status >= 200 && status < 300);
}

function printResult(status, json, errName, extra, okOverride) {
  const retcode = json && json.retcode != null ? json.retcode : '';
  const ok = typeof okOverride === 'boolean' ? okOverride : isOk(status, json);
  let line = 'http=' + status + ' retcode=' + retcode + ' ok=' + ok;
  if (extra) line += ' ' + extra;
  if (errName) line += ' error=' + errName;
  process.stdout.write(line + '\n');
  return ok;
}

async function waitForSlot(minInterval) {
  if (!(minInterval > 0)) return 0;
  const t0 = Date.now();
  for (;;) {
    const now = Date.now();
    const st = loadJson(LAST_SEND_FILE, {}) || {};
    const last = Number(st.lastSendAt) || 0;
    const wait = last + minInterval - now;
    if (wait <= 0) {
      try {
        fs.mkdirSync(STATE_DIR, { recursive: true });
        fs.writeFileSync(LAST_SEND_FILE, JSON.stringify({ lastSendAt: now }), 'utf8');
      } catch (_) {}
      return now - t0;
    }
    await sleep(Math.min(wait, 5000));
    if (Date.now() - t0 > 120000) return Date.now() - t0;
  }
}

let recalledCache = null;
function recalledIds() {
  if (!recalledCache) recalledCache = cs.readRecalls().ids || {};
  return recalledCache;
}

function ownerMark(uid, cfg) {
  return cs.isOwner(uid, cfg && cfg.raw) ? '[本人] ' : '';
}

const NO_PAUSE = Object.freeze({ paused: false, scope: '', mode: 'both', send: false, push: false });
function pauseActive(raw) {
  const p = raw && typeof raw.pause === 'object' && raw.pause ? raw.pause : null;
  if (!p) return false;
  if (p.all === true) return true;
  return (Array.isArray(p.groups) && p.groups.length > 0) || (Array.isArray(p.privates) && p.privates.length > 0);
}

function groupLimitCheck(targetType, target) {
  if (targetType !== 'group') return { enabled: false, limited: false };

  const raw = readConfig().raw;
  const lim = cs.groupSendLimitConfig(raw, target);
  if (!lim.enabled) return { enabled: false, limited: false, group_id: String(target), perHour: lim.perHour, perDay: lim.perDay, limit_source: lim.source };
  return cs.groupSendLimitCheck(raw, target, loadSends(), Date.now());
}
function limitExtra(l) {
  return 'status=RATE_LIMITED group_id=' + l.group_id + ' limit_window=' + l.window + ' sent=' + l.sent + ' limit=' + l.limit +
    ' hour_sent=' + l.hour_sent + ' per_hour=' + l.perHour + ' day_sent=' + l.day_sent + ' per_day=' + l.perDay +
    ' day=' + l.day + ' limit_source=' + l.limit_source;
}

function recallMark(x) {
  const rc = recalledIds()[String(x.id)];
  if (!rc && !x.recalled) return '';
  const at = Number((rc && rc.recall_time) || x.recalled_at) || 0;
  let s = ' [已撤回 recalled=true';
  if (at) {
    const d = new Date(at * 1000);
    s += ' recalled_at=' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }
  const by = (rc && rc.operator_id) || x.recalled_by;
  if (by) s += ' recalled_by=' + by;
  return s + ']';
}

function flatText(message, raw) {
  if (Array.isArray(message)) {
    return message.map((s) => {
      if (!s) return '';
      if (s.type === 'text') return String((s.data && s.data.text) || '');
      if (s.type === 'at') return '@' + String((s.data && (s.data.name || s.data.qq)) || '') + ' ';
      if (s.type === 'image') return '[图片]';
      if (s.type === 'record' || s.type === 'voice') return '[voice]';
      return '';
    }).join('');
  }
  if (typeof message === 'string' && message) return message;
  return String(raw || '');
}

function normEntry(m, selfUin) {
  const segs = Array.isArray(m.message) ? m.message : [];
  const reply = segs.find((s) => s && s.type === 'reply');
  const ats = segs.filter((s) => s && s.type === 'at').map((s) => String((s.data && s.data.qq) || ''));
  const sender = m.sender || {};
  const uid = String(m.user_id != null ? m.user_id : (sender.user_id || ''));
  return {
    id: String(m.message_id || m.msg_id_exact || ''),
    seq: Number(m.message_seq) || 0,
    t: (Number(m.time) || 0) * 1000,
    uid,
    nick: String(sender.card || sender.nickname || ''),
    self: uid === String(selfUin),
    text: flatText(m.message, m.raw_message),
    hasImage: segs.some((s) => s && s.type === 'image'),
    reply_to: reply && reply.data ? String(reply.data.id || '') : '',
    at: ats,
  };
}

function wsAction(cfg, token, action, params, timeoutMs) {
  return new Promise((resolve) => {
    if (typeof WebSocket !== 'function') { resolve(null); return; }
    let url;
    try { const u = new URL(cfg.engineWsUrl); if (token) u.searchParams.set('access_token', token); url = u.toString(); } catch (_) { resolve(null); return; }
    const echo = 'sp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    let done = false; let ws = null;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); try { if (ws) ws.close(); } catch (_) {} resolve(v); };
    const timer = setTimeout(() => finish(null), timeoutMs || 6000);
    try { ws = new WebSocket(url); } catch (_) { finish(null); return; }
    ws.addEventListener('open', () => { try { ws.send(JSON.stringify({ action, params, echo })); } catch (_) { finish(null); } });
    ws.addEventListener('message', (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
      let o = null;
      try { o = JSON.parse(text); } catch (_) { return; }
      if (o && o.echo === echo) finish(o);
    });
    ws.addEventListener('error', () => finish(null));
    ws.addEventListener('close', () => finish(null));
  });
}

async function engineQuery(cfg, token, action, params) {
  const viaWs = await wsAction(cfg, token, action, params, cfg.historyTimeoutMs);
  if (viaWs && viaWs.retcode === 0) return viaWs;
  try {
    const res = await postAction(cfg.engineHttpUrl, token, action, params, cfg.historyTimeoutMs);
    if (isOk(res.status, res.json)) return res.json;
  } catch (_) {}
  return viaWs;
}

async function fetchHistory(cfg, token, type, target, count) {
  let params;
  let action;
  if (type === 'group') { action = 'get_group_msg_history'; params = { group_id: String(target), count: count || 40 }; }
  else {
    const uid = cs.readUinUid()[String(target)];
    if (!uid) return null;
    action = 'get_friend_msg_history'; params = { user_id: uid, count: count || 40, message_type: 'private' };
  }
  const j = await engineQuery(cfg, token, action, params);
  if (!j || j.retcode !== 0 || !Array.isArray(j.data)) return null;
  return j.data.map((m) => normEntry(m, cfg.selfUin));
}

function chatlogList(type, target) {
  const cl = cs.readChatlog();
  return (cl.chats[cs.convKey(type, target)] || []).slice();
}

function orderKey(e) { return [Number(e.t) || 0, Number(e.seq) || 0]; }
function after(a, b) {
  if (a.seq && b.seq) return a.seq > b.seq;
  const ka = orderKey(a); const kb = orderKey(b);
  return ka[0] > kb[0] || (ka[0] === kb[0] && ka[1] > kb[1]);
}

function staleFilter(list, refId, opts) {
  const ref = list.find((x) => x.id === String(refId));
  if (!ref) return { found: false, fresh: [] };
  const selfIds = new Set(list.filter((x) => x.self).map((x) => x.id));
  const kws = (opts.keywords || []).map((k) => k.toLowerCase());
  const fresh = list.filter((x) => {
    if (x.self || x.id === ref.id || !after(x, ref)) return false;
    if (x.recalled || recalledIds()[x.id]) return false;
    if (opts.type !== 'group' || opts.scope === 'all') return true;
    if (x.uid === ref.uid) return true;
    if (Array.isArray(x.at) && x.at.includes(String(opts.selfUin))) return true;
    if (x.reply_to && (x.reply_to === ref.id || selfIds.has(x.reply_to) || (opts.extraIds || []).includes(x.reply_to))) return true;
    const t = String(x.text || '').toLowerCase();
    return kws.some((k) => k && t.includes(k));
  });
  return { found: true, fresh };
}

async function staleCheck(cfg, token, type, target, refId, scope, useEngine) {
  const opts = { type, scope, selfUin: cfg.selfUin, keywords: cfg.groupKeywords };
  let source = 'chatlog';
  let r = { found: false, fresh: [] };
  if (useEngine) {
    const hist = await fetchHistory(cfg, token, type, target, 40);
    if (hist && hist.length) { r = staleFilter(hist, refId, opts); source = 'engine'; }
  }
  if (!r.found) {
    const r2 = staleFilter(chatlogList(type, target), refId, opts);
    if (r2.found) { r = r2; source = 'chatlog'; }
  }
  return Object.assign({ source }, r);
}

function staleLines(fresh) {
  return fresh.slice(-8).map((x) => 'stale_msg id=' + x.id + ' from=' + x.uid + (x.nick ? '(' + x.nick + ')' : '') + ' text=' + String(x.text || '').replace(/\s+/g, ' ').slice(0, 40));
}

function loadSends() {
  const j = cs.loadJson(cs.SENDS_FILE, null);
  return j && j.records ? j : { records: {} };
}
function saveSends(j, days) {
  const cut = Date.now() - days * 86400000;
  for (const k of Object.keys(j.records)) if ((j.records[k].updated_at || 0) < cut) delete j.records[k];
  cs.writeJsonAtomic(cs.SENDS_FILE, j);
}
function updateRecord(cfg, id, fn) {
  return cs.withLock(cs.SENDS_FILE, () => {
    const j = loadSends();
    const r = fn(j.records[id] || null);
    if (r) { r.updated_at = Date.now(); j.records[id] = r; }
    saveSends(j, cfg.sendRecordDays);
    return r;
  });
}

function effectiveStatus(b) { return b.status === 'PENDING' ? S.UNKNOWN : b.status; }

function overallStatus(rec) {
  const st = rec.bubbles.map(effectiveStatus);
  if (st.includes(S.UNKNOWN)) return S.UNKNOWN;
  if (st.length && st.every((x) => x === S.SUCCEEDED)) return S.SUCCEEDED;
  if (st.includes(S.FAILED)) return S.FAILED;
  if (st.includes(S.CANCELLED)) return S.CANCELLED;
  return S.UNKNOWN;
}

function mayHaveSent(rec) {
  return rec.bubbles.some((b) => { const s = effectiveStatus(b); return s === S.SUCCEEDED || s === S.UNKNOWN; });
}

function norm(s) { return String(s || '').replace(/\s+/g, ''); }

async function verifyInHistory(cfg, token, type, target, bubble, startMs) {
  const hist = await fetchHistory(cfg, token, type, target, 40);
  if (!hist) return { checked: false, found: false };
  const want = norm(bubble.sent_text);
  const found = hist.find((x) => x.self && x.t >= startMs - 5000 &&
    (want ? norm(x.text).includes(want) || want.includes(norm(x.text)) && norm(x.text).length >= Math.min(4, want.length) : x.hasImage));
  return { checked: true, found: !!found, id: found ? found.id : '' };
}

function preview(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return Array.from(t).length > n ? Array.from(t).slice(0, n).join('') + '…' : t;
}

async function lookupMessage(cfg, token, type, target, id, allowEngine) {
  const fromLog = chatlogList(type, target).find((x) => x.id === String(id));
  if (fromLog) return fromLog;
  if (!allowEngine) return null;
  const hist = await fetchHistory(cfg, token, type, target, 40);
  const fromHist = hist && hist.find((x) => x.id === String(id));
  if (fromHist) return fromHist;
  try {
    const params = { message_id: String(id) };
    if (type === 'group') params.group_id = String(target);
    else { const uid = cs.readUinUid()[String(target)]; if (!uid) return null; params.user_id = uid; }
    const j = await engineQuery(cfg, token, 'get_msg', params);
    if (j && j.retcode === 0 && j.data) return normEntry(j.data, cfg.selfUin);
  } catch (_) {}
  return null;
}

function nickFor(type, target, qq) {
  const list = chatlogList(type, target);
  for (let i = list.length - 1; i >= 0; i--) if (list[i].uid === String(qq) && list[i].nick) return list[i].nick;
  return '';
}

function buildMessage(text, opts) {
  const segs = [];
  let prefix = '';
  if (opts.quote) {
    if (opts.quoteMode === 'segment') segs.push({ type: 'reply', data: { id: String(opts.quote.id) } });
    else prefix += '「回复 ' + (opts.quote.nick || opts.quote.uid || '') + '：' + preview(opts.quote.text || '', 14) + '」\n';
  }
  if (opts.at) {
    if (opts.atMode === 'segment') segs.push({ type: 'at', data: { qq: String(opts.at.qq) } });
    else prefix += '@' + (opts.at.nick || opts.at.qq) + ' ';
  }
  const body = prefix + String(text || '');
  const images = opts.images || [];
  if (!segs.length && !images.length) return { message: body, sent_text: body };
  if (body) segs.push({ type: 'text', data: { text: (segs.length && opts.atMode === 'segment' && opts.at ? ' ' : '') + body } });
  for (const img of images) {
    const p = typeof img === 'string' ? img : img.path;
    const data = { file: path.resolve(p) };
    if (img && typeof img === 'object' && img.sticker) data.sub_type = 1;
    segs.push({ type: 'image', data });
  }
  return { message: segs, sent_text: body };
}

function silkDurationSeconds(buf) {
  let i = 10;
  let frames = 0;
  while (i + 2 <= buf.length) {
    const len = buf.readInt16LE(i);
    if (len < 0) break;
    i += 2 + len;
    frames++;
  }
  return frames * 0.02;
}

function inspectVoice(a) {
  const file = path.resolve(a.voice);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return { error: 'voice_file_not_found' };
  const buf = fs.readFileSync(file);
  if (!(buf.length > 10 && buf[0] === 0x02 && buf.slice(1, 10).toString('latin1') === '#!SILK_V3')) return { error: 'voice_not_tencent_silk' };
  let duration;
  if (a.duration) {
    duration = Number(a.duration);
    if (!Number.isFinite(duration) || duration <= 0) return { error: 'voice_bad_duration' };
    duration = Math.max(1, Math.round(duration));
  } else {
    duration = Math.max(1, Math.round(silkDurationSeconds(buf)));
  }
  let wave = null;
  if (a.wave) {
    const parts = a.wave.split(',').map((x) => x.trim());
    if (parts.length !== 15 || parts.some((x) => !/^\d+$/.test(x))) return { error: 'voice_bad_wave' };
    wave = parts.map((x) => Math.max(0, Math.min(255, Number(x))));
  }
  const data = { file, duration };
  if (wave) data.waveAmplitudes = wave;
  return { file, md5: crypto.createHash('md5').update(buf).digest('hex'), fileSize: buf.length, duration, wave, message: [{ type: 'record', data }] };
}

function exitWith(code) { process.exit(code); }

function handledWrite(type, target, through, by) {
  const key = cs.convKey(type, target);
  cs.withLock(cs.HANDLED_FILE, () => {
    const h = cs.readHandled();
    h[key] = { through: String(through), at: Date.now(), by };
    cs.writeJsonAtomic(cs.HANDLED_FILE, h);
  });
  return key;
}

function resolveTarget(a, newStyle, cfgRaw) {
  let targetType = 'private';
  let target = '';
  let text = '';
  let usedDefaultOwner = false;
  if (!newStyle) {
    const first = String(a.words[0] || '').trim();
    if (/^\d+$/.test(first)) {
      target = first;
      text = a.words.slice(1).join(' ').trim();
    } else {
      const owner = cs.primaryOwnerUin(cfgRaw);
      if (!owner) return { targetType: 'private', target: '', text: a.words.join(' ').trim(), usedDefaultOwner: true, error: 'owner_uin_missing' };
      target = owner;
      text = a.words.join(' ').trim();
      usedDefaultOwner = true;
    }
  } else {
    if (a.group) {
      targetType = 'group';
      target = a.group;
      text = a.words.join(' ').trim();
    } else if (a.to) {
      target = a.to;
      text = a.words.join(' ').trim();
    } else {
      const first = String(a.words[0] || '').trim();
      if (/^\d{5,15}$/.test(first)) {
        target = first;
        text = a.words.slice(1).join(' ').trim();
      } else {
        const owner = cs.primaryOwnerUin(cfgRaw);
        if (!owner) return { targetType: 'private', target: '', text: a.words.join(' ').trim(), usedDefaultOwner: true, error: 'owner_uin_missing' };
        target = owner;
        text = a.words.join(' ').trim();
        usedDefaultOwner = true;
      }
    }
  }
  return { targetType, target, text, usedDefaultOwner, error: '' };
}

async function main(argv) {
  const args = argv.slice(2);
  if (!args.length) usage(1);
  const a = parseArgs(args);
  if (a.selftest) { const ok = await selftest(); process.exit(ok ? 0 : 1); }
  const newStyle = args.some((x) => /^--/.test(x));
  const cfg = readConfig();
  if (a.quoteMode === 'text' || a.quoteMode === 'segment') cfg.quoteMode = a.quoteMode;
  if (a.atMode === 'text' || a.atMode === 'segment') cfg.atMode = a.atMode;

  const resolved = resolveTarget(a, newStyle, cfg.raw);
  let targetType = resolved.targetType;
  let target = resolved.target;
  let text = resolved.text;
  if (newStyle && a.file) {
    try {
      text = fs.readFileSync(a.file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
    } catch (err) {
      printResult(0, null, 'file_unreadable');
      process.exit(1);
    }
  }

  if (a.verify) {
    if (!a.clientId) usage(1);
    const rec = loadSends().records[a.clientId];
    if (!rec) { process.stdout.write('http=0 retcode= ok=false status=NOT_FOUND client_id=' + a.clientId + '\n'); exitWith(1); }
    const token = readToken(cfg);
    let changed = false;
    for (const b of rec.bubbles) {
      if (effectiveStatus(b) !== S.UNKNOWN || !token) continue;
      const v = await verifyInHistory(cfg, token, rec.type, rec.target, b, b.started_at || rec.created_at);
      if (v.found) { b.status = S.SUCCEEDED; b.verified = 'history'; b.sent_at = b.sent_at || Date.now(); changed = true; }
    }
    if (changed) updateRecord(cfg, a.clientId, () => rec);
    const st = overallStatus(rec);
    process.stdout.write('http=0 retcode= ok=' + (st === S.SUCCEEDED) + ' status=' + st + ' client_id=' + a.clientId +
      ' bubbles=' + rec.bubbles.filter((b) => effectiveStatus(b) === S.SUCCEEDED).length + '/' + rec.bubbles.length + (changed ? ' verified=history' : '') + '\n');
    exitWith(st === S.SUCCEEDED ? 0 : 1);
  }

  if (resolved.error === 'owner_uin_missing') {
    process.stderr.write('error: no target QQ specified and ownerUin is not configured (or still example placeholder ' + cs.EXAMPLE_OWNER_UIN + ') in bridge/config.json; pass --to <qq> or set ownerUin\n');
    printResult(0, null, 'owner_uin_missing');
    process.exit(1);
  }
  if (!target || !/^\d+$/.test(target)) usage(1);

  if (a.recent && args.includes('--from-engine')) {
    const tok = readToken(cfg);
    const hist = await fetchHistory(cfg, tok, targetType, target, Math.min(40, Math.max(1, a.recent)));
    if (!hist) { process.stdout.write('http=0 retcode= ok=false error=history_unavailable\n'); exitWith(1); }
    process.stdout.write('chat=' + cs.convKey(targetType, target) + ' source=engine entries=' + hist.length + '\n');
    for (const x of hist.slice(-a.recent)) {
      const d = new Date(x.t);
      const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
      process.stdout.write(hh + ' id=' + x.id + ' ' + (x.self ? '[我]' : ownerMark(x.uid, cfg) + x.uid + (x.nick ? '(' + x.nick + ')' : '')) + (x.reply_to ? ' 回复=' + x.reply_to : '') + ': ' + preview(x.text, 40) + recallMark(x) + '\n');
    }
    exitWith(0);
  }
  if (a.recent) {
    const list = chatlogList(targetType, target).slice(-Math.min(50, Math.max(1, a.recent)));
    const h = cs.readHandled()[cs.convKey(targetType, target)];
    process.stdout.write('chat=' + cs.convKey(targetType, target) + ' entries=' + list.length + ' last_handled_id=' + (h ? h.through : '') + '\n');
    for (const x of list) {
      const d = new Date(x.t);
      const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
      process.stdout.write(hh + ' id=' + x.id + ' ' + (x.self ? '[我]' : ownerMark(x.uid, cfg) + x.uid + (x.nick ? '(' + x.nick + ')' : '')) +
        (x.reply_to ? ' 回复=' + x.reply_to : '') + ': ' + x.text + recallMark(x) + '\n');
    }
    exitWith(0);
  }

  if (a.markRead) {
    if (!cfg.caps.markRead) { process.stdout.write('http=0 retcode= ok=false status=DISABLED capability=markRead\n'); exitWith(4); }
    if (!a.through) usage(1);
    const key = a.dryRun ? cs.convKey(targetType, target) : handledWrite(targetType, target, a.through, 'mark-read');
    process.stdout.write('http=0 retcode= ok=true status=MARKED chat=' + key + ' through=' + a.through + (a.dryRun ? ' dry_run=true' : '') + '\n');
    exitWith(0);
  }

  for (const img of a.images) {
    const ip = img.path;
    if (!ip || !fs.existsSync(ip)) {
      printResult(0, null, 'image_not_found');
      process.exit(1);
    }
  }

  let bubbles;
  if (a.bubbles.length) bubbles = (text ? [text] : []).concat(a.bubbles.map((x) => String(x).replace(/\r\n/g, '\n').trim()).filter(Boolean));
  else if (a.split) bubbles = cs.splitBubbles(text);
  else bubbles = [text];
  if (!bubbles.length) bubbles = [''];
  let voiceInfo = null;
  if (a.voice) {
    voiceInfo = inspectVoice(a);
    if (voiceInfo.error) { printResult(0, null, voiceInfo.error, 'status=CANCELLED voice=' + a.voice); exitWith(1); }
    if (a.images.length) { printResult(0, null, 'voice_with_image_not_allowed', 'status=CANCELLED'); exitWith(1); }
    bubbles = bubbles.filter((b) => String(b || '').trim());
  } else if (a.duration || a.wave) { printResult(0, null, 'duration_wave_need_voice', 'status=CANCELLED'); exitWith(1); }
  if (!bubbles.join('') && !a.images.length && !voiceInfo) usage(1);
  if (bubbles.length > MAX_BUBBLES) { printResult(0, null, 'too_many_bubbles', 'status=CANCELLED bubbles=' + bubbles.length + '/' + MAX_BUBBLES); exitWith(1); }

  const needCaps = [targetType === 'group' ? 'groupSend' : 'privateSend'];
  if (a.images.length) needCaps.push('images');
  if (bubbles.length > 1) needCaps.push('multiBubble');
  if (a.quote) needCaps.push('quote');
  if (a.ats.length) needCaps.push('at');
  const off = needCaps.filter((c) => !cfg.caps[c]);
  if (off.length) { printResult(0, null, 'capability_disabled', 'status=DISABLED capability=' + off.join(',')); exitWith(4); }

  let at = null;
  if (a.ats.length) {
    if (a.ats.length > 1) { printResult(0, null, 'too_many_at', 'status=CANCELLED'); exitWith(1); }
    const q = a.ats[0];
    if (/^(all|0|全体成员|全体)$/i.test(q)) { printResult(0, null, 'at_all_forbidden', 'status=CANCELLED'); exitWith(1); }
    if (targetType !== 'group') { printResult(0, null, 'at_needs_group', 'status=CANCELLED'); exitWith(1); }
    if (!/^\d+$/.test(q)) { printResult(0, null, 'bad_at', 'status=CANCELLED'); exitWith(1); }
    at = { qq: q, nick: nickFor(targetType, target, q) };
  }

  const pi = pauseActive(cfg.raw) ? cs.pauseInfo(cfg.raw, targetType, target) : NO_PAUSE;
  if (pi.send && !a.force) { printResult(0, null, '', 'status=PAUSED scope=' + pi.scope); exitWith(4); }

  const minInterval = a.minInterval != null && Number.isFinite(a.minInterval) && a.minInterval >= 0 ? a.minInterval : cfg.sendMinIntervalMs;
  const scope = a.staleScope === 'all' || a.staleScope === 'related' ? a.staleScope : cfg.staleCheckScope;
  const action = targetType === 'group' ? 'send_group_msg' : 'send_private_msg';
  const token = a.dryRun ? '' : readToken(cfg);

  let quote = null;
  if (a.quote) {
    quote = await lookupMessage(cfg, token, targetType, target, a.quote, !a.dryRun && !!token);
    if (!quote) {
      if (cfg.quoteMode === 'segment') quote = { id: a.quote };
      else { printResult(0, null, 'quote_not_found', 'status=CANCELLED quote=' + a.quote); exitWith(1); }
    }
    quote.id = a.quote;
  }

  if (at && !at.nick) {
    if (quote && quote.uid === at.qq && quote.nick) at.nick = quote.nick;
    else if (!a.dryRun && token) {
      const hist = await fetchHistory(cfg, token, targetType, target, 40);
      const hit = hist && hist.slice().reverse().find((x) => x.uid === at.qq && x.nick);
      if (hit) at.nick = hit.nick;
    }
  }

  const built = bubbles.map((t, i) => buildMessage(t, i === 0
    ? { quote, at, quoteMode: cfg.quoteMode, atMode: cfg.atMode, images: a.images }
    : {}));
  if (voiceInfo) built.unshift({ message: voiceInfo.message, sent_text: '[voice]', voice: true });

  if (a.dryRun) {
    let st = null;
    if (a.replyTo) st = await staleCheck(cfg, '', targetType, target, a.replyTo, scope, false);
    let desc = 'dry_run=true action=' + action + ' target=' + target + ' text_len=' + text.length + ' images=' + a.images.length + ' min_interval_ms=' + minInterval;
    if (voiceInfo) desc += ' voice=' + voiceInfo.file + ' voice_md5=' + voiceInfo.md5 + ' voice_size=' + voiceInfo.fileSize + ' voice_duration=' + voiceInfo.duration + ' voice_wave=' + (voiceInfo.wave ? voiceInfo.wave.join(',') : 'engine_default') + ' sends=' + built.length;
    if (bubbles.length > 1 || a.bubbles.length || a.split) desc += ' bubbles=' + bubbles.length + ' bubble_lens=' + bubbles.map((b) => Array.from(b).length).join(',') +
      ' gaps_ms=' + bubbles.slice(1).map((b) => cs.bubbleGapMs(b)).join(',');
    if (quote) desc += ' quote=' + quote.id + ' quote_mode=' + cfg.quoteMode;
    if (at) desc += ' at=' + at.qq + ' at_mode=' + cfg.atMode;
    if (a.clientId) {
      const prev = loadSends().records[a.clientId];
      desc += ' client_id=' + a.clientId + (prev ? ' prior_status=' + overallStatus(prev) : '');
    }
    if (targetType === 'group') {
      const gl = groupLimitCheck(targetType, target);
      if (gl.enabled) desc += ' group_limit=' + (gl.limited ? 'reached(' + gl.window + ' ' + gl.sent + '/' + gl.limit + ')' : 'ok') +
        ' hour_sent=' + gl.hour_sent + '/' + gl.perHour + ' day_sent=' + gl.day_sent + '/' + gl.perDay;
    }
    if (st) desc += ' stale_check=' + (st.found ? (st.fresh.length ? 'stale(' + st.fresh.length + ')' : 'fresh') : 'ref_not_found') + ' stale_source=chatlog';
    process.stdout.write('http=0 retcode= ok=true ' + desc + '\n');
    for (let i = 0; i < built.length && (built.length > 1 || quote || at || voiceInfo); i++) {
      const m = built[i].message;
      process.stdout.write('bubble' + (i + 1) + '=' + (typeof m === 'string' ? JSON.stringify(m) : JSON.stringify(m.map((s) => s.type === 'image' ? { type: 'image' } : s))) + '\n');
    }
    if (st && st.fresh.length) for (const l of staleLines(st.fresh)) process.stdout.write(l + '\n');

    if (args.includes('--engine-preview')) {
      const tok = readToken(cfg);
      for (let i = 0; i < built.length; i++) {
        const m = built[i].message;
        const params = targetType === 'group' ? { message_type: 'group', group_id: String(target), message: m } : { message_type: 'private', user_id: String(target), message: m };
        try {
          const res = await postAction(cfg.engineHttpUrl, tok, 'build_elems', params, 15000);
          process.stdout.write('engine_preview' + (i + 1) + '=' + JSON.stringify(res.json) + '\n');
        } catch (err) { process.stdout.write('engine_preview' + (i + 1) + '=error ' + (err && err.message) + '\n'); }
      }
    }
    process.exit(0);
  }

  if (!token) {
    printResult(0, null, 'no_token', 'status=FAILED');
    process.exit(1);
  }

  const clientId = a.clientId || ('auto-' + Date.now().toString(36) + '-' + process.pid);
  if (a.clientId) {
    const prev = loadSends().records[a.clientId];
    if (prev && !a.force && (mayHaveSent(prev) || (prev.in_progress_until || 0) > Date.now())) {

      for (const b of prev.bubbles) {
        if (effectiveStatus(b) !== S.UNKNOWN) continue;
        const v = await verifyInHistory(cfg, token, prev.type, prev.target, b, b.started_at || prev.created_at);
        if (v.found) { b.status = S.SUCCEEDED; b.verified = 'history'; b.sent_at = b.sent_at || Date.now(); }
      }
      updateRecord(cfg, a.clientId, () => prev);
      const st = overallStatus(prev);
      process.stdout.write('http=0 retcode= ok=' + (st === S.SUCCEEDED) + ' status=' + st + ' duplicate=true client_id=' + a.clientId +
        ' bubbles=' + prev.bubbles.filter((b) => effectiveStatus(b) === S.SUCCEEDED).length + '/' + prev.bubbles.length + ' note=not_resent\n');
      exitWith(st === S.SUCCEEDED ? 0 : 1);
    }
  }
  const rec = {
    client_id: clientId, type: targetType, target, chat: cs.convKey(targetType, target),
    created_at: Date.now(), reply_to: a.replyTo || '', quote: a.quote || '', at: at ? at.qq : '',
    in_progress_until: Date.now() + 10 * 60 * 1000,
    bubbles: built.map((b) => ({ status: S.CANCELLED, planned: true, sent_text: b.sent_text, len: Array.from(b.sent_text).length })),
  };
  for (const b of rec.bubbles) b.status = 'QUEUED';
  updateRecord(cfg, clientId, () => rec);

  let lastHttp = 0; let lastJson = null; let lastErr = ''; let totalWaited = 0;
  let stopReason = ''; let staleInfo = null; let limitInfo = null;
  for (let i = 0; i < built.length; i++) {
    const bub = rec.bubbles[i];
    if (i > 0) {
      await sleep(cs.bubbleGapMs(built[i].voice ? '' : bubbles[voiceInfo ? i - 1 : i]));
      const raw2 = readConfig().raw;
      const pi2 = pauseActive(raw2) ? cs.pauseInfo(raw2, targetType, target) : NO_PAUSE;
      if (pi2.send && !a.force) { stopReason = 'paused'; break; }
    }
    if (a.replyTo && !a.force) {
      const st = await staleCheck(cfg, token, targetType, target, a.replyTo, scope, true);
      if (st.found && st.fresh.length) { stopReason = 'stale'; staleInfo = st; break; }
      if (!st.found && i === 0) rec.stale_check = 'ref_not_found';
    }

    const gl = groupLimitCheck(targetType, target);
    if (gl.limited) { stopReason = 'rate_limited'; limitInfo = gl; break; }
    totalWaited += await waitForSlot(minInterval);
    bub.status = 'PENDING'; bub.started_at = Date.now();
    updateRecord(cfg, clientId, () => rec);
    const params = targetType === 'group' ? { group_id: Number(target), message: built[i].message } : { user_id: Number(target), message: built[i].message };
    try {
      const res = await postAction(cfg.engineHttpUrl, token, action, params, ((i === 0 && a.images.length) || built[i].voice) ? 35000 : 15000);
      lastHttp = res.status; lastJson = res.json; lastErr = '';
      if (isOk(res.status, res.json)) { bub.status = S.SUCCEEDED; bub.sent_at = Date.now(); }
      else { bub.status = S.FAILED; bub.error = 'retcode_' + (res.json && res.json.retcode != null ? res.json.retcode : 'none'); }
    } catch (err) {
      lastHttp = 0; lastJson = null;
      lastErr = err && err.message === 'timeout' ? 'timeout' : 'network';
      if (err && err.phase === 'connect') { bub.status = S.FAILED; bub.error = lastErr + '_before_send'; }
      else {
        bub.status = S.UNKNOWN; bub.error = lastErr;
        updateRecord(cfg, clientId, () => rec);
        await sleep(1500);
        const v = await verifyInHistory(cfg, token, targetType, target, bub, bub.started_at);
        if (v.found) { bub.status = S.SUCCEEDED; bub.verified = 'history'; bub.sent_at = Date.now(); }
      }
    }
    updateRecord(cfg, clientId, () => rec);
    if (bub.status !== S.SUCCEEDED) { stopReason = bub.status === S.UNKNOWN ? 'unknown' : 'failed'; break; }
  }
  for (const b of rec.bubbles) if (b.status === 'QUEUED') b.status = S.CANCELLED;
  rec.in_progress_until = 0;
  if (stopReason) rec.stopped = stopReason;
  if (staleInfo) rec.stale_ids = staleInfo.fresh.map((x) => x.id).slice(-12);
  const overall = overallStatus(rec);
  rec.status = overall;
  updateRecord(cfg, clientId, () => rec);

  const sent = rec.bubbles.filter((b) => b.status === S.SUCCEEDED).length;
  if (a.replyTo && sent > 0) { try { handledWrite(targetType, target, a.replyTo, 'send'); } catch (_) {} }

  let extra = 'status=' + (stopReason === 'rate_limited' ? 'RATE_LIMITED' : stopReason === 'stale' ? 'STALE' : stopReason === 'paused' && sent === 0 ? 'PAUSED' : overall);
  if (stopReason === 'rate_limited') extra += ' send_status=' + overall + ' ' + limitExtra(limitInfo).replace(/^status=RATE_LIMITED /, '');
  if (stopReason === 'stale' || stopReason === 'paused') extra += ' send_status=' + overall;
  if (a.clientId) extra += ' client_id=' + a.clientId;
  if (built.length > 1) extra += ' bubbles=' + sent + '/' + built.length;
  if (stopReason) extra += ' stopped=' + stopReason;
  if (staleInfo) extra += ' stale_count=' + staleInfo.fresh.length + ' stale_source=' + staleInfo.source;
  if (rec.stale_check) extra += ' stale_check=' + rec.stale_check;
  if (rec.bubbles.some((b) => b.verified)) extra += ' verified=history';
  if (totalWaited > 0) extra = 'waited_ms=' + totalWaited + ' ' + extra;
  if ((staleInfo || limitInfo) && !lastHttp && !lastErr) {
    process.stdout.write('http=0 retcode= ok=false ' + extra + '\n');
  } else {
    printResult(lastHttp, lastJson, lastErr, extra, overall === S.SUCCEEDED && !stopReason);
  }
  if (staleInfo) for (const l of staleLines(staleInfo.fresh)) process.stdout.write(l + '\n');
  if (stopReason === 'rate_limited') exitWith(5);
  if (stopReason === 'stale') exitWith(2);
  if (stopReason === 'paused') exitWith(sent ? 2 : 4);
  exitWith(overall === S.SUCCEEDED ? 0 : 1);
}

async function selftest() {
  let fail = 0;
  const t = (name, cond) => { if (!cond) fail++; process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + '\n'); };
  t('split ---', JSON.stringify(cs.splitBubbles('a\n---\nb\n  ---  \nc')) === '["a","b","c"]');
  t('split none', JSON.stringify(cs.splitBubbles('a --- b')) === '["a --- b"]');
  t('gap short', cs.bubbleGapMs('你好') === 1270);
  t('gap cap', cs.bubbleGapMs('x'.repeat(200)) === 4000);
  t('unfinished comma', cs.looksUnfinished('我觉得吧，'));
  t('unfinished conj', cs.looksUnfinished('然后'));
  t('finished', !cs.looksUnfinished('好的。'));
  const list = [
    { id: '1', seq: 1, t: 1000, uid: '10', self: false, text: 'hi 助手' },
    { id: '2', seq: 2, t: 2000, uid: '99', self: true, text: '在' },
    { id: '3', seq: 3, t: 3000, uid: '20', self: false, text: 'unrelated' },
    { id: '4', seq: 4, t: 4000, uid: '10', self: false, text: '还有' },
    { id: '5', seq: 5, t: 5000, uid: '30', self: false, text: 'x', reply_to: '2' },
  ];
  const g = staleFilter(list, '1', { type: 'group', scope: 'related', selfUin: '99', keywords: ['助手'] });
  t('stale related', g.found && g.fresh.map((x) => x.id).join() === '4,5');
  const g2 = staleFilter(list, '1', { type: 'group', scope: 'all', selfUin: '99', keywords: [] });
  t('stale all', g2.fresh.map((x) => x.id).join() === '3,4,5');
  const p = staleFilter(list, '4', { type: 'private', scope: 'related', selfUin: '99', keywords: [] });
  t('stale private', p.fresh.map((x) => x.id).join() === '5');
  t('stale missing ref', !staleFilter(list, 'zz', { type: 'group' }).found);
  const m1 = buildMessage('正文', { quote: { id: '1', nick: '小明', text: '今天去哪里玩比较好呢大家' }, at: { qq: '10', nick: '小明' }, quoteMode: 'text', atMode: 'text' });
  t('quote+at text', m1.message === '「回复 小明：今天去哪里玩比较好呢大家」\n@小明 正文');
  const m2 = buildMessage('正文', { quote: { id: '7' }, at: { qq: '10' }, quoteMode: 'segment', atMode: 'segment' });
  t('quote+at segment', Array.isArray(m2.message) && m2.message[0].type === 'reply' && m2.message[1].type === 'at' && m2.message[2].data.text === ' 正文');
  t('plain stays string', buildMessage('abc', {}).message === 'abc');
  const rec = { bubbles: [{ status: S.SUCCEEDED }, { status: 'PENDING' }] };
  t('pending→unknown', overallStatus(rec) === S.UNKNOWN && mayHaveSent(rec));
  t('cancelled none sent', !mayHaveSent({ bubbles: [{ status: S.CANCELLED }] }) && overallStatus({ bubbles: [{ status: S.CANCELLED }] }) === S.CANCELLED);
  t('pause', cs.pauseInfo({ pause: { groups: ['5'] } }, 'group', 5).send && !cs.pauseInfo({ pause: { groups: ['5'], mode: 'push' } }, 'group', 5).send);
  const ps = parseArgs(['--to', '1', '--sticker', '/tmp/a.gif']);
  t('sticker arg', ps.images.length === 1 && ps.images[0].path === '/tmp/a.gif' && ps.images[0].sticker === true);
  const pa = parseArgs(['--to', '1', '--image', '/tmp/a.gif', '--as-sticker']);
  t('image as-sticker', pa.images.length === 1 && pa.images[0].sticker === true);
  const pn = parseArgs(['--to', '1', '--image', '/tmp/a.png']);
  t('image stays normal', pn.images.length === 1 && pn.images[0].sticker === false);
  const pm = parseArgs(['--to', '1', '--image', '/tmp/a.png', '--sticker', '/tmp/b.gif']);
  t('mixed order', pm.images.map((x) => x.sticker).join() === 'false,true');
  const bs = buildMessage('', { images: [{ path: '/tmp/a.gif', sticker: true }] });
  t('sticker segment', Array.isArray(bs.message) && bs.message.length === 1 && bs.message[0].type === 'image' && bs.message[0].data.sub_type === 1 && bs.message[0].data.file === path.resolve('/tmp/a.gif'));
  const bt = buildMessage('看这个', { images: [{ path: '/tmp/a.gif', sticker: true }] });
  t('text+sticker', bt.message.length === 2 && bt.message[0].type === 'text' && bt.message[1].data.sub_type === 1);
  const bn = buildMessage('', { images: [{ path: '/tmp/a.png', sticker: false }] });
  t('normal image no sub_type', bn.message[0].type === 'image' && bn.message[0].data.sub_type === undefined);
  const bl = buildMessage('', { images: ['/tmp/a.png'] });
  t('legacy string image', bl.message[0].data.sub_type === undefined && bl.message[0].data.file === path.resolve('/tmp/a.png'));
  t('caps default', cs.capabilities({}).at === true && cs.capabilities({ capabilities: { at: false } }).at === false);
  const rtExplicit = resolveTarget(parseArgs(['--to', '222333', 'hello']), true, { ownerUin: 999888 });
  t('target explicit --to', rtExplicit.target === '222333' && rtExplicit.text === 'hello' && !rtExplicit.usedDefaultOwner);
  const rtGroup = resolveTarget(parseArgs(['--group', '555666', 'hi']), true, { ownerUin: 999888 });
  t('target explicit --group', rtGroup.targetType === 'group' && rtGroup.target === '555666' && rtGroup.text === 'hi');
  const rtDefaultNew = resolveTarget(parseArgs(['--dry-run', 'hello', 'owner']), true, { ownerUin: 999888 });
  t('target default owner newStyle', rtDefaultNew.target === '999888' && rtDefaultNew.text === 'hello owner' && rtDefaultNew.usedDefaultOwner && !rtDefaultNew.error);
  const rtDefaultPos = resolveTarget(parseArgs(['hello', 'owner']), false, { ownerUin: '999888' });
  t('target default owner positional', rtDefaultPos.target === '999888' && rtDefaultPos.text === 'hello owner' && rtDefaultPos.usedDefaultOwner && !rtDefaultPos.error);
  const rtMissing = resolveTarget(parseArgs(['--dry-run', 'hello']), true, {});
  t('target missing owner fails', rtMissing.error === 'owner_uin_missing' && rtMissing.target === '');
  const rtPlaceholder = resolveTarget(parseArgs(['--dry-run', 'hello']), true, { ownerUin: 10002 });
  t('target placeholder owner fails', rtPlaceholder.error === 'owner_uin_missing' && rtPlaceholder.target === '');
  const poOff = cs.persistentOwnerOnlyStatus({ ownerUin: 999888 });
  t('persistent ownerOnly default off', !poOff.configured && !poOff.active);
  const poMissing = cs.persistentOwnerOnlyStatus({ ownerOnly: true, ownerUin: 10002 });
  t('persistent ownerOnly placeholder safe skip', poMissing.configured && !poMissing.active && poMissing.reason === 'missing_owner_uin');
  const poOn = cs.persistentOwnerOnlyStatus({ ownerOnly: true, ownerUin: 999888 });
  t('persistent ownerOnly active', poOn.configured && poOn.active && cs.isOwner('999888', { ownerUin: 999888 }) && !cs.isOwner('111222', { ownerUin: 999888 }));
  process.stdout.write(fail ? 'selftest FAILED ' + fail + '\n' : 'selftest ok\n');
  return !fail;
}

if (require.main === module) {
  main(process.argv);
}

module.exports = { groupLimitCheck, ownerMark, staleFilter, buildMessage, overallStatus, mayHaveSent, normEntry, resolveTarget, splitBubbles: cs.splitBubbles };
