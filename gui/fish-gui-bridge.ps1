<#
  fish-gui-bridge.ps1 - 按需读取 Nexus 设置面板「Fish Audio」页保存的设置（Windows PowerShell 5.1）
  只在被调用时运行一次，随即退出；不常驻，不发送 QQ，不改动桥、托盘或 QQ。

  -Action settings   输出 gui\fish-audio.json 的内容（不含密钥）以及 gui\fish-audio.key 是否存在且能解密。
  -Action tts        用 GUI 保存的 API Key（DPAPI，当前用户）在本机调用 Fish Audio POST /v1/tts，
                     把返回的音频原样写入 -OutFile。请求参数从 -RequestFile（UTF-8 JSON）读取：
                       { apiBase, model, body }
                     密钥只在本进程内存中解密，经子进程环境变量交给本机 node.exe 发请求；
                     不打印、不写日志、不放进命令行参数、不落盘。
  输出：stdout 一行 JSON。退出码：0 成功；2 GUI 没有可用的已保存密钥；1 其它失败。
#>
param(
  [ValidateSet('settings','tts')][string]$Action = 'settings',
  [string]$RequestFile = '',
  [string]$OutFile = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$GuiDir   = $PSScriptRoot
$Root     = Split-Path -Parent $GuiDir
$CfgPath  = Join-Path $GuiDir 'fish-audio.json'
$KeyPath  = Join-Path $GuiDir 'fish-audio.key'
$NodeExe  = Join-Path $Root 'runtime\node.exe'

function Out-Json($o) { [Console]::Out.WriteLine((ConvertTo-Json -InputObject $o -Depth 8 -Compress)) }

function Get-KeyState {
  if (-not (Test-Path -LiteralPath $KeyPath)) { return 'missing' }
  try {
    $enc = ([System.IO.File]::ReadAllText($KeyPath)).Trim()
    if ($enc -eq '') { return 'missing' }
    $sec = $enc | ConvertTo-SecureString -ErrorAction Stop
    $ok = ($sec.Length -gt 0)
    $sec.Dispose()
    if ($ok) { return 'ok' } else { return 'empty' }
  } catch { return 'undecryptable' }
}

if ($Action -eq 'settings') {
  $res = [ordered]@{ ok = $true; settingsFile = (Test-Path -LiteralPath $CfgPath); settings = $null; settingsError = $null; keyState = (Get-KeyState) }
  if ($res.settingsFile) {
    try {
      $txt = [System.IO.File]::ReadAllText($CfgPath, [System.Text.Encoding]::UTF8)
      $res.settings = $txt | ConvertFrom-Json -ErrorAction Stop
    } catch { $res.settingsError = 'fish-audio.json 不是有效的 JSON' }
  }
  Out-Json $res
  exit 0
}

# ---------------- tts
if (-not $RequestFile -or -not $OutFile) { Out-Json @{ ok = $false; error = 'tts 需要 -RequestFile 和 -OutFile' }; exit 1 }
$ks = Get-KeyState
if ($ks -ne 'ok') { Out-Json @{ ok = $false; keyState = $ks; error = 'GUI 没有可用的已保存 API Key' }; exit 2 }
if (-not (Test-Path -LiteralPath $NodeExe)) { Out-Json @{ ok = $false; error = '找不到 runtime\node.exe' }; exit 1 }

$nodeJs = @'
const fs = require('fs');
(async () => {
  const req = JSON.parse(fs.readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''));
  const out = process.argv[3];
  let key = process.env.FISH_AUDIO_API_KEY || '';
  delete process.env.FISH_AUDIO_API_KEY;
  if (!key) { console.log(JSON.stringify({ ok: false, error: '子进程没有收到密钥' })); process.exit(1); }
  const base = String(req.apiBase || 'https://api.fish.audio').replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(base + '/v1/tts', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', model: String(req.model) },
      body: JSON.stringify(req.body),
    });
  } catch (e) {
    const msg = String(e && e.cause && e.cause.code || e && e.message || e).split(key).join('***');
    key = '';
    console.log(JSON.stringify({ ok: false, error: '无法连接 Fish Audio: ' + msg }));
    process.exit(1);
  }
  if (!res.ok) {
    let body = (await res.text()).slice(0, 500);
    if (key) body = body.split(key).join('***');
    key = '';
    const quota = res.status === 402 || /balance|credit|quota|insufficient/i.test(body);
    console.log(JSON.stringify({ ok: false, status: res.status, error: 'TTS 失败 HTTP ' + res.status + (quota ? '（可能是 Fish Audio 额度不足，请检查账号余额）' : '') + ': ' + body }));
    process.exit(1);
  }
  const audio = Buffer.from(await res.arrayBuffer());
  key = '';
  if (audio.length < 1000) { console.log(JSON.stringify({ ok: false, error: 'TTS 返回音频过小: ' + audio.length })); process.exit(1); }
  fs.writeFileSync(out, audio);
  console.log(JSON.stringify({ ok: true, bytes: audio.length }));
})().catch(e => { console.log(JSON.stringify({ ok: false, error: 'TTS 出错: ' + String(e && e.message || e) })); process.exit(1); });
'@

$tmpJs = Join-Path $env:TEMP ('fish-gui-tts-' + [guid]::NewGuid().ToString('N') + '.js')
$bstr = [IntPtr]::Zero
$plain = $null
$sec = $null
try {
  [System.IO.File]::WriteAllText($tmpJs, $nodeJs, (New-Object System.Text.UTF8Encoding($false)))
  $enc = ([System.IO.File]::ReadAllText($KeyPath)).Trim()
  $sec = $enc | ConvertTo-SecureString -ErrorAction Stop
  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  $plain = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $NodeExe
  $psi.Arguments = '"' + $tmpJs + '" "' + $RequestFile + '" "' + $OutFile + '"'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $psi.EnvironmentVariables['FISH_AUDIO_API_KEY'] = $plain
  $p = [System.Diagnostics.Process]::Start($psi)
  $plain = $null
  [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr); $bstr = [IntPtr]::Zero
  $so = $p.StandardOutput.ReadToEndAsync()
  $se = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(180000)) { try { $p.Kill() } catch {}; Out-Json @{ ok = $false; error = 'TTS 请求超时' }; exit 1 }
  $outText = $so.Result.Trim()
  $errText = $se.Result
  $code = $p.ExitCode
  $line = ($outText -split "`n" | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1)
  if ($line) { [Console]::Out.WriteLine($line.Trim()) } else { Out-Json @{ ok = $false; error = ('TTS 子进程没有返回结果，退出码 ' + $code) } }
  if ($code -eq 0 -and $line) { exit 0 } else { exit 1 }
} catch {
  Out-Json @{ ok = $false; error = 'TTS 辅助脚本出错（内容不含密钥）' }
  exit 1
} finally {
  $plain = $null
  if ($bstr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  if ($sec) { $sec.Dispose() }
  Remove-Item -LiteralPath $tmpJs -Force -ErrorAction SilentlyContinue
}
