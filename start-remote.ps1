param(
  [int]$Port = 43310,
  [switch]$LanOnly,
  [switch]$NoBrowser,
  [switch]$OpenFirewall,
  [switch]$InstallDaemon,
  [switch]$RestartDaemon,
  [switch]$DaemonStatus,
  [switch]$UninstallDaemon
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$PcDir = Join-Path $Root 'pc-server'
$ToolsDir = Join-Path $Root 'tools'
$ScriptsDir = Join-Path $Root 'scripts'

if ($DaemonStatus) {
  & (Join-Path $ScriptsDir 'install-daemon.ps1') -Port $Port -Status
  exit $LASTEXITCODE
}

if ($UninstallDaemon) {
  & (Join-Path $ScriptsDir 'install-daemon.ps1') -Port $Port -Uninstall
  exit $LASTEXITCODE
}

if ($InstallDaemon -or $RestartDaemon) {
  $daemonArgs = @('-Port', "$Port")
  if ($LanOnly) { $daemonArgs += '-LanOnly' }
  if ($RestartDaemon) { $daemonArgs += '-Restart' }
  & (Join-Path $ScriptsDir 'install-daemon.ps1') @daemonArgs
  exit $LASTEXITCODE
}

. (Join-Path $ScriptsDir 'resolve-node.ps1')
$nodeInfo = Get-PreferredLoomaNode -MinMajor 22 -PreferMinor 15
if (-not $nodeInfo -or -not $nodeInfo.Exe) {
  $bestMsg = if ($nodeInfo.BestFoundVersion) { "当前检测到最高版本为 v$($nodeInfo.BestFoundVersion)" } else { "未检测到 Node.js" }
  throw "Cantor 需要 Node.js >= 22.15（推荐 v24 LTS），$bestMsg。请从 https://nodejs.org/ 安装新版 Node.js 后重试。"
}
$NodeExe = $nodeInfo.Exe
Add-LoomaNodeToPath -NodeDir $nodeInfo.Dir -ToolsDir $ToolsDir

# 首次运行自动安装 pc-server 依赖
if (-not (Test-Path (Join-Path $PcDir 'node_modules'))) {
  Write-Host '首次启动，正在安装 pc-server 依赖...' -ForegroundColor Yellow
  $npmCmd = Join-Path $nodeInfo.Dir 'npm.cmd'
  if (Test-Path $npmCmd) {
    & $npmCmd --prefix $PcDir install
  } else {
    & npm --prefix $PcDir install
  }
  if ($LASTEXITCODE -ne 0) { throw 'npm install 失败，请检查 Node.js (>=22.15) 与网络。' }
}

# 1. 自动发现 Codex 桌面版内置 codex.exe / 官方 agy.exe / cloudflared.exe
$CodexExe = Get-ChildItem 'C:\Program Files\WindowsApps\OpenAI.Codex_*' -Directory -ErrorAction SilentlyContinue |
  Sort-Object Name -Descending |
  ForEach-Object { Join-Path $_.FullName 'app\resources\codex.exe' } |
  Where-Object { Test-Path $_ } |
  Select-Object -First 1

$AgyExe = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
$CloudflaredExe = Join-Path $ToolsDir 'cloudflared.exe'

if ($CodexExe) { $env:CODEX_BIN = $CodexExe }
if (Test-Path $AgyExe) { $env:AGY_BIN = $AgyExe }
if (Test-Path $CloudflaredExe) { $env:CLOUDFLARED_BIN = $CloudflaredExe }

$env:HOST = '0.0.0.0'
$env:PORT = "$Port"
$env:AGENT_CONTROL_DISABLE_TELEMETRY = '1'

Write-Host '=== Cantor PC 远程控制中枢启动器 ===' -ForegroundColor Cyan
Write-Host "Node 运行时      : $NodeExe (v$($nodeInfo.Version))"
Write-Host "Codex 引擎       : $(if ($env:CODEX_BIN) { $env:CODEX_BIN } else { '自动查找 PATH' })"
Write-Host "Antigravity 引擎 : $(if ($env:AGY_BIN) { $env:AGY_BIN } else { '自动查找 PATH' })"
Write-Host "DeepSeek Harness : 自动探测 ~/.dsh 与 dsh.cmd"
Write-Host "Cloudflare 隧道  : $(if ($env:CLOUDFLARED_BIN) { $env:CLOUDFLARED_BIN } else { '自动查找 PATH / Pinggy 兜底' })"
Write-Host "监听地址         : http://0.0.0.0:$Port"

if ($OpenFirewall) {
  Write-Host "正在申请放行 Windows 防火墙 TCP $Port 端口（允许同一 Wi-Fi 手机直连）..." -ForegroundColor Yellow
  Start-Process powershell -Verb RunAs -ArgumentList "-NoProfile -Command New-NetFirewallRule -DisplayName 'Looma LAN $Port' -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Any | Out-Null" -Wait
}

# 2. 检查是否已在运行，若未运行则启动 node 服务
$alreadyUp = $false
try {
  $listen = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listen) {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health?lite=1" -TimeoutSec 2
    if ($h.ok) { $alreadyUp = $true }
  }
} catch {}

$serverProc = $null
if (-not $alreadyUp) {
  Write-Host "正在启动 Cantor 后端服务 ($NodeExe)..." -ForegroundColor Green
  $serverProc = Start-Process -FilePath $NodeExe -ArgumentList 'src/server.mjs' -WorkingDirectory $PcDir -PassThru -NoNewWindow
} else {
  Write-Host "检测到端口 $Port 服务已在运行，直接获取配对信息..." -ForegroundColor Green
}

# 3. 输出局域网 + 公网 HTTPS 隧道配对二维码
$pairArgs = @((Join-Path $ScriptsDir 'print-pairing.mjs'))
if (-not $LanOnly) { $pairArgs += '--start-tunnel' }
& $NodeExe @pairArgs

if (-not $NoBrowser) {
  Start-Process "http://127.0.0.1:$Port"
}

if ($serverProc) {
  Write-Host '服务运行中（按 Ctrl+C 停止服务，保持此窗口开启即可随时用鸿蒙/安卓手机远程控制）...' -ForegroundColor Cyan
  try {
    Wait-Process -Id $serverProc.Id
  } finally {
    if (-not $serverProc.HasExited) {
      Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
    }
  }
}