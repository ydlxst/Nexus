#!/usr/bin/env node
'use strict';
// Fish Audio TTS -> 24000Hz 单声道 s16le PCM -> 腾讯 SILK(02 #!SILK_V3) -> 解码核对 -> JSON
// 纯按需命令行：跑完即退出，不起任何常驻进程，不发送 QQ，不连接桥。
//
// 用法:
//   合成（需通过 --reference-id、GUI 设置或环境变量 FISH_AUDIO_REFERENCE_ID 指定声线，model=s3-pro-free，默认 1.0 倍速）:
//     node fish_voice.js --text "日语台词" --out out.silk [--speed 1.0] [--reference-id <id>] [--model <model>] [--dry-run] [--keep-temp]
//     --text-file <utf8.txt> 可代替 --text
//   GUI 设置：读取 Nexus 设置面板「Fish Audio」页保存的设置
//     （运行 QQ 的主机上的 gui\fish-audio.json：apiBase、model、activeVoiceId、speed）。
//     优先级：命令行显式参数 > GUI 设置 > 内置默认值。没有 GUI 设置时行为与以前相同。
//     合成机和运行 QQ 的主机分开时，每次合成前先在合成机上执行：
//       node fish_voice.js --pull-gui-settings
//     它从标准输入读取 fish-gui-bridge.ps1 -Action settings 输出的 JSON（不含密钥），
//     写入本目录 gui-settings.snapshot.json；之后的合成自动读取这份快照。
//     --gui-settings <fish-audio.json | 快照.json>  直接指定设置文件
//     --no-gui-settings                忽略 GUI 设置，只用命令行参数和内置默认值
//     --api-base <url>                 显式指定 API 地址
//     --show-settings                  只输出本次会采用的设置及来源，然后退出（不联网）
//   API Key：快照显示 GUI 保存了可用 Key 时，本机不直接调用 Fish Audio，而是输出 remoteTts 请求文件，
//     由运行 QQ 的主机上的 gui\fish-gui-bridge.ps1 -Action tts 解密 Key 并调用 Fish Audio；
//     取回音频后执行 node fish_voice.js --finish-remote --audio <音频> --out <out.silk> 转成 SILK。
//     GUI 没有保存 Key 时，仍在本机用环境变量 FISH_AUDIO_API_KEY 调用。密钥不会被打印或写入文件。
//
//   只做本地转码（不联网、不调用 Fish Audio）:
//     node fish_voice.js --encode-only --in some.wav|mp3|... --out out.silk [--keep-temp]
//   只核对已有的腾讯 SILK（不联网）:
//     node fish_voice.js --inspect <file.silk> [--keep-temp]
//
// 输出: stdout 一行 JSON，含 silkPath、md5、fileSize、duration（整数秒）、rms、waveAmplitudes（15 点），
//       以及可直接交给 send-private.js 的 bridgeArgs（--voice 路径需换成运行 QQ 的主机上的路径）。
// 环境变量: FISH_AUDIO_API_KEY。密钥不会被打印或写入文件。

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const API_BASE = 'https://api.fish.audio';
const DEFAULT_REFERENCE_ID = (process.env.FISH_AUDIO_REFERENCE_ID || '').trim();
const DEFAULT_MODEL = 's3-pro-free';
const BIN = path.join(__dirname, 'bin');
const ENCODER = path.join(BIN, 'silk_encoder');
const DECODER = path.join(BIN, 'silk_decoder');
const GUI_SNAPSHOT = path.join(__dirname, 'gui-settings.snapshot.json');

const argv = process.argv.slice(2);
function has(name) { return argv.includes(name); }
function arg(name, def) { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def; }

function usage() {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').filter(l => l.startsWith('//')).map(l => l.slice(3)).join('\n'));
}

// ---- GUI 设置 ----
function readJsonLoose(p) { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); }

// 返回 { available, settingsFile, settings, keyState, note }
function loadGuiSettings() {
  if (has('--no-gui-settings')) return { available: false, note: '--no-gui-settings' };
  const explicit = arg('--gui-settings');
  const p = explicit || GUI_SNAPSHOT;
  if (!fs.existsSync(p)) return { available: false, settingsFile: false, note: explicit ? '指定的设置文件不存在: ' + explicit : '没有 GUI 设置快照（先运行 --pull-gui-settings）' };
  let j;
  try { j = readJsonLoose(p); } catch (_) { return { available: false, settingsFile: true, note: '设置文件不是有效 JSON: ' + p }; }
  // 允许两种格式：fish-audio.json 本身，或 --pull-gui-settings 写出的快照 { settingsFile, settings, keyState }
  if (j && typeof j === 'object' && ('settingsFile' in j) && ('keyState' in j || 'settings' in j)) {
    if (!j.settingsFile || !j.settings || j.settingsError) return { available: false, settingsFile: !!j.settingsFile, keyState: j.keyState || null, note: j.settingsError || 'GUI 尚未保存设置' };
    return { available: true, settingsFile: true, settings: j.settings, keyState: j.keyState || null, note: 'snapshot:' + p };
  }
  return { available: true, settingsFile: true, settings: j, keyState: 'unknown', note: 'file:' + p };
}

function pullGuiSettings() {
  const raw = fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim();
  const line = raw.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('{')).pop();
  if (!line) throw new Error('标准输入里没有 fish-gui-bridge.ps1 -Action settings 输出的 JSON');
  const j = JSON.parse(line);
  if (!j || j.ok !== true) throw new Error('GUI 设置读取结果无效');
  const snap = { pulledAt: new Date().toISOString(), settingsFile: !!j.settingsFile, settings: j.settings || null, settingsError: j.settingsError || null, keyState: j.keyState || 'missing' };
  const tmp = GUI_SNAPSHOT + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(snap, null, 2));
  fs.renameSync(tmp, GUI_SNAPSHOT);
  const rs = resolveSettings();
  console.log(JSON.stringify(Object.assign({ pulled: true, snapshot: GUI_SNAPSHOT }, settingsReport(rs)), null, 2));
}

function pickSetting(cliName, gui, guiName, def, validate) {
  const cli = arg(cliName);
  if (cli !== undefined) return { value: cli, source: 'cli' };
  if (gui && gui.available && gui.settings && gui.settings[guiName] !== undefined && gui.settings[guiName] !== null && gui.settings[guiName] !== '') {
    const v = gui.settings[guiName];
    if (!validate || validate(v)) return { value: v, source: 'gui' };
    return { value: def, source: 'default', note: 'GUI 的 ' + guiName + ' 无效，已忽略' };
  }
  return { value: def, source: 'default' };
}

function resolveSettings() {
  const gui = loadGuiSettings();
  const apiBase = pickSetting('--api-base', gui, 'apiBase', API_BASE, v => /^https?:\/\//i.test(String(v)));
  const model = pickSetting('--model', gui, 'model', DEFAULT_MODEL);
  const referenceId = pickSetting('--reference-id', gui, 'activeVoiceId', DEFAULT_REFERENCE_ID);
  const speed = pickSetting('--speed', gui, 'speed', 1.0, v => Number.isFinite(Number(v)));
  return {
    gui,
    apiBase: String(apiBase.value).replace(/\/+$/, ''), model: String(model.value), referenceId: String(referenceId.value), speed: Number(speed.value),
    sources: { apiBase: apiBase.source, model: model.source, referenceId: referenceId.source, speed: speed.source },
    notes: [apiBase.note, model.note, referenceId.note, speed.note].filter(Boolean),
  };
}

function settingsReport(rs) {
  return {
    apiBase: rs.apiBase, model: rs.model, referenceId: rs.referenceId, speed: rs.speed, sources: rs.sources,
    guiSettings: { loaded: !!rs.gui.available, settingsFile: rs.gui.settingsFile === undefined ? null : rs.gui.settingsFile, keyState: rs.gui.keyState || null, note: rs.gui.note || null },
    keyRoute: rs.gui.keyState === 'ok' ? 'gui-key-remote' : 'local-env',
    notes: rs.notes,
  };
}

function apiKey() {
  const k = process.env.FISH_AUDIO_API_KEY;
  if (!k) throw new Error('缺少环境变量 FISH_AUDIO_API_KEY');
  return k;
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.error) throw new Error(cmd + ' 无法运行: ' + r.error.message);
  if (r.status !== 0) throw new Error(cmd + ' 失败: ' + (r.stderr || r.stdout));
  return (r.stdout || '') + (r.stderr || '');
}
function md5(p) { return crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex'); }

function pcmStats(buf) {
  const n = Math.floor(buf.length / 2);
  let sum = 0, peak = 0;
  const s = new Int16Array(n);
  for (let i = 0; i < n; i++) { const v = buf.readInt16LE(i * 2); s[i] = v; sum += v * v; if (Math.abs(v) > peak) peak = Math.abs(v); }
  const rms = n ? Math.sqrt(sum / n) : 0;
  const seg = [];
  for (let k = 0; k < 15; k++) { const a = Math.floor(n * k / 15), b = Math.floor(n * (k + 1) / 15); let ss = 0; for (let i = a; i < b; i++) ss += s[i] * s[i]; seg.push(b > a ? Math.sqrt(ss / (b - a)) : 0); }
  const mx = Math.max(...seg, 1);
  return { samples: n, seconds: n / 24000, rms: Math.round(rms * 10) / 10, rmsDb: rms > 0 ? Math.round(20 * Math.log10(rms / 32768) * 100) / 100 : -Infinity, peak, waveAmplitudes: seg.map(x => Math.round(x / mx * 100)) };
}

function bridgeArgs(summary) {
  return '--voice <QQ主机上的silk路径> --duration ' + summary.duration + ' --wave ' + summary.waveAmplitudes.join(',');
}

// 解码已有 SILK 并汇总
function inspectSilk(silkPath, meta, tmpDir, keepTemp) {
  const base = path.join(tmpDir, path.basename(silkPath).replace(/\.silk$/i, ''));
  const dec = base + '.decoded.pcm', wav = base + '.decoded.wav';
  run(DECODER, [silkPath, dec, '-Fs_API', '24000']);
  run('ffmpeg', ['-v', 'error', '-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', dec, wav]);
  const sb = fs.readFileSync(silkPath);
  const headerOk = sb.length > 10 && sb[0] === 0x02 && sb.slice(1, 10).toString('latin1') === '#!SILK_V3';
  const tailFFFF = sb[sb.length - 2] === 0xff && sb[sb.length - 1] === 0xff;
  const st = pcmStats(fs.readFileSync(dec));
  const nonSilent = st.rms > 200 && st.peak > 1000;
  const summary = {
    ok: headerOk && !tailFFFF && nonSilent,
    text: meta.text != null ? meta.text : null, model: meta.model || null, voice: meta.voice || null,
    speed: meta.speed != null ? meta.speed : null,
    silkPath, md5: md5(silkPath), fileSize: sb.length,
    duration: Math.max(1, Math.round(st.seconds)), decodedSeconds: Math.round(st.seconds * 1000) / 1000,
    rms: st.rms, rmsDb: st.rmsDb, peak: st.peak,
    headerHex: sb.slice(0, 10).toString('hex'), headerOk, tailHex: sb.slice(-2).toString('hex'), tailFFFF, nonSilent,
    waveAmplitudes: st.waveAmplitudes,
  };
  if (keepTemp) summary.files = { decodedPcm: dec, decodedWav: wav };
  summary.bridgeArgs = bridgeArgs(summary);
  return summary;
}

function toSilk(input, silkPath, meta, inputIsRawPcm24k, keepTemp) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-voice-'));
  const pcm = path.join(tmpDir, 'in.24k.pcm');
  const inArgs = inputIsRawPcm24k ? ['-f', 's16le', '-ar', '24000', '-ac', '1'] : [];
  fs.mkdirSync(path.dirname(silkPath), { recursive: true });
  run('ffmpeg', ['-v', 'error', '-y', ...inArgs, '-i', input, '-ar', '24000', '-ac', '1', '-f', 's16le', pcm]);
  run(ENCODER, [pcm, silkPath, '-Fs_API', '24000', '-tencent', '-quiet']);
  const summary = inspectSilk(silkPath, meta, tmpDir, keepTemp);
  if (keepTemp) summary.files = Object.assign({ pcm }, summary.files || {});
  else { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} }
  return summary;
}

function audioToSilk(audio, silkPath, meta, keepTemp) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-voice-'));
  const raw = path.join(tmpDir, 'fish.pcm');
  fs.writeFileSync(raw, audio);
  try {
    return toSilk(raw, silkPath, meta, audio.slice(0, 4).toString('latin1') !== 'RIFF', keepTemp);
  } finally { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} }
}

function remotePaths() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex');
  return { request: GUI_REMOTE_TMP + '\\fish-tts-req-' + stamp + '.json', audio: GUI_REMOTE_TMP + '\\fish-tts-audio-' + stamp + '.bin' };
}
const GUI_REMOTE_TMP = (process.env.FISH_REMOTE_TMP || path.join(os.tmpdir(), 'nexus-fish-transfer')).trim();
const PS51 = '& "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "C:\\Nexus\\gui\\fish-gui-bridge.ps1"';

async function tts() {
  let text = arg('--text');
  if (!text && arg('--text-file')) text = fs.readFileSync(arg('--text-file'), 'utf8').replace(/^\uFEFF/, '').trim();
  const out = arg('--out');
  if (!text || !out) throw new Error('合成需要 --text（或 --text-file）和 --out');
  const rs = resolveSettings();
  const model = rs.model;
  const referenceId = rs.referenceId;
  if (!referenceId) throw new Error('缺少声线 reference_id：请传 --reference-id、在 GUI 中配置声线，或设置环境变量 FISH_AUDIO_REFERENCE_ID');
  const speed = rs.speed;
  const apiBase = rs.apiBase;
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new Error('语速需在 0.5 到 2 之间（来源：' + rs.sources.speed + '）');
  const payload = { text, format: 'pcm', sample_rate: 24000, normalize: true, latency: 'normal', reference_id: referenceId };
  if (speed !== 1.0) payload.prosody = { speed, volume: 0 };
  const useRemoteKey = rs.gui.keyState === 'ok' && !has('--force-local-key');
  if (has('--dry-run')) {
    const dry = { dryRun: true, endpoint: 'POST ' + apiBase + '/v1/tts', headers: { Authorization: useRemoteKey ? 'Bearer <GUI 保存的 API Key，在 QQ 主机上解密>' : 'Bearer <FISH_AUDIO_API_KEY>', 'Content-Type': 'application/json', model }, body: payload, out: path.resolve(out), settings: settingsReport(rs) };
    if (useRemoteKey) {
      const rp = remotePaths();
      dry.remoteTts = remotePlan(rp, apiBase, model, payload);
    }
    console.log(JSON.stringify(dry, null, 2));
    return;
  }
  if (useRemoteKey) {
    // GUI 保存了 Key：不在本机调用，写出请求文件，交给运行 QQ 的主机上的 fish-gui-bridge.ps1 -Action tts
    const rp = remotePaths();
    const reqLocal = path.join(os.tmpdir(), rp.request.split('\\').pop());
    fs.writeFileSync(reqLocal, JSON.stringify({ apiBase, model, body: payload }));
    const metaLocal = path.resolve(out) + '.remote-meta.json';
    fs.writeFileSync(metaLocal, JSON.stringify({ text, model, referenceId, speed, apiBase, sources: rs.sources, remoteAudio: rp.audio, remoteRequest: rp.request }, null, 2));
    console.log(JSON.stringify(Object.assign({ remoteTtsRequired: true, requestLocal: reqLocal, metaLocal, settings: settingsReport(rs) }, remotePlan(rp, apiBase, model, payload)), null, 2));
    return;
  }
  const res = await fetch(apiBase + '/v1/tts', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey(), 'Content-Type': 'application/json', model },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 500);
    const quota = res.status === 402 || /balance|credit|quota|insufficient/i.test(body);
    throw new Error('TTS 失败 HTTP ' + res.status + (quota ? '（可能是 Fish Audio 额度不足，请检查账号余额）' : '') + ': ' + body);
  }
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length < 1000) throw new Error('TTS 返回音频过小: ' + audio.length);
  const silkPath = path.resolve(out);
  const summary = audioToSilk(audio, silkPath, { text, model, voice: 'reference_id:' + referenceId, speed }, has('--keep-temp'));
  summary.settings = settingsReport(rs);
  summary.keyRoute = 'local-env';
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.ok) process.exit(1);
}

function remotePlan(rp, apiBase, model, payload) {
  return {
    remoteRequest: rp.request,
    remoteAudio: rp.audio,
    steps: [
      '1. 把 requestLocal 复制到 QQ 主机 ' + rp.request,
      '2. QQ 主机 PowerShell 执行: ' + PS51 + ' -Action tts -RequestFile "' + rp.request + '" -OutFile "' + rp.audio + '"',
      '3. 把 QQ 主机上的 ' + rp.audio + ' 复制回本机 <音频文件>',
      '4. 本机执行: node fish_voice.js --finish-remote --audio <音频文件> --out <out.silk>',
      '5. 删除 QQ 主机上的请求文件和音频文件',
    ],
  };
}

function finishRemote() {
  const audioPath = arg('--audio'), out = arg('--out');
  if (!audioPath || !out) throw new Error('--finish-remote 需要 --audio 和 --out');
  const silkPath = path.resolve(out);
  const metaLocal = silkPath + '.remote-meta.json';
  let meta = {};
  if (fs.existsSync(metaLocal)) meta = readJsonLoose(metaLocal);
  const audio = fs.readFileSync(audioPath);
  if (audio.length < 1000) throw new Error('音频过小: ' + audio.length);
  const summary = audioToSilk(audio, silkPath, { text: meta.text != null ? meta.text : null, model: meta.model || null, voice: meta.referenceId ? 'reference_id:' + meta.referenceId : null, speed: meta.speed != null ? meta.speed : null }, has('--keep-temp'));
  summary.keyRoute = 'gui-key-remote';
  if (meta.sources) summary.sources = meta.sources;
  try { fs.rmSync(metaLocal, { force: true }); } catch (_) {}
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.ok) process.exit(1);
}

async function main() {
  if (has('--help') || argv.length === 0) { usage(); return; }
  if (has('--pull-gui-settings')) return pullGuiSettings();
  if (has('--show-settings')) { console.log(JSON.stringify(settingsReport(resolveSettings()), null, 2)); return; }
  for (const b of [ENCODER, DECODER]) if (!fs.existsSync(b)) throw new Error('缺少 ' + b);
  if (has('--encode-only')) {
    const input = arg('--in'), out = arg('--out');
    if (!input || !out) throw new Error('--encode-only 需要 --in 和 --out');
    if (!fs.existsSync(input)) throw new Error('输入文件不存在: ' + input);
    const s = toSilk(path.resolve(input), path.resolve(out), { voice: 'encode-only' }, false, has('--keep-temp'));
    console.log(JSON.stringify(s, null, 2));
    if (!s.ok) process.exit(1);
    return;
  }
  if (has('--finish-remote')) return finishRemote();
  if (has('--inspect')) {
    const silk = path.resolve(arg('--inspect'));
    if (!fs.existsSync(silk)) throw new Error('文件不存在: ' + silk);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-voice-'));
    let s;
    try { s = inspectSilk(silk, { voice: 'inspect' }, tmpDir, has('--keep-temp')); }
    finally { if (!has('--keep-temp')) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} } }
    console.log(JSON.stringify(s, null, 2));
    if (!s.ok) process.exit(1);
    return;
  }
  if (has('--tts') || arg('--text') || arg('--text-file')) return tts();
  usage();
}
main().then(() => {}).catch(e => { console.error('ERROR:', e && e.message || e); process.exit(1); });
