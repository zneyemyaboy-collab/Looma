param(
  [ValidateRange(1, 65535)]
  [int]$Port = 43310,
  [switch]$LanOnly
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'resolve-node.ps1')
. (Join-Path $PSScriptRoot 'looma-host-tools.ps1')

# 兼容旧计划任务的入口，守护循环由 GUI 子系统宿主运行。
$nodeInfo = Get-PreferredLoomaNode -MinMajor 22 -PreferMinor 15
if (-not $nodeInfo.Exe) { throw 'Looma 需要 Node.js 22 或更新版本（推荐 24 LTS）。' }
$hostExe = Get-LoomaHostExecutable -RepositoryRoot $root
$hostArguments = Get-LoomaHostArguments -Port $Port -RepositoryRoot $root -NodeExe $nodeInfo.Exe -LanOnly:$LanOnly
$process = Start-LoomaHostProcess -Executable $hostExe -CommandLine $hostArguments -RepositoryRoot $root
$process.Dispose()
