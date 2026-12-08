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

. (Join-Path $ScriptDir 'resolve-node.ps1')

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

$nodeInfo = Get-PreferredLoomaNode -MinMajor 22 -PreferMinor 15

if ($Status) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) {
    Write-Host "守护任务状态 : 未安装（运行 .\install-daemon.bat 即可安装）" -ForegroundColor Yellow
  } else {
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    Write-Host "守护任务状态 : $($task.State) (上次运行: $($info.LastRunTime))" -ForegroundColor Cyan
  }
  if ($nodeInfo -and $nodeInfo.Exe) {
    Write-Host "Node 运行时  : $($nodeInfo.Exe) (v$($nodeInfo.Version))" -ForegroundColor Cyan
  } else {
    $bestMsg = if ($nodeInfo.BestFoundVersion) { "v$($nodeInfo.BestFoundVersion)" } else { "未找到" }
    Write-Host "Node 运行时  : 不满足 >= 22.15（检测到: $bestMsg）" -ForegroundColor Red
  }
  $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) {
    Write-Host "端口 $Port   : 监听中 (PID=$($conn.OwningProcess))" -ForegroundColor Green
    try {
      $t = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/tunnel" -TimeoutSec 2
      Write-Host "公网隧道     : $($t.state) $($t.publicUrl)" -ForegroundColor Cyan
    } catch {
      Write-Host "公网隧道     : 查询失败" -ForegroundColor Gray
    }
  } else {
    Write-Host "端口 $Port   : 未监听" -ForegroundColor Red
    Write-Host "公网隧道     : 未连接" -ForegroundColor Gray
  }
  Write-Host "日志目录     : $LogDir" -ForegroundColor Gray
  exit 0
}

if (-not $nodeInfo -or -not $nodeInfo.Exe) {
  $bestMsg = if ($nodeInfo.BestFoundVersion) { "当前最高版本为 v$($nodeInfo.BestFoundVersion)" } else { "未检测到 Node.js" }
  throw "Looma 需要 Node.js >= 22.15（推荐 v24 LTS），$bestMsg。请从 https://nodejs.org/ 安装新版 Node.js 后重试。"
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

Write-Host "[成功] 已注册 Windows 独立后台守护任务 '$TaskName'（Node v$($nodeInfo.Version)，开机自启、崩溃自愈、Antigravity 重启不掉线）" -ForegroundColor Green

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

# 等待服务就绪（先检查端口监听，避免对未监听端口做耗时 TCP 重试）
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
  $listen = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listen) {
    try {
      $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health?lite=1" -TimeoutSec 1
      if ($h.ok) { $ready = $true; break }
    } catch {}
  }
  Start-Sleep -Milliseconds 500
}

if ($ready) {
  Write-Host "[就绪] Looma 服务已在 http://127.0.0.1:$Port 正常运行！" -ForegroundColor Green
  $pairArgs = @((Join-Path $ScriptDir 'print-pairing.mjs'))
  if (-not $LanOnly) { $pairArgs += '--start-tunnel' }
  & $nodeInfo.Exe @pairArgs
} else {
  Write-Host "[提示] 守护进程仍在后台初始化，稍后可运行 .\install-daemon.bat -Status 查看状态。" -ForegroundColor Yellow
}