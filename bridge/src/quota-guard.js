'use strict';

const fs = require('fs');
const path = require('path');

const STATE_DIR = path.resolve(__dirname, '..', 'state');
const FILE = path.join(STATE_DIR, 'quota-guard.json');
const CONFIG_FILE = path.resolve(__dirname, '..', 'config.json');

function readOwnerLabel() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
    const list = [];
    if (cfg && cfg.ownerUin != null && String(cfg.ownerUin).trim() !== '') list.push(String(cfg.ownerUin).trim());
    if (cfg && Array.isArray(cfg.ownerUins)) {
      for (const x of cfg.ownerUins) { const v = String(x == null ? '' : x).trim(); if (v && !list.includes(v)) list.push(v); }
    }
    return list.length ? 'owner ' + list.join(',') : 'configured owner';
  } catch (_) { return 'configured owner'; }
}

function readState() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return null; }
}

function writeState(obj) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try { fs.renameSync(tmp, FILE); } catch (_) { fs.copyFileSync(tmp, FILE); fs.unlinkSync(tmp); }
}

function isActive(g, now) {
  return !!(g && typeof g === 'object' && g.ownerOnly === true && typeof g.until === 'number' && now < g.until);
}

function nextMondayReset(now) {
  const off = 8 * 3600 * 1000;
  const d = new Date(now + off);
  const day = d.getUTCDay();
  let add = (8 - day) % 7;
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add, 0, 0, 0) - off;
  if (t <= now) t += 7 * 86400 * 1000;
  return t;
}

function parseUntil(v, now) {
  if (v == null || String(v).trim() === '') return nextMondayReset(now);
  const s = String(v).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n < 1e11 ? n * 1000 : n;
  }
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error('invalid until: ' + s);
  return t;
}

function fmt(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()) + ' (UTC+8)';
}

function human(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const dd = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600), mm = Math.floor((s % 3600) / 60);
  return dd + 'd ' + hh + 'h ' + mm + 'm';
}

function printStatus() {
  const now = Date.now();
  const exists = fs.existsSync(FILE);
  const g = readState();
  console.log('quota-guard file: ' + FILE + (exists ? '' : ' (not found)'));
  if (exists && g == null) console.log('state file is unreadable or invalid JSON -> treated as OFF');
  if (isActive(g, now)) {
    console.log('quota guard: ON (only ' + readOwnerLabel() + ' private chats are forwarded; all groups and other private chats are blocked)');
    console.log('until: ' + fmt(g.until) + ', remaining ' + human(g.until - now));
  } else {
    let why = 'off';
    if (g && g.ownerOnly === true && typeof g.until === 'number' && now >= g.until) why = 'expired at ' + fmt(g.until);
    else if (g && g.ownerOnly === true) why = 'until missing or invalid -> treated as OFF';
    console.log('quota guard: OFF (' + why + '), forwarding works as usual');
  }
  if (g && typeof g === 'object' && g.percent != null) console.log('percent at switch: ' + g.percent);
}

function turnOn(untilArg, percentArg) {
  const now = Date.now();
  const until = parseUntil(untilArg, now);
  if (!(until > now)) throw new Error('until is not in the future: ' + fmt(until));
  const obj = { ownerOnly: true, until, setAt: now };
  if (percentArg != null && String(percentArg).trim() !== '' && Number.isFinite(Number(percentArg))) obj.percent = Number(percentArg);
  writeState(obj);
}

function turnOff() {
  const g = readState();
  const obj = { ownerOnly: false, setAt: Date.now() };
  if (g && typeof g === 'object' && typeof g.until === 'number') obj.until = g.until;
  writeState(obj);
}

function main() {
  const [cmd, a1, a2] = process.argv.slice(2);
  try {
    if (cmd === 'on') turnOn(a1, a2);
    else if (cmd === 'off') turnOff();
    else if (cmd === 'toggle' || cmd == null) {
      if (isActive(readState(), Date.now())) turnOff(); else turnOn(null, null);
    } else if (cmd !== 'status') {
      console.log('usage: node quota-guard.js on [untilMs|untilSeconds|isoTime] [percent] | off | toggle | status');
      process.exitCode = 1;
      return;
    }
    printStatus();
  } catch (err) {
    console.log('error: ' + (err && err.message ? err.message : err));
    printStatus();
    process.exitCode = 1;
  }
}

main();
