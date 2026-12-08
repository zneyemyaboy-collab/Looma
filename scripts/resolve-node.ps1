function Get-PreferredLoomaNode {
  param(
    [int]$MinMajor = 22,
    [int]$PreferMinor = 15
  )

  $rawCandidates = [System.Collections.Generic.List[string]]::new()

  $cmdNodes = Get-Command node -All -ErrorAction SilentlyContinue
  foreach ($c in $cmdNodes) {
    $src = [string]$c.Source
    if (-not $src) { continue }
    try {
      $item = Get-Item $src -ErrorAction SilentlyContinue
      if ($item -and $item.LinkType -and $item.Target) {
        $resolvedTarget = if ($item.Target -is [Array]) { $item.Target[0] } else { $item.Target }
        if ($resolvedTarget -and (Test-Path $resolvedTarget)) {
          $src = [string]$resolvedTarget
        }
      }
    } catch {}
    if ($src -and ($src -notmatch 'fnm_multishells')) {
      $rawCandidates.Add($src)
    }
  }

  $versionDirs = @(
    (Join-Path $env:APPDATA 'fnm\node-versions'),
    (Join-Path $env:LOCALAPPDATA 'fnm\node-versions')
  )
  foreach ($vRoot in $versionDirs) {
    if ($vRoot -and (Test-Path $vRoot)) {
      Get-ChildItem $vRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        $rawCandidates.Add((Join-Path $_.FullName 'installation\node.exe'))
      }
    }
  }

  $nvmRoots = @($env:NVM_HOME, (Join-Path $env:APPDATA 'nvm'))
  foreach ($nvmRoot in $nvmRoots) {
    if ($nvmRoot -and (Test-Path $nvmRoot)) {
      Get-ChildItem $nvmRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        $rawCandidates.Add((Join-Path $_.FullName 'node.exe'))
      }
    }
  }

  $voltaRoot = Join-Path $env:LOCALAPPDATA 'Volta\tools\image\node'
  if (Test-Path $voltaRoot) {
    Get-ChildItem $voltaRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
      $rawCandidates.Add((Join-Path $_.FullName 'node.exe'))
    }
  }

  $scoopRoot = Join-Path $env:USERPROFILE 'scoop\apps'
  if (Test-Path $scoopRoot) {
    Get-ChildItem $scoopRoot -Filter 'nodejs*' -Directory -ErrorAction SilentlyContinue | ForEach-Object {
      $rawCandidates.Add((Join-Path $_.FullName 'current\node.exe'))
    }
  }

  $rawCandidates.Add('C:\Program Files\nodejs\node.exe')
  $rawCandidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'))

  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $evaluated = @()
  [version]$bestFound = [version]'0.0.0'

  foreach ($cand in $rawCandidates) {
    if (-not $cand -or -not (Test-Path $cand)) { continue }
    $fullPath = $cand
    try {
      $fullPath = (Resolve-Path $cand -ErrorAction Stop).Path
    } catch {}
    if (-not $seen.Add($fullPath)) { continue }

    try {
      $verRaw = (& $fullPath -p "process.versions.node" 2>$null | Out-String).Trim()
      if ($verRaw -match '^(\d+\.\d+\.\d+)') {
        $parsedVer = [version]$Matches[1]
        if ($parsedVer -gt $bestFound) { $bestFound = $parsedVer }
        $evaluated += [PSCustomObject]@{
          Exe         = $fullPath
          Dir         = Split-Path -Parent $fullPath
          Version     = $parsedVer
          IsPreferred = ($parsedVer -ge [version]"$MinMajor.$PreferMinor.0")
          IsSupported = ($parsedVer.Major -ge $MinMajor)
        }
      }
    } catch {}
  }

  $preferred = $evaluated | Where-Object { $_.IsPreferred } | Sort-Object Version -Descending | Select-Object -First 1
  if ($preferred) { return $preferred }

  $supported = $evaluated | Where-Object { $_.IsSupported } | Sort-Object Version -Descending | Select-Object -First 1
  if ($supported) { return $supported }

  return [PSCustomObject]@{
    Exe              = $null
    Dir              = $null
    Version          = $null
    IsPreferred      = $false
    IsSupported      = $false
    BestFoundVersion = if ($bestFound -gt [version]'0.0.0') { $bestFound } else { $null }
  }
}

function Add-LoomaNodeToPath {
  param(
    [string]$NodeDir,
    [string]$ToolsDir
  )

  $parts = [System.Collections.Generic.List[string]]::new()
  foreach ($dir in @($NodeDir, $ToolsDir)) {
    if ($dir -and (Test-Path $dir)) {
      $parts.Add($dir)
    }
  }
  $npmGlobal = Join-Path $env:APPDATA 'npm'
  if ($npmGlobal -and (Test-Path $npmGlobal)) {
    $parts.Add($npmGlobal)
  }
  foreach ($existing in ($env:PATH -split ';')) {
    if ($existing -and -not ($parts -contains $existing)) {
      $parts.Add($existing)
    }
  }
  $env:PATH = $parts -join ';'
}