#!/usr/bin/env node
'use strict';
// 官方 Linux 版 NTQQ 环境与注入可行性「只读」探测。
// 只读取文件是否存在、版本号、package.json 的 main 字段、文件头魔数；
// 不修改 QQ 的任何文件，不启动 QQ，不注入任何代码，不读取登录凭据或聊天数据。

const fs = require('fs');
const path = require('path');
const os = require('os');

function exists(p) { try { fs.accessSync(p); return true; } catch (_) { return false; } }
function statSafe(p) { try { return fs.statSync(p); } catch (_) { return null; } }
function readJsonSafe(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; } }
function readTextSafe(p, max) { try { return fs.readFileSync(p, 'utf8').slice(0, max || 65536); } catch (_) { return ''; } }

function magic(p) {
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const b = Buffer.alloc(4);
    fs.readSync(fd, b, 0, 4, 0);
    if (b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) return 'elf';
    if (b.toString('latin1', 0, 2) === 'MZ') return 'pe';
    if (b.toString('latin1', 0, 2) === '#!') return 'script';
    return 'other';
  } catch (_) { return ''; } finally { if (fd != null) try { fs.closeSync(fd); } catch (_) {} }
}

function whichAll(names) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const found = [];
  for (const n of names) for (const d of dirs) { const p = path.join(d, n); if (exists(p)) found.push(p); }
  return found;
}

function findAppDirs(root) {
  // Linux QQ 可能是 resources/app，也可能是 versions/<ver>/resources/app
  const out = [];
  const direct = path.join(root, 'resources', 'app');
  if (exists(direct)) out.push(direct);
  const vdir = path.join(root, 'versions');
  const vs = statSafe(vdir);
  if (vs && vs.isDirectory()) {
    for (const v of fs.readdirSync(vdir)) {
      const a = path.join(vdir, v, 'resources', 'app');
      if (exists(a)) out.push(a);
    }
  }
  return out;
}

function inspectApp(appDir) {
  const info = { appDir, layout: '', main: '', version: '', electronHint: '', liteloader: { installed: false, markers: [] }, napcat: { markers: [] }, asar: false, writable: false };
  const pkgPath = path.join(appDir, 'package.json');
  const pkg = readJsonSafe(pkgPath);
  if (pkg) {
    info.layout = 'plain';
    info.main = String(pkg.main || '');
    info.version = String(pkg.version || '');
  }
  const asar = path.join(appDir, 'application.asar');
  if (exists(asar) || exists(path.join(appDir, 'app.asar'))) { info.asar = true; if (!info.layout) info.layout = 'asar'; }
  if (exists(path.join(appDir, 'application.asar.unpacked'))) info.layout = info.layout || 'asar-unpacked';
  const markers = [
    ['app_launcher/LiteLoader.js', path.join(appDir, 'app_launcher', 'LiteLoader.js')],
    ['liteloader.cjs', path.join(appDir, 'liteloader.cjs')],
  ];
  for (const [name, p] of markers) if (exists(p)) info.liteloader.markers.push(name);
  if (/LiteLoader/i.test(info.main)) info.liteloader.markers.push('package.json main -> ' + info.main);
  const launcher = path.join(appDir, 'app_launcher');
  if (exists(launcher)) {
    try { for (const f of fs.readdirSync(launcher)) if (/liteloader/i.test(f) && !info.liteloader.markers.includes('app_launcher/' + f)) info.liteloader.markers.push('app_launcher/' + f); } catch (_) {}
  }
  info.liteloader.installed = info.liteloader.markers.length > 0;
  try {
    for (const f of fs.readdirSync(appDir)) if (/napcat/i.test(f)) info.napcat.markers.push(f);
    if (exists(launcher)) for (const f of fs.readdirSync(launcher)) if (/napcat/i.test(f)) info.napcat.markers.push('app_launcher/' + f);
  } catch (_) {}
  if (/napcat/i.test(info.main)) info.napcat.markers.push('package.json main -> ' + info.main);
  try { fs.accessSync(pkg ? pkgPath : appDir, fs.constants.W_OK); info.writable = true; } catch (_) { info.writable = false; }
  return info;
}

function electronVersionNear(root) {
  for (const f of ['version', path.join('resources', 'version')]) {
    const t = readTextSafe(path.join(root, f), 200).trim();
    if (/^\d+\.\d+/.test(t)) return t;
  }
  return '';
}

function probe(options) {
  const o = options || {};
  const home = o.home || os.homedir();
  const roots = o.roots || ['/opt/QQ', '/usr/share/QQ', '/usr/lib/QQ', '/opt/linuxqq', path.join(home, '.local', 'share', 'QQ')];
  const result = {
    probedAt: new Date().toISOString(),
    readOnly: true,
    platform: { os: process.platform, arch: process.arch, node: process.version, release: os.release() },
    display: { DISPLAY: !!process.env.DISPLAY, WAYLAND_DISPLAY: !!process.env.WAYLAND_DISPLAY },
    binaries: [],
    desktopEntries: [],
    installs: [],
    dataDirs: [],
    napcat: { found: [], running: null },
    liteloaderProfileEnv: process.env.LITELOADERQQNT_PROFILE ? '(set)' : '',
    verdict: {},
  };

  for (const p of whichAll(['qq', 'linuxqq', 'QQ'])) result.binaries.push({ path: p, magic: magic(p) });
  for (const r of roots) {
    for (const exe of ['qq', 'QQ']) { const p = path.join(r, exe); if (exists(p) && !result.binaries.some((b) => b.path === p)) result.binaries.push({ path: p, magic: magic(p) }); }
  }
  for (const d of ['/usr/share/applications', path.join(home, '.local', 'share', 'applications')]) {
    try { for (const f of fs.readdirSync(d)) if (/qq/i.test(f) && f.endsWith('.desktop')) result.desktopEntries.push(path.join(d, f)); } catch (_) {}
  }

  const installRoots = new Set(roots.filter(exists));
  for (const b of result.binaries) { try { installRoots.add(path.dirname(fs.realpathSync(b.path))); } catch (_) {} }
  for (const r of installRoots) {
    const apps = findAppDirs(r);
    const inst = { root: r, electron: electronVersionNear(r), apps: apps.map(inspectApp) };
    result.installs.push(inst);
  }

  for (const d of [path.join(home, '.config', 'QQ'), path.join(home, 'Documents', 'Tencent Files'), path.join(home, '.config', 'QQ', 'NapCat')]) {
    if (exists(d)) result.dataDirs.push(d);
  }
  for (const d of ['/opt/QQ/resources/app/napcat', path.join(home, 'NapCat'), path.join(home, 'napcat'), '/opt/napcat']) if (exists(d)) result.napcat.found.push(d);

  const apps = result.installs.flatMap((i) => i.apps);
  const qqFound = result.binaries.length > 0 || apps.length > 0;
  const lite = apps.some((a) => a.liteloader.installed);
  const napcatPatched = apps.some((a) => a.napcat.markers.length > 0);
  const notes = [];
  if (!qqFound) notes.push('未发现官方 Linux 版 QQ 的安装痕迹（本机可能尚未安装，或安装在非常规路径）。');
  else notes.push('发现 Linux QQ 安装痕迹，共 ' + apps.length + ' 个 app 目录。');
  if (apps.some((a) => a.asar)) notes.push('存在 app.asar / application.asar：注入需要改 package.json 的 main 指向引导脚本，QQ 更新后会被覆盖。');
  if (lite) notes.push('检测到 LiteLoaderQQNT 痕迹。');
  if (napcatPatched || result.napcat.found.length) notes.push('检测到 NapCat 痕迹。');
  if (!result.display.DISPLAY && !result.display.WAYLAND_DISPLAY) notes.push('当前没有图形显示环境：Electron 版 QQ 需要桌面或 Xvfb 虚拟显示。');
  notes.push('本探测不判断 QQ 内部接口是否可用；真正的注入适配需要在装好 Linux QQ 的目标机器上单独验证。');

  result.verdict = {
    linuxQqFound: qqFound,
    liteLoaderDetected: lite,
    napcatDetected: napcatPatched || result.napcat.found.length > 0,
    injectionFeasibleInPrinciple: qqFound && apps.length > 0,
    recommendedAdapter: 'onebot-v11',
    notes,
  };
  return result;
}

class LinuxQqProbeAdapter {
  constructor(opts, hooks) {
    this.name = 'linux-qq-probe';
    this.opts = opts || {};
    this.hooks = hooks || {};
    this.last = null;
  }
  start() { this.last = probe(this.opts); }
  stop() {}
  probeNow() { this.last = probe(this.opts); return this.last; }
  async sendPrivate() { return { ok: false, status: 'FAILED', error: 'linux_qq_injection_not_implemented' }; }
  async sendGroup() { return { ok: false, status: 'FAILED', error: 'linux_qq_injection_not_implemented' }; }
  status() {
    const v = this.last && this.last.verdict;
    return { name: this.name, skeleton: true, linuxQqFound: v ? v.linuxQqFound : null, liteLoaderDetected: v ? v.liteLoaderDetected : null };
  }
}

module.exports = { probe, LinuxQqProbeAdapter, inspectApp, findAppDirs };

if (require.main === module) {
  const args = process.argv.slice(2);
  const opts = {};
  const ri = args.indexOf('--root');
  if (ri >= 0 && args[ri + 1]) opts.roots = [args[ri + 1]];
  process.stdout.write(JSON.stringify(probe(opts), null, 2) + '\n');
}
