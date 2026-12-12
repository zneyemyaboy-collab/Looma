param(
  [ValidateRange(1, 65535)]
  [int]$Port = 43310,
  [switch]$LanOnly,
  [switch]$LoopbackOnly,
  [switch]$NoBrowser,
  [switch]$Uninstall,
  [switch]$Status,
  [switch]$Restart
)

$ErrorActionPreference = 'Stop'
$taskName = if ($Port -eq 43310) { 'LoomaRemoteDaemon' } else { "LoomaRemoteDaemon_$Port" }
$root = Split-Path -Parent $PSScriptRoot
$pcDir = Join-Path $root 'pc-server'
$toolsDir = Join-Path $root 'tools'
$legacyScript = Join-Path $PSScriptRoot 'looma-daemon.ps1'
$logDir = if ($Port -eq 43310) {
  Join-Path $env:LOCALAPPDATA 'Looma\logs'
} else {
  Join-Path $env:LOCALAPPDATA "Looma\instances\$Port\logs"
}

. (Join-Path $PSScriptRoot 'resolve-node.ps1')
. (Join-Path $PSScriptRoot 'looma-host-tools.ps1')

function Get-LoomaListener {
  Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
}

function Get-LoomaLegacyOwner {
  param($Task, $Listener)
  if (-not $Task -or -not $Listener -or $Task.Actions.Arguments -notmatch [regex]::Escape($legacyScript)) { return }
  $nodeProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $($Listener.OwningProcess)" -ErrorAction SilentlyContinue
  if ($nodeProcess.Name -ne 'node.exe' -or $nodeProcess.SessionId -lt 1) { return }
  $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($nodeProcess.ParentProcessId)" -ErrorAction SilentlyContinue
  if ($parent.Name -eq 'powershell.exe' -and $parent.CommandLine -match [regex]::Escape($legacyScript)) {
    [PSCustomObject]@{ HostPid = $parent.ProcessId; Child = Get-Process -Id $nodeProcess.ProcessId -ErrorAction SilentlyContinue }
  }
}

function Stop-LoomaDaemonTask {
  param($Task)
  $legacy = Get-LoomaLegacyOwner -Task $Task -Listener (Get-LoomaListener)
  $taskExe = [string]$Task.Actions[0].Execute
  if ([System.IO.Path]::GetFileName($taskExe) -notlike 'LoomaHiddenHost*.exe') {
    $taskExe = Join-Path $toolsDir 'LoomaHiddenHost.exe'
  }
  if (Test-Path -LiteralPath $taskExe -PathType Leaf) {
    $signal = Start-LoomaHostProcess -Executable $taskExe -CommandLine "--port $Port --stop" -RepositoryRoot $root
    try {
      if (-not $signal.WaitForExit(2000)) { $signal.Kill() }
      elseif ($signal.ExitCode -eq 0) {
        for ($i = 0; $i -lt 28 -and (Get-ScheduledTask -TaskName $taskName).State -eq 'Running'; $i++) {
          Start-Sleep -Milliseconds 200
        }
      }
    } finally {
      $signal.Dispose()
    }
  }
  if ((Get-ScheduledTask -TaskName $taskName).State -eq 'Running') {
    Stop-ScheduledTask -TaskName $taskName
  }
  if ($legacy) {
    $legacyHost = Get-Process -Id $legacy.HostPid -ErrorAction SilentlyContinue
    if ($legacyHost -and -not $legacyHost.HasExited) {
      $null = $legacyHost.WaitForExit(3000)
    }
    if ($legacy.Child -and -not $legacy.Child.HasExited) {
      # 只清理确认为旧任务子进程的 Node，避免终止同一端口上的外部服务。
      Stop-Process -InputObject $legacy.Child -ErrorAction SilentlyContinue
      $null = $legacy.Child.WaitForExit(2000)
    }
  }
}

function Test-LoomaHealth {
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health?lite=1" -TimeoutSec 2
    return ($health.ok -eq $true -and $health.service -eq 'agent-control')
  } catch { return $false }
}

function Show-LoomaDaemonStatus {
  param($Task)
  $listener = Get-LoomaListener
  $stateFile = Join-Path $logDir 'daemon-state.json'
  $daemonState = if (Test-Path -LiteralPath $stateFile) {
    try { Get-Content -LiteralPath $stateFile -Encoding UTF8 -Raw | ConvertFrom-Json } catch {}
  }
  $hostProcess = if ($daemonState.hostPid) {
    Get-Process -Id $daemonState.hostPid -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'LoomaHiddenHost*' }
  }
  if (-not $hostProcess) {
    $legacy = Get-LoomaLegacyOwner -Task $Task -Listener $listener
    if ($legacy) { $hostProcess = Get-Process -Id $legacy.HostPid -ErrorAction SilentlyContinue }
  }
  $nodeProcess = if ($listener) {
    Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue | Where-Object ProcessName -eq 'node'
  } elseif ($hostProcess -and $daemonState.nodePid) {
    Get-Process -Id $daemonState.nodePid -ErrorAction SilentlyContinue | Where-Object ProcessName -eq 'node'
  }

  $taskStatus = if ($Task) { [string]$Task.State } else { '未安装' }
  $daemonStatus = if ($hostProcess) { '{0}（会话 {1}）' -f $hostProcess.Id, $hostProcess.SessionId } else { '未运行' }
  $nodeStatus = if ($nodeProcess) { '{0}（会话 {1}）' -f $nodeProcess.Id, $nodeProcess.SessionId } else { '未运行' }
  $uptime = if ($nodeProcess) { '{0:N1} 秒' -f ((Get-Date) - $nodeProcess.StartTime).TotalSeconds } else { '暂无' }
  $exitCode = if ($null -ne $daemonState.lastExitCode) { $daemonState.lastExitCode } else { '暂无' }
  $healthy = $listener -and (Test-LoomaHealth)
  Write-Host "守护任务     $taskStatus"
  Write-Host "守护宿主 PID $daemonStatus"
  Write-Host "Node PID     $nodeStatus"
  Write-Host "Node 运行时长 $uptime"
  Write-Host "最近退出码   $exitCode"
  Write-Host "本机健康     $(if ($healthy) { '正常' } else { '未就绪' })"

  $tunnel = if ($healthy) {
    try { Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/tunnel" -TimeoutSec 2 } catch {}
  }
  $tunnelType = switch ([string]$tunnel.provider) {
    { $_ -in 'cloudflared', 'pinggy', 'localhost.run', 'tailscale_funnel', 'fixed' } { $_ }
    default { '无' }
  }
  $tunnelState = switch ([string]$tunnel.state) {
    'running' { '运行中' }
    'ready' { '已就绪' }
    'healthy' { '正常' }
    'starting' { '正在启动' }
    'reconnecting' { '正在重连' }
    'error' { '异常' }
    'disabled' { '已禁用' }
    default { '未连接' }
  }
  Write-Host "公网隧道     $tunnelType / $tunnelState"
  $session = (Get-Process -Id $PID).SessionId
  $consoleNames = @('WindowsTerminal', 'OpenConsole', 'conhost', 'powershell', 'pwsh', 'cmd')
  $visible = @(Get-Process -Name $consoleNames -ErrorAction SilentlyContinue | Where-Object {
    $_.SessionId -eq $session -and $_.MainWindowHandle -ne [IntPtr]::Zero
  })
  Write-Host "当前会话可见终端窗口 $(if ($visible.Count) { '有（' + $visible.Count + ' 个）' } else { '无' })"
  Write-Host "日志目录     $logDir"
}

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($Status) {
  Show-LoomaDaemonStatus -Task $existing
  exit 0
}
if ($Uninstall) {
  if ($existing) {
    Stop-LoomaDaemonTask -Task $existing
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host "已移除守护任务 $taskName。" -ForegroundColor Yellow
  }
  exit 0
}
if ($existing -and $existing.State -eq 'Running' -and -not $Restart) {
  Write-Host '现有守护任务正在运行。使用 -Restart 可明确要求切换宿主。' -ForegroundColor Cyan
  Show-LoomaDaemonStatus -Task $existing
  exit 0
}
if ($Restart -and $existing -and -not ($PSBoundParameters.ContainsKey('LanOnly') -or $PSBoundParameters.ContainsKey('LoopbackOnly'))) {
  $LanOnly = $existing.Actions.Arguments -match '(?:^|\s)(?:--lan-only|-LanOnly)(?:\s|$)'
  $LoopbackOnly = $existing.Actions.Arguments -match '(?:^|\s)--loopback-only(?:\s|$)'
}

$nodeInfo = Get-PreferredLoomaNode -MinMajor 22 -PreferMinor 15
if (-not $nodeInfo.Exe) { throw 'Looma 需要 Node.js 22 或更新版本（推荐 24 LTS）。' }
if (-not (Test-Path -LiteralPath (Join-Path $pcDir 'node_modules') -PathType Container)) {
  $npm = Join-Path $nodeInfo.Dir 'npm.cmd'
  if (-not (Test-Path -LiteralPath $npm -PathType Leaf)) { throw '缺少 npm，无法安装 pc-server 依赖。' }
  & $npm --prefix $pcDir install
  if ($LASTEXITCODE -ne 0) { throw 'pc-server 依赖安装失败。' }
}

$hostExe = Get-LoomaHostExecutable -RepositoryRoot $root
$arguments = Get-LoomaHostArguments -Port $Port -RepositoryRoot $root -NodeExe $nodeInfo.Exe -LanOnly:$LanOnly -LoopbackOnly:$LoopbackOnly
$action = New-ScheduledTaskAction -Execute $hostExe -Argument $arguments -WorkingDirectory $root
$account = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
$settingOptions = @{
  Hidden = $true
  AllowStartIfOnBatteries = $true
  DontStopIfGoingOnBatteries = $true
  StartWhenAvailable = $true
  ExecutionTimeLimit = [TimeSpan]::Zero
  RestartCount = 999
  RestartInterval = New-TimeSpan -Minutes 1
  MultipleInstances = 'IgnoreNew'
}
$settings = New-ScheduledTaskSettingsSet @settingOptions
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$taskOptions = @{
  TaskName = $taskName
  Action = $action
  Trigger = $trigger
  Settings = $settings
  Principal = $principal
  Description = 'Looma 当前登录用户的无窗守护任务。'
  Force = $true
}

function Test-RunningInsideLoomaDaemonTree {
  param([int]$TargetPort, [string]$StateDir)
  $targetPids = New-Object 'System.Collections.Generic.HashSet[int]'
  $listener = Get-LoomaListener
  if ($listener -and $listener.OwningProcess) {
    $null = $targetPids.Add([int]$listener.OwningProcess)
  }
  $stateFile = Join-Path $StateDir 'daemon-state.json'
  if (Test-Path -LiteralPath $stateFile -PathType Leaf) {
    try {
      $st = Get-Content -LiteralPath $stateFile -Encoding UTF8 -Raw | ConvertFrom-Json
      if ($st.hostPid) { $null = $targetPids.Add([int]$st.hostPid) }
      if ($st.nodePid) { $null = $targetPids.Add([int]$st.nodePid) }
    } catch {}
  }
  if ($targetPids.Count -eq 0) { return $false }
  $curPid = $PID
  for ($hop = 0; $hop -lt 32 -and $curPid -gt 4; $hop++) {
    if ($targetPids.Contains($curPid)) { return $true }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $curPid" -ErrorAction SilentlyContinue
    if (-not $proc -or -not $proc.ParentProcessId -or $proc.ParentProcessId -eq $curPid) { break }
    $curPid = [int]$proc.ParentProcessId
  }
  return $false
}

function Start-DetachedLoomaTaskRestart {
  param(
    [string]$TaskName,
    [int]$TargetPort,
    [string]$OldHostExe,
    [string]$LogDirectory
  )
  $helperPath = Join-Path $env:TEMP ("looma-detached-restart-$TargetPort-" + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.ps1')
  $escapedTask = $TaskName.Replace("'", "''")
  $escapedExe = ([string]$OldHostExe).Replace("'", "''")
  $escapedLog = (Join-Path $LogDirectory 'reload-audit.log').Replace("'", "''")
  $helperScript = @"
`$ErrorActionPreference = 'SilentlyContinue'
Start-Sleep -Milliseconds 1200
`$taskName = '$escapedTask'
`$oldExe = '$escapedExe'
`$port = $TargetPort
`$auditLog = '$escapedLog'
function Write-Audit([string]`$msg) {
  try {
    `$ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Add-Content -LiteralPath `$auditLog -Value "[`$ts] `$msg" -Encoding UTF8
  } catch {}
}
Write-Audit "Detached WMI restarter started (PID=`$PID) for `$taskName on port `$port"
if (`$oldExe -and (Test-Path -LiteralPath `$oldExe -PathType Leaf)) {
  try {
    `$psi = New-Object System.Diagnostics.ProcessStartInfo `$oldExe, "--port `$port --stop"
    `$psi.UseShellExecute = `$false
    `$psi.CreateNoWindow = `$true
    `$sp = [System.Diagnostics.Process]::Start(`$psi)
    if (`$sp) {
      if (-not `$sp.WaitForExit(3000)) { `$sp.Kill() }
      `$sp.Dispose()
    }
  } catch {}
}
for (`$i = 0; `$i -lt 35; `$i++) {
  `$t = Get-ScheduledTask -TaskName `$taskName -ErrorAction SilentlyContinue
  `$l = Get-NetTCPConnection -LocalPort `$port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ((-not `$t -or `$t.State -ne 'Running') -and -not `$l) { break }
  Start-Sleep -Milliseconds 250
}
`$t = Get-ScheduledTask -TaskName `$taskName -ErrorAction SilentlyContinue
if (`$t -and `$t.State -eq 'Running') {
  Stop-ScheduledTask -TaskName `$taskName -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 800
}
Start-ScheduledTask -TaskName `$taskName -ErrorAction SilentlyContinue
`$ok = `$false
for (`$i = 0; `$i -lt 40; `$i++) {
  try {
    `$h = Invoke-RestMethod -Uri "http://127.0.0.1:`$port/health?lite=1" -TimeoutSec 2
    if (`$h.ok -eq `$true -and `$h.service -eq 'agent-control') { `$ok = `$true; break }
  } catch {}
  Start-Sleep -Milliseconds 500
}
Write-Audit "Detached WMI restarter finished for `$taskName (healthy=`$ok)"
Remove-Item -LiteralPath `$MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue
"@
  Set-Content -LiteralPath $helperPath -Value $helperScript -Encoding UTF8
  $cmdLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$helperPath`""
  $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdLine }
  if (-not $created -or $created.ReturnValue -ne 0) {
    Remove-Item -LiteralPath $helperPath -Force -ErrorAction SilentlyContinue
    throw "无法通过 WMI 启动独立重启器（ReturnValue=$($created.ReturnValue)）。"
  }
  return [int]$created.ProcessId
}

$oldXml = if ($Restart -and $existing) { Export-ScheduledTask -TaskName $taskName }
$insideDaemonTree = $Restart -and $existing -and (Test-RunningInsideLoomaDaemonTree -TargetPort $Port -StateDir $logDir)
if ($insideDaemonTree) {
  $oldHostExe = [string]$existing.Actions[0].Execute
  Register-ScheduledTask @taskOptions | Out-Null
  $helperPid = Start-DetachedLoomaTaskRestart -TaskName $taskName -TargetPort $Port -OldHostExe $oldHostExe -LogDirectory $logDir
  Write-Host "检测到当前命令位于守护进程树内，已注册新任务并委派独立 WMI 重启器（PID $helperPid）执行无缝切换。" -ForegroundColor Green
  exit 0
}
if ($Restart -and $existing) { Stop-LoomaDaemonTask -Task $existing }
try {
  Register-ScheduledTask @taskOptions | Out-Null
  Start-ScheduledTask -TaskName $taskName
} catch {
  if ($oldXml) {
    Register-ScheduledTask -TaskName $taskName -Xml $oldXml -Force | Out-Null
    Start-ScheduledTask -TaskName $taskName
  }
  throw
}
Write-Host "已注册并启动交互会话守护任务 $taskName（Node v$($nodeInfo.Version)）。" -ForegroundColor Green

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
  if (Test-LoomaHealth) { $ready = $true; break }
  Start-Sleep -Milliseconds 300
}
if ($ready) {
  $localUrl = "http://127.0.0.1:$Port/"
  Write-Host "服务健康，可在电脑本机控制台的「手机远程配对与隧道」查看配对二维码。$localUrl" -ForegroundColor Green
  if (-not $NoBrowser) { Start-Process $localUrl }
} else {
  Write-Host "守护进程仍在初始化，请运行 .\install-daemon.bat -Port $Port -Status 查看状态。" -ForegroundColor Yellow
}
