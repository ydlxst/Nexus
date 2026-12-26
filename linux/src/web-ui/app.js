'use strict';
const H = { 'X-Nexus-Local': '1' };
const $ = (id) => document.getElementById(id);

async function api(path, opts) {
  const o = Object.assign({ headers: Object.assign({}, H) }, opts || {});
  if (o.body && typeof o.body !== 'string') { o.body = JSON.stringify(o.body); o.headers['Content-Type'] = 'application/json'; }
  const r = await fetch(path, o);
  let j = null;
  try { j = await r.json(); } catch (_) {}
  if (!r.ok) throw new Error((j && (j.error || j.status)) || ('HTTP ' + r.status));
  return j;
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function t(iso) { try { return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false }); } catch (_) { return iso; } }

async function refreshStatus() {
  try {
    const s = await api('/api/status');
    $('listen').textContent = s.listen ? ('仅本机 ' + s.listen.host + ':' + s.listen.port) : '';
    const q = s.quotaLock || {};
    const btn = $('quota-toggle');
    btn.textContent = q.manualLockOn ? '额度锁：已开启（点击关闭）' : '额度锁：已关闭（点击开启）';
    btn.className = 'big ' + (q.manualLockOn ? 'on' : 'off');
    $('quota-detail').textContent = (q.persistentOwnerOnly ? '配置里的常驻 ownerOnly 也在生效。' : '') + (q.until ? '截止：' + new Date(q.until).toLocaleString('zh-CN') : '') + (q.ownerConfigured ? '' : ' 注意：尚未配置主人 QQ。');
    const a = s.adapter || {};
    const st = s.stats || {};
    const cells = [
      ['适配器', (a.name || '-') + (a.skeleton ? '（骨架）' : '')],
      ['OneBot WS', a.ws || '-'],
      ['Webhook', s.webhookConfigured ? '已配置' : '未配置'],
      ['运行时间', s.uptime_s + ' 秒'],
      ['收到消息', st.received], ['已转发', st.forwarded], ['重复忽略', st.duplicates],
      ['额度锁拦截', st.blockedQuota], ['白名单拦截', st.blockedWhitelist], ['限流拦截', st.blockedRate],
      ['发送成功 / 失败', st.sent + ' / ' + st.sendFailed], ['待重试', s.pending],
      ['Linux QQ', s.probe && s.probe.linuxQqFound == null ? '未探测' : (s.probe && s.probe.linuxQqFound ? '已发现' : '未发现')],
    ];
    $('status').innerHTML = cells.map(([k, v]) => '<div><b>' + esc(k) + '</b>' + esc(v) + '</div>').join('');
  } catch (e) { $('listen').textContent = '状态读取失败：' + e.message; }
}

$('quota-toggle').onclick = async () => {
  try { await api('/api/quota-lock', { method: 'POST', body: { action: 'toggle' } }); await refreshStatus(); } catch (e) { alert('切换失败：' + e.message); }
};

const FIELDS = [
  ['selfUin', '机器人 QQ（selfUin）', 'text'],
  ['ownerUin', '主人 QQ（ownerUin）', 'text'],
  ['ownerOnly', '常驻仅限主人（ownerOnly）', 'bool'],
  ['groupKeywords', '群关键词（逗号分隔）', 'list'],
  ['privateAllowlist', '私聊白名单（空=不限）', 'list'],
  ['groupAllowlist', '群白名单（空=不限）', 'list'],
  ['groupRequireTrigger', '群聊需 @ / 回复 / 关键词', 'bool'],
  ['rateLimit.perMinute', '每分钟最多转发', 'number'],
  ['onebot.httpUrl', 'NapCat HTTP 地址', 'text'],
  ['adapter', '适配器', 'select'],
];
function getPath(o, p) { return p.split('.').reduce((x, k) => (x == null ? x : x[k]), o); }

async function loadConfig() {
  const r = await api('/api/config');
  const c = r.config || {};
  $('config-form').innerHTML = FIELDS.map(([k, label, type]) => {
    const v = getPath(c, k);
    let input;
    if (type === 'bool') input = '<input type="checkbox" data-k="' + k + '" data-t="bool"' + (v ? ' checked' : '') + '>';
    else if (type === 'select') input = '<select data-k="' + k + '" data-t="text">' + ['onebot-v11', 'linux-qq-probe'].map((x) => '<option' + (v === x ? ' selected' : '') + '>' + x + '</option>').join('') + '</select>';
    else if (type === 'list') input = '<input type="text" data-k="' + k + '" data-t="list" value="' + esc((v || []).join(',')) + '">';
    else input = '<input type="' + (type === 'number' ? 'number' : 'text') + '" data-k="' + k + '" data-t="' + type + '" value="' + esc(v) + '">';
    return '<label>' + esc(label) + '</label>' + input;
  }).join('');
}

$('config-save').onclick = async () => {
  const patch = {};
  document.querySelectorAll('#config-form [data-k]').forEach((el) => {
    const k = el.dataset.k, ty = el.dataset.t;
    if (ty === 'bool') patch[k] = el.checked;
    else if (ty === 'list') patch[k] = el.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    else if (ty === 'number') patch[k] = Number(el.value);
    else patch[k] = el.value.trim();
  });
  try { const r = await api('/api/config', { method: 'PUT', body: { config: patch } }); $('config-result').textContent = '已保存：' + r.changed.join('、'); await refreshStatus(); }
  catch (e) { $('config-result').textContent = '保存失败：' + e.message; }
};

$('adapter-check').onclick = async () => {
  $('adapter-check-result').textContent = '检查中…';
  try { const r = await api('/api/adapter/check', { method: 'POST', body: {} }); $('adapter-check-result').textContent = r.ok ? (r.loggedIn ? 'NapCat 已连接并登录' : 'NapCat 已响应，但未确认登录') : ('连接失败：' + (r.error || r.retcode)); }
  catch (e) { $('adapter-check-result').textContent = '检查失败：' + e.message; }
};

$('probe-run').onclick = async () => {
  $('probe-result').textContent = '探测中…';
  try {
    const r = await api('/api/probe', { method: 'POST', body: {} });
    const p = r.probe;
    const lines = [];
    lines.push('探测时间：' + p.probedAt + '（只读：' + p.readOnly + '）');
    lines.push('平台：' + p.platform.os + ' ' + p.platform.arch + '，Node ' + p.platform.node);
    lines.push('QQ 可执行文件：' + (p.binaries.map((b) => b.path + ' [' + b.magic + ']').join('，') || '无'));
    lines.push('安装目录：' + (p.installs.map((i) => i.root).join('，') || '无'));
    lines.push('结论：' + JSON.stringify(p.verdict, null, 2));
    $('probe-result').textContent = lines.join('\n');
    await refreshStatus();
  } catch (e) { $('probe-result').textContent = '探测失败：' + e.message; }
};

async function refreshLogs() {
  try {
    const r = await api('/api/logs?limit=80');
    $('recent').querySelector('tbody').innerHTML = (r.recent || []).map((x) => '<tr><td>' + esc(t(x.at)) + '</td><td>' + (x.dir === 'out' ? '发出' : '收到') + '</td><td>' + esc(x.chat_key) + '</td><td>' + esc(x.result + (x.why ? ' / ' + x.why : '') + (x.reason ? ' / ' + x.reason : '')) + '</td><td class="text">' + esc(x.text) + '</td></tr>').join('') || '<tr><td colspan="5" class="muted">暂无记录</td></tr>';
    $('logs').textContent = (r.logs || []).map((l) => '[' + t(l.at) + '] ' + l.level + ' ' + l.msg).join('\n');
  } catch (e) { /* ignore */ }
}
$('logs-refresh').onclick = refreshLogs;

refreshStatus();
loadConfig().catch(() => {});
refreshLogs();
setInterval(refreshStatus, 3000);
setInterval(refreshLogs, 5000);
