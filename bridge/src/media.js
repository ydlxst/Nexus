'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { URL } = require('url');

const DEFAULT_MEDIA_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_INBOX_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const DEFAULT_INBOX_MAX_TOTAL = 200 * 1024 * 1024;
const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_EVENING_SWEEP_HOUR = 2;
const DEFAULT_SWEEP_TZ = 'Asia/Shanghai';

const SHORTENERS = new Set([
  'bit.ly', 'bitly.com', 'tinyurl.com', 't.co', 'ow.ly', 'shorturl.at',
  'rebrand.ly', 'cutt.ly', 'is.gd', 'rb.gy', 's.id', 'v.gd', 'dwz.cn',
  'url.cn', 't.cn', 'sohu.im', 'lnkd.in', 'tiny.cc', 's.cutt.ly',
  'short.io', 't.ly', 'buff.ly', 'adf.ly', 'j.mp', 'tr.im', 'goo.gl',
  'ow.ly', 'u.nu', 'bl.ink',
]);

const OFFICIAL_SHORT = new Set(['youtu.be', 'b23.tv', 'aka.ms']);

const OFFICIAL_SUFFIXES = [
  'qq.com', 'tencent.com', 'weixin.qq.com', 'qpic.cn', 'gtimg.cn', 'gtimg.com',
  'myapp.com', 'weiyun.com',
  'alipay.com', 'alipayobjects.com', 'alibaba.com', 'taobao.com', 'tmall.com',
  'alicdn.com',
  'jd.com', '360buyimg.com',
  'paypal.com', 'paypal.me',
  'apple.com', 'icloud.com', 'mzstatic.com',
  'google.com', 'youtube.com', 'youtu.be', 'gmail.com', 'gstatic.com', 'ggpht.com', 'googleapis.com',
  'microsoft.com', 'live.com', 'office.com', 'microsoftonline.com', 'github.com', 'githubusercontent.com',
  'cursor.sh', 'cursor.com', 'x.ai', 'x.com', 'twitter.com', 'twimg.com',
  'wikipedia.org', 'wikimedia.org',
  'bilibili.com', 'b23.tv', 'hdslb.com',
  'zhihu.com', 'weibo.com', 'sina.com.cn', 'douban.com', 'youku.com', 'iqiyi.com',
  'douyin.com', 'tiktok.com', 'xiaohongshu.com',
  'reddit.com', 'stackoverflow.com', 'stackexchange.com',
  'bbc.com', 'bbc.co.uk', 'reuters.com', 'apnews.com', 'nytimes.com', 'theguardian.com',
  'cnn.com', 'bloomberg.com', 'nature.com', 'arxiv.org', 'nih.gov', 'who.int',
  'vimeo.com', 'twitch.tv', 'spotify.com', 'netflix.com', 'imdb.com', 'archive.org',
  'youtube-nocookie.com', 'youtubekids.com', 'acfun.cn', 'nicovideo.jp', 'dailymotion.com',
  'mozilla.org', 'python.org', 'pypi.org', 'npmjs.com',
];

const BRAND_TOKENS = [
  'qq', 'tencent', 'weixin', 'wechat', 'alipay', 'taobao', 'tmall', 'paypal',
  'apple', 'icloud', 'google', 'gmail', 'youtube', 'microsoft', 'github',
  'cursor', 'grok', 'twitter', 'facebook', 'instagram', 'whatsapp', 'telegram',
  'binance', 'metamask', 'jd',
];

const RISKY_EXT = new Set([
  '.exe', '.scr', '.bat', '.cmd', '.com', '.pif', '.msi', '.dll', '.js', '.jse',
  '.vbs', '.vbe', '.ps1', '.jar', '.apk', '.iso', '.img', '.hta', '.wsf', '.lnk',
  '.zip', '.rar', '.7z', '.gz', '.tar', '.xz', '.bz2', '.iso', '.cab', '.dmg',
]);

const LOGIN_RE = /login|signin|sign-in|signon|verify|password|passwd|credential|wallet|mnemonic|seed[-_]?phrase|private[-_]?key|oauth|authorize|account[-_]?verify|security[-_]?check|recover|unlock|airdrop|claim[-_]?prize|free[-_]?gift|captcha-verify/i;

const SCAM_RE = /\b(exploit|0day|zero[-_]?day|crack|keygen|warez|nulled|stealer|grabber|trojan|ransomware|malware|phishing|scam|giveaway|double[-_]?your|connect[-_]?wallet|drain[-_]?wallet|seed[-_]?phrase|free[-_]?nft|walletconnect)\b/i;

function mediaLimits(cfg) {
  const root = path.resolve(__dirname, '..');
  const maxBytes = Number(cfg && cfg.mediaMaxBytes) > 0 ? Number(cfg.mediaMaxBytes) : DEFAULT_MEDIA_MAX_BYTES;
  const inboxDir = (cfg && cfg.inboxDir) ? String(cfg.inboxDir) : path.join(root, 'inbox');
  const maxAge = Number(cfg && cfg.inboxMaxAgeMs) > 0 ? Number(cfg.inboxMaxAgeMs) : DEFAULT_INBOX_MAX_AGE_MS;
  const maxTotal = Number(cfg && cfg.inboxMaxTotalBytes) > 0 ? Number(cfg.inboxMaxTotalBytes) : DEFAULT_INBOX_MAX_TOTAL;
  const keepDir = (cfg && cfg.keepDir) ? String(cfg.keepDir) : path.join(root, 'keep');
  const stateFile = (cfg && cfg.mediaStateFile) ? String(cfg.mediaStateFile) : path.join(root, 'media-state.json');
  const sweepIntervalMs = Number(cfg && cfg.sweepIntervalMs) > 0 ? Number(cfg.sweepIntervalMs) : DEFAULT_SWEEP_INTERVAL_MS;
  const eh = Number(cfg && cfg.eveningSweepHour);
  const eveningSweepHour = Number.isFinite(eh) && eh >= 0 && eh <= 23 ? eh : DEFAULT_EVENING_SWEEP_HOUR;
  const eveningSweepTz = String((cfg && (cfg.eveningSweepTz || cfg.timeZone)) || DEFAULT_SWEEP_TZ).trim() || DEFAULT_SWEEP_TZ;
  const extraCleanupDirs = Array.isArray(cfg && cfg.cleanupExtraDirs) ? cfg.cleanupExtraDirs.map(String) : [];
  return { maxBytes, inboxDir, maxAge, maxTotal, keepDir, stateFile, sweepIntervalMs, eveningSweepHour, eveningSweepTz, extraCleanupDirs };
}

function localTimeParts(ms, timeZone) {
  const tz = timeZone || DEFAULT_SWEEP_TZ;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (type) => {
    const p = parts.find((x) => x.type === type);
    return p ? p.value : '';
  };
  let hour = Number(get('hour'));
  if (hour === 24) hour = 0;
  return {
    date: get('year') + '-' + get('month') + '-' + get('day'),
    hour: hour,
    minute: Number(get('minute')) || 0,
    second: Number(get('second')) || 0,
  };
}

function isEveningWindow(now, cfg) {
  const limits = mediaLimits(cfg);
  const parts = localTimeParts(now, limits.eveningSweepTz);
  return parts.hour === limits.eveningSweepHour;
}

function isViewedReadyForEveningDelete(viewedAt, fileMtime, now, cfg) {
  const limits = mediaLimits(cfg);
  const ts = Number(viewedAt) || Number(fileMtime) || 0;
  if (!ts) return false;
  const v = localTimeParts(ts, limits.eveningSweepTz);
  const n = localTimeParts(now, limits.eveningSweepTz);
  if (v.date < n.date) return true;
  if (v.date > n.date) return false;
  return v.hour < limits.eveningSweepHour;
}

function isEveningSweepDue(cfg, now) {
  const when = now || Date.now();
  if (!isEveningWindow(when, cfg)) return false;
  const limits = mediaLimits(cfg);
  const today = localTimeParts(when, limits.eveningSweepTz).date;
  const state = loadMediaState(limits.stateFile);
  return String(state.lastEveningSweep || '') !== today;
}

function markEveningSweepDone(cfg, now) {
  const limits = mediaLimits(cfg);
  const today = localTimeParts(now || Date.now(), limits.eveningSweepTz).date;
  const state = loadMediaState(limits.stateFile);
  state.lastEveningSweep = today;
  saveMediaState(limits.stateFile, state);
  return today;
}

function parseByteSize(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^\d.]/g, ''));
  if (Number.isFinite(n) && n >= 0) return n;
  return null;
}

function asSegments(message) {
  return Array.isArray(message) ? message : [];
}

function mediaUrlLocalPath(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const host = (u.hostname || '').toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return '';
    if (u.pathname !== '/media' && u.pathname !== '/media/') return '';
    return u.searchParams.get('path') || '';
  } catch (_) {
    return '';
  }
}

function isTempCachePath(abs) {
  const n = String(abs || '').replace(/\//g, '\\').toLowerCase();
  if (!n) return false;
  if (n.endsWith('.tmp')) return true;
  if (n.includes('\\oritemp\\') || n.includes('\\thumbtemp\\')) return true;
  return false;
}

function isAllowedMediaSource(abs) {
  if (!abs) return false;
  const n = path.resolve(abs).replace(/\//g, '\\').toLowerCase();
  return n.includes('\\tencent files\\') || n.includes('\\nt_qq\\') || n.includes('\\media-tmp\\') || n.includes('\\emoji-recv\\');
}

function isCopyableCacheSource(abs) {
  return !!abs && isAllowedMediaSource(abs) && !isTempCachePath(abs);
}

function extFromMagic(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return '.jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
      buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) {
    return buf.includes(Buffer.from('acTL')) ? '.apng' : '.png';
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
      (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return '.gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.slice(8, Math.min(buf.length, 64)).toString('ascii').toLowerCase();
    if (brand.includes('avif') || brand.includes('avis')) return '.avif';
    if (brand.includes('heic') || brand.includes('heif') || brand.includes('mif1')) return '.heic';
  }
  if (buf[0] === 0x42 && buf[1] === 0x4D) return '.bmp';
  if ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2A && buf[3] === 0x00) ||
      (buf[0] === 0x4D && buf[1] === 0x4D && buf[2] === 0x00 && buf[3] === 0x2A)) return '.tif';
  return '';
}

function sniffMediaExt(filePath) {
  if (!filePath || isTempCachePath(filePath)) return '';
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return extFromMagic(n > 0 ? buf.subarray(0, n) : buf);
  } catch (_) {
    return '';
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

function withExt(name, ext) {
  const extOk = ext && /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : '';
  let base = path.basename(String(name || ''));
  if (!base) return extOk ? 'file' + extOk : '';
  base = base.replace(/\.tmp$/i, '');
  const cur = path.extname(base);
  if (!extOk) return base;
  if (!cur) return base + extOk;
  if (cur.toLowerCase() === extOk) return base;
  return base.slice(0, -cur.length) + extOk;
}

function guessExt(name, kind, srcPath, url) {
  const raw = [srcPath, name, (url || '').split('?')[0]];
  let cand = '';
  for (const v of raw) {
    let s = String(v || '');
    s = s.replace(/\.tmp$/i, '');
    const ext = path.extname(s);
    if (ext && /^\.[a-z0-9]{1,8}$/i.test(ext) && ext.toLowerCase() !== '.tmp') {
      cand = ext;
      break;
    }
  }
  if (cand && /^\.[a-z0-9]{1,8}$/i.test(cand)) return cand.toLowerCase();
  if (kind === 'video') return '.mp4';
  if (kind === 'image') return '.png';
  return '';
}

function safeInboxName(messageId, index, ext) {
  const id = String(messageId || 'msg').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80) || 'msg';
  const e = String(ext || '').toLowerCase();
  const extOk = /^\.[a-z0-9]{1,8}$/.test(e) ? e : '';

  return index + '-' + id + extOk;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function loadJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function isForbiddenCachePath(abs) {
  const n = path.resolve(String(abs || '')).replace(/\//g, '\\').toLowerCase();
  return n.includes('\\tencent files\\') || n.includes('\\nt_qq\\');
}

function isUnderDir(abs, dir) {
  if (!abs || !dir) return false;
  const a = path.resolve(abs).replace(/\//g, '\\').toLowerCase();
  const d = path.resolve(dir).replace(/\//g, '\\').toLowerCase();
  const sep = '\\';
  return a === d || a.startsWith(d.endsWith(sep) ? d : d + sep);
}

function canDeleteOurCopy(abs, cfg) {
  if (!abs || isForbiddenCachePath(abs)) return false;
  const limits = mediaLimits(cfg);
  if (isUnderDir(abs, limits.keepDir)) return false;
  if (isUnderDir(abs, limits.inboxDir)) return true;
  for (const extra of limits.extraCleanupDirs) {
    if (isUnderDir(abs, extra) && !isForbiddenCachePath(extra)) return true;
  }
  return false;
}

function emptyState() {
  return { viewed: {}, keep: {}, lastEveningSweep: '' };
}

function loadMediaState(file) {
  const raw = loadJsonFile(file, emptyState()) || emptyState();
  if (!raw.viewed || typeof raw.viewed !== 'object') raw.viewed = {};
  if (!raw.keep || typeof raw.keep !== 'object') raw.keep = {};
  if (typeof raw.lastEveningSweep !== 'string') raw.lastEveningSweep = raw.lastEveningSweep ? String(raw.lastEveningSweep) : '';
  return raw;
}

function saveMediaState(file, state) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({
    viewed: state.viewed || {},
    keep: state.keep || {},
    lastEveningSweep: typeof state.lastEveningSweep === 'string' ? state.lastEveningSweep : '',
  }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function fileBasename(p) {
  return path.basename(String(p || ''));
}

function resolveMediaArg(file, cfg) {
  const raw = String(file || '').trim();
  if (!raw) return '';
  if (path.isAbsolute(raw) && fs.existsSync(raw)) return path.resolve(raw);
  const limits = mediaLimits(cfg);
  const inInbox = path.join(limits.inboxDir, raw);
  if (fs.existsSync(inInbox)) return path.resolve(inInbox);
  const inKeep = path.join(limits.keepDir, raw);
  if (fs.existsSync(inKeep)) return path.resolve(inKeep);
  return path.isAbsolute(raw) ? path.resolve(raw) : inInbox;
}

function isKept(name, state, abs, cfg) {
  if (!name) return false;
  if (state.keep && state.keep[name]) return true;
  const limits = mediaLimits(cfg);
  if (abs && isUnderDir(abs, limits.keepDir)) return true;
  return false;
}

function markViewed(file, cfg) {
  const limits = mediaLimits(cfg);
  const abs = resolveMediaArg(file, cfg);
  const name = fileBasename(abs || file);
  if (!name) return { ok: false, error: 'missing file name' };
  const state = loadMediaState(limits.stateFile);
  if (isKept(name, state, abs, cfg)) {
    return { ok: true, kept: true, name, path: abs, reason: 'on keep list; will not auto-delete' };
  }
  state.viewed[name] = { viewedAt: Date.now(), path: abs || '' };
  saveMediaState(limits.stateFile, state);
  return { ok: true, name, path: abs, viewedAt: state.viewed[name].viewedAt };
}

function markKeep(file, cfg) {
  const limits = mediaLimits(cfg);
  const abs = resolveMediaArg(file, cfg);
  if (!abs || !fs.existsSync(abs)) return { ok: false, error: 'file not found' };
  if (isForbiddenCachePath(abs)) return { ok: false, error: 'refusing to move QQ cache files' };
  if (!canDeleteOurCopy(abs, cfg) && !isUnderDir(abs, limits.keepDir)) {
    return { ok: false, error: 'file is not one of our inbox copies' };
  }
  ensureDir(limits.keepDir);
  const name = fileBasename(abs);
  let dest = path.join(limits.keepDir, name);
  if (path.resolve(abs) !== path.resolve(dest)) {
    if (fs.existsSync(dest)) {
      const ext = path.extname(name);
      const stem = path.basename(name, ext);
      dest = path.join(limits.keepDir, stem + '-' + Date.now().toString(36) + ext);
    }
    try {
      fs.renameSync(abs, dest);
    } catch (_) {
      fs.copyFileSync(abs, dest);
      try { fs.unlinkSync(abs); } catch (__) {}
    }
    const now = new Date();
    try { fs.utimesSync(dest, now, now); } catch {}
  }
  const state = loadMediaState(limits.stateFile);
  delete state.viewed[name];
  state.keep[path.basename(dest)] = { keptAt: Date.now(), path: dest };
  saveMediaState(limits.stateFile, state);
  return { ok: true, name: path.basename(dest), path: dest };
}

function listDirFiles(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (ent.name === 'media-state.json' || ent.name.endsWith('.tmp')) continue;
    const fp = path.join(dir, ent.name);
    let st;
    try { st = fs.statSync(fp); } catch (_) { continue; }
    out.push({ fp, name: ent.name, mtime: st.mtimeMs, size: st.size });
  }
  return out;
}

function safeUnlink(fp, cfg) {
  if (!canDeleteOurCopy(fp, cfg)) return false;
  try { fs.unlinkSync(fp); return true; } catch (_) { return false; }
}

function sweepMedia(cfg, opts) {
  const limits = mediaLimits(cfg);
  ensureDir(limits.inboxDir);
  ensureDir(limits.keepDir);
  const state = loadMediaState(limits.stateFile);
  const now = (opts && opts.now) || Date.now();
  const deleteViewed = !!(opts && opts.deleteViewed);
  const result = { deletedViewed: 0, deletedAged: 0, deletedCap: 0, kept: Object.keys(state.keep).length, evening: !!deleteViewed };

  const inboxFiles = listDirFiles(limits.inboxDir);
  const leftover = [];
  for (const f of inboxFiles) {
    if (isKept(f.name, state, f.fp, cfg)) continue;
    const viewed = state.viewed[f.name];
    if (deleteViewed && viewed && isViewedReadyForEveningDelete(viewed.viewedAt, f.mtime, now, cfg)) {
      if (safeUnlink(f.fp, cfg)) {
        result.deletedViewed++;
        delete state.viewed[f.name];
        continue;
      }
    }
    leftover.push(f);
  }

  const unviewed = [];
  for (const f of leftover) {
    if (isKept(f.name, state, f.fp, cfg)) continue;
    if (state.viewed[f.name]) continue;
    if (limits.maxAge && now - f.mtime > limits.maxAge) {
      if (safeUnlink(f.fp, cfg)) { result.deletedAged++; continue; }
    }
    unviewed.push(f);
  }

  const viewedPending = leftover.filter((f) => state.viewed[f.name] && !isKept(f.name, state, f.fp, cfg));
  let total = listDirFiles(limits.inboxDir).reduce((s, f) => s + f.size, 0);
  if (limits.maxTotal && total > limits.maxTotal) {
    const capOrder = viewedPending.slice().sort((a, b) => Number((state.viewed[a.name] && state.viewed[a.name].viewedAt) || a.mtime) - Number((state.viewed[b.name] && state.viewed[b.name].viewedAt) || b.mtime))
      .concat(unviewed.slice().sort((a, b) => a.mtime - b.mtime));
    for (const f of capOrder) {
      if (total <= limits.maxTotal) break;
      if (isKept(f.name, state, f.fp, cfg)) continue;
      if (!fs.existsSync(f.fp)) continue;
      if (safeUnlink(f.fp, cfg)) {
        result.deletedCap++;
        total -= f.size;
        delete state.viewed[f.name];
      }
    }
  }

  for (const extra of limits.extraCleanupDirs) {
    if (isForbiddenCachePath(extra)) continue;
    for (const f of listDirFiles(extra)) {
      if (isKept(f.name, state, f.fp, cfg)) continue;
      const viewed = state.viewed[f.name];
      if (deleteViewed && viewed && isViewedReadyForEveningDelete(viewed.viewedAt, f.mtime, now, cfg)) {
        if (safeUnlink(f.fp, cfg)) {
          result.deletedViewed++;
          delete state.viewed[f.name];
        }
      }
    }
  }

  for (const name of Object.keys(state.viewed)) {
    const rec = state.viewed[name];
    const p = rec && rec.path;
    const inboxPath = path.join(limits.inboxDir, name);
    if (!fs.existsSync(inboxPath) && !(p && fs.existsSync(p))) delete state.viewed[name];
  }
  saveMediaState(limits.stateFile, state);
  return result;
}

function cleanupInbox(dir, maxAgeMs, maxTotal) {
  return sweepMedia({
    inboxDir: dir,
    inboxMaxAgeMs: maxAgeMs,
    inboxMaxTotalBytes: maxTotal,
  });
}

function runScheduledSweep(cfg, opts) {
  const now = (opts && opts.now) || Date.now();
  const due = isEveningSweepDue(cfg, now);
  const res = sweepMedia(cfg, { now: now, deleteViewed: due });
  if (due) markEveningSweepDone(cfg, now);
  res.evening = due;
  return res;
}

function isRetryableFsError(err) {
  const code = err && err.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'EAGAIN' || code === 'ETXTBSY' || code === 'EIO';
}

function copyLocalCapped(src, dest, maxBytes) {
  if (isTempCachePath(src)) {
    return { status: 'unavailable', size: 0, reason: 'cache file still temporary' };
  }
  const st = fs.statSync(src);
  if (!st.isFile()) return { status: 'skipped', size: 0, reason: 'not a file' };
  if (st.size > maxBytes) {
    return { status: 'skipped_oversize', size: st.size, reason: st.size + ' bytes exceeds ' + maxBytes + ' cap' };
  }
  try {
    fs.copyFileSync(src, dest);
    const now = new Date();
    try { fs.utimesSync(dest, now, now); } catch {}
  } catch (err) {
    try { if (dest && fs.existsSync(dest)) fs.unlinkSync(dest); } catch (_) {}
    if (isRetryableFsError(err)) {
      return { status: 'unavailable', size: st.size, reason: 'cache file busy (' + (err.code || 'EBUSY') + ')' };
    }
    throw err;
  }
  return { status: 'saved', size: st.size, local_path: dest };
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
}

function isPrivateOrLocalHost(host) {
  if (!host) return true;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(host)) return true;
  if (/^169\.254\.\d+\.\d+$/.test(host)) return true;
  const m = /^172\.(\d+)\.\d+\.\d+$/.exec(host);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  if (/^(0+|0\.0\.0\.0)$/.test(host)) return true;
  return false;
}

function isOfficialHost(host) {
  if (!host) return false;
  for (const sfx of OFFICIAL_SUFFIXES) {
    if (host === sfx || host.endsWith('.' + sfx)) return true;
  }
  return false;
}

function isTrustedHost(host) {
  if (isOfficialHost(host)) return true;
  if (!host) return false;
  if (/\.(gov|edu|mil)(\.[a-z]{2})?$/i.test(host)) return true;
  if (host.endsWith('.edu.cn') || host.endsWith('.gov.cn') || host.endsWith('.ac.cn') || host.endsWith('.ac.uk')) return true;
  return false;
}

function labelMatchesBrand(label, brand) {
  if (!label || !brand) return false;
  if (label === brand) return true;
  if (label.startsWith(brand + '-') || label.endsWith('-' + brand) || label.includes('-' + brand + '-')) return true;
  if (brand.length >= 5 && label.includes(brand)) return true;
  return false;
}

function isLookalike(host) {
  if (!host || isOfficialHost(host)) return false;
  const labels = host.split('.');
  for (const brand of BRAND_TOKENS) {
    if (labels.some((label) => labelMatchesBrand(label, brand))) return true;
  }
  return false;
}

function registeredSuffix(host) {
  const parts = String(host || '').split('.').filter(Boolean);
  if (parts.length >= 2) return parts.slice(-2).join('.');
  return host;
}

function isShortener(host) {
  if (!host) return false;
  if (OFFICIAL_SHORT.has(host) || isOfficialHost(host)) return false;
  return SHORTENERS.has(host) || SHORTENERS.has(registeredSuffix(host));
}

function classifyLink(rawUrl) {
  const original = String(rawUrl || '').trim();
  if (!original) return null;
  let url = original;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = 'https://' + url;
  let parsed;
  try { parsed = new URL(url); } catch (_) {
    return { url: original, safe: false, reason: 'malformed URL; not opened' };
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') {
    return { url: original, safe: false, reason: 'non-http scheme; not opened' };
  }
  if (parsed.username || parsed.password) {
    return { url: original, safe: false, reason: 'credentials in URL; not opened' };
  }
  const host = (parsed.hostname || '').toLowerCase();
  if (isPrivateOrLocalHost(host) || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    return { url: original, safe: false, reason: 'IP or local host; not opened' };
  }
  if (host.includes('xn--')) {
    return { url: original, safe: false, reason: 'punycode/IDN host; not opened' };
  }
  if (isShortener(host)) {
    return { url: original, safe: false, reason: 'URL shortener, destination unknown; not opened' };
  }
  if (isLookalike(host)) {
    return { url: original, safe: false, reason: 'lookalike/brand-like domain; not opened' };
  }
  let ext = path.extname(parsed.pathname || '').toLowerCase();
  if (RISKY_EXT.has(ext)) {
    return { url: original, safe: false, reason: 'link points to an executable or archive; not opened' };
  }
  const hay = (parsed.hostname + parsed.pathname + parsed.search).toLowerCase();
  if (SCAM_RE.test(hay) && !isTrustedHost(host)) {
    return { url: original, safe: false, reason: 'scam/exploit/malware-like URL; not opened' };
  }
  if (LOGIN_RE.test(hay) && !isTrustedHost(host)) {
    return { url: original, safe: false, reason: 'login/credential-like path on a non-official domain; not opened' };
  }
  const redirectKeys = ['url', 'redirect', 'redirect_uri', 'next', 'continue', 'return', 'rurl', 'target', 'dest'];
  for (const key of redirectKeys) {
    const v = parsed.searchParams.get(key);
    if (v && /https?:/i.test(v) && !isTrustedHost(host)) {
      return { url: original, safe: false, reason: 'nested redirect parameter; destination not trusted; not opened' };
    }
  }
  if (!isTrustedHost(host)) {
    return { url: original, safe: false, reason: 'unverified domain; not opened' };
  }
  return { url: original, safe: true, reason: '' };
}

function extractUrls(text) {
  const s = String(text || '');
  const found = [];
  const seen = new Set();
  const re = /\bhttps?:\/\/[^\s<>"'\]\)]+/gi;
  let m;
  while ((m = re.exec(s))) {
    let u = m[0].replace(/[.,;:!?)]+$/, '');
    u = u.replace(/&amp;/g, '&');
    if (mediaUrlLocalPath(u)) continue;
    const key = u.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(u);
  }
  return found;
}

function cqParams(body) {
  const out = {};
  String(body || '').split(',').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    out[part.slice(0, i).trim()] = part.slice(i + 1);
  });
  return out;
}

function collectCqSegments(raw) {
  const segs = [];
  const re = /\[CQ:(image|video|file|record|share),([^\]]*)\]/gi;
  let m;
  while ((m = re.exec(String(raw || '')))) {
    const type = m[1].toLowerCase();
    const p = cqParams(m[2]);
    if (type === 'file') segs.push({ type: 'file', data: { name: p.name || p.file || '', size: p.size || p.file_size || '' } });
    else segs.push({ type: type, data: p });
  }
  return segs;
}

function uniqueSegments(event) {
  const raw = event.raw_message || (typeof event.message === 'string' ? event.message : '');
  const list = asSegments(event.message).concat(collectCqSegments(raw));
  const seen = new Map();
  const out = [];
  for (const seg of list) {
    if (!seg) continue;
    const d = seg.data || {};
    const key = [seg.type, d.file || d.name || '', d.url || d.path || ''].join('|');
    if (seen.has(key)) {
      const prev = seen.get(key);
      prev.data = Object.assign({}, prev.data || {}, d);
      continue;
    }
    seen.set(key, seg);
    out.push(seg);
  }
  return out;
}

function itemFromImageOrVideo(seg) {
  const type = seg && seg.type;
  if (type !== 'image' && type !== 'video') return null;
  const d = seg.data || {};
  const name = d.file || d.file_name || d.name || '';
  const url = d.url || d.path || '';
  const size = parseByteSize(d.file_size || d.size || d.fileSize);
  const localFromUrl = url ? mediaUrlLocalPath(url) : '';
  const direct = d.file && path.isAbsolute(String(d.file)) ? String(d.file) : '';
  const src = localFromUrl || direct || d.sourcePath || d.filePath || '';
  const md5 = String(d.md5 || d.md5HexStr || d.videoMd5 || '').toLowerCase();
  return { kind: type, name, url, size, src, md5, thumbs: d.thumbs || [] };
}

function textBlob(event) {
  const parts = [];
  if (event.raw_message != null) parts.push(String(event.raw_message));
  if (typeof event.message === 'string') parts.push(event.message);
  if (Array.isArray(event.message)) {
    for (const s of event.message) {
      if (s && s.type === 'text' && s.data && s.data.text != null) parts.push(String(s.data.text));
    }
  }
  if (event.text != null) parts.push(String(event.text));
  return parts.join('\n');
}

function inferMediaKinds(event) {
  const kinds = new Set();
  const text = textBlob(event);
  if (/\[image\]/i.test(text)) kinds.add('image');
  if (/\[video\]/i.test(text)) kinds.add('video');
  const typ = Number(event.msgType != null ? event.msgType : event.msg_type);
  const sub = Number(event.subMsgType != null ? event.subMsgType : event.sub_msg_type);
  if (typ === 2 && sub === 2) kinds.add('image');
  if (typ === 7 && (sub === 0 || sub === 1)) kinds.add('video');
  return kinds;
}

function hashFromPath(p) {
  let base = path.basename(String(p || ''));
  base = base.replace(/\.tmp$/i, '');
  const m = /^([0-9a-f]{16,64})(?:_\d+)?/i.exec(base);
  return m ? m[1].toLowerCase() : '';
}

function flattenThumbPath(tp) {
  const out = [];
  if (!tp) return out;
  if (typeof tp === 'string') { out.push(tp); return out; }
  if (typeof tp === 'object') {
    for (const v of Object.values(tp)) {
      if (typeof v === 'string' && v) out.push(v);
    }
  }
  return out;
}

function alternateRoots(abs) {
  const src = path.resolve(String(abs || ''));
  const out = [src];
  if (/^[A-Za-z]:\\/.test(src)) {
    out.push('C' + src.slice(1), 'D' + src.slice(1));
  }
  const norm = src.replace(/\//g, '\\');
  const m = /(^|.*)\\Documents\\Tencent Files\\(.*)$/i.exec(norm);
  if (m) {
    const rest = 'Documents\\Tencent Files\\' + m[2];
    const homes = [];
    for (const envHome of [process.env.USERPROFILE, process.env.HOME]) {
      if (!envHome) continue;
      homes.push(envHome);
      if (/^[A-Za-z]:\\/.test(envHome)) homes.push('C' + envHome.slice(1), 'D' + envHome.slice(1));
    }
    for (const h of homes) out.push(path.join(h, rest));
  }
  const uniq = [];
  const seen = new Set();
  for (const p of out) {
    const k = path.resolve(p).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(path.resolve(p));
  }
  return uniq;
}

function isOriPath(p) {
  if (!p || isTempCachePath(p)) return false;
  return /\\ori\\/i.test(String(p || '').replace(/\//g, '\\'));
}

function isThumbPath(p) {
  return /\\thumb\d*\\/i.test(String(p || '').replace(/\//g, '\\'));
}

function listHashFiles(dir, hash) {
  const hits = [];
  if (!hash || !dir || !fs.existsSync(dir) || isTempCachePath(dir + path.sep)) return hits;
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return hits; }
  const h = hash.toLowerCase();
  for (const name of names) {
    const fp = path.join(dir, name);
    if (isTempCachePath(fp)) continue;
    const lower = name.toLowerCase();
    if (lower === h + path.extname(lower) || lower.startsWith(h + '_') || lower.startsWith(h + '.')) {
      hits.push(fp);
    }
  }
  return hits;
}

function existingFile(p) {
  if (!p || !isCopyableCacheSource(p)) return null;
  try {
    const st = fs.statSync(p);
    if (st.isFile()) return { path: path.resolve(p), size: st.size, preview: isThumbPath(p) || !isOriPath(p) };
  } catch (_) {}
  return null;
}

function resolveCacheFile(item, maxBytes) {
  const hash = (item.md5 || hashFromPath(item.src) || hashFromPath(item.name) || '').toLowerCase();
  const seen = new Set();
  const cands = [];
  const pushPath = (p) => {
    if (!p) return;
    for (const alt of alternateRoots(p)) {
      const k = alt.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      const rec = existingFile(alt);
      if (rec) cands.push(rec);
    }
  };

  pushPath(item.src);
  for (const th of (item.thumbs || [])) pushPath(th);

  const months = [];
  if (item.src) {
    for (const alt of alternateRoots(item.src)) {
      const dir = path.dirname(alt);
      months.push(path.dirname(dir));
    }
  }
  const monthSeen = new Set();
  for (const month of months) {
    const k = path.resolve(month).toLowerCase();
    if (monthSeen.has(k)) continue;
    monthSeen.add(k);
    if (!fs.existsSync(month)) continue;
    let subs = [];
    try { subs = fs.readdirSync(month); } catch (_) { continue; }
    for (const sub of subs) {
      const d = path.join(month, sub);
      try { if (!fs.statSync(d).isDirectory()) continue; } catch (_) { continue; }
      for (const fp of listHashFiles(d, hash)) pushPath(fp);
    }
  }

  const underCap = cands.filter((c) => !maxBytes || c.size <= maxBytes);
  if (!underCap.length) {
    if (cands.length) {
      const biggest = cands.slice().sort((a, b) => b.size - a.size)[0];
      return { status: 'skipped_oversize', size: biggest.size, reason: biggest.size + ' bytes exceeds ' + maxBytes + ' cap', path: biggest.path };
    }
    return null;
  }
  const ori = underCap.filter((c) => !isThumbPath(c.path));
  if (ori.length) {
    const prefer = ori.filter((c) => isOriPath(c.path));
    const pickOri = (prefer.length ? prefer : ori).slice().sort((a, b) => b.size - a.size)[0];
    return Object.assign({}, pickOri, { status: 'saved', source: 'original', preview: false });
  }
  const zero = underCap.filter((c) => /_0\.[A-Za-z0-9]+$/.test(c.path));
  const pick = (zero.length ? zero : underCap).slice().sort((a, b) => b.size - a.size)[0];
  return Object.assign({}, pick, { status: 'saved', source: 'thumb', preview: true });
}

function harvestNativeMessage(native) {
  const items = [];
  if (!native || typeof native !== 'object') return items;
  const els = native.elements || native.msgElements || [];
  for (const el of els) {
    if (!el) continue;
    if (el.picElement) {
      const p = el.picElement;
      const md5 = String(p.md5HexStr || p.md5 || hashFromPath(p.sourcePath || p.fileName || '')).toLowerCase();
      items.push({
        kind: 'image',
        name: p.fileName || (md5 ? md5 + '.jpeg' : ''),
        size: parseByteSize(p.fileSize),
        md5,
        src: p.sourcePath || p.filePath || '',
        thumbs: flattenThumbPath(p.thumbPath),
      });
    }
    if (el.videoElement) {
      const v = el.videoElement;
      const md5 = String(v.videoMd5 || v.originVideoMd5 || v.md5HexStr || hashFromPath(v.filePath || v.sourcePath || v.fileName || '')).toLowerCase();
      items.push({
        kind: 'video',
        name: v.fileName || (md5 ? md5 + '.mp4' : ''),
        size: parseByteSize(v.fileSize),
        md5,
        src: v.filePath || v.sourcePath || '',
        thumbs: flattenThumbPath(v.thumbPath),
      });
    }
  }
  return items;
}

function httpGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (err) { reject(err); return; }
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: parsed.pathname + parsed.search,
      method: 'GET',
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (err) { resolve(null); }
      });
    });
    req.setTimeout(timeoutMs || 8000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function httpPostJson(url, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (err) { reject(err); return; }
    const payload = Buffer.from(JSON.stringify(body || {}), 'utf8');
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (err) { resolve(null); }
      });
    });
    req.setTimeout(timeoutMs || 5000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function lookupEngineMedia(event, cfg) {
  const hints = [];
  const mid = String(event.message_id || event.msg_id || event.msgId || '');
  const base = (cfg && cfg.engineHttpUrl) || 'http://127.0.0.1:3902';
  const timeout = (cfg && cfg.lookupTimeoutMs) || 5000;

  const takeNative = (obj) => {
    const found = harvestNativeMessage(obj);
    if (found.length) hints.push.apply(hints, found);
    if (obj && Array.isArray(obj.message)) {
      for (const seg of obj.message) {
        const item = itemFromImageOrVideo(seg);
        if (item) hints.push(item);
      }
    }
  };

  takeNative(event);
  if (Array.isArray(event._mediaHints)) hints.push.apply(hints, event._mediaHints);

  const scanEvents = (list) => {
    let found = false;
    for (let i = list.length - 1; i >= 0; i--) {
      const raw = list[i] && list[i].raw;
      const msgList = raw && raw.msgList;
      if (!Array.isArray(msgList)) continue;
      for (const m of msgList) {
        if (mid && String(m.msgId || '') !== mid) continue;
        if (!mid && !harvestNativeMessage(m).length) continue;
        if (mid && String(m.msgId || '') === mid) { takeNative(m); found = true; }
      }
    }
    return found;
  };
  let foundInRecent = false;
  if (mid) {
    try {
      const evs = await httpGetJson(base + '/events?since=' + (Date.now() - 10 * 60 * 1000), Math.max(timeout, 8000));
      if (evs && Array.isArray(evs.events)) foundInRecent = scanEvents(evs.events);
    } catch (_) {}
  }
  if (!foundInRecent) {
    try {
      const evs = await httpGetJson(base + '/events', Math.max(timeout, 8000));
      scanEvents((evs && evs.events) || []);
    } catch (_) {}
  }

  const hasImageHint = hints.some((h) => h && h.kind === 'image');
  if (mid && !hasImageHint) {
    const params = { message_id: mid };
    if (event.group_id) params.group_id = event.group_id;
    else if (event.user_id) params.user_id = event.user_id;
    try {
      const res = await httpPostJson(base + '/get_msg', params, timeout);
      if (res && res.data) takeNative(res.data);
    } catch (_) {}
  }

  const seen = new Set();
  const out = [];
  for (const h of hints) {
    const key = [h.kind, h.md5 || '', h.src || '', h.name || ''].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function saveResolved(item, resolved, cfg, messageId, index) {
  const { maxBytes, inboxDir } = mediaLimits(cfg);
  if (!resolved) {
    return {
      kind: item.kind,
      name: item.name || '',
      size: item.size,
      status: 'unavailable',
      reason: 'no local cached file yet (QQ may still be downloading it)',
    };
  }
  if (resolved.status === 'skipped_oversize') {
    return {
      kind: item.kind,
      name: item.name || path.basename(resolved.path || ''),
      size: resolved.size,
      status: 'skipped_oversize',
      reason: resolved.reason,
    };
  }
  ensureDir(inboxDir);
  const magicExt = sniffMediaExt(resolved.path);
  const ext = magicExt || guessExt(item.name, item.kind, resolved.path, item.url);
  const dest = path.join(inboxDir, safeInboxName(messageId, index, ext));
  try {
    const copied = copyLocalCapped(resolved.path, dest, maxBytes);
    if (copied.status !== 'saved') {
      return {
        kind: item.kind,
        name: withExt(item.name || path.basename(resolved.path || ''), ext) || (item.name || ''),
        size: copied.size,
        status: copied.status,
        reason: copied.reason || '',
      };
    }
    const preview = resolved.source === 'thumb';
    const outName = withExt(item.name || path.basename(resolved.path || '') || path.basename(dest), ext) || path.basename(dest);
    return {
      kind: item.kind,
      name: outName,
      size: copied.size,
      status: preview ? 'saved_preview' : 'saved',
      source: preview ? 'thumb' : 'original',
      reason: preview ? 'original not in cache; used thumb' : '',
      local_path: copied.local_path,
    };
  } catch (err) {
    try { if (dest && fs.existsSync(dest)) fs.unlinkSync(dest); } catch (_) {}
    const retryable = isRetryableFsError(err);
    return {
      kind: item.kind,
      name: item.name || '',
      size: resolved.size,
      status: retryable ? 'unavailable' : 'skipped',
      reason: retryable
        ? 'cache file busy (' + (err && err.code ? err.code : 'EBUSY') + ')'
        : ('copy failed: ' + (err && err.message ? err.message : 'error')),
    };
  }
}

function skipQqNativeVideo(item) {
  const out = {
    kind: 'video',
    name: String((item && item.name) || ''),
    status: 'skipped',
    reason: 'qq_video_disabled',
  };
  const size = item && item.size;
  if (size != null && size !== '' && Number.isFinite(Number(size))) out.size = Number(size);
  return out;
}

function saveImageOrVideo(item, cfg, messageId, index) {
  if (!item || item.kind === 'video') return skipQqNativeVideo(item || { kind: 'video' });
  const { maxBytes } = mediaLimits(cfg);
  const resolved = resolveCacheFile(item, maxBytes);
  if (!resolved && item.src && !isAllowedMediaSource(item.src)) {
    return {
      kind: item.kind,
      name: item.name || '',
      size: item.size,
      status: 'skipped',
      reason: 'media path is outside the QQ cache; not copied',
    };
  }
  if (!resolved && item.size != null && item.size > maxBytes && !item.src && !(item.thumbs || []).length) {
    return {
      kind: item.kind,
      name: item.name || '',
      size: item.size,
      status: 'skipped_oversize',
      reason: item.size + ' bytes exceeds ' + maxBytes + ' cap',
    };
  }
  return saveResolved(item, resolved, cfg, messageId, index);
}

function collectItems(event, hints) {
  const items = [];
  const segs = uniqueSegments(event);
  for (const seg of segs) {
    const item = itemFromImageOrVideo(seg);
    if (item) items.push(item);
  }
  for (const h of hints || []) {
    if (h && (h.kind === 'image' || h.kind === 'video')) items.push(h);
  }
  const kinds = inferMediaKinds(event);
  if (!items.length && kinds.size) {
    for (const kind of kinds) items.push({ kind, name: '', src: '', md5: '', thumbs: [] });
  }
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const key = [it.kind, it.md5 || '', it.src || it.name || ''].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  return { items: out, segs, kinds };
}

function collectAttachments(event, cfg) {
  const limits = mediaLimits(cfg);
  try { ensureDir(limits.inboxDir); } catch (_) {}

  const media = [];
  const files = [];
  let index = 0;
  const hints = Array.isArray(event && event._mediaHints) ? event._mediaHints : [];
  const { items, segs } = collectItems(event, hints);

  for (const item of items) {
    media.push(saveImageOrVideo(item, cfg, event && event.message_id, index++));
  }

  for (const seg of segs) {
    if (!seg || !seg.type) continue;
    if (seg.type === 'file') {
      const d = seg.data || {};
      files.push({
        kind: 'file',
        name: String(d.name || d.file || ''),
        size: parseByteSize(d.size || d.file_size),
        status: 'metadata_only',
        reason: 'non-media file is not downloaded or opened',
      });
    } else if (seg.type === 'record') {
      files.push({
        kind: 'record',
        name: String((seg.data || {}).file || ''),
        status: 'metadata_only',
        reason: 'voice messages are not downloaded',
      });
    } else if (seg.type === 'forward') {
      files.push({
        kind: 'forward',
        name: String((seg.data || {}).summary || '[聊天记录]'),
        status: 'metadata_only',
        reason: 'merged chat records are not expanded',
      });
    }
  }

  const textParts = [event.raw_message, typeof event.message === 'string' ? event.message : ''];
  for (const seg of segs) {
    if (seg && seg.type === 'text' && seg.data && seg.data.text) textParts.push(seg.data.text);
    if (seg && seg.type === 'share' && seg.data) {
      textParts.push(seg.data.url || '', seg.data.content || '', seg.data.title || '');
    }
  }
  const links = [];
  const seen = new Set();
  for (const part of textParts) {
    for (const u of extractUrls(part)) {
      const key = u.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const verdict = classifyLink(u);
      if (verdict) links.push(verdict);
    }
  }

  return { media, files, links };
}

function needsEngineMediaLookup(event) {
  const kinds = inferMediaKinds(event);
  if (kinds.has('image')) return true;
  const segs = uniqueSegments(event);
  if (segs.some((s) => s && s.type === 'image')) return true;
  return false;
}

async function collectAttachmentsAsync(event, cfg) {
  let hints = [];
  if (needsEngineMediaLookup(event)) {
    try { hints = await lookupEngineMedia(event, cfg); } catch (_) { hints = []; }
  } else {
    try { hints = harvestNativeMessage(event); } catch (_) { hints = []; }
  }
  const ev = Object.assign({}, event, { _mediaHints: (event._mediaHints || []).concat(hints) });
  return collectAttachments(ev, cfg);
}

function shouldRetryMedia(att) {
  const media = (att && att.media) || [];
  if (!media.length) return false;
  return media.some((x) => {
    if (!x || x.kind === 'video' || x.reason === 'qq_video_disabled') return false;

    return x.status === 'unavailable';
  });
}

function summarizeAttachments(att) {
  const mediaSaved = (att.media || []).filter((x) => x.status === 'saved' || x.status === 'saved_preview').length;
  const mediaSkip = (att.media || []).filter((x) => x.status && x.status !== 'saved' && x.status !== 'saved_preview').length;
  return 'media_saved=' + mediaSaved +
    ' media_skipped=' + mediaSkip +
    ' files=' + ((att.files || []).length) +
    ' links=' + ((att.links || []).length);
}

module.exports = {
  DEFAULT_MEDIA_MAX_BYTES,
  DEFAULT_SWEEP_INTERVAL_MS,
  DEFAULT_EVENING_SWEEP_HOUR,
  DEFAULT_SWEEP_TZ,
  mediaLimits,
  localTimeParts,
  isEveningWindow,
  isEveningSweepDue,
  isViewedReadyForEveningDelete,
  parseByteSize,
  mediaUrlLocalPath,
  isAllowedMediaSource,
  isCopyableCacheSource,
  isTempCachePath,
  hashFromPath,
  extFromMagic,
  sniffMediaExt,
  withExt,
  copyLocalCapped,
  classifyLink,
  extractUrls,
  collectAttachments,
  collectAttachmentsAsync,
  skipQqNativeVideo,
  needsEngineMediaLookup,
  summarizeAttachments,
  cleanupInbox,
  sweepMedia,
  runScheduledSweep,
  markViewed,
  markKeep,
  saveImageOrVideo,
  resolveCacheFile,
  inferMediaKinds,
  harvestNativeMessage,
  shouldRetryMedia,
  sleep,
  httpGetJson,
  httpPostJson,
  lookupEngineMedia,
  canDeleteOurCopy,
};

function selfTest() {
  const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
  const tmp = path.join(__dirname, '..', 'selftest-tmp');
  ensureDir(tmp);
  const tiny = path.join(tmp, 'selftest-tiny.png');
  fs.writeFileSync(tiny, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const copied = copyLocalCapped(tiny, path.join(tmp, 'selftest-copy.png'), 25 * 1024 * 1024);
  assert(copied.status === 'saved' && copied.size > 0, 'tiny copy should save');

  const evOver = {
    message_id: 'selftest',
    raw_message: '[CQ:image,file=big.png]',
    message: [{ type: 'image', data: { file: 'big.png', file_size: String(30 * 1024 * 1024) } }],
  };
  const over = collectAttachments(evOver, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(over.media.length === 1 && over.media[0].status === 'skipped_oversize', 'oversize image skipped');

  const evFile = {
    message_id: 'selftest',
    raw_message: '',
    message: [{ type: 'file', data: { name: 'secret.zip', size: '1234' } }],
  };
  const files = collectAttachments(evFile, { inboxDir: tmp });
  assert(files.files.length === 1 && files.files[0].status === 'metadata_only' && !files.files[0].local_path, 'file is metadata only');

  const evVid = {
    message_id: 'selftest',
    raw_message: 'see this',
    message: [{ type: 'video', data: { file: '', url: 'http://127.0.0.1:3902/media?path=' + encodeURIComponent('C:\\Windows\\System32\\drivers\\etc\\hosts') } }],
  };
  const vid = collectAttachments(evVid, { inboxDir: tmp });
  assert(vid.media.length === 1 && vid.media[0].status === 'skipped' && vid.media[0].reason === 'qq_video_disabled' && !vid.media[0].local_path, 'QQ-native video is skipped');
  assert(!shouldRetryMedia(vid), 'skipped video does not schedule retry');

  const evLink = {
    message_id: 'selftest',
    raw_message: 'read https://www.wikipedia.org/wiki/Test and also https://bit.ly/abc and https://evil-login.example/verify and https://mail.qq.com and https://example.com/setup.exe and https://random-site.example/article and https://shady.example/free-wallet-drain and https://www.youtube.com/watch?v=dQw4w9wgGcQ and https://youtu.be/dQw4w9wgGcQ and https://www.bilibili.com/video/BV1xx411c7mD and https://b23.tv/abcdef',
    message: [{ type: 'text', data: { text: 'read https://www.wikipedia.org/wiki/Test and also https://bit.ly/abc and https://evil-login.example/verify and https://mail.qq.com and https://example.com/setup.exe and https://random-site.example/article and https://shady.example/free-wallet-drain and https://www.youtube.com/watch?v=dQw4w9wgGcQ and https://youtu.be/dQw4w9wgGcQ and https://www.bilibili.com/video/BV1xx411c7mD and https://b23.tv/abcdef' } }],
  };
  const links = collectAttachments(evLink, { inboxDir: tmp }).links;
  const by = (part) => links.find((l) => l.url.includes(part));
  assert(by('wikipedia.org') && by('wikipedia.org').safe === true, 'wikipedia safe');
  assert(by('bit.ly') && by('bit.ly').safe === false, 'shortener unsafe');
  assert(by('evil-login') && by('evil-login').safe === false, 'login unknown unsafe');
  assert(by('mail.qq.com') && by('mail.qq.com').safe === true, 'official qq safe');
  assert(by('setup.exe') && by('setup.exe').safe === false, 'exe link unsafe');
  assert(by('random-site.example') && by('random-site.example').safe === false, 'unverified domain unsafe');
  assert(by('free-wallet-drain') && by('free-wallet-drain').safe === false, 'scam-like unsafe');
  assert(by('youtube.com') && by('youtube.com').safe === true, 'youtube video link safe');
  assert(by('youtu.be') && by('youtu.be').safe === true, 'youtu.be short link safe');
  assert(by('bilibili.com') && by('bilibili.com').safe === true, 'bilibili video link safe');
  assert(by('b23.tv') && by('b23.tv').safe === true, 'bilibili short link safe');

  const fakeRoot = path.join(tmp, 'Tencent Files', '10001');
  fs.mkdirSync(fakeRoot, { recursive: true });
  const cached = path.join(fakeRoot, 'ok.png');
  fs.writeFileSync(cached, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const evImg = {
    message_id: 'selftestimg',
    raw_message: '',
    message: [{ type: 'image', data: { file: 'ok.png', file_size: String(fs.statSync(cached).size), url: 'http://127.0.0.1:3902/media?path=' + encodeURIComponent(cached) } }],
  };
  const saved = collectAttachments(evImg, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(saved.media.length === 1 && saved.media[0].status === 'saved' && saved.media[0].local_path, 'allowed cache image should save');
  try { fs.unlinkSync(saved.media[0].local_path); } catch (_) {}
  try { fs.unlinkSync(cached); } catch (_) {}
  try { fs.rmSync(path.join(tmp, 'Tencent Files'), { recursive: true, force: true }); } catch (_) {}

  const month = path.join(tmp, 'Tencent Files', '10001', 'nt_qq', 'nt_data', 'Pic', '2026-11');
  fs.mkdirSync(path.join(month, 'Thumb'), { recursive: true });
  fs.mkdirSync(path.join(month, 'Ori'), { recursive: true });
  const thumb0 = path.join(month, 'Thumb', 'aabbccddeeff00112233445566778899_0.jpeg');
  fs.writeFileSync(thumb0, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const evPlaceholder = {
    message_id: 'selftest-ph',
    raw_message: '[image]',
    message: '[image]',
    _mediaHints: [{
      kind: 'image',
      name: 'aabbccddeeff00112233445566778899.jpeg',
      md5: 'aabbccddeeff00112233445566778899',
      src: path.join(month, 'Ori', 'aabbccddeeff00112233445566778899.jpeg'),
      size: 117295,
    }],
  };
  const ph = collectAttachments(evPlaceholder, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(ph.media.length === 1 && (ph.media[0].status === 'saved' || ph.media[0].status === 'saved_preview'), 'placeholder image uses thumb');
  assert(ph.media[0].source === 'thumb' && ph.media[0].local_path, 'thumb source set');
  try { fs.unlinkSync(ph.media[0].local_path); } catch (_) {}

  const evTyp = {
    message_id: 'selftest-typ',
    raw_message: '',
    msgType: 2,
    subMsgType: 2,
    _mediaHints: evPlaceholder._mediaHints,
  };
  const typ = collectAttachments(evTyp, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(typ.media.length === 1 && typ.media[0].local_path, 'typ 2/2 treated as image');
  assert(needsEngineMediaLookup(evTyp) === true, 'images still look up engine cache');
  assert(needsEngineMediaLookup({ raw_message: 'hello', message: 'hello', msgType: 2, subMsgType: 1 }) === false, 'text-only skips engine lookup');
  assert(needsEngineMediaLookup({ raw_message: '[video]', message: '[video]', msgType: 7, subMsgType: 0 }) === false, 'video-only skips engine lookup');
  try { fs.unlinkSync(typ.media[0].local_path); } catch (_) {}

  const evTextSeg = {
    message_id: 'selftest-textseg',
    raw_message: '[image]',
    message: [{ type: 'text', data: { text: '[image]' } }],
    _mediaHints: evPlaceholder._mediaHints,
  };
  const ts = collectAttachments(evTextSeg, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(ts.media.length === 1 && ts.media[0].local_path, 'text-segment [image] treated as media');
  try { fs.unlinkSync(ts.media[0].local_path); } catch (_) {}

  const emojiMonth = path.join(tmp, 'Tencent Files', '10001', 'nt_qq', 'nt_data', 'Emoji', 'emoji-recv', '2026-11');
  fs.mkdirSync(path.join(emojiMonth, 'Ori'), { recursive: true });
  fs.mkdirSync(path.join(emojiMonth, 'Thumb'), { recursive: true });
  fs.mkdirSync(path.join(emojiMonth, 'OriTemp'), { recursive: true });
  fs.mkdirSync(path.join(emojiMonth, 'ThumbTemp'), { recursive: true });
  const emojiHash = '0123456789abcdef0123456789abcdef';
  const emojiOri = path.join(emojiMonth, 'Ori', emojiHash + '.jpg');
  const emojiTmp = path.join(emojiMonth, 'OriTemp', emojiHash + '.avif.tmp');
  const emojiThumb = path.join(emojiMonth, 'Thumb', emojiHash + '_720.jpg');
  const emojiThumbTemp = path.join(emojiMonth, 'ThumbTemp', emojiHash + '_720.jpg');
  fs.writeFileSync(emojiTmp, Buffer.from('tmp-not-to-copy-please'));
  fs.writeFileSync(emojiThumbTemp, Buffer.from('thumb-temp-not-to-copy'));
  assert(isTempCachePath(emojiTmp) === true && isCopyableCacheSource(emojiTmp) === false, 'OriTemp tmp is not a copyable source');
  assert(hashFromPath(emojiTmp) === emojiHash, 'hash from .avif.tmp name');
  const evEmojiTmp = {
    message_id: 'selftest-emoji-tmp',
    raw_message: '[image]',
    message: '[image]',
    _mediaHints: [{
      kind: 'image',
      name: emojiHash + '.avif.tmp',
      md5: '',
      src: emojiTmp,
      size: 1000,
    }],
  };
  const inboxBeforeTmp = new Set(fs.readdirSync(tmp));
  const onlyTmp = collectAttachments(evEmojiTmp, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(onlyTmp.media.length === 1 && onlyTmp.media[0].status === 'unavailable' && !onlyTmp.media[0].local_path, 'tmp-only sticker is unavailable, not skipped');
  assert(shouldRetryMedia(onlyTmp), 'temporary sticker schedules retry');
  const inboxAfterTmp = fs.readdirSync(tmp).filter((n) => !inboxBeforeTmp.has(n) && n !== 'Tencent Files');
  assert(!inboxAfterTmp.some((n) => n.endsWith('.tmp') || n.includes('tmp-not-to-copy')), 'did not copy OriTemp tmp into inbox');

  fs.writeFileSync(emojiOri, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  fs.writeFileSync(emojiThumb, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  assert(isAllowedMediaSource(emojiOri) === true, 'Emoji Ori is an allowed cache path');
  const evEmojiOri = {
    message_id: 'selftest-emoji-ori',
    raw_message: '[image]',
    message: '[image]',
    _mediaHints: [{
      kind: 'image',
      name: emojiHash + '.avif.tmp',
      md5: '',
      src: emojiTmp,
      thumbs: [emojiThumbTemp, emojiThumb],
      size: 29398,
    }],
  };
  const emojiSaved = collectAttachments(evEmojiOri, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(emojiSaved.media.length === 1 && emojiSaved.media[0].status === 'saved' && emojiSaved.media[0].source === 'original', 'finished Emoji Ori is copied');
  assert(emojiSaved.media[0].local_path && /\.png$/i.test(emojiSaved.media[0].local_path), 'PNG magic in a .jpg name is copied as .png');
  assert(/\.png$/i.test(emojiSaved.media[0].name), 'webhook name uses sniffed extension');
  try { fs.unlinkSync(emojiSaved.media[0].local_path); } catch (_) {}

  const gifHash = 'fedcba9876543210fedcba9876543210';
  const gifOri = path.join(emojiMonth, 'Ori', gifHash + '.jpg');
  fs.writeFileSync(gifOri, Buffer.from('474946383961' + '01000100800000000000ffffff21f90400000000002c000000000100010000020144003b', 'hex'));
  assert(extFromMagic(fs.readFileSync(gifOri)) === '.gif', 'GIF89a magic detected');
  const evEmojiGif = {
    message_id: 'selftest-emoji-gif',
    raw_message: '[image]',
    message: '[image]',
    _mediaHints: [{
      kind: 'image',
      name: gifHash + '.jpg',
      md5: gifHash,
      src: gifOri,
      size: fs.statSync(gifOri).size,
    }],
  };
  const gifSaved = collectAttachments(evEmojiGif, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(gifSaved.media.length === 1 && gifSaved.media[0].status === 'saved', 'GIF sticker is saved');
  assert(gifSaved.media[0].local_path && /\.gif$/i.test(gifSaved.media[0].local_path), 'GIF named .jpg is copied as .gif');
  assert(/\.gif$/i.test(gifSaved.media[0].name), 'webhook name uses .gif not .jpg');
  try { fs.unlinkSync(gifSaved.media[0].local_path); } catch (_) {}

  const origCopy = fs.copyFileSync;
  fs.copyFileSync = function () {
    const err = new Error('EBUSY: resource busy or locked');
    err.code = 'EBUSY';
    throw err;
  };
  try {
    const busy = collectAttachments(evEmojiOri, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
    assert(busy.media.length === 1 && busy.media[0].status === 'unavailable' && !busy.media[0].local_path, 'EBUSY is unavailable, not skipped');
    assert(shouldRetryMedia(busy), 'EBUSY schedules retry');
  } finally {
    fs.copyFileSync = origCopy;
  }

  try { fs.unlinkSync(emojiOri); } catch (_) {}
  const evEmojiThumb = {
    message_id: 'selftest-emoji-thumb',
    raw_message: '[image]',
    message: '[image]',
    _mediaHints: [{
      kind: 'image',
      name: emojiHash + '.avif.tmp',
      md5: emojiHash,
      src: emojiTmp,
      thumbs: [emojiThumbTemp, emojiThumb],
      size: 29398,
    }],
  };
  const emojiPreview = collectAttachments(evEmojiThumb, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(emojiPreview.media.length === 1 && emojiPreview.media[0].status === 'saved_preview' && emojiPreview.media[0].source === 'thumb', 'Emoji Thumb used when Ori missing');
  assert(emojiPreview.media[0].local_path && !/thumbtemp/i.test(emojiPreview.media[0].local_path), 'did not copy ThumbTemp');
  try { fs.unlinkSync(emojiPreview.media[0].local_path); } catch (_) {}

  const vmonth = path.join(tmp, 'Tencent Files', '10001', 'nt_qq', 'nt_data', 'Video', '2026-11');
  fs.mkdirSync(path.join(vmonth, 'Thumb'), { recursive: true });
  fs.mkdirSync(path.join(vmonth, 'Ori'), { recursive: true });
  const vthumb = path.join(vmonth, 'Thumb', 'c0ffee00c0ffee00c0ffee00c0ffee00_0.png');
  fs.writeFileSync(vthumb, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const evVidPh = {
    message_id: 'selftest-vid',
    raw_message: '[video]',
    message: [{ type: 'text', data: { text: '[video]' } }],
    msgType: 7,
    subMsgType: 0,
    _mediaHints: [{
      kind: 'video',
      name: 'c0ffee00c0ffee00c0ffee00c0ffee00.mp4',
      md5: 'c0ffee00c0ffee00c0ffee00c0ffee00',
      src: path.join(vmonth, 'Ori', 'c0ffee00c0ffee00c0ffee00c0ffee00.mp4'),
      size: 12896252,
    }],
  };
  const beforeVidInbox = fs.readdirSync(tmp).filter((n) => n.endsWith('.png') || n.endsWith('.mp4') || n.endsWith('.jpeg'));
  const vp = collectAttachments(evVidPh, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(vp.media.length === 1 && vp.media[0].kind === 'video' && vp.media[0].status === 'skipped', 'video placeholder skipped');
  assert(vp.media[0].reason === 'qq_video_disabled' && !vp.media[0].local_path, 'no video local_path');
  assert(vp.media[0].size === 12896252, 'video size metadata kept');
  assert(!shouldRetryMedia(vp), 'video placeholder does not retry');
  const afterVidInbox = fs.readdirSync(tmp).filter((n) => n.endsWith('.png') || n.endsWith('.mp4') || n.endsWith('.jpeg'));
  assert(afterVidInbox.length === beforeVidInbox.length, 'video thumb was not copied into inbox');
  assert(fs.existsSync(vthumb), 'QQ cache video thumb left untouched');

  const evVidTyp = {
    message_id: 'selftest-vidtyp',
    raw_message: '[video]',
    message: '[video]',
    msgType: 7,
    subMsgType: 0,
  };
  const vt = collectAttachments(evVidTyp, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  assert(vt.media.length === 1 && vt.media[0].status === 'skipped' && vt.media[0].reason === 'qq_video_disabled' && !vt.media[0].local_path, 'typ 7/0 video skipped');

  const evMixed = {
    message_id: 'selftest-mixed',
    raw_message: '[image][video]',
    message: '[image][video]',
    _mediaHints: evPlaceholder._mediaHints.concat(evVidPh._mediaHints),
  };
  const mx = collectAttachments(evMixed, { inboxDir: tmp, mediaMaxBytes: 25 * 1024 * 1024 });
  const mxImg = mx.media.find((x) => x.kind === 'image');
  const mxVid = mx.media.find((x) => x.kind === 'video');
  assert(mxImg && mxImg.local_path, 'mixed message still saves image');
  assert(mxVid && mxVid.status === 'skipped' && mxVid.reason === 'qq_video_disabled' && !mxVid.local_path, 'mixed message skips video');
  try { fs.unlinkSync(mxImg.local_path); } catch (_) {}

  try { fs.rmSync(path.join(tmp, 'Tencent Files'), { recursive: true, force: true }); } catch (_) {}

  const sweepRoot = path.join(tmp, 'sweep');
  const sweepInbox = path.join(sweepRoot, 'inbox');
  const sweepKeep = path.join(sweepRoot, 'keep');
  const sweepState = path.join(sweepRoot, 'media-state.json');
  ensureDir(sweepInbox);
  ensureDir(sweepKeep);
  const sweepCfg = {
    inboxDir: sweepInbox,
    keepDir: sweepKeep,
    mediaStateFile: sweepState,
    eveningSweepHour: 2,
    eveningSweepTz: 'Asia/Shanghai',
    inboxMaxAgeMs: 48 * 60 * 60 * 1000,
    inboxMaxTotalBytes: 200 * 1024 * 1024,
  };
  const day14 = Date.parse('2026-11-29T14:00:00+08:00');
  const day20 = Date.parse('2026-11-29T20:00:00+08:00');
  const day23 = Date.parse('2026-11-29T23:00:00+08:00');
  const nowLike = Date.parse('2026-11-29T20:08:00+08:00');
  const am2 = Date.parse('2026-11-30T02:00:00+08:00');
  const am220 = Date.parse('2026-11-30T02:20:00+08:00');
  const morning10 = Date.parse('2026-11-30T10:00:00+08:00');
  const nextAm2 = Date.parse('2026-12-01T02:00:00+08:00');
  assert(localTimeParts(am2, 'Asia/Shanghai').hour === 2, '02:00 hour is 2 in Asia/Shanghai');
  assert(isEveningWindow(day14, sweepCfg) === false, '14:00 is not the sweep window');
  assert(isEveningWindow(day20, sweepCfg) === false, '20:00 is not the sweep window');
  assert(isEveningWindow(day23, sweepCfg) === false, '23:00 is not the sweep window');
  assert(isEveningWindow(nowLike, sweepCfg) === false, '20:08 on Nov 29 is not the sweep window');
  assert(isEveningWindow(am2, sweepCfg) === true, '02:00 is the sweep window');
  assert(isEveningWindow(am220, sweepCfg) === true, '02:20 is still in the 02:00-02:59 window');
  const viewedFile = path.join(sweepInbox, 'viewed-soon.png');
  const unviewedFile = path.join(sweepInbox, 'unviewed-keep.png');
  const keepSrc = path.join(sweepInbox, 'please-save.png');
  fs.writeFileSync(viewedFile, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  fs.writeFileSync(unviewedFile, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  fs.writeFileSync(keepSrc, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const viewed = markViewed(viewedFile, sweepCfg);
  assert(viewed.ok && !viewed.kept, 'mark viewed');
  const stDay = JSON.parse(fs.readFileSync(sweepState, 'utf8'));
  stDay.viewed[path.basename(viewedFile)].viewedAt = day14;
  fs.writeFileSync(sweepState, JSON.stringify(stDay));
  const kept = markKeep(keepSrc, sweepCfg);
  assert(kept.ok && fs.existsSync(kept.path) && !fs.existsSync(keepSrc), 'keep moves out of inbox');
  for (const [label, ts] of [['14:00', day14], ['20:00', day20], ['23:00', day23]]) {
    const r = runScheduledSweep(sweepCfg, { now: ts });
    assert(r.evening === false && r.deletedViewed === 0, 'daytime/evening ' + label + ' does not delete viewed');
    assert(fs.existsSync(viewedFile), 'viewed file remains at ' + label);
  }
  assert(fs.existsSync(unviewedFile) && fs.existsSync(kept.path), 'unviewed and keep remain before 02:00');
  assert(isEveningSweepDue(sweepCfg, am2) === true, 'sweep is due at 02:00');
  const am2Sweep = runScheduledSweep(sweepCfg, { now: am2 });
  assert(am2Sweep.evening === true && am2Sweep.deletedViewed === 1, '02:00 sweep deletes file viewed Nov 29 14:00');
  assert(!fs.existsSync(viewedFile), 'viewed file gone after 02:00 sweep');
  assert(fs.existsSync(unviewedFile), 'unviewed file remains after 02:00');
  assert(fs.existsSync(kept.path), 'kept file remains after 02:00');
  assert(isEveningSweepDue(sweepCfg, am220) === false, 'sweep runs once per calendar date');
  const lateFile = path.join(sweepInbox, 'viewed-after-0200.png');
  fs.writeFileSync(lateFile, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  markViewed(lateFile, sweepCfg);
  const stLate = JSON.parse(fs.readFileSync(sweepState, 'utf8'));
  stLate.viewed[path.basename(lateFile)].viewedAt = am220;
  fs.writeFileSync(sweepState, JSON.stringify(stLate));
  const lateSweep = runScheduledSweep(sweepCfg, { now: am220 });
  assert(lateSweep.evening === false && lateSweep.deletedViewed === 0, '02:20 after the sweep is not due and does not delete 02:20-viewed file');
  assert(fs.existsSync(lateFile), 'file viewed at 02:20 stays');
  const morningSweep = runScheduledSweep(sweepCfg, { now: morning10 });
  assert(morningSweep.evening === false && fs.existsSync(lateFile), '10:00 window is false and 02:20-viewed file still there');
  const nextSweep = runScheduledSweep(sweepCfg, { now: nextAm2 });
  assert(nextSweep.evening === true && nextSweep.deletedViewed === 1 && !fs.existsSync(lateFile), 'next 02:00 deletes the 02:20 leftover');
  const viewedKept = markViewed(kept.path, sweepCfg);
  assert(viewedKept.ok && viewedKept.kept, 'keep wins over viewed');
  runScheduledSweep(sweepCfg, { now: nextAm2 });
  assert(fs.existsSync(kept.path), 'kept file not deleted after viewed mark');
  assert(canDeleteOurCopy(path.join('C:\\Users\\TestUser\\Documents\\Tencent Files\\x.png'), sweepCfg) === false, 'never delete QQ cache');

  const oldRoot = path.join(tmp, 'Tencent Files', '10001', 'Pic');
  fs.mkdirSync(oldRoot, { recursive: true });
  const oldSrc = path.join(oldRoot, 'old-sticker.png');
  fs.writeFileSync(oldSrc, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldSrc, tenDaysAgo, tenDaysAgo);
  const oldInbox = path.join(tmp, 'old-mtime-inbox');
  ensureDir(oldInbox);
  const evOld = {
    message_id: 'selftestoldmtime',
    raw_message: '',
    message: [{ type: 'image', data: { file: 'old-sticker.png', file_size: String(fs.statSync(oldSrc).size), url: 'http://127.0.0.1:3902/media?path=' + encodeURIComponent(oldSrc) } }],
  };
  const oldSaved = collectAttachments(evOld, { inboxDir: oldInbox, mediaMaxBytes: 25 * 1024 * 1024, inboxMaxAgeMs: 48 * 60 * 60 * 1000 });
  assert(oldSaved.media.length === 1 && oldSaved.media[0].status === 'saved' && oldSaved.media[0].local_path, 'old-mtime cache image should save');
  const oldDest = oldSaved.media[0].local_path;
  assert(Math.abs(Date.now() - fs.statSync(oldDest).mtimeMs) < 5 * 60 * 1000, 'copied inbox file mtime should be now, not the old cache mtime');
  assert(Date.now() - fs.statSync(oldSrc).mtimeMs > 9 * 24 * 60 * 60 * 1000, 'source cache mtime stays old');
  const oldSweep = sweepMedia({ inboxDir: oldInbox, keepDir: path.join(tmp, 'old-mtime-keep'), mediaStateFile: path.join(tmp, 'old-mtime-state.json'), inboxMaxAgeMs: 48 * 60 * 60 * 1000 });
  assert(oldSweep.deletedAged === 0, 'sweep must not treat a just-copied old cache file as aged');
  assert(fs.existsSync(oldDest), 'just-copied old cache file remains after sweep');
  const oldKeepSrc = path.join(oldInbox, 'old-keep-src.png');
  fs.writeFileSync(oldKeepSrc, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  fs.utimesSync(oldKeepSrc, tenDaysAgo, tenDaysAgo);
  const oldKeep = markKeep(oldKeepSrc, { inboxDir: oldInbox, keepDir: path.join(tmp, 'old-mtime-keep'), mediaStateFile: path.join(tmp, 'old-mtime-state.json') });
  assert(oldKeep.ok && fs.existsSync(oldKeep.path) && Math.abs(Date.now() - fs.statSync(oldKeep.path).mtimeMs) < 5 * 60 * 1000, 'file moved to keep gets current mtime');

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  return { ok: true, links: links.map((l) => ({ host: hostOf(l.url), safe: l.safe, reason: l.reason || undefined })) };
}

function cliConfig() {
  const raw = loadJsonFile(path.resolve(__dirname, '..', 'config.json'), {});
  return {
    inboxDir: raw.inboxDir,
    inboxMaxAgeMs: raw.inboxMaxAgeMs,
    inboxMaxTotalBytes: raw.inboxMaxTotalBytes,
    keepDir: raw.keepDir,
    mediaStateFile: raw.mediaStateFile,
    eveningSweepHour: raw.eveningSweepHour,
    eveningSweepTz: raw.eveningSweepTz || raw.timeZone,
    cleanupExtraDirs: raw.cleanupExtraDirs,
  };
}

function runCli(argv) {
  const args = argv.slice(2);
  if (args.includes('--self-test')) {
    const r = selfTest();
    process.stdout.write(JSON.stringify(r) + '\n');
    return;
  }
  const cfg = cliConfig();
  if (args[0] === '--mark-viewed') {
    const files = args.slice(1).filter((a) => a && !a.startsWith('--'));
    if (!files.length) throw new Error('usage: node media.js --mark-viewed <inbox-file-or-name>');
    const out = files.map((f) => markViewed(f, cfg));
    process.stdout.write(JSON.stringify(out.length === 1 ? out[0] : out) + '\n');
    return;
  }
  if (args[0] === '--keep') {
    const files = args.slice(1).filter((a) => a && !a.startsWith('--'));
    if (!files.length) throw new Error('usage: node media.js --keep <inbox-file-or-name>');
    const out = files.map((f) => markKeep(f, cfg));
    process.stdout.write(JSON.stringify(out.length === 1 ? out[0] : out) + '\n');
    return;
  }
  if (args[0] === '--sweep') {
    const r = runScheduledSweep(cfg);
    process.stdout.write(JSON.stringify(r) + '\n');
    return;
  }
  throw new Error('usage: node media.js --self-test | --mark-viewed <file> | --keep <file> | --sweep');
}

if (require.main === module) {
  try {
    runCli(process.argv);
  } catch (err) {
    process.stderr.write(String(err && err.stack || err) + '\n');
    process.exit(1);
  }
}
