'use strict';

const fs = require('fs');
const path = require('path');

const GUI_DIR = __dirname;
const ROOT = path.resolve(GUI_DIR, '..');
const BRIDGE = path.join(ROOT, 'bridge');
const STATE_DIR = path.join(BRIDGE, 'state');
const AUTO_FILE = path.join(STATE_DIR, 'auto-clean.json');
const LOG_DIR = path.join(BRIDGE, 'logs');
const INBOX_DIR = path.join(BRIDGE, 'inbox');
const TMP_DIR = path.join(BRIDGE, 'tmp');
const KEEP_DIR = path.join(BRIDGE, 'keep');
const MEDIA_STATE = path.join(BRIDGE, 'media-state.json');
const PENDING = path.join(STATE_DIR, 'pending.json');
const DELIVERED = path.join(STATE_DIR, 'delivered.json');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}
const dryRun = process.argv.includes('--dry-run');
const rootOverride = arg('--root');
const base = rootOverride ? path.resolve(rootOverride) : ROOT;
const P = (p) => rootOverride ? path.join(base, path.relative(ROOT, p)) : p;

function todayStr(d) {
  const x = d || new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  if (d) return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate());
  return x.getUTCFullYear() + '-' + p(x.getUTCMonth() + 1) + '-' + p(x.getUTCDate());
}
function parseDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}
function readJson(file, dflt) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return dflt; }
}
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try { fs.renameSync(tmp, file); } catch (_) { fs.copyFileSync(tmp, file); fs.unlinkSync(tmp); }
}
function listFiles(dir) {
  const out = [];
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of ents) {
    if (!e.isFile()) continue;
    const fp = path.join(dir, e.name);
    try { const st = fs.statSync(fp); out.push({ fp, name: e.name, mtime: st.mtimeMs, size: st.size }); } catch (_) {}
  }
  return out;
}
function tryDelete(fp, report) {
  if (dryRun) { report.wouldDelete.push(fp); return; }
  try { fs.unlinkSync(fp); report.deleted.push(fp); report.bytes += 0; }
  catch (e) { report.skipped.push(fp + ' (' + (e.code || e.message) + ')'); }
}

function main() {
  const today = arg('--today') || todayStr();
  const todayDate = parseDay(today) || new Date();
  const autoPath = P(AUTO_FILE);
  const exists = fs.existsSync(autoPath);
  let st = exists ? readJson(autoPath, null) : null;
  if (!st || typeof st !== 'object' || Array.isArray(st)) st = {};
  const enabled = st.enabled !== false;
  const interval = Number(st.intervalDays) > 0 ? Number(st.intervalDays) : 7;
  const last = parseDay(st.lastCleanDate);
  const force = process.argv.includes('--force');

  if (!exists || !last) {
    const obj = Object.assign({}, st, { enabled, intervalDays: interval, lastCleanDate: today });
    if (!dryRun) writeJsonAtomic(autoPath, obj);
    console.log('auto-clean: initialized lastCleanDate=' + today + ' (no cleanup on first run)');
    return;
  }
  const days = Math.round((todayDate - last) / 86400000);
  if (!force && !enabled) { console.log('auto-clean: disabled, skip'); return; }
  if (!force && days < interval) { console.log('auto-clean: not due (' + days + '/' + interval + ' days), skip'); return; }

  const report = { deleted: [], wouldDelete: [], skipped: [], kept: [] };
  const cutoffMs = todayDate.getTime() - interval * 86400000;

  const deliveredExists = fs.existsSync(P(DELIVERED));
  for (const f of listFiles(P(LOG_DIR))) {
    const m = /^bridge-(\d{4}-\d{2}-\d{2})\.log$/.exec(f.name);
    if (!m) { report.kept.push(f.fp + ' (not a daily bridge log)'); continue; }
    if (m[1] >= today) { report.kept.push(f.fp + ' (today or future)'); continue; }
    if (!deliveredExists) { report.kept.push(f.fp + ' (delivered.json missing, logs kept for dedupe seeding)'); continue; }
    tryDelete(f.fp, report);
  }

  const pendingRefs = new Set();
  const pend = readJson(P(PENDING), []);
  const pendText = JSON.stringify(pend || []);
  for (const f of listFiles(P(INBOX_DIR))) {
    if (pendText.includes(f.name)) pendingRefs.add(f.name);
  }
  const mediaState = readJson(P(MEDIA_STATE), {});
  const keepNames = new Set(Object.keys((mediaState && mediaState.keep) || {}));
  for (const f of listFiles(P(INBOX_DIR))) {
    if (f.name.endsWith('.tmp') && Date.now() - f.mtime < 86400000) { report.kept.push(f.fp + ' (recent tmp)'); continue; }
    if (keepNames.has(f.name)) { report.kept.push(f.fp + ' (keep list)'); continue; }
    if (pendingRefs.has(f.name)) { report.kept.push(f.fp + ' (referenced by pending retry queue)'); continue; }
    if (f.mtime >= cutoffMs) { report.kept.push(f.fp + ' (newer than ' + interval + ' days)'); continue; }
    tryDelete(f.fp, report);
  }

  for (const f of listFiles(P(TMP_DIR))) {
    if (f.mtime >= cutoffMs) { report.kept.push(f.fp + ' (newer than ' + interval + ' days)'); continue; }
    tryDelete(f.fp, report);
  }

  for (const f of listFiles(P(STATE_DIR))) {
    if (!/\.tmp$/.test(f.name)) continue;
    if (Date.now() - f.mtime < 86400000) { report.kept.push(f.fp + ' (recent tmp)'); continue; }
    tryDelete(f.fp, report);
  }

  if (!dryRun) {
    const obj = Object.assign({}, st, { enabled, intervalDays: interval, lastCleanDate: today, lastCleanAt: new Date().toISOString(), lastResult: { deleted: report.deleted.length, skipped: report.skipped.length } });
    writeJsonAtomic(autoPath, obj);
  }
  console.log('auto-clean: ' + (dryRun ? 'dry-run ' : '') + 'done, deleted=' + (dryRun ? report.wouldDelete.length : report.deleted.length) + ', skipped=' + report.skipped.length + ', lastCleanDate=' + today);
  for (const x of (dryRun ? report.wouldDelete : report.deleted)) console.log('  deleted: ' + x);
  for (const x of report.skipped) console.log('  skipped: ' + x);
  for (const x of report.kept) console.log('  kept: ' + x);
}

try { main(); } catch (e) { console.log('auto-clean error: ' + (e && e.message ? e.message : e)); process.exitCode = 1; }
