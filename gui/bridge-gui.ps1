<#
  bridge-gui.ps1 - 连通桥（Bridge）按需拉起的设置面板（PowerShell 5.1 + WPF），由 bridge-tray.exe 托盘程序打开
  入口：C:\Nexus\gui.cmd
  只读写 bridge\config.json、bridge\state\quota-guard.json，并只操作 bridge.js 进程；
  不修改 bridge\src\*.js，不重启、不结束 QQ，不调用 start.cmd / start.ps1。
  关闭窗口 = 直接退出 powershell.exe，释放界面内存；托盘常驻由 bridge-tray.exe 负责。
  收到 Local\BridgeGuiPanelShow 信号时置前；收到 Local\BridgeGuiPanelClose 信号时关闭。

  参数（仅供自测）：
    -BridgeRoot <目录>   指定 Bridge 根目录（默认脚本上级目录）
    -SelfTest            不显示窗口，加载 XAML 与数据后输出检查结果并退出（不做单实例检查）
    -RenderDir <目录>    不显示窗口，把五个页面渲染为 PNG 保存到该目录后退出
    -CloseDryRun         只列出托盘「关闭」将会停止的进程 / 暂停的计划任务，不做任何操作
#>
param(
  [string]$BridgeRoot = "",
  [switch]$SelfTest,
  [string]$RenderDir = "",
  [switch]$CloseDryRun
)

$ErrorActionPreference = 'Stop'
if (-not $BridgeRoot) { $BridgeRoot = Split-Path -Parent $PSScriptRoot }
$BridgeRoot = [System.IO.Path]::GetFullPath($BridgeRoot)

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Xaml

$script:Root       = $BridgeRoot
$script:BridgeDir  = Join-Path $script:Root 'bridge'
$script:ConfigPath = Join-Path $script:BridgeDir 'config.json'
$script:StateDir   = Join-Path $script:BridgeDir 'state'
$script:QuotaPath  = Join-Path $script:StateDir 'quota-guard.json'
$script:QuotaJs    = Join-Path $script:BridgeDir 'src\quota-guard.js'
$script:PendingPath= Join-Path $script:StateDir 'pending.json'
$script:LogDir     = Join-Path $script:BridgeDir 'logs'
$script:NodeExe    = Join-Path $script:Root 'runtime\node.exe'
if (-not (Test-Path $script:NodeExe)) { $alt = Join-Path (Split-Path -Parent $PSScriptRoot) 'runtime\node.exe'; if (Test-Path $alt) { $script:NodeExe = $alt } else { $c = Get-Command node -ErrorAction SilentlyContinue; if ($c) { $script:NodeExe = $c.Source } } }

$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:Loading = $false
$script:LogFollow = $true
$script:LastLogSig = ''
$script:Mutex = $null
$script:ShowEvent = $null

# ------------------------------------------------------------------ 基础工具
function Read-TextShared([string]$Path) {
  $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
  try {
    $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8, $true)
    try { return $sr.ReadToEnd() } finally { $sr.Dispose() }
  } finally { $fs.Dispose() }
}

function Read-JsonFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  $t = Read-TextShared $Path
  if ($t.Length -gt 0 -and $t[0] -eq [char]0xFEFF) { $t = $t.Substring(1) }
  if ([string]::IsNullOrWhiteSpace($t)) { return $null }
  return ($t | ConvertFrom-Json)
}

# 通过随桥附带的 node.exe 修改 JSON：解析 -> 只改指定字段（对象递归合并）-> 写 .tmp -> 替换；UTF-8 无 BOM，保留其余全部字段与键顺序
$script:PatchJs = @'
const fs = require('fs');
const path = require('path');
const file = process.argv[2];
const patchFile = process.argv[3];
function fail(m) { console.error('ERR ' + m); process.exit(2); }
let patch;
try { patch = JSON.parse(fs.readFileSync(patchFile, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { fail('patch unreadable: ' + e.message); }
let obj = {};
if (fs.existsSync(file)) {
  const txt = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (txt.trim() !== '') {
    try { obj = JSON.parse(txt); } catch (e) { fail('config is not valid JSON, nothing written: ' + e.message); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('config root is not an object, nothing written');
  }
}
function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function merge(dst, src) {
  for (const k of Object.keys(src)) {
    if (isObj(src[k])) { if (!isObj(dst[k])) dst[k] = {}; merge(dst[k], src[k]); }
    else dst[k] = src[k];
  }
}
merge(obj, patch);
const out = JSON.stringify(obj, null, 2) + '\n';
JSON.parse(out);
fs.mkdirSync(path.dirname(file), { recursive: true });
const tmp = file + '.gui-' + process.pid + '.tmp';
fs.writeFileSync(tmp, out, 'utf8');
let lastErr = null;
for (let i = 0; i < 10; i++) {
  try { fs.renameSync(tmp, file); lastErr = null; break; }
  catch (e) { lastErr = e; const end = Date.now() + 100; while (Date.now() < end) {} }
}
if (lastErr) {
  try { fs.copyFileSync(tmp, file); fs.unlinkSync(tmp); lastErr = null; } catch (e) { lastErr = e; }
}
if (lastErr) { try { fs.unlinkSync(tmp); } catch (_) {} fail('replace failed: ' + lastErr.message); }
console.log('OK');
'@

function ConvertTo-ArgString([string[]]$Arguments) {
  $parts = foreach ($a in $Arguments) {
    $s = [string]$a
    if ($s -match '[\s"]' -or $s -eq '') { '"' + ($s -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' } else { $s }
  }
  return ($parts -join ' ')
}

function Invoke-Node([string[]]$Arguments, [string]$WorkDir = "") {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $script:NodeExe
  $psi.Arguments = ConvertTo-ArgString $Arguments
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  if ($WorkDir) { $psi.WorkingDirectory = $WorkDir }
  $p = [System.Diagnostics.Process]::Start($psi)
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(20000)) { try { $p.Kill() } catch {} ; throw "node 执行超时" }
  $p.WaitForExit()
  return [pscustomobject]@{ ExitCode = $p.ExitCode; StdOut = $outTask.Result; StdErr = $errTask.Result }
}

function Save-JsonPatch([string]$File, $Patch) {
  $patchJson = ConvertTo-Json -InputObject $Patch -Depth 20 -Compress
  $id = [guid]::NewGuid().ToString('N')
  $tmpDir = [System.IO.Path]::GetTempPath()
  $jsPath = Join-Path $tmpDir ("bridge-gui-patch-" + $id + ".cjs")
  $pPath  = Join-Path $tmpDir ("bridge-gui-patch-" + $id + ".json")
  try {
    [System.IO.File]::WriteAllText($jsPath, $script:PatchJs, $script:Utf8NoBom)
    [System.IO.File]::WriteAllText($pPath, $patchJson, $script:Utf8NoBom)
    $r = Invoke-Node -Arguments @($jsPath, $File, $pPath)
    if ($r.ExitCode -ne 0) { throw ("保存失败：" + ($r.StdErr + $r.StdOut).Trim()) }
  } finally {
    Remove-Item -LiteralPath $jsPath, $pPath -Force -ErrorAction SilentlyContinue
  }
}

function Get-Prop($Obj, [string]$Name, $Default = $null) {
  if ($null -eq $Obj) { return $Default }
  $p = $Obj.PSObject.Properties[$Name]
  if ($null -eq $p -or $null -eq $p.Value) { return $Default }
  return $p.Value
}

# ------------------------------------------------------------------ 状态读取
function Get-BridgeProcesses {
  $bridgeJs = Join-Path $script:BridgeDir 'src\bridge.js'
  $list = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $cl = [string]$_.CommandLine
    if ($cl -notmatch 'bridge\.js') { return $false }
    if ($cl -like "*$bridgeJs*") { return $true }
    if ($cl -match '(^|[\s"\\/])src[\\/]bridge\.js') { return $true }
    return $false
  })
  return $list
}

function Get-SuperviseProcesses {
  $sup = Join-Path $script:Root 'scripts\supervise.ps1'
  return @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    ($_.Name -match '^(powershell|pwsh)\.exe$') -and ([string]$_.CommandLine -like "*$sup*" -or [string]$_.CommandLine -match 'supervise\.ps1')
  })
}

function Get-SuperviseTasks {
  try {
    return @(Get-ScheduledTask -ErrorAction Stop | Where-Object {
      $acts = @($_.Actions | ForEach-Object { ([string]$_.Execute) + ' ' + ([string]$_.Arguments) }) -join ' '
      $acts -match 'supervise\.ps1'
    })
  } catch { return @() }
}

function Get-EnginePort {
  $port = 3902
  try { $c = Read-JsonFile (Join-Path $script:Root 'config.json'); if ($c -and $c.port) { $port = [int]$c.port } } catch {}
  return $port
}

function Test-EngineUp([int]$Port) {
  try {
    $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$Port/health")
    $req.Timeout = 1500; $req.ReadWriteTimeout = 1500; $req.Proxy = $null
    $resp = $req.GetResponse()
    try {
      $sr = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
      $body = $sr.ReadToEnd(); $sr.Close()
    } finally { $resp.Close() }
    $j = $body | ConvertFrom-Json
    return [pscustomobject]@{ Up = [bool]$j.ok; Online = (Get-Prop $j 'online' $null) }
  } catch {
    return [pscustomobject]@{ Up = $false; Online = $null }
  }
}

function Get-QuotaStatus {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $exists = Test-Path -LiteralPath $script:QuotaPath
  $g = $null; $bad = $false
  if ($exists) { try { $g = Read-JsonFile $script:QuotaPath; if ($null -eq $g) { $bad = $true } } catch { $bad = $true } }
  $until = $null
  if ($g) { $u = Get-Prop $g 'until' $null; if (($u -is [ValueType]) -and -not ($u -is [bool])) { $until = [double]$u } }
  $ownerOnly = $false
  if ($g) { $ownerOnly = ((Get-Prop $g 'ownerOnly' $false) -eq $true) }
  $active = $ownerOnly -and ($null -ne $until) -and ($now -lt $until)
  if (-not $exists) { $detail = '状态文件不存在，视为关闭' }
  elseif ($bad) { $detail = '状态文件无法解析，视为关闭' }
  elseif ($active) { $detail = '仅转发本人 10002 的私聊；所有群聊和其他私聊都被拦截' }
  elseif ($ownerOnly -and $null -ne $until -and $now -ge $until) { $detail = '已到期，视为关闭' }
  else { $detail = '正常转发（仍受暂停规则约束）' }
  $untilText = '—'
  if ($null -ne $until) {
    $d = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$until).ToOffset([TimeSpan]::FromHours(8))
    $untilText = $d.ToString('yyyy-MM-dd HH:mm:ss') + ' (UTC+8)'
    if ($until -ge 4102415999000) { $untilText += '（长期）' }
  }
  return [pscustomobject]@{ Active = $active; Detail = $detail; UntilText = $untilText }
}

function Get-PendingCount {
  if (-not (Test-Path -LiteralPath $script:PendingPath)) { return 0 }
  try {
    $j = Read-JsonFile $script:PendingPath
    if ($null -eq $j) { return 0 }
    if ($j -is [array]) { return $j.Count }
    return @($j).Count
  } catch { return -1 }
}

function Get-StatusSnapshot {
  $procs = @(Get-BridgeProcesses)
  $port = Get-EnginePort
  $eng = Test-EngineUp $port
  $q = Get-QuotaStatus
  $pend = Get-PendingCount
  $mem = 0.0
  foreach ($p in $procs) { try { $mem += (Get-Process -Id $p.ProcessId -ErrorAction Stop).WorkingSet64 / 1MB } catch {} }
  return [pscustomobject]@{ Procs = $procs; Port = $port; Engine = $eng; Quota = $q; Pending = $pend; MemMB = $mem }
}

# ------------------------------------------------------------------ 桥进程控制（只针对 bridge.js，不碰 QQ）
if (-not ('BridgeGuiNative' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BridgeGuiNative {
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint dwProcessId);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint dwCtrlEvent, uint dwProcessGroupId);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  public static bool SendCtrlC(uint pid) {
    FreeConsole();
    if (!AttachConsole(pid)) return false;
    SetConsoleCtrlHandler(IntPtr.Zero, true);
    bool ok = GenerateConsoleCtrlEvent(0, 0);
    System.Threading.Thread.Sleep(200);
    FreeConsole();
    SetConsoleCtrlHandler(IntPtr.Zero, false);
    return ok;
  }
}
'@
}

function Start-BridgeProcess {
  $procs = @(Get-BridgeProcesses)
  if ($procs.Count -gt 0) { return "桥进程已在运行（PID $($procs[0].ProcessId)），未重复启动" }
  if (-not (Test-Path (Join-Path $script:BridgeDir 'src\bridge.js'))) { throw "找不到 bridge\src\bridge.js" }
  Start-Process -FilePath $script:NodeExe -ArgumentList 'src/bridge.js' -WorkingDirectory $script:BridgeDir -WindowStyle Hidden
  Start-Sleep -Milliseconds 1200
  $procs = @(Get-BridgeProcesses)
  if ($procs.Count -gt 0) { return "桥进程已启动（PID $($procs[0].ProcessId)）" }
  return "已发出启动命令，但暂未检测到桥进程，请稍后刷新"
}

# 优雅停止：向桥进程所在控制台发送 Ctrl+C（node 映射为 SIGINT，bridge.js 会保存状态后退出）；超时仍未退出才强制结束
function Stop-BridgeProcess([int]$GraceMs = 8000) {
  $procs = @(Get-BridgeProcesses)
  if ($procs.Count -eq 0) { return "桥进程本来就没有运行" }
  $ids = @($procs | ForEach-Object { [int]$_.ProcessId })
  $sent = $true
  foreach ($id in $ids) { if (-not [BridgeGuiNative]::SendCtrlC([uint32]$id)) { $sent = $false } }
  $deadline = [DateTime]::UtcNow.AddMilliseconds($GraceMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    $alive = @($ids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
    if ($alive.Count -eq 0) { return "桥进程已优雅停止（PID $($ids -join ',')）" }
    Start-Sleep -Milliseconds 200
  }
  foreach ($id in $ids) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  $why = if ($sent) { "优雅退出超时" } else { "无法发送 Ctrl+C" }
  return "桥进程已停止（PID $($ids -join ',')，$why，已强制结束）"
}

function Enable-SuperviseTasksIfPausedByGui {
  $marker = Join-Path $PSScriptRoot '.supervise-paused-by-gui'
  if (-not (Test-Path -LiteralPath $marker)) { return }
  foreach ($t in @(Get-SuperviseTasks)) {
    try { Enable-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath -ErrorAction Stop | Out-Null } catch {}
  }
  Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
}

# 托盘「关闭」：暂停 supervise 计划任务、停掉正在运行的 supervise.ps1、优雅停掉 bridge.js。绝不触碰 QQ.exe。
function Get-ClosePlan {
  $b = @(Get-BridgeProcesses | ForEach-Object { "bridge.js PID $($_.ProcessId)" })
  $s = @(Get-SuperviseProcesses | ForEach-Object { "$($_.Name) supervise.ps1 PID $($_.ProcessId)" })
  $t = @(Get-SuperviseTasks | ForEach-Object { "计划任务 $($_.TaskPath)$($_.TaskName) [$($_.State)]" })
  return [pscustomobject]@{ Bridge = $b; Supervise = $s; Tasks = $t }
}

function Stop-BridgeForExit {
  $msgs = New-Object System.Collections.ArrayList
  $paused = @()
  foreach ($t in @(Get-SuperviseTasks)) {
    if ($t.State -ne 'Disabled') {
      try { Disable-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath -ErrorAction Stop | Out-Null; $paused += $t.TaskName } catch { [void]$msgs.Add("暂停计划任务 $($t.TaskName) 失败：$($_.Exception.Message)") }
    }
  }
  if ($paused.Count -gt 0) {
    [System.IO.File]::WriteAllText((Join-Path $PSScriptRoot '.supervise-paused-by-gui'), ($paused -join "`r`n"), $script:Utf8NoBom)
    [void]$msgs.Add("已暂停计划任务 $($paused -join ',')（下次从面板启动桥时恢复）")
  }
  foreach ($s in @(Get-SuperviseProcesses)) {
    try { Stop-Process -Id $s.ProcessId -Force -ErrorAction Stop; [void]$msgs.Add("已停止 supervise.ps1（PID $($s.ProcessId)）") } catch {}
  }
  [void]$msgs.Add((Stop-BridgeProcess))
  return ($msgs -join '；')
}

# ------------------------------------------------------------------ 额度保护（与 quota-guard.cmd 完全一致：调用同一个 quota-guard.js）
function Invoke-QuotaGuard([string]$Action) {
  if ($Action -notin @('on', 'off', 'status')) { throw "unsupported action $Action" }
  $r = Invoke-Node -Arguments @($script:QuotaJs, $Action) -WorkDir $script:Root
  return [pscustomobject]@{ ExitCode = $r.ExitCode; Text = ($r.StdOut + $r.StdErr).Trim() }
}

# ------------------------------------------------------------------ XAML
[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Nexus · 设置面板" Width="1024" Height="708" MinWidth="860" MinHeight="600"
        WindowStartupLocation="CenterScreen" Background="#FAFAFA"
        FontFamily="Microsoft YaHei UI, Segoe UI" FontSize="13" Foreground="#0A0A0A"
        UseLayoutRounding="True" TextOptions.TextFormattingMode="Display">
  <Window.Resources>
    <Style x:Key="Card" TargetType="Border">
      <Setter Property="Background" Value="#FFFFFF"/>
      <Setter Property="CornerRadius" Value="16"/>
      <Setter Property="BorderBrush" Value="#E5E5E5"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Padding" Value="20,16"/>
      <Setter Property="Margin" Value="0,0,0,14"/>
    </Style>
    <Style x:Key="H1" TargetType="TextBlock">
      <Setter Property="FontSize" Value="22"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
      <Setter Property="Foreground" Value="#0A0A0A"/>
      <Setter Property="Margin" Value="0,0,0,16"/>
    </Style>
    <Style x:Key="CardTitle" TargetType="TextBlock">
      <Setter Property="FontSize" Value="14"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
      <Setter Property="Foreground" Value="#0A0A0A"/>
      <Setter Property="Margin" Value="0,0,0,8"/>
    </Style>
    <Style x:Key="Muted" TargetType="TextBlock">
      <Setter Property="Foreground" Value="#8A8A8A"/>
      <Setter Property="FontSize" Value="12"/>
      <Setter Property="TextWrapping" Value="Wrap"/>
    </Style>
    <Style x:Key="Label" TargetType="TextBlock">
      <Setter Property="VerticalAlignment" Value="Center"/>
      <Setter Property="Foreground" Value="#404040"/>
      <Setter Property="Margin" Value="0,0,12,0"/>
    </Style>
    <Style TargetType="Separator">
      <Setter Property="Background" Value="#EFEFEF"/>
      <Setter Property="Height" Value="1"/>
      <Setter Property="Margin" Value="0,10"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Separator">
            <Border Height="1" Background="{TemplateBinding Background}"/>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style TargetType="Button">
      <Setter Property="Padding" Value="16,7"/>
      <Setter Property="Margin" Value="0,0,8,0"/>
      <Setter Property="MinWidth" Value="84"/>
      <Setter Property="Foreground" Value="#0A0A0A"/>
      <Setter Property="Background" Value="#FFFFFF"/>
      <Setter Property="BorderBrush" Value="#D4D4D4"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}"
                    BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="16" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="bd" Property="Background" Value="#F5F5F5"/></Trigger>
              <Trigger Property="IsPressed" Value="True"><Setter TargetName="bd" Property="Background" Value="#EAEAEA"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter Property="Opacity" Value="0.45"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="Primary" TargetType="Button">
      <Setter Property="Padding" Value="16,7"/>
      <Setter Property="Margin" Value="0,0,8,0"/>
      <Setter Property="MinWidth" Value="84"/>
      <Setter Property="Background" Value="#0A0A0A"/>
      <Setter Property="BorderBrush" Value="#0A0A0A"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Foreground" Value="#FFFFFF"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}"
                    BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="16" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="bd" Property="Background" Value="#262626"/></Trigger>
              <Trigger Property="IsPressed" Value="True"><Setter TargetName="bd" Property="Background" Value="#404040"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter Property="Opacity" Value="0.45"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="Danger" TargetType="Button">
      <Setter Property="Padding" Value="16,7"/>
      <Setter Property="Margin" Value="0,0,8,0"/>
      <Setter Property="MinWidth" Value="84"/>
      <Setter Property="Background" Value="#FFFFFF"/>
      <Setter Property="Foreground" Value="#B91C1C"/>
      <Setter Property="BorderBrush" Value="#E7C3C3"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}"
                    BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="16" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="bd" Property="Background" Value="#FEF2F2"/></Trigger>
              <Trigger Property="IsPressed" Value="True"><Setter TargetName="bd" Property="Background" Value="#FEE2E2"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter Property="Opacity" Value="0.45"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="Nav" TargetType="RadioButton">
      <Setter Property="GroupName" Value="nav"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Foreground" Value="#404040"/>
      <Setter Property="Margin" Value="12,2"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="RadioButton">
            <Border x:Name="nb" Background="Transparent" CornerRadius="18" Padding="14,10">
              <ContentPresenter VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="nb" Property="Background" Value="#F3F3F3"/></Trigger>
              <Trigger Property="IsChecked" Value="True">
                <Setter TargetName="nb" Property="Background" Value="#EDEDED"/>
                <Setter Property="Foreground" Value="#0A0A0A"/>
                <Setter Property="FontWeight" Value="SemiBold"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style TargetType="TextBox">
      <Setter Property="Padding" Value="10,6"/>
      <Setter Property="BorderBrush" Value="#E0E0E0"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="VerticalContentAlignment" Value="Center"/>
      <Setter Property="Background" Value="#FFFFFF"/>
      <Setter Property="Foreground" Value="#0A0A0A"/>
      <Setter Property="CaretBrush" Value="#0A0A0A"/>
      <Setter Property="SelectionBrush" Value="#D4D4D4"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="TextBox">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}"
                    BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="10">
              <ScrollViewer x:Name="PART_ContentHost" Margin="{TemplateBinding Padding}"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="bd" Property="BorderBrush" Value="#0A0A0A"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style TargetType="PasswordBox">
      <Setter Property="Padding" Value="10,6"/>
      <Setter Property="BorderBrush" Value="#E0E0E0"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="VerticalContentAlignment" Value="Center"/>
      <Setter Property="Background" Value="#FFFFFF"/>
      <Setter Property="Foreground" Value="#0A0A0A"/>
      <Setter Property="CaretBrush" Value="#0A0A0A"/>
      <Setter Property="SelectionBrush" Value="#D4D4D4"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="PasswordBox">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}"
                    BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="10">
              <ScrollViewer x:Name="PART_ContentHost" Margin="{TemplateBinding Padding}"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="bd" Property="BorderBrush" Value="#0A0A0A"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style TargetType="CheckBox">
      <Setter Property="VerticalContentAlignment" Value="Center"/>
      <Setter Property="Foreground" Value="#0A0A0A"/>
      <Setter Property="Margin" Value="0,6"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="CheckBox">
            <StackPanel Orientation="Horizontal" VerticalAlignment="Center" Background="Transparent">
              <Border x:Name="Track" Width="36" Height="20" CornerRadius="10" Background="#D4D4D4" VerticalAlignment="Center">
                <Ellipse x:Name="Knob" Width="16" Height="16" Fill="#FFFFFF" HorizontalAlignment="Left" Margin="2,0,0,0" VerticalAlignment="Center"/>
              </Border>
              <ContentPresenter Margin="10,0,0,0" VerticalAlignment="Center" RecognizesAccessKey="True"/>
            </StackPanel>
            <ControlTemplate.Triggers>
              <Trigger Property="IsChecked" Value="True">
                <Setter TargetName="Track" Property="Background" Value="#0A0A0A"/>
                <Setter TargetName="Knob" Property="HorizontalAlignment" Value="Right"/>
                <Setter TargetName="Knob" Property="Margin" Value="0,0,2,0"/>
              </Trigger>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="Track" Property="Opacity" Value="0.88"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False">
                <Setter Property="Opacity" Value="0.45"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style TargetType="ListBox">
      <Setter Property="Background" Value="#FFFFFF"/>
      <Setter Property="BorderBrush" Value="#E0E0E0"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Padding" Value="4"/>
      <Setter Property="ScrollViewer.HorizontalScrollBarVisibility" Value="Auto"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="ListBox">
            <Border Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}"
                    BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="10" Padding="{TemplateBinding Padding}">
              <ScrollViewer Focusable="False">
                <ItemsPresenter/>
              </ScrollViewer>
            </Border>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style TargetType="ListBoxItem">
      <Setter Property="Padding" Value="8,5"/>
      <Setter Property="Margin" Value="1"/>
      <Setter Property="Foreground" Value="#0A0A0A"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="ListBoxItem">
            <Border x:Name="bd" Background="Transparent" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="bd" Property="Background" Value="#F5F5F5"/></Trigger>
              <Trigger Property="IsSelected" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#EDEDED"/>
                <Setter Property="FontWeight" Value="SemiBold"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style TargetType="ComboBoxItem">
      <Setter Property="Padding" Value="10,7"/>
      <Setter Property="Foreground" Value="#0A0A0A"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="ComboBoxItem">
            <Border x:Name="bd" Background="Transparent" CornerRadius="6" Padding="{TemplateBinding Padding}" Margin="3,1">
              <ContentPresenter/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsHighlighted" Value="True"><Setter TargetName="bd" Property="Background" Value="#F3F3F3"/></Trigger>
              <Trigger Property="IsSelected" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#EDEDED"/>
                <Setter Property="FontWeight" Value="SemiBold"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <ControlTemplate x:Key="ComboToggle" TargetType="ToggleButton">
      <Border x:Name="bd" Background="#FFFFFF" BorderBrush="#E0E0E0" BorderThickness="1" CornerRadius="10">
        <Grid>
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="28"/>
          </Grid.ColumnDefinitions>
          <Path Grid.Column="1" Data="M 0 0 L 4.5 4.5 L 9 0" Stroke="#737373" StrokeThickness="1.5"
                HorizontalAlignment="Center" VerticalAlignment="Center" Stretch="None"/>
        </Grid>
      </Border>
      <ControlTemplate.Triggers>
        <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="bd" Property="BorderBrush" Value="#A3A3A3"/></Trigger>
        <Trigger Property="IsChecked" Value="True"><Setter TargetName="bd" Property="BorderBrush" Value="#0A0A0A"/></Trigger>
      </ControlTemplate.Triggers>
    </ControlTemplate>
    <Style TargetType="ComboBox">
      <Setter Property="Padding" Value="10,6"/>
      <Setter Property="MinHeight" Value="32"/>
      <Setter Property="Foreground" Value="#0A0A0A"/>
      <Setter Property="Background" Value="#FFFFFF"/>
      <Setter Property="VerticalContentAlignment" Value="Center"/>
      <Setter Property="SnapsToDevicePixels" Value="True"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="ComboBox">
            <Grid>
              <ToggleButton x:Name="ToggleButton" Template="{StaticResource ComboToggle}" Focusable="False" ClickMode="Press"
                            IsChecked="{Binding Path=IsDropDownOpen, Mode=TwoWay, RelativeSource={RelativeSource TemplatedParent}}"/>
              <ContentPresenter x:Name="ContentSite" IsHitTestVisible="False"
                                Content="{TemplateBinding SelectionBoxItem}"
                                ContentTemplate="{TemplateBinding SelectionBoxItemTemplate}"
                                Margin="12,5,30,5" VerticalAlignment="Center" HorizontalAlignment="Left"/>
              <TextBox x:Name="PART_EditableTextBox" Visibility="Hidden" IsReadOnly="{TemplateBinding IsReadOnly}"
                       Background="Transparent" BorderThickness="0" Padding="0" Margin="10,4,30,4"
                       VerticalAlignment="Center" Foreground="#0A0A0A" Focusable="True"/>
              <Popup x:Name="Popup" Placement="Bottom" IsOpen="{TemplateBinding IsDropDownOpen}"
                     AllowsTransparency="True" Focusable="False" PopupAnimation="Slide">
                <Border Margin="0,4,0,0" MinWidth="{TemplateBinding ActualWidth}" MaxHeight="{TemplateBinding MaxDropDownHeight}"
                        Background="#FFFFFF" BorderBrush="#E0E0E0" BorderThickness="1" CornerRadius="10" Padding="2,4">
                  <ScrollViewer SnapsToDevicePixels="True" VerticalScrollBarVisibility="Auto">
                    <StackPanel IsItemsHost="True" KeyboardNavigation.DirectionalNavigation="Contained"/>
                  </ScrollViewer>
                </Border>
              </Popup>
            </Grid>
            <ControlTemplate.Triggers>
              <Trigger Property="IsEditable" Value="True">
                <Setter Property="IsTabStop" Value="False"/>
                <Setter TargetName="PART_EditableTextBox" Property="Visibility" Value="Visible"/>
                <Setter TargetName="ContentSite" Property="Visibility" Value="Hidden"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter Property="Opacity" Value="0.45"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="ThinScrollThumb" TargetType="Thumb">
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Thumb">
            <Border x:Name="tb" Background="#D4D4D4" CornerRadius="3" Margin="1"/>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="tb" Property="Background" Value="#A3A3A3"/></Trigger>
              <Trigger Property="IsDragging" Value="True"><Setter TargetName="tb" Property="Background" Value="#737373"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style TargetType="ScrollBar">
      <Setter Property="Background" Value="Transparent"/>
      <Setter Property="Width" Value="8"/>
      <Setter Property="MinWidth" Value="8"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="ScrollBar">
            <Grid Background="Transparent">
              <Track x:Name="PART_Track" IsDirectionReversed="True">
                <Track.Thumb><Thumb Style="{StaticResource ThinScrollThumb}"/></Track.Thumb>
              </Track>
            </Grid>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
      <Style.Triggers>
        <Trigger Property="Orientation" Value="Horizontal">
          <Setter Property="Width" Value="Auto"/>
          <Setter Property="MinWidth" Value="0"/>
          <Setter Property="Height" Value="8"/>
          <Setter Property="MinHeight" Value="8"/>
          <Setter Property="Template">
            <Setter.Value>
              <ControlTemplate TargetType="ScrollBar">
                <Grid Background="Transparent">
                  <Track x:Name="PART_Track" IsDirectionReversed="False">
                    <Track.Thumb><Thumb Style="{StaticResource ThinScrollThumb}"/></Track.Thumb>
                  </Track>
                </Grid>
              </ControlTemplate>
            </Setter.Value>
          </Setter>
        </Trigger>
      </Style.Triggers>
    </Style>
  </Window.Resources>

  <Grid>
    <Grid.ColumnDefinitions>
      <ColumnDefinition Width="204"/>
      <ColumnDefinition Width="*"/>
    </Grid.ColumnDefinitions>
    <Grid.RowDefinitions>
      <RowDefinition Height="*"/>
      <RowDefinition Height="Auto"/>
    </Grid.RowDefinitions>

    <Border Grid.Column="0" Grid.Row="0" Background="#FFFFFF" BorderBrush="#E5E5E5" BorderThickness="0,0,1,0">
      <DockPanel>
        <StackPanel DockPanel.Dock="Top" Orientation="Horizontal" Margin="20,22,12,18" VerticalAlignment="Center">
          <Border Width="30" Height="30" CornerRadius="8" Background="#0A0A0A" Margin="0,0,10,0" VerticalAlignment="Center">
            <Canvas Width="30" Height="30">
              <Path Data="M 8,15 A 7,7 0 0 1 22,15" Stroke="#FFFFFF" StrokeThickness="2.6"/>
              <Border Canvas.Left="6" Canvas.Top="18" Width="18" Height="3" CornerRadius="1.5" Background="#FFFFFF"/>
            </Canvas>
          </Border>
          <StackPanel VerticalAlignment="Center">
            <TextBlock Text="Nexus" FontSize="19" FontWeight="Bold" Foreground="#0A0A0A"/>
            <TextBlock Text="Bridge 设置面板" Foreground="#737373" FontSize="11" Margin="0,1,0,0"/>
          </StackPanel>
        </StackPanel>
        <StackPanel DockPanel.Dock="Bottom" Margin="22,0,12,16">
          <TextBlock x:Name="SideBridge" Text="桥进程：—" FontSize="12" Foreground="#737373"/>
          <TextBlock x:Name="SideQuota" Text="额度保护：—" FontSize="12" Foreground="#737373" Margin="0,4,0,0"/>
          <TextBlock Text="关闭窗口 = 退出设置面板" FontSize="11" Foreground="#A3A3A3" Margin="0,10,0,0"/>
        </StackPanel>
        <StackPanel>
          <RadioButton x:Name="NavStatus" Style="{StaticResource Nav}" Content="状态总览" IsChecked="True"/>
          <RadioButton x:Name="NavSwitch" Style="{StaticResource Nav}" Content="一键开关"/>
          <RadioButton x:Name="NavRules"  Style="{StaticResource Nav}" Content="群与触发规则"/>
          <RadioButton x:Name="NavLogs"   Style="{StaticResource Nav}" Content="实时日志"/>
          <RadioButton x:Name="NavFish"   Style="{StaticResource Nav}" Content="Fish Audio"/>
        </StackPanel>
      </DockPanel>
    </Border>

    <Border Grid.Column="0" Grid.ColumnSpan="2" Grid.Row="1" Background="#FFFFFF" BorderBrush="#E5E5E5" BorderThickness="0,1,0,0" Padding="16,7">
      <DockPanel>
        <TextBlock x:Name="StatusClock" DockPanel.Dock="Right" Foreground="#A3A3A3" FontSize="12" VerticalAlignment="Center"/>
        <TextBlock x:Name="StatusBar" Text="就绪" Foreground="#525252" FontSize="12" VerticalAlignment="Center" TextTrimming="CharacterEllipsis"/>
      </DockPanel>
    </Border>

    <Grid Grid.Column="1" Grid.Row="0" Margin="22,18,22,8">

      <DockPanel x:Name="PageStatus">
        <DockPanel DockPanel.Dock="Top" Margin="0,0,0,14">
          <Button x:Name="BtnRefresh" DockPanel.Dock="Right" Content="手动刷新"/>
          <TextBlock Text="状态总览" Style="{StaticResource H1}" Margin="0"/>
        </DockPanel>
        <Grid>
          <Grid.ColumnDefinitions><ColumnDefinition/><ColumnDefinition Width="14"/><ColumnDefinition/></Grid.ColumnDefinitions>
          <Grid.RowDefinitions><RowDefinition Height="Auto"/><RowDefinition Height="Auto"/><RowDefinition Height="Auto"/></Grid.RowDefinitions>
          <Border Grid.Row="0" Grid.Column="0" Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="桥转发进程 bridge.js" Style="{StaticResource CardTitle}"/>
              <StackPanel Orientation="Horizontal">
                <Ellipse x:Name="DotBridge" Width="10" Height="10" Fill="#A3A3A3" Margin="0,0,8,0" VerticalAlignment="Center"/>
                <TextBlock x:Name="TxtBridgeState" Text="检测中…" FontSize="18" FontWeight="SemiBold"/>
              </StackPanel>
              <TextBlock x:Name="TxtBridgePid" Text="PID：—" Margin="0,8,0,0" Foreground="#525252"/>
              <TextBlock x:Name="TxtBridgeMem" Text="内存占用：—" Margin="0,3,0,0" Foreground="#525252"/>
            </StackPanel>
          </Border>
          <Border Grid.Row="0" Grid.Column="2" Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="QQ 引擎" Style="{StaticResource CardTitle}"/>
              <StackPanel Orientation="Horizontal">
                <Ellipse x:Name="DotEngine" Width="10" Height="10" Fill="#A3A3A3" Margin="0,0,8,0" VerticalAlignment="Center"/>
                <TextBlock x:Name="TxtEngineState" Text="检测中…" FontSize="18" FontWeight="SemiBold"/>
              </StackPanel>
              <TextBlock x:Name="TxtEngineAddr" Text="地址：127.0.0.1:3902" Margin="0,8,0,0" Foreground="#525252"/>
              <TextBlock x:Name="TxtEngineOnline" Text="QQ 在线：—" Margin="0,3,0,0" Foreground="#525252"/>
            </StackPanel>
          </Border>
          <Border Grid.Row="1" Grid.Column="0" Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="额度保护" Style="{StaticResource CardTitle}"/>
              <StackPanel Orientation="Horizontal">
                <Ellipse x:Name="DotQuota" Width="10" Height="10" Fill="#A3A3A3" Margin="0,0,8,0" VerticalAlignment="Center"/>
                <TextBlock x:Name="TxtQuotaState" Text="检测中…" FontSize="18" FontWeight="SemiBold"/>
              </StackPanel>
              <TextBlock x:Name="TxtQuotaMode" Text="模式：—" Margin="0,8,0,0" Foreground="#525252" TextWrapping="Wrap"/>
              <TextBlock x:Name="TxtQuotaUntil" Text="截止时间：—" Margin="0,3,0,0" Foreground="#525252" TextWrapping="Wrap"/>
            </StackPanel>
          </Border>
          <Border Grid.Row="1" Grid.Column="2" Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="待重试队列" Style="{StaticResource CardTitle}"/>
              <StackPanel Orientation="Horizontal">
                <Ellipse x:Name="DotPending" Width="10" Height="10" Fill="#A3A3A3" Margin="0,0,8,0" VerticalAlignment="Center"/>
                <TextBlock x:Name="TxtPending" Text="—" FontSize="18" FontWeight="SemiBold"/>
              </StackPanel>
              <TextBlock Style="{StaticResource Muted}" Margin="0,8,0,0" Text="推送失败、暂存在 pending.json 等待重试的条数。"/>
              <TextBlock x:Name="TxtUpdated" Style="{StaticResource Muted}" Margin="0,3,0,0" Text="更新时间：—"/>
            </StackPanel>
          </Border>
          <Border Grid.Row="2" Grid.Column="0" Grid.ColumnSpan="3" Style="{StaticResource Card}" Margin="0">
          <StackPanel>
            <TextBlock Text="桥进程操作" Style="{StaticResource CardTitle}"/>
            <WrapPanel>
              <Button x:Name="BtnStart" Content="启动桥进程" Style="{StaticResource Primary}"/>
              <Button x:Name="BtnRestart" Content="重启桥进程"/>
              <Button x:Name="BtnStop" Content="停止桥进程" Style="{StaticResource Danger}"/>
              <Button x:Name="BtnOpenRoot" Content="打开 Nexus 目录"/>
              <Button x:Name="BtnOpenLogs" Content="打开日志目录"/>
            </WrapPanel>
            <TextBlock Style="{StaticResource Muted}" Margin="0,10,0,0"
              Text="以上操作只针对 bridge.js 转发进程，不会重启 QQ，也不会调用 start.cmd。停止 / 重启会先让桥保存状态后退出。关闭本窗口会直接退出并释放界面内存，右下角托盘继续后台常驻；要彻底停桥请右键托盘图标选「关闭」。"/>
          </StackPanel>
        </Border>
        </Grid>
      </DockPanel>

      <ScrollViewer x:Name="PageSwitch" Visibility="Collapsed" VerticalScrollBarVisibility="Auto">
        <StackPanel>
          <TextBlock Text="一键开关" Style="{StaticResource H1}"/>
          <Border Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="本人 QQ 与常驻仅限本人" Style="{StaticResource CardTitle}"/>
              <StackPanel Orientation="Horizontal" Margin="0,2,0,6">
                <TextBlock Text="本人 QQ 号（ownerUin）" Style="{StaticResource Label}" Width="150"/>
                <TextBox x:Name="TxtOwnerUin" Width="220" Margin="0,0,10,0"/>
                <Button x:Name="BtnOwnerSave" Content="保存本人设置" Style="{StaticResource Primary}" Margin="0"/>
              </StackPanel>
              <TextBlock x:Name="TxtOwnerHint" Style="{StaticResource Muted}" Margin="0,0,0,8" Text="用于本人身份识别、仅限本人过滤与私聊默认回复目标；请填写本人 QQ 号，勿留示例值 10002。"/>
              <CheckBox x:Name="ChkOwnerOnly" Content="常驻仅限本人（ownerOnly：长期仅转发本人私聊，屏蔽群聊与其他私聊，不会到期自动关闭）"/>
              <TextBlock Style="{StaticResource Muted}" Margin="22,4,0,0" Text="与下方「临时额度保护」相互独立：改动后桥自动热生效，不用重启；若本人 QQ 未填写或仍为示例 10002，将跳过过滤并记警告日志。"/>
            </StackPanel>
          </Border>
          <Border Style="{StaticResource Card}">
            <DockPanel>
              <StackPanel DockPanel.Dock="Right" VerticalAlignment="Center" Margin="12,0,0,0">
                <Button x:Name="BtnQuotaOn" Content="开启额度保护" Style="{StaticResource Primary}" Margin="0,0,0,8" MinWidth="120"/>
                <Button x:Name="BtnQuotaOff" Content="关闭额度保护" Margin="0" MinWidth="120"/>
              </StackPanel>
              <StackPanel>
                <TextBlock Text="额度保护" Style="{StaticResource CardTitle}"/>
                <StackPanel Orientation="Horizontal">
                  <Ellipse x:Name="DotQuota2" Width="10" Height="10" Fill="#A3A3A3" Margin="0,0,8,0" VerticalAlignment="Center"/>
                  <TextBlock x:Name="TxtQuota2" Text="—" FontSize="16" FontWeight="SemiBold"/>
                </StackPanel>
                <TextBlock x:Name="TxtQuota2Detail" Style="{StaticResource Muted}" Margin="0,6,0,0" Text=""/>
                <TextBlock Style="{StaticResource Muted}" Margin="0,4,0,0" Text="直接调用 quota-guard.js，与 quota-guard.cmd 行为一致；开启后默认截止到下一个周一 11:21（UTC+8）。改动后桥自动生效，不用重启。"/>
              </StackPanel>
            </DockPanel>
          </Border>
          <Border Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="转发暂停与功能开关" Style="{StaticResource CardTitle}"/>
              <CheckBox x:Name="ChkPauseAll" Content="全局暂停（pause.all：暂停所有会话）"/>
              <StackPanel Orientation="Horizontal" Margin="22,2,0,8">
                <TextBlock Text="暂停方向" Style="{StaticResource Label}"/>
                <ComboBox x:Name="CmbPauseMode" Width="330"/>
              </StackPanel>
              <Separator Margin="0,4"/>
              <CheckBox x:Name="ChkSticker" Content="表情库（stickerLibraryEnabled）"/>
              <CheckBox x:Name="ChkSlang" Content="黑话学习（slangLearningEnabled）"/>
              <CheckBox x:Name="ChkSlangMine" Content="黑话自动挖掘（slangAutoMine，仅在黑话学习开启时起作用）" Margin="22,6,0,6"/>
              <TextBlock Style="{StaticResource Muted}" Text="提示：在桥运行中把黑话学习从关改为开时，自动挖掘的定时任务要等桥进程重启后才会开始；手动挖掘不受影响。"/>
              <Separator Margin="0,6,0,4"/>
              <CheckBox x:Name="ChkAutoClean" Content="每 7 天自动清理缓存和日志（按电脑日历）" IsChecked="True"/>
              <TextBlock x:Name="TxtAutoClean" Style="{StaticResource Muted}" Margin="22,0,0,4" Text="上次清理：— · 下次清理：—（按电脑日历，关机不漏清）"/>
              <StackPanel Orientation="Horizontal" Margin="0,14,0,0">
                <Button x:Name="BtnSwitchSave" Content="保存开关" Style="{StaticResource Primary}"/>
                <Button x:Name="BtnSwitchReload" Content="重新读取"/>
              </StackPanel>
            </StackPanel>
          </Border>
        </StackPanel>
      </ScrollViewer>

      <ScrollViewer x:Name="PageRules" Visibility="Collapsed" VerticalScrollBarVisibility="Auto">
        <StackPanel>
          <TextBlock Text="群与触发规则" Style="{StaticResource H1}"/>
          <Grid>
            <Grid.ColumnDefinitions><ColumnDefinition/><ColumnDefinition Width="14"/><ColumnDefinition/></Grid.ColumnDefinitions>
            <Border Grid.Column="0" Style="{StaticResource Card}">
              <DockPanel>
                <TextBlock DockPanel.Dock="Top" Text="暂停群名单（pause.groups）" Style="{StaticResource CardTitle}"/>
                <DockPanel DockPanel.Dock="Bottom" Margin="0,8,0,0">
                  <Button x:Name="BtnGroupAdd" DockPanel.Dock="Right" Content="添加" Margin="8,0,0,0"/>
                  <TextBox x:Name="TxtGroupNew" MinHeight="30"/>
                </DockPanel>
                <DockPanel DockPanel.Dock="Bottom" Margin="0,6,0,0">
                  <Button x:Name="BtnGroupDel" Content="删除选中" HorizontalAlignment="Left"/>
                </DockPanel>
                <ListBox x:Name="LstGroups" Height="70"/>
              </DockPanel>
            </Border>
            <Border Grid.Column="2" Style="{StaticResource Card}">
              <DockPanel>
                <TextBlock DockPanel.Dock="Top" Text="暂停私聊名单（pause.privates）" Style="{StaticResource CardTitle}"/>
                <DockPanel DockPanel.Dock="Bottom" Margin="0,8,0,0">
                  <Button x:Name="BtnPrivAdd" DockPanel.Dock="Right" Content="添加" Margin="8,0,0,0"/>
                  <TextBox x:Name="TxtPrivNew" MinHeight="30"/>
                </DockPanel>
                <DockPanel DockPanel.Dock="Bottom" Margin="0,6,0,0">
                  <Button x:Name="BtnPrivDel" Content="删除选中" HorizontalAlignment="Left"/>
                </DockPanel>
                <ListBox x:Name="LstPrivs" Height="70"/>
              </DockPanel>
            </Border>
          </Grid>
          <Border Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="群触发关键词（groupKeywords）" Style="{StaticResource CardTitle}"/>
              <TextBox x:Name="TxtKeywords" AcceptsReturn="True" Height="50" VerticalContentAlignment="Top" TextWrapping="Wrap" VerticalScrollBarVisibility="Auto"/>
              <TextBlock Style="{StaticResource Muted}" Margin="0,6,0,0" Text="多个关键词用逗号或换行分隔；全部留空表示关闭关键词触发。"/>
            </StackPanel>
          </Border>
          <Border Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="群聊推送规则" Style="{StaticResource CardTitle}"/>
              <CheckBox x:Name="ChkAtAll" Content="@全体成员时也推送（groupAtAllPush）"/>
              <StackPanel Orientation="Horizontal" Margin="0,6">
                <TextBlock Text="群聊跟进窗口（秒）" Style="{StaticResource Label}"/>
                <TextBox x:Name="TxtFollowSec" Width="90" MinHeight="30"/>
                <TextBlock Style="{StaticResource Muted}" Margin="10,0,0,0" VerticalAlignment="Center" Text="0 表示关闭跟进窗口"/>
              </StackPanel>
              <CheckBox x:Name="ChkFollowEnd" Content="跟进期间对方 @ 别人时提前结束跟进（groupFollowupEndOnMentionOther）"/>
            </StackPanel>
          </Border>
          <Border Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="群发送限频（groupSendLimits）" Style="{StaticResource CardTitle}"/>
              <CheckBox x:Name="ChkLimit" Content="启用群发送限频"/>
              <StackPanel Orientation="Horizontal" Margin="0,6,0,0">
                <TextBlock Text="每小时上限" Style="{StaticResource Label}"/>
                <TextBox x:Name="TxtPerHour" Width="80" MinHeight="30"/>
                <TextBlock Text="每天上限" Style="{StaticResource Label}" Margin="22,0,12,0"/>
                <TextBox x:Name="TxtPerDay" Width="80" MinHeight="30"/>
                <TextBlock x:Name="TxtPerGroup" Style="{StaticResource Muted}" Margin="22,0,0,0" VerticalAlignment="Center" Text=""/>
              </StackPanel>
            </StackPanel>
          </Border>
          <StackPanel Orientation="Horizontal" Margin="0,2,0,12">
            <Button x:Name="BtnRulesSave" Content="保存规则" Style="{StaticResource Primary}"/>
            <Button x:Name="BtnRulesReload" Content="重新读取"/>
            <TextBlock Style="{StaticResource Muted}" VerticalAlignment="Center" Text="名单的添加 / 删除先在界面上修改，点「保存规则」后才写入配置。"/>
          </StackPanel>
        </StackPanel>
      </ScrollViewer>

      <DockPanel x:Name="PageLogs" Visibility="Collapsed">
        <TextBlock DockPanel.Dock="Top" Text="实时日志" Style="{StaticResource H1}"/>
        <WrapPanel DockPanel.Dock="Top" Margin="0,0,0,8">
          <TextBlock Text="日志文件" VerticalAlignment="Center" Margin="0,0,8,6"/>
          <ComboBox x:Name="CmbLogFiles" Width="230" Margin="0,0,14,6"/>
          <TextBlock Text="显示行数" VerticalAlignment="Center" Margin="0,0,8,6"/>
          <TextBox x:Name="TxtLogLines" Text="200" Width="72" Margin="0,0,14,6" MinHeight="32"/>
          <CheckBox x:Name="ChkLogFollow" Content="每 2 秒自动跟随" IsChecked="True" Margin="0,0,0,6" VerticalAlignment="Center"/>
        </WrapPanel>
        <DockPanel DockPanel.Dock="Top" Margin="0,0,0,10">
          <Button x:Name="BtnLogOpen" DockPanel.Dock="Right" Content="用记事本打开" Margin="8,0,0,0"/>
          <Button x:Name="BtnLogRefresh" DockPanel.Dock="Right" Content="手动刷新" Margin="8,0,0,0"/>
          <Button x:Name="BtnLogClear" DockPanel.Dock="Right" Content="清空过滤" Margin="8,0,0,0"/>
          <TextBlock Text="关键词过滤" VerticalAlignment="Center" Margin="0,0,8,0"/>
          <TextBox x:Name="TxtLogFilter" MinHeight="30"/>
        </DockPanel>
        <TextBlock x:Name="TxtLogInfo" DockPanel.Dock="Bottom" Style="{StaticResource Muted}" Margin="2,6,0,0" Text=""/>
        <Border Background="#FFFFFF" BorderBrush="#E5E5E5" BorderThickness="1" CornerRadius="14" Padding="6">
          <TextBox x:Name="TxtLog" IsReadOnly="True" Background="Transparent" Foreground="#262626" BorderThickness="0" VerticalContentAlignment="Top" Padding="6,4"
                   FontFamily="Consolas, Microsoft YaHei UI" FontSize="12" TextWrapping="NoWrap"
                   VerticalScrollBarVisibility="Auto" HorizontalScrollBarVisibility="Auto" AcceptsReturn="True"/>
        </Border>
      </DockPanel>

      <ScrollViewer x:Name="PageFish" Visibility="Collapsed" VerticalScrollBarVisibility="Auto">
        <StackPanel>
          <TextBlock Text="Fish Audio" Style="{StaticResource H1}"/>

          <Border Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="API 配置" Style="{StaticResource CardTitle}"/>
              <Grid Margin="0,2,0,0">
                <Grid.ColumnDefinitions><ColumnDefinition Width="90"/><ColumnDefinition Width="*"/></Grid.ColumnDefinitions>
                <TextBlock Grid.Column="0" Text="API 地址" Style="{StaticResource Label}"/>
                <TextBox Grid.Column="1" x:Name="TxtFishBase" MinHeight="30"/>
              </Grid>
              <Grid Margin="0,8,0,0">
                <Grid.ColumnDefinitions><ColumnDefinition Width="90"/><ColumnDefinition Width="*"/><ColumnDefinition Width="Auto"/></Grid.ColumnDefinitions>
                <TextBlock Grid.Column="0" Text="API Key" Style="{StaticResource Label}"/>
                <PasswordBox Grid.Column="1" x:Name="PwdFishKey" MinHeight="32"/>
                <StackPanel Grid.Column="2" Orientation="Horizontal" Margin="8,0,0,0">
                  <Button x:Name="BtnFishKeySave" Content="保存密钥" Style="{StaticResource Primary}"/>
                  <Button x:Name="BtnFishKeyClear" Content="清空密钥" Style="{StaticResource Danger}" Margin="0"/>
                </StackPanel>
              </Grid>
              <StackPanel Orientation="Horizontal" Margin="90,8,0,0">
                <Ellipse x:Name="DotFishKey" Width="10" Height="10" Fill="#A3A3A3" Margin="0,0,8,0" VerticalAlignment="Center"/>
                <TextBlock x:Name="TxtFishKeyState" Text="密钥：未配置"/>
              </StackPanel>
              <TextBlock Style="{StaticResource Muted}" Margin="90,4,0,0" Text="密钥用 Windows DPAPI（当前用户）加密后保存在 gui\fish-audio.key，界面只显示末 4 位；不会写入日志、状态栏或命令行参数。"/>
            </StackPanel>
          </Border>

          <Border Style="{StaticResource Card}">
            <StackPanel>
              <DockPanel>
                <Button x:Name="BtnFishCheck" DockPanel.Dock="Right" Content="检测" Style="{StaticResource Primary}" Margin="8,0,0,0"/>
                <TextBlock Text="连通性与额度" Style="{StaticResource CardTitle}" VerticalAlignment="Center"/>
              </DockPanel>
              <StackPanel Orientation="Horizontal" Margin="0,4,0,0">
                <Ellipse x:Name="DotFishConn" Width="10" Height="10" Fill="#A3A3A3" Margin="0,0,8,0" VerticalAlignment="Center"/>
                <TextBlock x:Name="TxtFishConn" Text="尚未检测" FontSize="16" FontWeight="SemiBold"/>
              </StackPanel>
              <Grid Margin="0,10,0,0">
                <Grid.ColumnDefinitions><ColumnDefinition/><ColumnDefinition/></Grid.ColumnDefinitions>
                <Grid.RowDefinitions><RowDefinition Height="Auto"/><RowDefinition Height="Auto"/><RowDefinition Height="Auto"/></Grid.RowDefinitions>
                <TextBlock Grid.Row="0" Grid.Column="0" x:Name="TxtFishLatency" Text="耗时：—" Foreground="#525252" Margin="0,2"/>
                <TextBlock Grid.Row="0" Grid.Column="1" x:Name="TxtFishKeyName" Text="密钥名称：—" Foreground="#525252" Margin="0,2"/>
                <TextBlock Grid.Row="1" Grid.Column="0" x:Name="TxtFishCredit" Text="API 额度：—" Foreground="#525252" Margin="0,2"/>
                <TextBlock Grid.Row="1" Grid.Column="1" x:Name="TxtFishCreditState" Text="额度状态：—" Foreground="#525252" Margin="0,2"/>
                <TextBlock Grid.Row="2" Grid.Column="0" x:Name="TxtFishSpend" Text="消费限额：—" Foreground="#525252" Margin="0,2"/>
                <TextBlock Grid.Row="2" Grid.Column="1" x:Name="TxtFishCheckedAt" Text="检测时间：—" Foreground="#525252" Margin="0,2"/>
              </Grid>
              <TextBlock Style="{StaticResource Muted}" Margin="0,8,0,0" Text="依次请求 GET /apikey/self 与 GET /wallet/self/api-credit，在后台执行，不会卡住界面。这里显示的是 API 额度，不是网页端套餐余额。"/>
            </StackPanel>
          </Border>

          <Border Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="声线与模型" Style="{StaticResource CardTitle}"/>
              <WrapPanel Margin="0,2,0,0">
                <TextBlock Text="模型" Style="{StaticResource Label}" Margin="0,0,8,6"/>
                <ComboBox x:Name="CmbFishModel" Width="170" IsEditable="True" Margin="0,0,22,6"/>
                <TextBlock Text="语速" Style="{StaticResource Label}" Margin="0,0,8,6"/>
                <TextBox x:Name="TxtFishSpeed" Width="70" MinHeight="30" Text="1.0" Margin="0,0,8,6"/>
                <TextBlock Text="0.5 – 2.0" Style="{StaticResource Muted}" VerticalAlignment="Center" Margin="0,0,22,6"/>
                <TextBlock Text="输出格式" Style="{StaticResource Label}" Margin="0,0,8,6"/>
                <ComboBox x:Name="CmbFishFormat" Width="100" Margin="0,0,0,6"/>
              </WrapPanel>
              <Separator Margin="0,6,0,8"/>
              <TextBlock x:Name="TxtFishCurrent" Text="当前声线：—" Foreground="#525252" Margin="0,0,0,6" TextWrapping="Wrap"/>
              <ListBox x:Name="LstFishVoices" Height="110" DisplayMemberPath="Display"/>
              <WrapPanel Margin="0,8,0,0">
                <Button x:Name="BtnFishVoiceUse" Content="切换为当前声线" Margin="0,0,8,6"/>
                <Button x:Name="BtnFishVoiceDel" Content="删除选中" Style="{StaticResource Danger}" Margin="0,0,8,6"/>
                <Button x:Name="BtnFishVoiceVerify" Content="校验选中声线" Margin="0,0,8,6"/>
                <Button x:Name="BtnFishVoiceFetch" Content="从 Fish 拉取我的声线" Margin="0,0,8,6"/>
              </WrapPanel>
              <DockPanel Margin="0,4,0,0">
                <Button x:Name="BtnFishVoiceAdd" DockPanel.Dock="Right" Content="添加声线" Margin="8,0,0,0"/>
                <TextBox x:Name="TxtFishVoiceName" DockPanel.Dock="Right" Width="140" MinHeight="30" Margin="8,0,0,0" ToolTip="备注名（可选）"/>
                <TextBox x:Name="TxtFishVoiceId" MinHeight="30" ToolTip="声线 ID（reference_id）"/>
              </DockPanel>
              <TextBlock Style="{StaticResource Muted}" Margin="0,6,0,0" Text="左侧填声线 ID，右侧填备注名（可不填）。校验调用 GET /model/{id}，拉取调用 GET /model?self=true。"/>
              <TextBlock x:Name="TxtFishVoiceInfo" Style="{StaticResource Muted}" Margin="0,4,0,0" Text=""/>
              <StackPanel Orientation="Horizontal" Margin="0,12,0,0">
                <Button x:Name="BtnFishSave" Content="保存设置" Style="{StaticResource Primary}"/>
                <Button x:Name="BtnFishReload" Content="重新读取"/>
                <TextBlock Style="{StaticResource Muted}" VerticalAlignment="Center" Text="保存到 gui\fish-audio.json（不含密钥）。"/>
              </StackPanel>
              <TextBlock Style="{StaticResource Muted}" Margin="0,8,0,0" Text="说明：这里保存的 API 地址、模型、当前声线和语速，会在发送 QQ 语音条合成时被 fish_voice.js 读取并采用（命令行显式给出的参数优先）；保存的 API Key 也会在合成时使用。没有保存时沿用原来的默认值和本机密钥。"/>
            </StackPanel>
          </Border>

          <Border Style="{StaticResource Card}">
            <StackPanel>
              <TextBlock Text="快速试听" Style="{StaticResource CardTitle}"/>
              <TextBox x:Name="TxtFishPreviewText" MinHeight="30" Text="你好，我是助手，很高兴见到你。" MaxLength="200"/>
              <WrapPanel Margin="0,10,0,0">
                <Button x:Name="BtnFishPreview" Content="合成并试听" Style="{StaticResource Primary}" Margin="0,0,8,6"/>
                <Button x:Name="BtnFishPreviewStop" Content="停止播放" Margin="0,0,8,6"/>
              </WrapPanel>
              <TextBlock x:Name="TxtFishPreviewInfo" Text="试听结果：—" Foreground="#525252" Margin="0,4,0,0" TextWrapping="Wrap"/>
              <TextBlock Style="{StaticResource Muted}" Margin="0,6,0,0" Text="用当前模型、当前声线和语速，通过 POST /v1/tts 合成 mp3 到临时目录并直接播放；不转 SILK，也不发送到 QQ。关闭窗口时自动删除临时文件。"/>
            </StackPanel>
          </Border>
        </StackPanel>
      </ScrollViewer>

    </Grid>
  </Grid>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [Windows.Markup.XamlReader]::Load($reader)
$ui = @{}
foreach ($n in @('SideBridge','SideQuota','StatusClock','StatusBar',
  'NavStatus','NavSwitch','NavRules','NavLogs','NavFish',
  'PageStatus','PageSwitch','PageRules','PageLogs','PageFish',
  'BtnRefresh','BtnStart','BtnRestart','BtnStop','BtnOpenRoot','BtnOpenLogs',
  'DotBridge','TxtBridgeState','TxtBridgePid','TxtBridgeMem',
  'DotEngine','TxtEngineState','TxtEngineAddr','TxtEngineOnline',
  'DotQuota','TxtQuotaState','TxtQuotaMode','TxtQuotaUntil',
  'DotPending','TxtPending','TxtUpdated',
  'TxtOwnerUin','TxtOwnerHint','ChkOwnerOnly','BtnOwnerSave',
  'BtnQuotaOn','BtnQuotaOff','DotQuota2','TxtQuota2','TxtQuota2Detail',
  'ChkPauseAll','CmbPauseMode','ChkSticker','ChkSlang','ChkSlangMine','ChkAutoClean','TxtAutoClean','BtnSwitchSave','BtnSwitchReload',
  'LstGroups','TxtGroupNew','BtnGroupAdd','BtnGroupDel','LstPrivs','TxtPrivNew','BtnPrivAdd','BtnPrivDel',
  'TxtKeywords','ChkAtAll','TxtFollowSec','ChkFollowEnd','ChkLimit','TxtPerHour','TxtPerDay','TxtPerGroup',
  'BtnRulesSave','BtnRulesReload',
  'CmbLogFiles','TxtLogLines','ChkLogFollow','TxtLogFilter','BtnLogClear','BtnLogRefresh','BtnLogOpen','TxtLog','TxtLogInfo',
  'PageFish',
  'TxtFishBase','PwdFishKey','BtnFishKeySave','BtnFishKeyClear','DotFishKey','TxtFishKeyState',
  'BtnFishCheck','DotFishConn','TxtFishConn','TxtFishLatency','TxtFishKeyName','TxtFishCredit','TxtFishCreditState','TxtFishSpend','TxtFishCheckedAt',
  'CmbFishModel','TxtFishSpeed','CmbFishFormat','TxtFishCurrent','LstFishVoices',
  'BtnFishVoiceUse','BtnFishVoiceDel','BtnFishVoiceVerify','BtnFishVoiceFetch','BtnFishVoiceAdd','TxtFishVoiceName','TxtFishVoiceId','TxtFishVoiceInfo',
  'BtnFishSave','BtnFishReload',
  'TxtFishPreviewText','BtnFishPreview','BtnFishPreviewStop','TxtFishPreviewInfo')) {
  $ui[$n] = $window.FindName($n)
  if ($null -eq $ui[$n]) { throw "XAML 控件缺失：$n" }
}

function New-Brush([string]$Hex) { return (New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.ColorConverter]::ConvertFromString($Hex))) }
$brush = @{ Green = New-Brush '#16A34A'; Orange = New-Brush '#D97706'; Red = New-Brush '#B91C1C'; Gray = New-Brush '#A3A3A3'; Text = New-Brush '#525252' }

function Set-Status([string]$Text, [string]$Kind = 'info') {
  $ui.StatusBar.Text = $Text
  switch ($Kind) {
    'ok'   { $ui.StatusBar.Foreground = $brush.Green }
    'warn' { $ui.StatusBar.Foreground = $brush.Orange }
    'err'  { $ui.StatusBar.Foreground = $brush.Red }
    default { $ui.StatusBar.Foreground = $brush.Text }
  }
  $ui.StatusClock.Text = (Get-Date).ToString('HH:mm:ss')
}

function Show-Page([string]$Name) {
  foreach ($p in @('PageStatus','PageSwitch','PageRules','PageLogs','PageFish')) { $ui[$p].Visibility = 'Collapsed' }
  $ui[$Name].Visibility = 'Visible'
}

# ------------------------------------------------------------------ 状态总览刷新
function Update-Status {
  try {
    $s = Get-StatusSnapshot
    $procs = @($s.Procs)
    if ($procs.Count -gt 0) {
      $ui.DotBridge.Fill = $brush.Green; $ui.TxtBridgeState.Text = '运行中'
      $ui.TxtBridgePid.Text = 'PID：' + (($procs | ForEach-Object { $_.ProcessId }) -join ', ') + $(if ($procs.Count -gt 1) { "（共 $($procs.Count) 个）" } else { '' })
      $ui.TxtBridgeMem.Text = '内存占用：' + ('{0:N1}' -f $s.MemMB) + ' MB'
      $ui.SideBridge.Text = "桥进程：运行中"; $ui.SideBridge.Foreground = $brush.Green
    } else {
      $ui.DotBridge.Fill = $brush.Red; $ui.TxtBridgeState.Text = '未运行'
      $ui.TxtBridgePid.Text = 'PID：—'; $ui.TxtBridgeMem.Text = '内存占用：—'
      $ui.SideBridge.Text = "桥进程：未运行"; $ui.SideBridge.Foreground = $brush.Red
    }
    $ui.TxtEngineAddr.Text = "地址：127.0.0.1:$($s.Port)"
    if ($s.Engine.Up) {
      $ui.DotEngine.Fill = $brush.Green; $ui.TxtEngineState.Text = '已连通'
      $on = $s.Engine.Online
      $ui.TxtEngineOnline.Text = 'QQ 在线：' + $(if ($null -eq $on) { '—' } elseif ($on) { '是' } else { '否' })
    } else {
      $ui.DotEngine.Fill = $brush.Red; $ui.TxtEngineState.Text = '离线'
      $ui.TxtEngineOnline.Text = 'QQ 在线：—'
    }
    $q = $s.Quota
    $po = Get-OwnerOnlyStatus
    if ($q.Active) {
      $ui.DotQuota.Fill = $brush.Orange; $ui.TxtQuotaState.Text = '已开启'
      $ui.TxtQuotaMode.Text = '模式：仅本人私聊'
      $ui.DotQuota2.Fill = $brush.Orange; $ui.TxtQuota2.Text = '额度保护：已开启（仅本人私聊）'
      $ui.SideQuota.Text = '额度保护：已开启'; $ui.SideQuota.Foreground = $brush.Orange
    } else {
      if ($po.Active) {
        $ui.DotQuota.Fill = $brush.Orange; $ui.TxtQuotaState.Text = '常驻仅限本人'
        $ui.TxtQuotaMode.Text = '模式：常驻仅限本人（config.json）'
        $ui.DotQuota2.Fill = $brush.Green; $ui.TxtQuota2.Text = '临时额度保护：已关闭（常驻仅限本人生效中）'
        $ui.SideQuota.Text = '仅限本人：常驻开启'; $ui.SideQuota.Foreground = $brush.Orange
      } else {
        $ui.DotQuota.Fill = $brush.Green; $ui.TxtQuotaState.Text = '已关闭'
        $ui.TxtQuotaMode.Text = '模式：正常转发'
        $ui.DotQuota2.Fill = $brush.Green; $ui.TxtQuota2.Text = '额度保护：已关闭'
        $ui.SideQuota.Text = '额度保护：已关闭'; $ui.SideQuota.Foreground = $brush.Green
      }
    }
    $ui.TxtQuotaUntil.Text = '截止时间：' + $(if ($q.Active) { $q.UntilText } else { '—' })
    $ui.TxtQuota2Detail.Text = $q.Detail + $(if ($q.Active) { '；截止 ' + $q.UntilText } else { '' })
    if ($s.Pending -lt 0) { $ui.DotPending.Fill = $brush.Red; $ui.TxtPending.Text = '读取失败' }
    elseif ($s.Pending -eq 0) { $ui.DotPending.Fill = $brush.Green; $ui.TxtPending.Text = '0 条' }
    else { $ui.DotPending.Fill = $brush.Orange; $ui.TxtPending.Text = "$($s.Pending) 条" }
    $ui.TxtUpdated.Text = '更新时间：' + (Get-Date).ToString('HH:mm:ss') + '（每 3 秒自动刷新）'
  } catch {
    Set-Status ("刷新状态失败：" + $_.Exception.Message) 'err'
  }
}

# ------------------------------------------------------------------ 配置加载
$script:PauseModes = @(
  @{ Key = 'both'; Text = '双向：暂停推送和发送（both）' },
  @{ Key = 'push'; Text = '只暂停推送：收到的消息不转给助手（push）' },
  @{ Key = 'send'; Text = '只暂停发送：不向 QQ 发出消息（send）' }
)
$ui.CmbPauseMode.Items.Clear()
foreach ($m in $script:PauseModes) { [void]$ui.CmbPauseMode.Items.Add($m.Text) }

function Read-BridgeConfig {
  if (-not (Test-Path -LiteralPath $script:ConfigPath)) { throw "找不到配置文件 $($script:ConfigPath)" }
  return (Read-JsonFile $script:ConfigPath)
}

function Get-OwnerOnlyStatus {
  $res = [pscustomobject]@{ Configured = $false; Active = $false; OwnerUin = ""; IsExample = $false }
  try {
    if (Test-Path -LiteralPath $script:ConfigPath) {
      $c = Read-JsonFile $script:ConfigPath
      $u = ([string](Get-Prop $c 'ownerUin' '')).Trim()
      $isEx = ($u -eq '10002')
      $valid = ($u -match '^d+$') -and ($u -ne '0') -and (-not $isEx)
      if (-not $valid) {
        $arr = @(Get-Prop $c 'ownerUins' @())
        foreach ($x in $arr) {
          $xs = ([string]$x).Trim()
          if (($xs -match '^d+$') -and ($xs -ne '0') -and ($xs -ne '10002')) { $valid = $true; break }
        }
      }
      $cfg = ((Get-Prop $c 'ownerOnly' $false) -eq $true)
      $res = [pscustomobject]@{ Configured = $cfg; Active = ($cfg -and $valid); OwnerUin = $u; IsExample = $isEx }
    }
  } catch {}
  return $res
}

function Update-OwnerHint([string]$Uin, [bool]$OwnerOnly) {
  $t = $Uin.Trim()
  if ($t -eq '' -or $t -eq '0' -or $t -eq '10002') {
    $ui.TxtOwnerHint.Text = $(if ($OwnerOnly) { '提醒：当前未填写有效本人 QQ（或仍为示例 10002），常驻仅限本人不会生效，且默认回复目标会报错。' } else { '提醒：请填写本人 QQ 号，勿留示例值 10002；填写后私聊发送不指定目标时默认发给本人。' })
    $ui.TxtOwnerHint.Foreground = $brush.Orange
  } else {
    $ui.TxtOwnerHint.Text = "已配置本人 QQ：$t（私聊发送不指定目标时默认发给该号，且作为仅限本人白名单）。"
    $ui.TxtOwnerHint.Foreground = $brush.Muted
  }
}

function Save-OwnerSettings {
  $u = $ui.TxtOwnerUin.Text.Trim()
  if ($u -ne '' -and $u -notmatch '^d{5,15}$') { throw "本人 QQ 号必须是 5~15 位纯数字（或留空）" }
  $c = Read-BridgeConfig
  $orig = Get-Prop $c 'ownerUin' $null
  $val = ''
  if ($u -ne '') {
    if ($orig -is [string]) { $val = $u } else { $val = [long]$u }
  }
  $on = [bool]$ui.ChkOwnerOnly.IsChecked
  $patch = [ordered]@{ ownerUin = $val; ownerOnly = $on }
  Save-JsonPatch $script:ConfigPath $patch
  Update-OwnerHint $u $on
}

function Load-Switches {
  $script:Loading = $true
  try {
    $c = Read-BridgeConfig
    $ownerStr = ([string](Get-Prop $c 'ownerUin' '')).Trim()
    $ownerOn = ((Get-Prop $c 'ownerOnly' $false) -eq $true)
    $ui.TxtOwnerUin.Text = $ownerStr
    $ui.ChkOwnerOnly.IsChecked = $ownerOn
    Update-OwnerHint $ownerStr $ownerOn
    $p = Get-Prop $c 'pause' $null
    $ui.ChkPauseAll.IsChecked = ((Get-Prop $p 'all' $false) -eq $true)
    $mode = [string](Get-Prop $p 'mode' 'both')
    $idx = 0; for ($i = 0; $i -lt $script:PauseModes.Count; $i++) { if ($script:PauseModes[$i].Key -eq $mode) { $idx = $i } }
    $ui.CmbPauseMode.SelectedIndex = $idx
    $ui.ChkSticker.IsChecked = ((Get-Prop $c 'stickerLibraryEnabled' $false) -eq $true)
    $ui.ChkSlang.IsChecked = ((Get-Prop $c 'slangLearningEnabled' $false) -eq $true)
    $ui.ChkSlangMine.IsChecked = ((Get-Prop $c 'slangAutoMine' $true) -eq $true)
    Load-AutoClean
  } finally { $script:Loading = $false }
}

# 自动清理设置独立存放在 bridge\state\auto-clean.json，不写 config.json；文件不存在时默认开启、7 天
function Read-AutoClean {
  $f = Join-Path $script:StateDir 'auto-clean.json'
  $a = $null
  if (Test-Path -LiteralPath $f) { try { $a = Read-JsonFile $f } catch { $a = $null } }
  $enabled = $true; $interval = 7; $last = (Get-Date).ToString('yyyy-MM-dd')
  if ($a) {
    if ((Get-Prop $a 'enabled' $true) -eq $false) { $enabled = $false }
    $iv = Get-Prop $a 'intervalDays' 7
    if (($iv -is [ValueType]) -and [int]$iv -gt 0) { $interval = [int]$iv }
    $l = [string](Get-Prop $a 'lastCleanDate' '')
    if ($l -match '^\d{4}-\d{2}-\d{2}$') { $last = $l }
  }
  return [pscustomobject]@{ Enabled = $enabled; Interval = $interval; Last = $last; Exists = [bool]$a }
}

function Load-AutoClean {
  $a = Read-AutoClean
  $ui.ChkAutoClean.IsChecked = $a.Enabled
  $ui.ChkAutoClean.Content = "每 $($a.Interval) 天自动清理缓存和日志（按电脑日历）"
  $next = '—'
  try { $next = [datetime]::ParseExact($a.Last, 'yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture).AddDays($a.Interval).ToString('yyyy-MM-dd') } catch {}
  $txt = "上次清理：$($a.Last) · 下次清理：$next（按电脑日历，关机不漏清）"
  if (-not $a.Enabled) { $txt = "上次清理：$($a.Last) · 自动清理已关闭" }
  elseif (-not $a.Exists) { $txt += ' · 尚未生成记录，托盘首次检查时从今天开始计' }
  $ui.TxtAutoClean.Text = $txt
}

function Save-AutoClean {
  $f = Join-Path $script:StateDir 'auto-clean.json'
  $patch = [ordered]@{ enabled = [bool]$ui.ChkAutoClean.IsChecked }
  if (-not (Test-Path -LiteralPath $f)) {
    $patch['intervalDays'] = 7
    $patch['lastCleanDate'] = (Get-Date).ToString('yyyy-MM-dd')
  }
  Save-JsonPatch $f $patch
}

function Format-IdList($v) {
  if ($null -eq $v) { return @() }
  return @(@($v) | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -ne '' })
}

function Load-Rules {
  $script:Loading = $true
  try {
    $c = Read-BridgeConfig
    $p = Get-Prop $c 'pause' $null
    $ui.LstGroups.Items.Clear(); foreach ($g in (Format-IdList (Get-Prop $p 'groups' @()))) { [void]$ui.LstGroups.Items.Add($g) }
    $ui.LstPrivs.Items.Clear(); foreach ($g in (Format-IdList (Get-Prop $p 'privates' @()))) { [void]$ui.LstPrivs.Items.Add($g) }
    $kw = @(Format-IdList (Get-Prop $c 'groupKeywords' @()))
    $ui.TxtKeywords.Text = ($kw -join "`r`n")
    $ui.ChkAtAll.IsChecked = ((Get-Prop $c 'groupAtAllPush' $false) -eq $true)
    $fw = [double](Get-Prop $c 'groupFollowupWindowMs' 60000)
    $sec = $fw / 1000
    $ui.TxtFollowSec.Text = $(if ($sec -eq [math]::Floor($sec)) { ([long]$sec).ToString() } else { $sec.ToString([Globalization.CultureInfo]::InvariantCulture) })
    $ui.ChkFollowEnd.IsChecked = ((Get-Prop $c 'groupFollowupEndOnMentionOther' $false) -eq $true)
    $lim = Get-Prop $c 'groupSendLimits' $null
    $ui.ChkLimit.IsChecked = ((Get-Prop $lim 'enabled' $false) -eq $true)
    $ui.TxtPerHour.Text = [string](Get-Prop $lim 'perHour' 20)
    $ui.TxtPerDay.Text = [string](Get-Prop $lim 'perDay' 100)
    $pg = Get-Prop $lim 'perGroup' $null
    $pgCount = 0
    if ($pg) { $pgCount = @($pg.PSObject.Properties).Count }
    $ui.TxtPerGroup.Text = "单群单独设置 perGroup：$pgCount 项（保存时原样保留）"
  } finally { $script:Loading = $false }
}

function Split-Keywords([string]$Text) {
  if ($null -eq $Text) { return @() }
  return @($Text -split '[,，;；\r\n]+' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
}

function ConvertTo-IdArray($Items, $Original, [switch]$AsString) {
  $origNums = @{}
  foreach ($o in @($Original)) { if (($o -is [ValueType]) -and -not ($o -is [bool])) { $origNums[[string]$o] = $o } }
  $out = New-Object System.Collections.ArrayList
  foreach ($it in @($Items)) {
    if ($null -eq $it) { continue }
    $s = ([string]$it).Trim()
    if ($s -eq '') { continue }
    if ($AsString) { [void]$out.Add($s) }
    elseif ($origNums.ContainsKey($s)) { [void]$out.Add($origNums[$s]) }
    elseif ($s -match '^\d{1,15}$') { [void]$out.Add([long]$s) }
    else { [void]$out.Add($s) }
  }
  return ,([object[]]$out.ToArray())
}

function Save-Switches {
  $idx = [int]$ui.CmbPauseMode.SelectedIndex; if ($idx -lt 0) { $idx = 0 }
  $patch = [ordered]@{
    pause = [ordered]@{ all = [bool]$ui.ChkPauseAll.IsChecked; mode = $script:PauseModes[$idx].Key }
    stickerLibraryEnabled = [bool]$ui.ChkSticker.IsChecked
    slangLearningEnabled = [bool]$ui.ChkSlang.IsChecked
    slangAutoMine = [bool]$ui.ChkSlangMine.IsChecked
  }
  Save-OwnerSettings
  Save-JsonPatch $script:ConfigPath $patch
  Save-AutoClean
}

function Save-Rules {
  $secText = $ui.TxtFollowSec.Text.Trim()
  $sec = 0.0
  if (-not [double]::TryParse($secText, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$sec) -or $sec -lt 0) { throw "群聊跟进窗口时长必须是不小于 0 的秒数" }
  $ph = 0; $pd = 0
  if (-not [int]::TryParse($ui.TxtPerHour.Text.Trim(), [ref]$ph) -or $ph -lt 0) { throw "每小时上限必须是不小于 0 的整数" }
  if (-not [int]::TryParse($ui.TxtPerDay.Text.Trim(), [ref]$pd) -or $pd -lt 0) { throw "每天上限必须是不小于 0 的整数" }
  $c = Read-BridgeConfig
  $p = Get-Prop $c 'pause' $null
  $groups = ConvertTo-IdArray @($ui.LstGroups.Items) (Get-Prop $p 'groups' @())
  $privs = ConvertTo-IdArray @($ui.LstPrivs.Items) (Get-Prop $p 'privates' @())
  $kw = ConvertTo-IdArray (Split-Keywords $ui.TxtKeywords.Text) @() -AsString
  $patch = [ordered]@{
    pause = [ordered]@{ groups = $groups; privates = $privs }
    groupKeywords = $kw
    groupAtAllPush = [bool]$ui.ChkAtAll.IsChecked
    groupFollowupWindowMs = [long][math]::Round($sec * 1000)
    groupFollowupEndOnMentionOther = [bool]$ui.ChkFollowEnd.IsChecked
    groupSendLimits = [ordered]@{ enabled = [bool]$ui.ChkLimit.IsChecked; perHour = $ph; perDay = $pd }
  }
  Save-JsonPatch $script:ConfigPath $patch
}

function Add-IdToList($ListBox, $TextBox, [string]$What) {
  $s = $TextBox.Text.Trim()
  if ($s -eq '') { Set-Status "请先输入$What" 'warn'; return }
  if ($s -notmatch '^\d+$') { Set-Status "$What 只能是数字" 'warn'; return }
  if (@($ListBox.Items) -contains $s) { Set-Status "$s 已在名单中" 'warn'; return }
  [void]$ListBox.Items.Add($s)
  $TextBox.Clear()
  Set-Status "已加入 $s（尚未保存，请点「保存规则」）" 'info'
}

# ------------------------------------------------------------------ 日志
function Get-LogFiles {
  if (-not (Test-Path -LiteralPath $script:LogDir)) { return @() }
  return @(Get-ChildItem -LiteralPath $script:LogDir -File -Filter '*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
}

function Refresh-LogFileList {
  $files = @(Get-LogFiles)
  $prev = $ui.CmbLogFiles.SelectedItem
  $ui.CmbLogFiles.Items.Clear()
  if ($files.Count -eq 0) {
    $ui.TxtLog.Text = '暂无日志文件'
    $ui.TxtLogInfo.Text = "日志目录：$($script:LogDir)"
    return
  }
  foreach ($f in $files) { [void]$ui.CmbLogFiles.Items.Add($f.Name) }
  $today = 'bridge-' + (Get-Date).ToString('yyyy-MM-dd') + '.log'
  if ($prev -and $ui.CmbLogFiles.Items.Contains([string]$prev)) { $ui.CmbLogFiles.SelectedItem = [string]$prev }
  elseif ($ui.CmbLogFiles.Items.Contains($today)) { $ui.CmbLogFiles.SelectedItem = $today }
  else { $ui.CmbLogFiles.SelectedIndex = 0 }
}

function Read-TailLines([string]$Path, [int]$MaxBytes = 2097152) {
  $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
  try {
    $len = $fs.Length
    $start = [Math]::Max([long]0, $len - $MaxBytes)
    [void]$fs.Seek($start, [System.IO.SeekOrigin]::Begin)
    $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8, $true)
    $text = $sr.ReadToEnd()
    $sr.Dispose()
  } finally { $fs.Dispose() }
  $lines = $text -split "\r?\n"
  if ($start -gt 0 -and $lines.Count -gt 1) { $lines = $lines[1..($lines.Count - 1)] }
  return ,$lines
}

function Update-LogView([switch]$Force) {
  $name = [string]$ui.CmbLogFiles.SelectedItem
  if (-not $name) {
    if (@(Get-LogFiles).Count -eq 0) { $ui.TxtLog.Text = '暂无日志文件'; $ui.TxtLogInfo.Text = "日志目录：$($script:LogDir)" }
    return
  }
  $path = Join-Path $script:LogDir $name
  if (-not (Test-Path -LiteralPath $path)) { Refresh-LogFileList; return }
  $n = 200
  if (-not [int]::TryParse($ui.TxtLogLines.Text.Trim(), [ref]$n) -or $n -le 0) { $n = 200 }
  if ($n -gt 5000) { $n = 5000 }
  $filter = $ui.TxtLogFilter.Text
  $fi = Get-Item -LiteralPath $path
  $sig = "$name|$($fi.Length)|$($fi.LastWriteTimeUtc.Ticks)|$n|$filter"
  if (-not $Force -and $sig -eq $script:LastLogSig) { return }
  $script:LastLogSig = $sig
  try { $lines = Read-TailLines $path } catch { $ui.TxtLogInfo.Text = "读取日志失败：" + $_.Exception.Message; return }
  $tail = @($lines | Select-Object -Last $n)
  $shown = $tail
  if ($filter -ne '') { $shown = @($tail | Where-Object { $_.IndexOf($filter, [StringComparison]::OrdinalIgnoreCase) -ge 0 }) }
  $ui.TxtLog.Text = ($shown -join "`r`n")
  $ui.TxtLog.ScrollToEnd()
  $info = "$name · 尾部 $($tail.Count) 行"
  if ($filter -ne '') { $info += " · 过滤「$filter」命中 $($shown.Count) 行" }
  $info += " · 更新于 " + (Get-Date).ToString('HH:mm:ss')
  $ui.TxtLogInfo.Text = $info
}

# ------------------------------------------------------------------ Fish Audio 管理页
# 设置：<Root>\gui\fish-audio.json（不含密钥）；密钥：<Root>\gui\fish-audio.key（DPAPI 当前用户加密）
# 网络请求在独立 runspace 的后台线程执行，由 DispatcherTimer 轮询结果后回到界面线程更新；
# 密钥只以 SecureString 形式交给后台线程，不进入命令行参数、日志或状态栏。
$script:GuiDir        = Join-Path $script:Root 'gui'
$script:FishCfgPath   = Join-Path $script:GuiDir 'fish-audio.json'
$script:FishKeyPath   = Join-Path $script:GuiDir 'fish-audio.key'
$script:FishTempDir   = Join-Path ([System.IO.Path]::GetTempPath()) ('nexus-fish-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$script:FishDefaultBase  = 'https://api.fish.audio'
$script:FishDefaultModel = 's3-pro-free'
$script:FishNexusId     = '26ad841d525e463a86c16a9ac0e9593c'
$script:FishModels    = @('s3-pro-free', 's3-pro', 's2.1-pro-free', 's2.1-pro', 's2-pro', 'drama-3', 's1')
$script:FishFormats   = @('mp3', 'wav', 'opus', 'pcm')
$script:FishVoices    = New-Object System.Collections.ObjectModel.ObservableCollection[object]
$script:FishActiveId  = $script:FishNexusId
$script:FishJob       = $null
$script:FishPlayer    = $null
$script:FishKeyTail   = ''
$script:FishKeyOk     = $false

$ui.LstFishVoices.ItemsSource = $script:FishVoices
foreach ($m in $script:FishModels)  { [void]$ui.CmbFishModel.Items.Add($m) }
foreach ($f in $script:FishFormats) { [void]$ui.CmbFishFormat.Items.Add($f) }

$script:FishWorker = {
  param($Req)
  $ErrorActionPreference = 'Stop'
  $res = [ordered]@{ Op = $Req.Op; Ok = $false; Kind = ''; Message = ''; Ms = 0 }
  $plain = $null; $bstr = [IntPtr]::Zero; $client = $null
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  function Read-Err($resp) {
    try {
      $t = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      $j = $t | ConvertFrom-Json
      if ($j -and $j.message) { return [string]$j.message }
    } catch {}
    return ''
  }
  try {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
    Add-Type -AssemblyName System.Net.Http
    if ($Req.Key -is [System.Security.SecureString]) {
      $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($Req.Key)
      $plain = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    }
    if ([string]::IsNullOrEmpty($plain)) { $res.Kind = 'nokey'; $res.Message = '未配置 API Key'; return [pscustomobject]$res }
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(30)
    $base = ([string]$Req.Base).TrimEnd('/')
    function Send-Fish([string]$Method, [string]$Url, [string]$Json, [string]$Model) {
      $m = if ($Method -eq 'POST') { [System.Net.Http.HttpMethod]::Post } else { [System.Net.Http.HttpMethod]::Get }
      $rq = New-Object System.Net.Http.HttpRequestMessage($m, $Url)
      $rq.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $plain)
      if ($Model) { [void]$rq.Headers.TryAddWithoutValidation('model', $Model) }
      if ($null -ne $Json) { $rq.Content = New-Object System.Net.Http.StringContent($Json, [System.Text.Encoding]::UTF8, 'application/json') }
      return $client.SendAsync($rq).GetAwaiter().GetResult()
    }
    switch ($Req.Op) {
      'check' {
        $r1 = Send-Fish 'GET' ($base + '/apikey/self') $null $null
        $c1 = [int]$r1.StatusCode
        if ($c1 -eq 401 -or $c1 -eq 403) { $res.Kind = 'invalid'; $res.Message = "密钥无效（HTTP $c1）"; break }
        if ($c1 -lt 200 -or $c1 -ge 300) { $res.Kind = 'http'; $res.Message = "检测失败：HTTP $c1 " + (Read-Err $r1); break }
        $k = $r1.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
        $res.KeyName = [string]$k.name
        $res.MaskedKey = [string]$k.masked_key
        $res.SpendLimit = $k.spend_limit_usd
        $res.SpendCurrent = $k.spend_current_usd
        $res.SpendRemaining = $k.spend_remaining_usd
        $res.SpendExceeded = [bool]$k.spend_limit_exceeded
        $r2 = Send-Fish 'GET' ($base + '/wallet/self/api-credit') $null $null
        $c2 = [int]$r2.StatusCode
        if ($c2 -eq 401 -or $c2 -eq 403) { $res.Kind = 'invalid'; $res.Message = "密钥无效（HTTP $c2）"; break }
        if ($c2 -lt 200 -or $c2 -ge 300) { $res.Kind = 'http'; $res.Message = "查询 API 额度失败：HTTP $c2 " + (Read-Err $r2); break }
        $w = $r2.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
        $res.Credit = [string]$w.credit
        $res.Available = [string]$w.available_credit
        $res.BalanceStatus = [string]$w.balance_status
        $res.HasCredit = [bool]$w.has_credit
        $res.Ok = $true; $res.Kind = 'ok'; $res.Message = '已连通'
      }
      'list' {
        $items = @()
        for ($pg = 1; $pg -le 10; $pg++) {
          $r = Send-Fish 'GET' ($base + '/model?self=true&page_size=100&page_number=' + $pg) $null $null
          $c = [int]$r.StatusCode
          if ($c -eq 401) { $res.Kind = 'invalid'; $res.Message = '密钥无效（HTTP 401）'; break }
          if ($c -lt 200 -or $c -ge 300) { $res.Kind = 'http'; $res.Message = "拉取声线失败：HTTP $c " + (Read-Err $r); break }
          $j = $r.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
          foreach ($it in @($j.items)) {
            if ($it -and $it._id) { $items += [pscustomobject]@{ Id = [string]$it._id; Title = [string]$it.title; State = [string]$it.state; Type = [string]$it.type } }
          }
          if (-not $j.has_more) { break }
        }
        if (-not $res.Kind) { $res.Ok = $true; $res.Kind = 'ok'; $res.Items = $items }
      }
      'verify' {
        $r = Send-Fish 'GET' ($base + '/model/' + [uri]::EscapeDataString([string]$Req.VoiceId)) $null $null
        $c = [int]$r.StatusCode
        $res.VoiceId = [string]$Req.VoiceId
        if ($c -eq 401) { $res.Kind = 'invalid'; $res.Message = '密钥无效（HTTP 401）'; break }
        if ($c -eq 404) { $res.Kind = 'notfound'; $res.Message = '声线不存在（HTTP 404）'; break }
        if ($c -eq 403) { $res.Kind = 'forbidden'; $res.Message = '无权访问该声线（HTTP 403）'; break }
        if ($c -lt 200 -or $c -ge 300) { $res.Kind = 'http'; $res.Message = "校验失败：HTTP $c " + (Read-Err $r); break }
        $j = $r.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
        $res.Title = [string]$j.title; $res.State = [string]$j.state; $res.Visibility = [string]$j.visibility
        $res.Languages = (@($j.languages) -join ', ')
        $res.Ok = $true; $res.Kind = 'ok'; $res.Message = '声线可用'
      }
      'tts' {
        $body = [ordered]@{ text = [string]$Req.Text; format = 'mp3'; mp3_bitrate = 128; normalize = $true; latency = 'normal' }
        if ($Req.VoiceId) { $body.reference_id = [string]$Req.VoiceId }
        if ([Math]::Abs([double]$Req.Speed - 1.0) -gt 0.0001) { $body.prosody = [ordered]@{ speed = [double]$Req.Speed; volume = 0 } }
        $json = $body | ConvertTo-Json -Compress -Depth 5
        $r = Send-Fish 'POST' ($base + '/v1/tts') $json ([string]$Req.Model)
        $c = [int]$r.StatusCode
        if ($c -eq 401) { $res.Kind = 'invalid'; $res.Message = '密钥无效（HTTP 401）'; break }
        if ($c -eq 402) { $res.Kind = 'nocredit'; $res.Message = '没有可用的 API 额度，或密钥已达到消费限额（HTTP 402）'; break }
        if ($c -lt 200 -or $c -ge 300) { $res.Kind = 'http'; $res.Message = "合成失败：HTTP $c " + (Read-Err $r); break }
        $bytes = $r.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
        $ct = ''
        try { $ct = [string]$r.Content.Headers.ContentType.MediaType } catch {}
        if ($bytes.Length -eq 0 -or $ct -like '*json*') { $res.Kind = 'http'; $res.Message = '合成失败：返回内容不是音频'; break }
        [System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName([string]$Req.OutFile)) | Out-Null
        [System.IO.File]::WriteAllBytes([string]$Req.OutFile, $bytes)
        $res.File = [string]$Req.OutFile; $res.Size = $bytes.Length
        $res.Ok = $true; $res.Kind = 'ok'; $res.Message = '合成完成'
      }
    }
  } catch {
    $ex = $_.Exception
    while ($ex.InnerException) { $ex = $ex.InnerException }
    $res.Ok = $false; $res.Kind = 'network'
    if ($ex -is [System.Threading.Tasks.TaskCanceledException] -or $ex -is [System.TimeoutException]) { $res.Message = '无法连接（请求超时）' }
    else { $res.Message = '无法连接：' + $ex.Message }
  } finally {
    $sw.Stop(); $res.Ms = [int]$sw.ElapsedMilliseconds
    if ($client) { try { $client.Dispose() } catch {} }
    if ($bstr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    $plain = $null
  }
  if ($plain -and $res.Message) { } 
  return [pscustomobject]$res
}

# ---------------- 密钥（DPAPI）
function Get-FishKeySecure {
  if (-not (Test-Path -LiteralPath $script:FishKeyPath)) { return $null }
  try {
    $enc = (Read-TextShared $script:FishKeyPath).Trim()
    if ($enc -eq '') { return $null }
    return ($enc | ConvertTo-SecureString -ErrorAction Stop)
  } catch { return $null }
}

function Get-FishKeyTail([System.Security.SecureString]$Secure) {
  if ($null -eq $Secure -or $Secure.Length -eq 0) { return '' }
  $b = [IntPtr]::Zero
  try {
    $b = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
    $p = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)
    if ($p.Length -le 4) { return ('*' * $p.Length) }
    return $p.Substring($p.Length - 4)
  } finally {
    if ($b -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
    $p = $null
  }
}

function Update-FishKeyState {
  $exists = Test-Path -LiteralPath $script:FishKeyPath
  $sec = Get-FishKeySecure
  $script:FishKeyOk = ($null -ne $sec -and $sec.Length -gt 0)
  if ($script:FishKeyOk) {
    $script:FishKeyTail = Get-FishKeyTail $sec
    $ui.TxtFishKeyState.Text = '密钥：已配置（末 4 位 ' + $script:FishKeyTail + '）'
    $ui.DotFishKey.Fill = $brush.Green
  } elseif ($exists) {
    $script:FishKeyTail = ''
    $ui.TxtFishKeyState.Text = '密钥：已保存但无法解密（可能由其他 Windows 用户保存），请重新保存'
    $ui.DotFishKey.Fill = $brush.Orange
  } else {
    $script:FishKeyTail = ''
    $ui.TxtFishKeyState.Text = '密钥：未配置'
    $ui.DotFishKey.Fill = $brush.Gray
  }
  if ($sec) { $sec.Dispose() }
}

function Save-FishKey {
  $sec = $ui.PwdFishKey.SecurePassword
  try {
    if ($null -eq $sec -or $sec.Length -eq 0) { Set-Status '请先在 API Key 框里输入密钥' 'warn'; return }
    $enc = ConvertFrom-SecureString $sec
    if (-not (Test-Path -LiteralPath $script:GuiDir)) { New-Item -ItemType Directory -Force -Path $script:GuiDir | Out-Null }
    $tmp = $script:FishKeyPath + '.tmp'
    [System.IO.File]::WriteAllText($tmp, $enc, $script:Utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $script:FishKeyPath -Force
    $ui.PwdFishKey.Clear()
    Update-FishKeyState
    Set-Status 'API Key 已加密保存' 'ok'
  } catch {
    Set-Status '保存密钥失败（内容未显示）' 'err'
  } finally { if ($sec) { $sec.Dispose() } }
}

function Clear-FishKey {
  $r = [System.Windows.MessageBox]::Show($window, "确定清空已保存的 Fish Audio API Key 吗？", '清空密钥', 'YesNo', 'Question')
  if ($r -ne 'Yes') { return }
  try {
    Remove-Item -LiteralPath $script:FishKeyPath -Force -ErrorAction SilentlyContinue
    $ui.PwdFishKey.Clear()
    Update-FishKeyState
    Set-Status '已清空 API Key' 'ok'
  } catch { Set-Status '清空密钥失败' 'err' }
}

# ---------------- 设置文件
function New-FishVoiceItem([string]$Id, [string]$Name) {
  return [pscustomobject]@{ Id = $Id; Name = $Name; Display = '' }
}

function Update-FishVoiceDisplay {
  foreach ($v in $script:FishVoices) {
    $mark = if ($v.Id -eq $script:FishActiveId) { '● ' } else { '    ' }
    $nm = if ($v.Name) { $v.Name } else { '（未命名）' }
    $v.Display = $mark + $nm + '    ' + $v.Id
  }
  $ui.LstFishVoices.Items.Refresh()
  $cur = @($script:FishVoices | Where-Object { $_.Id -eq $script:FishActiveId }) | Select-Object -First 1
  if ($cur) { $ui.TxtFishCurrent.Text = '当前声线：' + $(if ($cur.Name) { $cur.Name + ' · ' } else { '' }) + $cur.Id }
  elseif ($script:FishActiveId) { $ui.TxtFishCurrent.Text = '当前声线：' + $script:FishActiveId + '（不在列表中）' }
  else { $ui.TxtFishCurrent.Text = '当前声线：—' }
}

function Get-FishSettingsFromUi {
  $base = $ui.TxtFishBase.Text.Trim().TrimEnd('/')
  if ($base -eq '') { $base = $script:FishDefaultBase }
  $u = $null
  if (-not [uri]::TryCreate($base, [UriKind]::Absolute, [ref]$u) -or ($u.Scheme -ne 'https' -and $u.Scheme -ne 'http')) { throw 'API 地址必须是 http:// 或 https:// 开头的网址' }
  $model = ([string]$ui.CmbFishModel.Text).Trim()
  if ($model -eq '') { $model = $script:FishDefaultModel }
  $speed = 0.0
  $st = $ui.TxtFishSpeed.Text.Trim()
  if (-not [double]::TryParse($st, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$speed)) { throw '语速必须是数字（0.5 – 2.0）' }
  if ($speed -lt 0.5 -or $speed -gt 2.0) { throw '语速必须在 0.5 到 2.0 之间' }
  $fmt = [string]$ui.CmbFishFormat.SelectedItem
  if (-not $fmt) { $fmt = 'mp3' }
  $voices = @($script:FishVoices | ForEach-Object { [ordered]@{ id = $_.Id; name = $_.Name } })
  return [ordered]@{ apiBase = $base; model = $model; speed = [Math]::Round($speed, 3); format = $fmt; activeVoiceId = $script:FishActiveId; voices = $voices }
}

function Load-FishSettings {
  $cfg = $null
  $err = ''
  try { $cfg = Read-JsonFile $script:FishCfgPath } catch { $err = 'gui\fish-audio.json 读取失败，已使用默认设置' }
  $base = [string](Get-Prop $cfg 'apiBase' $script:FishDefaultBase)
  $ui.TxtFishBase.Text = $base
  $model = [string](Get-Prop $cfg 'model' $script:FishDefaultModel)
  if ($model -and -not $ui.CmbFishModel.Items.Contains($model)) { [void]$ui.CmbFishModel.Items.Add($model) }
  $ui.CmbFishModel.Text = $model
  $speed = Get-Prop $cfg 'speed' 1.0
  $ui.TxtFishSpeed.Text = ([double]$speed).ToString('0.0##', [System.Globalization.CultureInfo]::InvariantCulture)
  $fmt = [string](Get-Prop $cfg 'format' 'mp3')
  if (-not $ui.CmbFishFormat.Items.Contains($fmt)) { $fmt = 'mp3' }
  $ui.CmbFishFormat.SelectedItem = $fmt
  $script:FishVoices.Clear()
  $vs = Get-Prop $cfg 'voices' $null
  if ($vs) {
    foreach ($v in @($vs)) {
      $id = [string](Get-Prop $v 'id' '')
      if ($id -and -not (@($script:FishVoices | ForEach-Object { $_.Id }) -contains $id)) { $script:FishVoices.Add((New-FishVoiceItem $id ([string](Get-Prop $v 'name' '')))) }
    }
  }
  if (-not (@($script:FishVoices | ForEach-Object { $_.Id }) -contains $script:FishNexusId) -and -not $cfg) {
    $script:FishVoices.Add((New-FishVoiceItem $script:FishNexusId '助手'))
  }
  $act = [string](Get-Prop $cfg 'activeVoiceId' '')
  if (-not $act) { $act = if ($script:FishVoices.Count -gt 0) { $script:FishVoices[0].Id } else { '' } }
  $script:FishActiveId = $act
  Update-FishVoiceDisplay
  Update-FishKeyState
  if ($err) { Set-Status $err 'warn' }
}

function Save-FishSettings {
  try {
    $s = Get-FishSettingsFromUi
    if (-not (Test-Path -LiteralPath $script:GuiDir)) { New-Item -ItemType Directory -Force -Path $script:GuiDir | Out-Null }
    $json = ConvertTo-Json -InputObject $s -Depth 6
    $tmp = $script:FishCfgPath + '.tmp'
    [System.IO.File]::WriteAllText($tmp, $json, $script:Utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $script:FishCfgPath -Force
    Set-Status 'Fish Audio 设置已保存到 gui\fish-audio.json' 'ok'
  } catch { Set-Status ('保存失败：' + $_.Exception.Message) 'err' }
}

# ---------------- 声线列表操作
function Get-FishSelectedVoice { return $ui.LstFishVoices.SelectedItem }

function Add-FishVoice {
  $id = $ui.TxtFishVoiceId.Text.Trim()
  $nm = $ui.TxtFishVoiceName.Text.Trim()
  if ($id -eq '') { Set-Status '请先输入声线 ID' 'warn'; return }
  if ($id -notmatch '^[A-Za-z0-9_-]{1,64}$') { Set-Status '声线 ID 只能包含字母、数字、下划线和短横线' 'warn'; return }
  if (@($script:FishVoices | ForEach-Object { $_.Id }) -contains $id) { Set-Status '该声线已在列表中' 'warn'; return }
  $script:FishVoices.Add((New-FishVoiceItem $id $nm))
  $ui.TxtFishVoiceId.Clear(); $ui.TxtFishVoiceName.Clear()
  Update-FishVoiceDisplay
  Set-Status "已添加声线 $id（尚未保存，请点「保存设置」）"
}

function Remove-FishVoice {
  $v = Get-FishSelectedVoice
  if (-not $v) { Set-Status '请先在列表中选中一条声线' 'warn'; return }
  $script:FishVoices.Remove($v) | Out-Null
  if ($script:FishActiveId -eq $v.Id) { $script:FishActiveId = if ($script:FishVoices.Count -gt 0) { $script:FishVoices[0].Id } else { '' } }
  Update-FishVoiceDisplay
  Set-Status "已删除声线 $($v.Id)（尚未保存，请点「保存设置」）"
}

function Use-FishVoice {
  $v = Get-FishSelectedVoice
  if (-not $v) { Set-Status '请先在列表中选中一条声线' 'warn'; return }
  $script:FishActiveId = $v.Id
  Update-FishVoiceDisplay
  Set-Status "已切换当前声线为 $($v.Id)（尚未保存，请点「保存设置」）"
}

# ---------------- 后台任务
$fishJobTimer = New-Object System.Windows.Threading.DispatcherTimer
$fishJobTimer.Interval = [TimeSpan]::FromMilliseconds(150)

function Set-FishBusy([bool]$Busy) {
  foreach ($b in @('BtnFishCheck','BtnFishVoiceFetch','BtnFishVoiceVerify','BtnFishPreview')) { $ui[$b].IsEnabled = -not $Busy }
}

function Start-FishJob([string]$Op, [hashtable]$Extra) {
  if ($script:FishJob) { Set-Status '上一个 Fish Audio 请求还在进行，请稍候' 'warn'; return }
  $sec = Get-FishKeySecure
  if ($null -eq $sec -or $sec.Length -eq 0) { Set-Status '尚未配置可用的 API Key，请先保存密钥' 'warn'; return }
  $base = $ui.TxtFishBase.Text.Trim().TrimEnd('/')
  if ($base -eq '') { $base = $script:FishDefaultBase }
  $req = @{ Op = $Op; Base = $base; Key = $sec }
  if ($Extra) { foreach ($k in $Extra.Keys) { $req[$k] = $Extra[$k] } }
  $rs = [runspacefactory]::CreateRunspace()
  $rs.ApartmentState = 'MTA'
  $rs.Open()
  $ps = [powershell]::Create()
  $ps.Runspace = $rs
  [void]$ps.AddScript($script:FishWorker.ToString()).AddArgument($req)
  $h = $ps.BeginInvoke()
  $script:FishJob = @{ Ps = $ps; Rs = $rs; Handle = $h; Op = $Op; Key = $sec; Started = Get-Date }
  Set-FishBusy $true
  $fishJobTimer.Start()
}

function Stop-FishJob {
  if (-not $script:FishJob) { return }
  $j = $script:FishJob
  $script:FishJob = $null
  $fishJobTimer.Stop()
  try { $j.Ps.Stop() } catch {}
  try { $j.Ps.Dispose() } catch {}
  try { $j.Rs.Dispose() } catch {}
  try { if ($j.Key) { $j.Key.Dispose() } } catch {}
  Set-FishBusy $false
}

function Format-FishNum($v) {
  if ($null -eq $v -or [string]$v -eq '') { return '—' }
  return [string]$v
}

function Complete-FishJob($r) {
  switch ($r.Op) {
    'check' {
      $ui.TxtFishCheckedAt.Text = '检测时间：' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
      $ui.TxtFishLatency.Text = '耗时：' + $r.Ms + ' ms'
      if ($r.Ok) {
        $ui.DotFishConn.Fill = $brush.Green; $ui.TxtFishConn.Text = '已连通'
        $ui.TxtFishKeyName.Text = '密钥名称：' + $(if ($r.KeyName) { $r.KeyName } else { '—' }) + $(if ($r.MaskedKey) { '（' + $r.MaskedKey + '）' } else { '' })
        $ui.TxtFishCredit.Text = 'API 额度：' + (Format-FishNum $r.Credit) + $(if ($r.Available -ne '' -and $null -ne $r.Available -and $r.Available -ne $r.Credit) { '（可用 ' + $r.Available + '）' } else { '' })
        $bs = switch ([string]$r.BalanceStatus) { 'normal' { '正常' } 'low' { '偏低' } 'empty' { '已用完' } 'zero' { '为 0' } default { $(if ($r.BalanceStatus) { [string]$r.BalanceStatus } else { '—' }) } }
        $ui.TxtFishCreditState.Text = '额度状态：' + $bs + $(if ($r.HasCredit) { '' } else { '（无可用额度）' })
        if ($null -eq $r.SpendLimit) { $ui.TxtFishSpend.Text = '消费限额：未设置' }
        else { $ui.TxtFishSpend.Text = '消费限额：' + $r.SpendLimit + ' USD' + $(if ($null -ne $r.SpendCurrent) { '，已用 ' + $r.SpendCurrent } else { '' }) + $(if ($r.SpendExceeded) { '（已超限）' } else { '' }) }
        if ([string]$r.BalanceStatus -in @('low','empty','zero') -or $r.SpendExceeded) { Set-Status ('检测完成：已连通；API 额度 ' + (Format-FishNum $r.Credit)) 'warn' }
        else { Set-Status '检测完成：已连通' 'ok' }
      } else {
        $ui.DotFishConn.Fill = $brush.Red; $ui.TxtFishConn.Text = $r.Message
        $ui.TxtFishKeyName.Text = '密钥名称：—'; $ui.TxtFishCredit.Text = 'API 额度：—'; $ui.TxtFishCreditState.Text = '额度状态：—'; $ui.TxtFishSpend.Text = '消费限额：—'
        Set-Status ('检测失败：' + $r.Message) 'err'
      }
    }
    'list' {
      if ($r.Ok) {
        $added = 0
        $ids = @($script:FishVoices | ForEach-Object { $_.Id })
        foreach ($it in @($r.Items)) {
          if (-not $it) { continue }
          if ($ids -contains $it.Id) {
            $ex = @($script:FishVoices | Where-Object { $_.Id -eq $it.Id })[0]
            if (-not $ex.Name -and $it.Title) { $ex.Name = $it.Title }
          } else { $script:FishVoices.Add((New-FishVoiceItem $it.Id $it.Title)); $added++ }
        }
        Update-FishVoiceDisplay
        $ui.TxtFishVoiceInfo.Text = "拉取完成：Fish 上共 $(@($r.Items).Count) 个声线，新增 $added 个（尚未保存，请点「保存设置」）"
        Set-Status '已拉取我的声线列表' 'ok'
      } else { $ui.TxtFishVoiceInfo.Text = '拉取失败：' + $r.Message; Set-Status ('拉取声线失败：' + $r.Message) 'err' }
    }
    'verify' {
      if ($r.Ok) {
        $ui.TxtFishVoiceInfo.Text = "校验 $($r.VoiceId)：可用 · 标题「$($r.Title)」 · 状态 $($r.State) · 可见性 $($r.Visibility)" + $(if ($r.Languages) { ' · 语言 ' + $r.Languages } else { '' })
        $ex = @($script:FishVoices | Where-Object { $_.Id -eq $r.VoiceId }) | Select-Object -First 1
        if ($ex -and -not $ex.Name -and $r.Title) { $ex.Name = $r.Title; Update-FishVoiceDisplay }
        Set-Status '声线校验通过' 'ok'
      } else { $ui.TxtFishVoiceInfo.Text = "校验 $($r.VoiceId)：" + $r.Message; Set-Status ('声线校验：' + $r.Message) 'err' }
    }
    'tts' {
      if ($r.Ok) {
        $kb = '{0:N1}' -f ($r.Size / 1024)
        $ui.TxtFishPreviewInfo.Text = "试听结果：合成耗时 $($r.Ms) ms · 大小 $kb KB（$($r.Size) 字节）· mp3"
        try {
          if (-not $script:FishPlayer) { $script:FishPlayer = New-Object System.Windows.Media.MediaPlayer }
          $script:FishPlayer.Stop(); $script:FishPlayer.Close()
          $script:FishPlayer.Open([uri]$r.File)
          $script:FishPlayer.Play()
          Set-Status '试听音频已合成，正在播放' 'ok'
        } catch { Set-Status ('音频已合成，但播放失败：' + $_.Exception.Message) 'warn' }
      } else { $ui.TxtFishPreviewInfo.Text = '试听结果：' + $r.Message; Set-Status ('试听失败：' + $r.Message) 'err' }
    }
  }
}

$fishJobTimer.Add_Tick({
  $j = $script:FishJob
  if (-not $j) { $fishJobTimer.Stop(); return }
  if (-not $j.Handle.IsCompleted) {
    if (((Get-Date) - $j.Started).TotalSeconds -gt 120) { Stop-FishJob; Set-Status 'Fish Audio 请求超时，已取消' 'err' }
    return
  }
  $r = $null
  try { $out = $j.Ps.EndInvoke($j.Handle); if ($out -and $out.Count -gt 0) { $r = $out[$out.Count - 1] } }
  catch { $r = [pscustomobject]@{ Op = $j.Op; Ok = $false; Kind = 'error'; Message = '后台请求出错'; Ms = 0 } }
  $errs = @($j.Ps.Streams.Error)
  Stop-FishJob
  if ($null -eq $r) { $r = [pscustomobject]@{ Op = $j.Op; Ok = $false; Kind = 'error'; Message = '后台请求没有返回结果'; Ms = 0 } }
  try { Complete-FishJob $r } catch { Set-Status ('处理结果失败：' + $_.Exception.Message) 'err' }
})

function Start-FishPreview {
  $text = $ui.TxtFishPreviewText.Text.Trim()
  if ($text -eq '') { Set-Status '请先输入要试听的文本' 'warn'; return }
  try { $s = Get-FishSettingsFromUi } catch { Set-Status $_.Exception.Message 'warn'; return }
  if (-not $script:FishActiveId) { Set-Status '尚未选择当前声线' 'warn'; return }
  $out = Join-Path $script:FishTempDir ('preview-' + (Get-Date).ToString('yyyyMMdd-HHmmss-fff') + '.mp3')
  $ui.TxtFishPreviewInfo.Text = '试听结果：正在合成…'
  Start-FishJob 'tts' @{ Text = $text; VoiceId = $script:FishActiveId; Model = $s.model; Speed = $s.speed; OutFile = $out }
}

function Stop-FishPreview {
  if ($script:FishPlayer) { try { $script:FishPlayer.Stop() } catch {} }
}

function Clear-FishTemp {
  Stop-FishJob
  if ($script:FishPlayer) { try { $script:FishPlayer.Stop(); $script:FishPlayer.Close() } catch {}; $script:FishPlayer = $null }
  try { if (Test-Path -LiteralPath $script:FishTempDir) { Remove-Item -LiteralPath $script:FishTempDir -Recurse -Force -ErrorAction SilentlyContinue } } catch {}
}

function Start-FishVerify {
  $v = Get-FishSelectedVoice
  $id = if ($v) { $v.Id } else { $ui.TxtFishVoiceId.Text.Trim() }
  if (-not $id) { Set-Status '请先选中一条声线，或在下方输入声线 ID' 'warn'; return }
  if ($id -notmatch '^[A-Za-z0-9_-]{1,64}$') { Set-Status '声线 ID 格式不正确' 'warn'; return }
  $ui.TxtFishVoiceInfo.Text = "正在校验 $id …"
  Start-FishJob 'verify' @{ VoiceId = $id }
}

$ui.BtnFishKeySave.Add_Click({ Save-FishKey })
$ui.BtnFishKeyClear.Add_Click({ Clear-FishKey })
$ui.BtnFishCheck.Add_Click({
  $ui.DotFishConn.Fill = $brush.Gray; $ui.TxtFishConn.Text = '检测中…'
  Start-FishJob 'check' $null
  if (-not $script:FishJob -and $ui.TxtFishConn.Text -eq '检测中…') { $ui.TxtFishConn.Text = '尚未检测' }
})
$ui.BtnFishVoiceAdd.Add_Click({ Add-FishVoice })
$ui.BtnFishVoiceDel.Add_Click({ Remove-FishVoice })
$ui.BtnFishVoiceUse.Add_Click({ Use-FishVoice })
$ui.BtnFishVoiceVerify.Add_Click({ Start-FishVerify })
$ui.BtnFishVoiceFetch.Add_Click({ $ui.TxtFishVoiceInfo.Text = '正在从 Fish 拉取我的声线…'; Start-FishJob 'list' $null })
$ui.BtnFishSave.Add_Click({ Save-FishSettings })
$ui.BtnFishReload.Add_Click({ try { Load-FishSettings; Set-Status '已重新读取 Fish Audio 设置' } catch { Set-Status ('读取失败：' + $_.Exception.Message) 'err' } })
$ui.BtnFishPreview.Add_Click({ Start-FishPreview })
$ui.BtnFishPreviewStop.Add_Click({ Stop-FishPreview })
$ui.LstFishVoices.Add_MouseDoubleClick({ if ($ui.LstFishVoices.SelectedItem) { Use-FishVoice } })

# ------------------------------------------------------------------ 事件
$ui.NavStatus.Add_Checked({ Show-Page 'PageStatus'; Update-Status })
$ui.NavSwitch.Add_Checked({ Show-Page 'PageSwitch'; try { Load-Switches; Update-Status } catch { Set-Status $_.Exception.Message 'err' } })
$ui.NavRules.Add_Checked({ Show-Page 'PageRules'; try { Load-Rules } catch { Set-Status $_.Exception.Message 'err' } })
$ui.NavLogs.Add_Checked({ Show-Page 'PageLogs'; Refresh-LogFileList; Update-LogView -Force })
$ui.NavFish.Add_Checked({ Show-Page 'PageFish' })

$ui.BtnRefresh.Add_Click({ Update-Status; Set-Status '已刷新状态' })

$ui.BtnStart.Add_Click({
  try {
    Set-Status '正在启动桥进程…'
    Enable-SuperviseTasksIfPausedByGui
    $m = Start-BridgeProcess; Update-Status; Set-Status $m 'ok'
  } catch { Set-Status ("启动失败：" + $_.Exception.Message) 'err' }
})
$ui.BtnStop.Add_Click({
  $r = [System.Windows.MessageBox]::Show($window, "确定停止桥进程（bridge.js）吗？`nQQ 不会受影响。`n`n要彻底停桥请右键托盘图标选「关闭」。", '停止桥进程', 'YesNo', 'Question')
  if ($r -ne 'Yes') { return }
  try { Set-Status '正在停止桥进程…'; $m = Stop-BridgeProcess; Update-Status; Set-Status $m 'ok' } catch { Set-Status ("停止失败：" + $_.Exception.Message) 'err' }
})
$ui.BtnRestart.Add_Click({
  $r = [System.Windows.MessageBox]::Show($window, "确定重启桥进程（bridge.js）吗？`nQQ 不会受影响。", '重启桥进程', 'YesNo', 'Question')
  if ($r -ne 'Yes') { return }
  try {
    Set-Status '正在优雅停止桥进程…'
    $m1 = Stop-BridgeProcess
    Start-Sleep -Milliseconds 500
    Enable-SuperviseTasksIfPausedByGui
    $m2 = Start-BridgeProcess
    Update-Status
    Set-Status "$m1；$m2" 'ok'
  } catch { Set-Status ("重启失败：" + $_.Exception.Message) 'err' }
})
$ui.BtnOpenRoot.Add_Click({ Start-Process explorer.exe -ArgumentList ('"' + $script:Root + '"') })
$ui.BtnOpenLogs.Add_Click({
  if (-not (Test-Path -LiteralPath $script:LogDir)) { Set-Status '日志目录不存在' 'warn'; return }
  Start-Process explorer.exe -ArgumentList ('"' + $script:LogDir + '"')
})

$ui.BtnQuotaOn.Add_Click({
  try {
    $r = Invoke-QuotaGuard 'on'
    Update-Status
    if ($r.ExitCode -eq 0) { Set-Status '额度保护已开启，桥将自动热生效' 'ok' } else { Set-Status ('开启额度保护失败：' + $r.Text) 'err' }
  } catch { Set-Status ("开启额度保护失败：" + $_.Exception.Message) 'err' }
})
$ui.BtnQuotaOff.Add_Click({
  $cur = Get-QuotaStatus
  if ($cur.Active) {
    $r0 = [System.Windows.MessageBox]::Show($window, "确定关闭额度保护吗？`n关闭后群聊和其他人的私聊会恢复转发。", '关闭额度保护', 'YesNo', 'Warning')
    if ($r0 -ne 'Yes') { return }
  }
  try {
    $r = Invoke-QuotaGuard 'off'
    Update-Status
    if ($r.ExitCode -eq 0) { Set-Status '额度保护已关闭，桥将自动热生效' 'ok' } else { Set-Status ('关闭额度保护失败：' + $r.Text) 'err' }
  } catch { Set-Status ("关闭额度保护失败：" + $_.Exception.Message) 'err' }
})

$ui.BtnOwnerSave.Add_Click({
  try {
    Save-OwnerSettings; Load-Switches; Update-Status
    $u = $ui.TxtOwnerUin.Text.Trim()
    if ([bool]$ui.ChkOwnerOnly.IsChecked -and ($u -eq '' -or $u -eq '10002')) { Set-Status '已保存，但本人 QQ 未填写有效号码，常驻仅限本人暂不生效' 'warn' }
    else { Set-Status '本人设置已保存，桥将自动热生效' 'ok' }
  } catch { Set-Status ("保存失败：" + $_.Exception.Message) 'err' }
})

$ui.BtnSwitchSave.Add_Click({
  try { Save-Switches; Load-Switches; Update-Status; Set-Status '已保存，桥将自动热生效' 'ok' } catch { Set-Status ("保存失败：" + $_.Exception.Message) 'err' }
})
$ui.BtnSwitchReload.Add_Click({ try { Load-Switches; Set-Status '已重新读取配置' } catch { Set-Status $_.Exception.Message 'err' } })

$ui.BtnGroupAdd.Add_Click({ Add-IdToList $ui.LstGroups $ui.TxtGroupNew '群号' })
$ui.BtnPrivAdd.Add_Click({ Add-IdToList $ui.LstPrivs $ui.TxtPrivNew 'QQ 号' })
$ui.TxtGroupNew.Add_KeyDown({ if ($_.Key -eq 'Return') { Add-IdToList $ui.LstGroups $ui.TxtGroupNew '群号' } })
$ui.TxtPrivNew.Add_KeyDown({ if ($_.Key -eq 'Return') { Add-IdToList $ui.LstPrivs $ui.TxtPrivNew 'QQ 号' } })
$ui.BtnGroupDel.Add_Click({ $i = $ui.LstGroups.SelectedIndex; if ($i -ge 0) { $v = $ui.LstGroups.Items[$i]; $ui.LstGroups.Items.RemoveAt($i); Set-Status "已移除 $v（尚未保存，请点「保存规则」）" } })
$ui.BtnPrivDel.Add_Click({ $i = $ui.LstPrivs.SelectedIndex; if ($i -ge 0) { $v = $ui.LstPrivs.Items[$i]; $ui.LstPrivs.Items.RemoveAt($i); Set-Status "已移除 $v（尚未保存，请点「保存规则」）" } })
$ui.BtnRulesSave.Add_Click({
  try { Save-Rules; Load-Rules; Set-Status '已保存，桥将自动热生效' 'ok' } catch { Set-Status ("保存失败：" + $_.Exception.Message) 'err' }
})
$ui.BtnRulesReload.Add_Click({ try { Load-Rules; Set-Status '已重新读取配置' } catch { Set-Status $_.Exception.Message 'err' } })

$ui.CmbLogFiles.Add_SelectionChanged({ Update-LogView -Force })
$ui.TxtLogFilter.Add_TextChanged({ Update-LogView -Force })
$ui.TxtLogLines.Add_TextChanged({ Update-LogView -Force })
$ui.ChkLogFollow.Add_Click({ $script:LogFollow = [bool]$ui.ChkLogFollow.IsChecked })
$ui.BtnLogClear.Add_Click({ $ui.TxtLogFilter.Clear() })
$ui.BtnLogRefresh.Add_Click({ Refresh-LogFileList; Update-LogView -Force })
$ui.BtnLogOpen.Add_Click({
  $name = [string]$ui.CmbLogFiles.SelectedItem
  if (-not $name) { Set-Status '暂无日志文件' 'warn'; return }
  Start-Process notepad.exe -ArgumentList ('"' + (Join-Path $script:LogDir $name) + '"')
})

# ------------------------------------------------------------------ 定时器（隐藏到托盘时全部停止）
$script:Tick = 0
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromSeconds(1)
$timer.Add_Tick({
  $script:Tick++
  if ($script:Tick % 3 -eq 0) { Update-Status }
  if ($script:Tick % 2 -eq 0 -and $script:LogFollow -and $ui.PageLogs.Visibility -eq 'Visible') { Update-LogView }
})

# 窗口打开期间：每 0.5 秒检查一次托盘发来的「置前」或「关闭」信号
$signalTimer = New-Object System.Windows.Threading.DispatcherTimer
$signalTimer.Interval = [TimeSpan]::FromMilliseconds(500)
$signalTimer.Add_Tick({
  if ($script:CloseEvent -and $script:CloseEvent.WaitOne(0)) { $window.Close(); return }
  if ($script:ShowEvent -and $script:ShowEvent.WaitOne(0)) { Show-SettingsWindow }
})

function Initialize-AllData {
  Update-Status
  Load-Switches
  Load-Rules
  Refresh-LogFileList
  Update-LogView -Force
  try { Load-FishSettings } catch { Set-Status ('读取 Fish Audio 设置失败：' + $_.Exception.Message) 'err' }
}

function Show-SettingsWindow {
  try {
    if (-not $window.IsVisible) { $window.Show() }
    if ($window.WindowState -eq 'Minimized') { $window.WindowState = 'Normal' }
    $window.Activate() | Out-Null
    $window.Topmost = $true; $window.Topmost = $false
    $window.Focus() | Out-Null
    try {
      $h = (New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle
      if ($h -ne [IntPtr]::Zero) { [BridgeGuiNative]::SetForegroundWindow($h) | Out-Null }
    } catch {}
    try { Load-Switches } catch {}
    try { Load-Rules } catch {}
    Update-Status
    if ($ui.PageLogs.Visibility -eq 'Visible') { Refresh-LogFileList; Update-LogView -Force }
    $timer.Start()
  } catch {}
}

$window.Add_Closed({
  $timer.Stop(); $signalTimer.Stop()
  try { Clear-FishTemp } catch {}
})

# ------------------------------------------------------------------ 渲染（自测用）
function Save-WindowPng([string]$Path) {
  $content = $window.Content
  $w = [double]$window.Width; $h = [double]$window.Height
  $content.Width = $w; $content.Height = $h
  $content.Measure((New-Object System.Windows.Size($w, $h)))
  $content.Arrange((New-Object System.Windows.Rect(0, 0, $w, $h)))
  $content.UpdateLayout()
  $dpi = 144.0
  $rtb = New-Object System.Windows.Media.Imaging.RenderTargetBitmap([int]($w * $dpi / 96), [int]($h * $dpi / 96), $dpi, $dpi, [System.Windows.Media.PixelFormats]::Pbgra32)
  $dv = New-Object System.Windows.Media.DrawingVisual
  $dc = $dv.RenderOpen()
  $bg = New-Object System.Windows.Media.VisualBrush($content)
  $dc.DrawRectangle($window.Background, $null, (New-Object System.Windows.Rect(0, 0, $w, $h)))
  $dc.DrawRectangle($bg, $null, (New-Object System.Windows.Rect(0, 0, $w, $h)))
  $dc.Close()
  $rtb.Render($dv)
  $enc = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
  $enc.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($rtb))
  $fs = [System.IO.File]::Create($Path)
  try { $enc.Save($fs) } finally { $fs.Close() }
}

if ($CloseDryRun) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $plan = Get-ClosePlan
  Write-Output "[CloseDryRun] 托盘「关闭」将会："
  Write-Output ("  暂停计划任务: " + $(if ($plan.Tasks.Count) { $plan.Tasks -join '; ' } else { '（未找到 supervise 计划任务）' }))
  Write-Output ("  停止 supervise 进程: " + $(if ($plan.Supervise.Count) { $plan.Supervise -join '; ' } else { '（当前没有 supervise.ps1 进程）' }))
  Write-Output ("  优雅停止桥进程: " + $(if ($plan.Bridge.Count) { $plan.Bridge -join '; ' } else { '（桥进程未运行）' }))
  Write-Output "  QQ.exe: 不触碰"
  return
}

if ($SelfTest -or $RenderDir) {
  Initialize-AllData
  $cfgHash = if (Test-Path $script:ConfigPath) { (Get-FileHash $script:ConfigPath -Algorithm MD5).Hash } else { '' }
  if ($SelfTest) {
    $res = [ordered]@{
      root = $script:Root
      psVersion = $PSVersionTable.PSVersion.ToString()
      controls = $ui.Count
      bridge = $ui.TxtBridgeState.Text; pid = $ui.TxtBridgePid.Text; mem = $ui.TxtBridgeMem.Text
      engine = $ui.TxtEngineState.Text; engineAddr = $ui.TxtEngineAddr.Text; online = $ui.TxtEngineOnline.Text
      quota = $ui.TxtQuotaState.Text; quotaMode = $ui.TxtQuotaMode.Text; quotaUntil = $ui.TxtQuotaUntil.Text
      pending = $ui.TxtPending.Text
      pauseAll = $ui.ChkPauseAll.IsChecked; pauseMode = $ui.CmbPauseMode.SelectedItem
      autoClean = $ui.ChkAutoClean.IsChecked; autoCleanText = $ui.TxtAutoClean.Text; sticker = $ui.ChkSticker.IsChecked; slang = $ui.ChkSlang.IsChecked; slangMine = $ui.ChkSlangMine.IsChecked
      groups = @($ui.LstGroups.Items); privates = @($ui.LstPrivs.Items)
      keywords = $ui.TxtKeywords.Text; atAll = $ui.ChkAtAll.IsChecked; followSec = $ui.TxtFollowSec.Text; followEnd = $ui.ChkFollowEnd.IsChecked
      limit = $ui.ChkLimit.IsChecked; perHour = $ui.TxtPerHour.Text; perDay = $ui.TxtPerDay.Text; perGroup = $ui.TxtPerGroup.Text
      fishKeyState = $ui.TxtFishKeyState.Text; fishBase = $ui.TxtFishBase.Text; fishModel = $ui.CmbFishModel.Text
      fishSpeed = $ui.TxtFishSpeed.Text; fishFormat = [string]$ui.CmbFishFormat.SelectedItem; fishCurrent = $ui.TxtFishCurrent.Text
      fishVoices = @($script:FishVoices | ForEach-Object { $_.Display.Trim() }); fishConn = $ui.TxtFishConn.Text
      fishSettingsFile = $script:FishCfgPath; fishKeyFile = $script:FishKeyPath
      logFiles = @($ui.CmbLogFiles.Items); logSelected = [string]$ui.CmbLogFiles.SelectedItem; logInfo = $ui.TxtLogInfo.Text
      configMd5 = $cfgHash
    }
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    ConvertTo-Json $res -Depth 5
  }
  if ($RenderDir) {
    New-Item -ItemType Directory -Force -Path $RenderDir | Out-Null
    $pages = @(@('NavStatus','PageStatus','status'), @('NavSwitch','PageSwitch','switch'), @('NavRules','PageRules','rules'), @('NavLogs','PageLogs','logs'), @('NavFish','PageFish','fish'))
    foreach ($pg in $pages) {
      $ui[$pg[0]].IsChecked = $true
      Show-Page $pg[1]
      if ($pg[1] -eq 'PageStatus') { Update-Status }
      if ($pg[1] -eq 'PageLogs') { Update-LogView -Force }
      Set-Status '就绪'
      Save-WindowPng (Join-Path $RenderDir ("gui-" + $pg[2] + ".png"))
    }
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    Write-Output ("rendered to " + $RenderDir)
  }
  return
}

# ------------------------------------------------------------------ 单实例：设置窗口已在运行时，通知它置前，然后本进程退出
$createdNew = $false
try {
  $script:Mutex = New-Object System.Threading.Mutex($true, 'Local\BridgeGuiPanelSingleton', [ref]$createdNew)
} catch [System.Threading.AbandonedMutexException] { $createdNew = $true }
if (-not $createdNew) {
  for ($i = 0; $i -lt 20; $i++) {
    try {
      $ev = [System.Threading.EventWaitHandle]::OpenExisting('Local\BridgeGuiPanelShow')
      $ev.Set() | Out-Null
      $ev.Dispose()
      break
    } catch { Start-Sleep -Milliseconds 100 }
  }
  return
}
$script:ShowEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\BridgeGuiPanelShow')
$script:CloseEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\BridgeGuiPanelClose')
[void]$script:CloseEvent.WaitOne(0)

try {
  $window.Add_Loaded({ Initialize-AllData; Set-Status '就绪 · 关闭窗口会直接退出设置面板并释放内存，托盘继续常驻'; $timer.Start(); $signalTimer.Start() })
  [void]$window.ShowDialog()
} finally {
  try { $script:ShowEvent.Dispose() } catch {}
  try { $script:CloseEvent.Dispose() } catch {}
  try { $script:Mutex.ReleaseMutex() } catch {}
  try { $script:Mutex.Dispose() } catch {}
}
