param(
  [switch]$BuildOnly,
  [switch]$InstallOnly,
  [string]$PairUrl = ''
)

$ErrorActionPreference = 'Stop'
$AppDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $AppDir
$DistDir = Join-Path $RootDir 'dist'
$OutApk = Join-Path $DistDir 'Cantor-android-v1.0.0.apk'
New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

# 自动探测 Android Studio 自带 JBR / SDK
$StudioJbr = 'C:\Program Files\Android\Android Studio\jbr'
if (-not $env:JAVA_HOME -and (Test-Path (Join-Path $StudioJbr 'bin\java.exe'))) {
  $env:JAVA_HOME = $StudioJbr
  $env:PATH = "$StudioJbr\bin;$env:PATH"
}
$DefaultSdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
if (-not $env:ANDROID_HOME -and (Test-Path $DefaultSdk)) {
  $env:ANDROID_HOME = $DefaultSdk
  $env:ANDROID_SDK_ROOT = $DefaultSdk
}

if (-not $InstallOnly) {
  Push-Location $AppDir
  try {
    $Gradlew = Join-Path $AppDir 'gradlew.bat'
    if (Test-Path $Gradlew) {
      Write-Host '正在使用 gradlew 编译 Cantor Android APK...' -ForegroundColor Green
      & $Gradlew assembleRelease --no-daemon
    } elseif (Get-Command gradle -ErrorAction SilentlyContinue) {
      Write-Host '正在使用本机 gradle 编译 Cantor Android APK...' -ForegroundColor Green
      & gradle assembleRelease --no-daemon
    } else {
      Write-Host '[未找到 Gradle] 请用 Android Studio 打开 android-app 目录编译，或安装 JDK 17 + Gradle + Android SDK。' -ForegroundColor Red
      exit 1
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  } finally {
    Pop-Location
  }

  $BuiltApk = Join-Path $AppDir 'app\build\outputs\apk\release\app-release.apk'
  if (-not (Test-Path $BuiltApk)) {
    Write-Host "[失败] 未找到生成的 APK: $BuiltApk" -ForegroundColor Red
    exit 1
  }
  Copy-Item -Force $BuiltApk $OutApk
  Write-Host "[成功] Android 安装包已导出到: $OutApk" -ForegroundColor Green
}

if (-not $BuildOnly) {
  $AdbCmd = Get-Command adb -ErrorAction SilentlyContinue
  $Adb = if ($AdbCmd) { $AdbCmd.Source } elseif ($env:ANDROID_HOME -and (Test-Path (Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'))) { Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe' } else { $null }
  if (-not $Adb) {
    Write-Host "[提示] 未检测到 adb，请将 $OutApk 发送到安卓手机直接点击安装。" -ForegroundColor Yellow
    exit 0
  }
  $devLines = @(& $Adb devices | Select-Object -Skip 1 | Where-Object { $_ -match '\tdevice$' })
  if (-not $devLines.Count) {
    Write-Host '[提示] 未检测到 USB 连接的安卓手机。开启「USB 调试」连线后可运行：.\android-app\build-and-install.ps1 -InstallOnly' -ForegroundColor Yellow
    exit 0
  }
  $devId = ($devLines[0] -split '\s+')[0]
  Write-Host "正在通过 adb 安装到安卓手机 ($devId)..." -ForegroundColor Green
  & $Adb -s $devId install -r $OutApk
  if ($LASTEXITCODE -eq 0) {
    if ($PairUrl) {
      & $Adb -s $devId shell am start -n com.looma.remote/.MainActivity --es pairUrl "$PairUrl"
    } else {
      & $Adb -s $devId shell am start -n com.looma.remote/.MainActivity
    }
    Write-Host '[完成] Cantor 已安装并启动！' -ForegroundColor Green
  }
}