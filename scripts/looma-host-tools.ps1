function Get-LoomaHostExecutable {
  param([string]$RepositoryRoot)

  $build = Get-LoomaHostBuild -RepositoryRoot $RepositoryRoot
  # Always prefer staging the compiled host under LocalAppData so .NET Framework trust /
  # SmartScreen / dot-prefixed checkout paths (e.g. .gemini) never sandbox or hang Task Scheduler,
  # and so tools\LoomaHiddenHost.exe is never locked during future rebuilds.
  $buildHash = (Get-FileHash -LiteralPath $build -Algorithm SHA256).Hash.Substring(0, 16)
  $directory = Join-Path $env:LOCALAPPDATA "Looma\bin\$buildHash"
  $localExe = Join-Path $directory 'LoomaHiddenHost.exe'
  try {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    if (-not (Test-Path -LiteralPath $localExe -PathType Leaf)) {
      Copy-Item -LiteralPath $build -Destination $localExe -Force
    }
    Unblock-File -LiteralPath $localExe -ErrorAction SilentlyContinue
    if (Test-LoomaHostExecutable -Executable $localExe) { return $localExe }
  } catch {
    # Fall back to validating the in-repo binary only if LocalAppData staging fails.
  }

  if (Test-LoomaHostExecutable -Executable $build) { return $build }
  throw 'The compiled Looma host could not run in the current user context.'
}

function Test-LoomaHostExecutable {
  param([string]$Executable)
  $process = $null
  try {
    $process = Start-LoomaHostProcess -Executable $Executable -CommandLine '--probe'
    if (-not $process.WaitForExit(3000)) {
      $process.Kill()
      return $false
    }
    return ($process.ExitCode -eq 0)
  } catch {
    return $false
  } finally {
    if ($process) { $process.Dispose() }
  }
}

function Start-LoomaHostProcess {
  param([string]$Executable, [string]$CommandLine, [string]$RepositoryRoot)

  $start = New-Object System.Diagnostics.ProcessStartInfo -ArgumentList $Executable, $CommandLine
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  if ($RepositoryRoot) { $start.WorkingDirectory = $RepositoryRoot }
  return [System.Diagnostics.Process]::Start($start)
}

function Get-LoomaHostBuild {
  param([string]$RepositoryRoot)

  $tools = Join-Path $RepositoryRoot 'tools'
  $source = Get-Item -LiteralPath (Join-Path $RepositoryRoot 'scripts\LoomaHiddenHost.cs')
  $exe = Join-Path $tools 'LoomaHiddenHost.exe'
  $existing = Get-Item -LiteralPath $exe -ErrorAction SilentlyContinue
  if ($existing -and $existing.LastWriteTimeUtc -ge $source.LastWriteTimeUtc) { return $existing.FullName }

  $sourceHash = (Get-FileHash -LiteralPath $source.FullName -Algorithm SHA256).Hash.Substring(0, 16)
  $alternate = Join-Path $tools "LoomaHiddenHost-$sourceHash.exe"
  if (Test-Path -LiteralPath $alternate -PathType Leaf) { return $alternate }

  $compiler = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe')
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
  ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  if (-not $compiler) { throw 'The Windows .NET Framework C# compiler is required.' }

  $stage = Join-Path $tools ('LoomaHiddenHost-' + [guid]::NewGuid().ToString('N') + '.tmp.exe')
  try {
    $compilerArgs = @('/nologo', '/target:winexe', '/optimize+', '/codepage:65001', "/out:$stage", $source.FullName)
    $buildDetails = & $compiler @compilerArgs | Out-String
    if ($LASTEXITCODE -ne 0) { throw "Cannot compile LoomaHiddenHost.exe. $buildDetails" }
    if (-not $existing) {
      Move-Item -LiteralPath $stage -Destination $exe
      return $exe
    }

    # Prefer the standard path. A running image may require a side-by-side upgrade.
    try {
      [System.IO.File]::Replace($stage, $exe, "$exe.previous")
      Remove-Item -LiteralPath "$exe.previous" -Force -ErrorAction SilentlyContinue
      return $exe
    } catch [System.IO.IOException], [System.UnauthorizedAccessException] {
      Move-Item -LiteralPath $stage -Destination $alternate
      return $alternate
    }
  } finally {
    Remove-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue
  }
}

function Get-LoomaHostArguments {
  param([int]$Port, [string]$RepositoryRoot, [string]$NodeExe, [switch]$LanOnly, [switch]$LoopbackOnly)

  $parts = @('--port', $Port, '--root', ('"{0}"' -f $RepositoryRoot), '--node', ('"{0}"' -f $NodeExe))
  if ($LoopbackOnly) { $parts += '--loopback-only' }
  elseif ($LanOnly) { $parts += '--lan-only' }
  return ($parts -join ' ')
}
