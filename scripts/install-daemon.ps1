param(
  [int]$Port = 43310,
  [switch]$LanOnly,
  [switch]$Uninstall,
  [switch]$Status,
  [switch]$Restart
)

$ErrorActionPreference = 'Stop'
$TaskName = 'LoomaRemoteDaemon'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = Split-Path -Parent $ScriptDir
$DaemonScript = Join-Path $ScriptDir 'looma-daemon.ps1'
$LogDir = Join-Path $env:LOCALAPPDATA 'Looma\logs'

function Get-NodeExe {
  $fnmNode = Get-ChildItem (Join-Path $env:APPDATA 'fnm\node-versions') -Directory -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending |
    ForEach-Object { Join-Path $_.FullName 'installation\node.exe' } |
    Where-Object { Test-Path $_ } |
    Select-Object -First 1
  if ($fnmNode) { return $fnmNode }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

if ($Uninstall) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "[已卸载] Windows 后台守护任务 '$TaskName' 已移除。" -ForegroundColor Yellow
  } else {
    Write-Host "[提示] 未发现已安装的守护任务 '$TaskName'。" -ForegroundColor Gray
  }
  exit 0
}

if ($Status) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) {
    Write-Host "守护任务状态 : 未安装（运行 .\scripts\install-daemon.ps1 即可安装）" -ForegroundColor Yellow
  } else {
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    Write-Host "守护任务状态 : $($task.State) (上次运行: $($info.LastRunTime))" -ForegroundColor Cyan
  }
  $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) {
    Write-Host "端口 $Port   : 监听中 (PID=$($conn.OwningProcess))" -ForegroundColor Green
  } else {
    Write-Host "端口 $Port   : 未监听" -ForegroundColor Red
  }
  try {
    $t = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/tunnel" -TimeoutSec 2
    Write-Host "公网隧道     : $($t.state) $($t.publicUrl)" -ForegroundColor Cyan
  } catch {
    Write-Host "公网隧道     : 未连接" -ForegroundColor Gray
  }
  Write-Host "日志目录     : $LogDir" -ForegroundColor Gray
  exit 0
}

if (-not (Test-Path $DaemonScript)) {
  throw "未找到守护脚本: $DaemonScript"
}

$argParts = @(
  '-NoProfile',
  '-NonInteractive',
  '-WindowStyle', 'Hidden',
  '-ExecutionPolicy', 'Bypass',
  '-File', "`"$DaemonScript`"",
  '-Port', "$Port"
)
if ($LanOnly) { $argParts += '-LanOnly' }
$argLine = $argParts -join ' '

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argLine -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Principal $principal `
  -Description 'Looma PC 独立后台常驻守护服务（不依赖 Antigravity/终端生命周期，断线与开机自动自愈）' `
  -Force | Out-Null

Write-Host "[成功] 已注册 Windows 独立后台守护任务 '$TaskName'（开机登录自启、崩溃自动拉起、Antigravity 重启不掉线）" -ForegroundColor Green

if ($Restart) {
  Write-Host "正在重启并切换至独立守护进程..." -ForegroundColor Yellow
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep -Seconds 1
}

Start-ScheduledTask -TaskName $TaskName
Write-Host "已触发后台守护任务启动（日志位于 $LogDir）。" -ForegroundColor Cyan

# 等待服务就绪（最多 12 秒）
$ready = $false
for ($i = 0; $i -lt 24; $i++) {
  try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health?lite=1" -TimeoutSec 1
    if ($h.ok) { $ready = $true; break }
  } catch {}
  Start-Sleep -Milliseconds 500
}

if ($ready) {
  Write-Host "[就绪] Looma 服务已在 http://127.0.0.1:$Port 正常运行！" -ForegroundColor Green
  $nodeExe = Get-NodeExe
  if ($nodeExe) {
    $pairArgs = @((Join-Path $ScriptDir 'print-pairing.mjs'))
    if (-not $LanOnly) { $pairArgs += '--start-tunnel' }
    & $nodeExe @pairArgs
  }
} else {
  Write-Host "[提示] 守护进程仍在后台初始化，稍后可运行 .\scripts\install-daemon.ps1 -Status 查看状态。" -ForegroundColor Yellow
}
