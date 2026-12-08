param(
  [int]$Port = 43310,
  [switch]$LanOnly
)

$ErrorActionPreference = 'Continue'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = Split-Path -Parent $ScriptDir
$PcDir = Join-Path $Root 'pc-server'
$ToolsDir = Join-Path $Root 'tools'
$LogDir = Join-Path $env:LOCALAPPDATA 'Looma\logs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$LogFile = Join-Path $LogDir 'daemon.log'
$OutLog = Join-Path $LogDir 'server-stdout.log'
$ErrLog = Join-Path $LogDir 'server-stderr.log'

function Write-DaemonLog {
  param([string]$Message)
  $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  $line = "[$ts] $Message"
  try {
    if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 5MB)) {
      $backup = "$LogFile.1"
      if (Test-Path $backup) { Remove-Item $backup -Force -ErrorAction SilentlyContinue }
      Move-Item $LogFile $backup -Force -ErrorAction SilentlyContinue
    }
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
  } catch {}
}

function Test-LoomaHealth {
  param([int]$TargetPort)
  try {
    $res = Invoke-RestMethod -Uri "http://127.0.0.1:$TargetPort/health?lite=1" -TimeoutSec 2
    return [bool]($res -and $res.ok)
  } catch {
    return $false
  }
}

function Resolve-NodeExe {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  $candidate = if ($nodeCmd) { $nodeCmd.Source } else { '' }
  if ($candidate) {
    try {
      $item = Get-Item $candidate -ErrorAction SilentlyContinue
      if ($item.LinkType -and $item.Target) {
        $target = if ($item.Target -is [Array]) { $item.Target[0] } else { $item.Target }
        if (Test-Path $target) { $candidate = $target }
      }
    } catch {}
  }
  if (-not $candidate -or ($candidate -match 'fnm_multishells')) {
    $fnmNode = Get-ChildItem (Join-Path $env:APPDATA 'fnm\node-versions') -Directory -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object { Join-Path $_.FullName 'installation\node.exe' } |
      Where-Object { Test-Path $_ } |
      Select-Object -First 1
    if ($fnmNode) { return $fnmNode }
  }
  if ($candidate -and (Test-Path $candidate)) { return $candidate }
  foreach ($fallback in @(
    'C:\Program Files\nodejs\node.exe',
    "$env:LOCALAPPDATA\Programs\nodejs\node.exe"
  )) {
    if (Test-Path $fallback) { return $fallback }
  }
  return $null
}

# 单实例互斥锁：防止重复拉起守护进程
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\LoomaPcDaemon_$Port", [ref]$createdNew)
if (-not $createdNew) {
  Write-DaemonLog "检测到端口 $Port 的 Looma 守护进程已在运行，当前重复实例退出。"
  exit 0
}

Write-DaemonLog "=== Looma 后台守护进程已启动 (PID=$PID, Port=$Port, LanOnly=$LanOnly) ==="

$backoffSec = 2
try {
  while ($true) {
    # 若已有外部手动启动的健康实例（如 start-remote.ps1），则静默守候并在其退出后自动接管
    if (Test-LoomaHealth -TargetPort $Port) {
      Write-DaemonLog "检测到端口 $Port 已有健康服务运行，守护进程进入静默监控模式（掉线后自动接管）。"
      while (Test-LoomaHealth -TargetPort $Port) {
        Start-Sleep -Seconds 8
      }
      Write-DaemonLog "原端口 $Port 服务已停止或失联，守护进程开始接管拉起..."
    }

    $nodeExe = Resolve-NodeExe
    if (-not $nodeExe) {
      Write-DaemonLog "ERROR: 未找到 node.exe，15 秒后重试..."
      Start-Sleep -Seconds 15
      continue
    }

    # 每次拉起前重新发现引擎二进制路径（兼容 Codex / Antigravity 更新升级）
    $codexExe = Get-ChildItem 'C:\Program Files\WindowsApps\OpenAI.Codex_*' -Directory -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object { Join-Path $_.FullName 'app\resources\codex.exe' } |
      Where-Object { Test-Path $_ } |
      Select-Object -First 1
    $agyExe = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
    $cloudflaredExe = Join-Path $ToolsDir 'cloudflared.exe'

    if ($codexExe) { $env:CODEX_BIN = $codexExe }
    if (Test-Path $agyExe) { $env:AGY_BIN = $agyExe }
    if (Test-Path $cloudflaredExe) { $env:CLOUDFLARED_BIN = $cloudflaredExe }

    $env:HOST = '0.0.0.0'
    $env:PORT = "$Port"
    $env:AGENT_CONTROL_DISABLE_TELEMETRY = '1'
    $env:AGENT_CONTROL_TUNNEL_AUTO_RECONNECT = '1'
    $env:AGENT_CONTROL_AUTO_TUNNEL = if ($LanOnly) { '0' } else { '1' }

    # 日志文件超过 5MB 时轮转
    foreach ($lf in @($OutLog, $ErrLog)) {
      if ((Test-Path $lf) -and ((Get-Item $lf).Length -gt 5MB)) {
        $bak = "$lf.1"
        if (Test-Path $bak) { Remove-Item $bak -Force -ErrorAction SilentlyContinue }
        Move-Item $lf $bak -Force -ErrorAction SilentlyContinue
      }
    }

    $startedAt = Get-Date
    Write-DaemonLog "正在拉起 Looma 服务: $nodeExe src/server.mjs (AutoTunnel=$($env:AGENT_CONTROL_AUTO_TUNNEL))"
    try {
      $proc = Start-Process -FilePath $nodeExe `
        -ArgumentList 'src/server.mjs' `
        -WorkingDirectory $PcDir `
        -WindowStyle Hidden `
        -RedirectStandardOutput $OutLog `
        -RedirectStandardError $ErrLog `
        -PassThru
      Write-DaemonLog "Looma 服务已启动 (Node PID=$($proc.Id))"
      $proc.WaitForExit()
      $code = $proc.ExitCode
    } catch {
      $code = -1
      Write-DaemonLog "拉起异常: $($_.Exception.Message)"
    }

    $uptimeSec = ((Get-Date) - $startedAt).TotalSeconds
    if ($uptimeSec -ge 60) {
      $backoffSec = 2
    } else {
      $backoffSec = [Math]::Min(15, $backoffSec * 2)
    }
    Write-DaemonLog "Looma 服务已退出 (ExitCode=$code, 运行时长=$([Math]::Round($uptimeSec, 1))s)，${backoffSec} 秒后自动重启..."
    Start-Sleep -Seconds $backoffSec
  }
} finally {
  try { $mutex.ReleaseMutex() } catch {}
  try { $mutex.Dispose() } catch {}
}
