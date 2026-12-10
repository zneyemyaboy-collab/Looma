param(
  [ValidateSet('transfer')]
  [string]$Mode = 'transfer',
  [string]$InboxDir = '',
  [int]$RecentCount = 6,
  [int]$RecentFileMinutes = 20,
  [int]$MaxPages = 12,
  [int]$MaxScreenshots = 8,
  [int]$MaxNestedDepth = 2,
  [int]$MaxNestedCards = 3,
  [switch]$CaptureScreenshots,
  [switch]$KeepRecordWindowOpen,
  [int]$SkipIfUserActiveSec = 0
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class WxNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  public const int SW_RESTORE = 9;
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  public const uint MOUSEEVENTF_WHEEL = 0x0800;
  public const uint PW_RENDERFULLCONTENT = 0x00000002;
  public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseDesktop(IntPtr hDesktop);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

  public static void TryInitDpi() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-3))) return; } catch {}
    try { if (SetProcessDpiAwareness(2) == 0) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }

  public static RECT GetPhysicalWindowRect(IntPtr hWnd) {
    RECT r;
    if (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(RECT))) == 0 && (r.Right - r.Left) > 80 && (r.Bottom - r.Top) > 80) {
      return r;
    }
    GetWindowRect(hWnd, out r);
    return r;
  }

  public static bool IsDesktopLocked() {
    IntPtr h = OpenInputDesktop(0, false, 0x0001);
    if (h == IntPtr.Zero) return true;
    CloseDesktop(h);
    return false;
  }

  public static double GetIdleSeconds() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref info)) return 9999;
    uint elapsed = unchecked((uint)Environment.TickCount - info.dwTime);
    return elapsed / 1000.0;
  }

  public static void ForceForeground(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return;
    if (IsIconic(hWnd)) ShowWindow(hWnd, SW_RESTORE);
    IntPtr fg = GetForegroundWindow();
    if (fg == hWnd) return;
    uint fgPid;
    uint fgTid = GetWindowThreadProcessId(fg, out fgPid);
    uint curTid = GetCurrentThreadId();
    bool attached = false;
    try {
      if (fgTid != 0 && fgTid != curTid) {
        attached = AttachThreadInput(curTid, fgTid, true);
      }
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (attached) AttachThreadInput(curTid, fgTid, false);
    }
  }

  public static void ClickAt(int x, int y, bool doubleClick) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(55);
    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    if (doubleClick) {
      System.Threading.Thread.Sleep(70);
      mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
      mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    }
  }

  public static void RightClickAt(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(55);
    mouse_event(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, UIntPtr.Zero);
    mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, UIntPtr.Zero);
  }

  public static void PressEscape() {
    const byte VK_ESCAPE = 0x1B;
    const uint KEYEVENTF_KEYUP = 0x0002;
    keybd_event(VK_ESCAPE, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(25);
    keybd_event(VK_ESCAPE, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
  }

  public static void WheelScrollAt(int x, int y, int delta, int steps) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(40);
    for (int i = 0; i < steps; i++) {
      mouse_event(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)delta), UIntPtr.Zero);
      System.Threading.Thread.Sleep(45);
    }
  }

  public static void PressCtrlCombo(byte vk) {
    const byte VK_CONTROL = 0x11;
    const uint KEYEVENTF_KEYUP = 0x0002;
    keybd_event(VK_CONTROL, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(25);
    keybd_event(vk, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(25);
    keybd_event(vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    System.Threading.Thread.Sleep(25);
    keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
  }
}
"@

[WxNative]::TryInitDpi()

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$RecentCount = [Math]::Max(1, [Math]::Min(20, $RecentCount))
$RecentFileMinutes = [Math]::Max(1, [Math]::Min(180, $RecentFileMinutes))
$MaxPages = [Math]::Max(1, [Math]::Min(16, $MaxPages))
$MaxScreenshots = [Math]::Max(0, [Math]::Min(8, $MaxScreenshots))

$result = [ordered]@{
  ok = $false
  skipped = $false
  skipReason = ''
  mode = $Mode
  sourceWindow = ''
  recordTitle = ''
  isMergedRecord = $false
  text = ''
  files = @()
  warning = ''
}

$capturedFiles = New-Object System.Collections.Generic.List[object]
$seenPaths = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

$script:RunTimer = [System.Diagnostics.Stopwatch]::StartNew()
$script:TotalShotCount = 0
$script:NestedOpenedCount = 0
$script:AutoDownloadCount = 0
$script:MaxAutoDownloads = 3
$script:AutoDownloadDeadlineSec = 42
$script:CopyMediaCount = 0
$script:MaxCopiedMedia = 12
$script:CopyMediaDeadlineSec = 46
$script:CopiedImgSeq = 0
$script:VisitedNestedKeys = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
$script:AttemptedDownloadKeys = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
$script:CopiedCardKeys = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
$script:SeenContentHashes = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
$script:CopiedFileNames = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
$script:PendingDownloadNames = New-Object System.Collections.Generic.List[string]
$script:SkippedLargeFiles = New-Object System.Collections.Generic.List[string]

function Emit-Progress {
  param([int]$Pct, [string]$Label)
  $clamped = [Math]::Max(0, [Math]::Min(100, $Pct))
  $json = ([ordered]@{ pct = $clamped; label = $Label } | ConvertTo-Json -Compress)
  [Console]::Out.WriteLine("@@PROGRESS@@ $json")
  [Console]::Out.Flush()
}

function Close-WeChatPopupWindow {
  param($Win)
  if ($null -eq $Win) { return }
  try {
    $wp = $null
    if ($Win.Element.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wp)) {
      $wp.Close()
      Start-Sleep -Milliseconds 160
      return
    }
  } catch {}
  try {
    [WxNative]::ForceForeground($Win.Hwnd)
    [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
    Start-Sleep -Milliseconds 160
  } catch {}
}

function Ensure-InboxDir {
  if ([string]::IsNullOrWhiteSpace($InboxDir)) { return $false }
  if (-not (Test-Path -LiteralPath $InboxDir)) {
    New-Item -ItemType Directory -Force -Path $InboxDir | Out-Null
  }
  return $true
}

function Get-BytesSha256 {
  param([byte[]]$Bytes)
  if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return '' }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hash = $sha.ComputeHash($Bytes)
    return ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

function Get-FileSha256 {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $fs = $null
  try {
    $fs = [System.IO.File]::OpenRead($Path)
    $hash = $sha.ComputeHash($fs)
    return ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
  } catch {
    return ''
  } finally {
    if ($null -ne $fs) { $fs.Dispose() }
    $sha.Dispose()
  }
}

function Add-CapturedFile {
  param(
    [string]$Path,
    [string]$Kind = 'file',
    [string]$ContentHash = ''
  )
  if ([string]::IsNullOrWhiteSpace($Path)) { return }
  if ($capturedFiles.Count -ge 24) { return }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }
  if (-not $seenPaths.Add($Path)) { return }
  $info = Get-Item -LiteralPath $Path
  if ($info.Length -le 0 -or $info.Length -gt 47185920) { return }
  if ($Kind -ne 'screenshot') {
    $h = if ($ContentHash) { $ContentHash } else { Get-FileSha256 -Path $info.FullName }
    if ($h -and -not $script:SeenContentHashes.Add($h)) { return }
    [void]$script:CopiedFileNames.Add($info.Name)
  }
  $capturedFiles.Add([ordered]@{
    path = $info.FullName
    name = $info.Name
    size = [int64]$info.Length
    kind = $Kind
  }) | Out-Null
}

function Get-PrioritizedCapturedFiles {
  param([int]$Limit = 10)
  if ($capturedFiles.Count -le 1) { return $capturedFiles.ToArray() }
  $indexed = New-Object System.Collections.Generic.List[object]
  for ($i = 0; $i -lt $capturedFiles.Count; $i++) {
    $cf = $capturedFiles[$i]
    $prio = if ($cf.kind -eq 'screenshot') {
      2
    } elseif ($cf.name -match '\.(?:png|jpe?g|webp|gif|bmp)$') {
      1
    } else {
      0
    }
    $indexed.Add([pscustomobject]@{ Prio = $prio; Idx = $i; Item = $cf }) | Out-Null
  }
  $picked = $indexed | Sort-Object Prio, Idx | Select-Object -First $Limit
  return @($picked | ForEach-Object { $_.Item })
}

function Get-WeChatProcesses {
  return @(Get-Process -Name 'Weixin', 'WeChat' -ErrorAction SilentlyContinue)
}

function Get-WeChatTopWindows {
  $procs = Get-WeChatProcesses
  if ($procs.Count -eq 0) { return @() }
  $pidSet = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($pr in $procs) { [void]$pidSet.Add([int]$pr.Id) }

  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $winCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Window
  )
  $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
  $out = New-Object System.Collections.Generic.List[object]

  for ($i = 0; $i -lt $windows.Count; $i++) {
    $w = $windows.Item($i)
    try {
      $wpid = [int]$w.Current.ProcessId
      if (-not $pidSet.Contains($wpid)) { continue }
      $hwnd = [IntPtr]$w.Current.NativeWindowHandle
      if ($hwnd -eq [IntPtr]::Zero) { continue }
      if (-not [WxNative]::IsWindowVisible($hwnd) -and -not [WxNative]::IsIconic($hwnd)) { continue }
      $rect = $w.Current.BoundingRectangle
      if (-not [WxNative]::IsIconic($hwnd) -and ($rect.Width -lt 180 -or $rect.Height -lt 180)) { continue }
      $title = [string]$w.Current.Name
      $cls = [string]$w.Current.ClassName
      $out.Add([pscustomobject]@{
        Element = $w
        Hwnd = $hwnd
        HwndInt = $hwnd.ToInt64()
        Pid = $wpid
        Title = if ($title) { $title } else { '微信窗口' }
        ClassName = $cls
        Rect = $rect
      }) | Out-Null
    } catch {}
  }
  return $out.ToArray()
}

function Ensure-WeChatMainWindow {
  $wins = Get-WeChatTopWindows
  $pickMain = {
    param($list)
    if (-not $list -or $list.Count -eq 0) { return $null }
    $main = $list | Where-Object {
      $_.ClassName -match 'WeChatMainWndForPC|WeixinMainWndForPC|MainWindow' -or
      $_.Title -in @('微信', 'Weixin', 'WeChat')
    } | Sort-Object { $_.Rect.Width * $_.Rect.Height } -Descending | Select-Object -First 1
    if ($main) { return $main }
    return ($list | Where-Object { $_.Title -notmatch '聊天记录|Chat History' } | Sort-Object { $_.Rect.Width * $_.Rect.Height } -Descending | Select-Object -First 1)
  }

  $found = & $pickMain $wins
  if ($null -eq $found) {
    $procs = Get-WeChatProcesses
    if ($procs.Count -eq 0) { return $null }
    $exePath = ''
    foreach ($pr in $procs) {
      try {
        if ($pr.Path -and (Test-Path -LiteralPath $pr.Path)) { $exePath = $pr.Path; break }
      } catch {}
    }
    if (-not $exePath) {
      foreach ($cand in @(
        'C:\Program Files\Tencent\Weixin\Weixin.exe',
        'C:\Program Files\Tencent\WeChat\WeChat.exe',
        'C:\Program Files (x86)\Tencent\WeChat\WeChat.exe'
      )) {
        if (Test-Path -LiteralPath $cand) { $exePath = $cand; break }
      }
    }
    if ($exePath) {
      Start-Process -FilePath $exePath | Out-Null
      for ($try = 0; $try -lt 12; $try++) {
        Start-Sleep -Milliseconds 250
        $wins = Get-WeChatTopWindows
        $found = & $pickMain $wins
        if ($null -ne $found) { break }
      }
    }
  }
  if ($null -eq $found) { return $null }
  [WxNative]::ForceForeground($found.Hwnd)
  Start-Sleep -Milliseconds 320
  $refreshed = Get-WeChatTopWindows | Where-Object { $_.HwndInt -eq $found.HwndInt } | Select-Object -First 1
  if ($refreshed) { return $refreshed }
  return $found
}

$script:NoiseSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
foreach ($kw in @(
  '最小化', '最大化', '向下还原', '关闭', '置顶', '取消置顶', '搜索', '发起群聊',
  '聊天', '通讯录', '收藏', '聊天文件', '朋友圈', '视频号', '看一看', '搜一搜', '小程序面板',
  '手机', '设置及其他', '更多', '表情', '发送文件', '截图(Alt+A)', '截图', '聊天记录',
  '语音聊天', '视频聊天', '发送(S)', '发送', '输入', '定位到聊天', '转发', '多选', '保存',
  '逐条转发', '合并转发', '下载', '用默认应用打开', '聊天信息', '消息免打扰',
  'Minimize', 'Maximize', 'Restore', 'Close', 'Search', 'Send', 'Emoji', 'More'
)) {
  [void]$script:NoiseSet.Add($kw)
}

function Extract-ElementLines {
  param(
    [System.Windows.Automation.AutomationElement]$RootElement,
    [double]$MinLeft = -99999,
    [int]$MaxNodes = 2400,
    [int]$MaxDepth = 18
  )
  $lines = New-Object System.Collections.Generic.List[string]
  if ($null -eq $RootElement) { return $lines }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $stack = New-Object System.Collections.Stack
  $stack.Push([pscustomobject]@{ Node = $RootElement; Depth = 0 })
  $visited = 0

  while ($stack.Count -gt 0 -and $visited -lt $MaxNodes -and $lines.Count -lt 450) {
    $frame = $stack.Pop()
    $node = $frame.Node
    $depth = [int]$frame.Depth
    $visited++

    try {
      if ($MinLeft -gt -90000 -and $depth -ge 1) {
        $nr = $node.Current.BoundingRectangle
        if (-not [double]::IsInfinity($nr.Right) -and $nr.Width -gt 0 -and $nr.Right -lt $MinLeft) {
          continue
        }
      }
      $ct = $node.Current.ControlType
      $isLeafText = ($ct -eq [System.Windows.Automation.ControlType]::Text) -or
                    ($ct -eq [System.Windows.Automation.ControlType]::Document)
      $isListItem = ($ct -eq [System.Windows.Automation.ControlType]::ListItem)

      $val = ''
      if ($isLeafText) {
        $vp = $null
        if ($node.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
          $val = [string]$vp.Current.Value
        } else {
          $tp = $null
          if ($node.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
            $val = [string]$tp.DocumentRange.GetText(4000)
          }
        }
      }
      if ([string]::IsNullOrWhiteSpace($val) -and ($isLeafText -or $isListItem)) {
        $val = [string]$node.Current.Name
      }
      $clean = ([regex]::Replace($val, "`r`n?", "`n")).Trim()
      if ($clean.Length -gt 0 -and -not $script:NoiseSet.Contains($clean)) {
        $prev = if ($lines.Count -gt 0) { $lines[$lines.Count - 1] } else { '' }
        if ($clean -ne $prev -and -not ($prev.Length -gt $clean.Length -and $prev.Contains($clean))) {
          $lines.Add($clean) | Out-Null
        }
      }

      if ($depth -lt $MaxDepth) {
        $children = New-Object System.Collections.Generic.List[object]
        $child = $walker.GetFirstChild($node)
        while ($null -ne $child -and $children.Count -lt 260) {
          $children.Add($child) | Out-Null
          $child = $walker.GetNextSibling($child)
        }
        for ($i = $children.Count - 1; $i -ge 0; $i--) {
          $stack.Push([pscustomobject]@{ Node = $children[$i]; Depth = $depth + 1 })
        }
      }
    } catch {}
  }
  return $lines
}

function Find-MessageListControl {
  param(
    [System.Windows.Automation.AutomationElement]$RootWindow,
    [double]$MinLeftRatio = 0.0
  )
  $winRect = $RootWindow.Current.BoundingRectangle
  $minLeft = $winRect.Left + ($winRect.Width * $MinLeftRatio)
  $listCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::List
  )
  $lists = $RootWindow.FindAll([System.Windows.Automation.TreeScope]::Descendants, $listCond)
  $best = $null
  $bestScore = -1.0
  for ($i = 0; $i -lt $lists.Count; $i++) {
    $lst = $lists.Item($i)
    try {
      $r = $lst.Current.BoundingRectangle
      if ([double]::IsInfinity($r.Width) -or $r.Width -lt 150 -or $r.Height -lt 120) { continue }
      if ($r.Left + 20 -lt $minLeft) { continue }
      $nm = [string]$lst.Current.Name
      $aid = [string]$lst.Current.AutomationId
      $score = ($r.Width * $r.Height) / 1000.0
      if ($nm -match '消息|Message|聊天记录|Record') { $score += 5000 }
      if ($aid -match 'chat_message_list|msg_list|record_list') { $score += 6000 }
      if ($score -gt $bestScore) {
        $bestScore = $score
        $best = $lst
      }
    } catch {}
  }
  return $best
}

function Get-DirectListItems {
  param([System.Windows.Automation.AutomationElement]$ListEl)
  $items = New-Object System.Collections.Generic.List[object]
  if ($null -eq $ListEl) { return $items }
  $itemCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::ListItem
  )
  $found = $ListEl.FindAll([System.Windows.Automation.TreeScope]::Children, $itemCond)
  if ($found.Count -eq 0) {
    $found = $ListEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $itemCond)
  }
  for ($i = 0; $i -lt $found.Count; $i++) {
    $it = $found.Item($i)
    try {
      $r = $it.Current.BoundingRectangle
      if ([double]::IsInfinity($r.Height) -or $r.Height -le 4) { continue }
      $lines = Extract-ElementLines -RootElement $it -MaxNodes 120 -MaxDepth 8
      $text = ($lines -join "`n").Trim()
      if ([string]::IsNullOrWhiteSpace($text)) {
        $text = ([string]$it.Current.Name).Trim()
      }
      $rtKey = ''
      try {
        $rt = $it.GetRuntimeId()
        if ($null -ne $rt -and $rt.Length -gt 0) { $rtKey = ($rt -join '.') }
      } catch {}
      $items.Add([pscustomobject]@{
        Element = $it
        Rect = $r
        Name = ([string]$it.Current.Name).Trim()
        Text = $text
        Top = $r.Top
        RuntimeKey = $rtKey
      }) | Out-Null
    } catch {}
  }
  $out = New-Object System.Collections.Generic.List[object]
  foreach ($s in ($items | Sort-Object Top)) { $out.Add($s) | Out-Null }
  return $out
}

function Select-FileTransferChat {
  param($MainWin)
  $winEl = $MainWin.Element
  $winRect = $MainWin.Rect

  $rightTexts = $winEl.FindAll(
    [System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Text
    ))
  )
  for ($i = 0; $i -lt [Math]::Min(120, $rightTexts.Count); $i++) {
    try {
      $t = $rightTexts.Item($i)
      $tr = $t.Current.BoundingRectangle
      if ($tr.Left -ge ($winRect.Left + $winRect.Width * 0.25) -and $tr.Top -le ($winRect.Top + 110)) {
        if ($t.Current.Name -match '^(?:文件传输助手|File Transfer)$') {
          return $true
        }
      }
    } catch {}
  }

  $listCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::ListItem
  )
  $allItems = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $listCond)
  for ($i = 0; $i -lt [Math]::Min(200, $allItems.Count); $i++) {
    try {
      $it = $allItems.Item($i)
      $ir = $it.Current.BoundingRectangle
      if ($ir.Width -lt 60 -or $ir.Height -lt 24) { continue }
      if ($ir.Left -gt ($winRect.Left + $winRect.Width * 0.36)) { continue }
      if ($it.Current.Name -match '^(?:文件传输助手|File Transfer)') {
        $cx = [int]($ir.Left + $ir.Width * 0.5)
        $cy = [int]($ir.Top + $ir.Height * 0.5)
        [WxNative]::ForceForeground($MainWin.Hwnd)
        [WxNative]::ClickAt($cx, $cy, $false)
        Start-Sleep -Milliseconds 420
        return $true
      }
    } catch {}
  }

  $savedClipText = $null
  try {
    if ([System.Windows.Forms.Clipboard]::ContainsText([System.Windows.Forms.TextDataFormat]::UnicodeText)) {
      $savedClipText = [System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::UnicodeText)
    }
  } catch {}
  try {
    [WxNative]::ForceForeground($MainWin.Hwnd)
    Start-Sleep -Milliseconds 120
    [System.Windows.Forms.Clipboard]::SetText('文件传输助手', [System.Windows.Forms.TextDataFormat]::UnicodeText)
    [WxNative]::PressCtrlCombo(0x46)
    Start-Sleep -Milliseconds 260
    [WxNative]::PressCtrlCombo(0x41)
    Start-Sleep -Milliseconds 80
    [WxNative]::PressCtrlCombo(0x56)
    Start-Sleep -Milliseconds 620
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    Start-Sleep -Milliseconds 480
    return $true
  } catch {
    return $false
  } finally {
    if ($null -ne $savedClipText) {
      try { [System.Windows.Forms.Clipboard]::SetText($savedClipText, [System.Windows.Forms.TextDataFormat]::UnicodeText) } catch {}
    }
  }
}

function Test-BitmapMostlyUniform {
  param([System.Drawing.Bitmap]$Bmp)
  if ($null -eq $Bmp -or $Bmp.Width -lt 40 -or $Bmp.Height -lt 40) { return $true }
  $first = $Bmp.GetPixel([int]($Bmp.Width * 0.2), [int]($Bmp.Height * 0.2))
  $diff = 0
  $total = 0
  for ($gx = 1; $gx -le 7; $gx++) {
    for ($gy = 1; $gy -le 7; $gy++) {
      $px = [int]($Bmp.Width * $gx / 8.0)
      $py = [int]($Bmp.Height * $gy / 8.0)
      $c = $Bmp.GetPixel($px, $py)
      $total++
      if ([Math]::Abs([int]$c.R - [int]$first.R) + [Math]::Abs([int]$c.G - [int]$first.G) + [Math]::Abs([int]$c.B - [int]$first.B) -gt 18) {
        $diff++
      }
    }
  }
  return ($diff -lt 3)
}

function Save-WindowScreenshot {
  param(
    [IntPtr]$Hwnd,
    [string]$FileName,
    [double]$CropTopRatio = 0.0
  )
  if ($MaxScreenshots -le 0 -or $Hwnd -eq [IntPtr]::Zero) { return '' }
  if (-not (Ensure-InboxDir)) { return '' }
  $wr = [WxNative]::GetPhysicalWindowRect($Hwnd)
  $fullW = $wr.Right - $wr.Left
  $fullH = $wr.Bottom - $wr.Top
  if ($fullW -lt 120 -or $fullH -lt 100) { return '' }

  $rawRect = New-Object WxNative+RECT
  [void][WxNative]::GetWindowRect($Hwnd, [ref]$rawRect)
  $pwW = [Math]::Max($fullW, $rawRect.Right - $rawRect.Left)
  $pwH = [Math]::Max($fullH, $rawRect.Bottom - $rawRect.Top)
  $outPath = Join-Path $InboxDir $FileName

  $captured = $null
  # 1. 优先用 PrintWindow(PW_RENDERFULLCONTENT) 直接离屏截取目标窗口本身，彻底免疫高 DPI 坐标偏移与遮挡
  try {
    $pwBmp = New-Object System.Drawing.Bitmap($pwW, $pwH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($pwBmp)
    $okPw = $false
    try {
      $g.Clear([System.Drawing.Color]::White)
      $hdc = $g.GetHdc()
      try {
        $okPw = [WxNative]::PrintWindow($Hwnd, $hdc, [WxNative]::PW_RENDERFULLCONTENT)
        if (-not $okPw) { $okPw = [WxNative]::PrintWindow($Hwnd, $hdc, 0) }
      } finally {
        $g.ReleaseHdc($hdc)
      }
    } finally {
      $g.Dispose()
    }
    if ($okPw -and -not (Test-BitmapMostlyUniform -Bmp $pwBmp)) {
      $offX = [Math]::Max(0, $wr.Left - $rawRect.Left)
      $offY = [Math]::Max(0, $wr.Top - $rawRect.Top)
      $cw = [Math]::Min($fullW, $pwBmp.Width - $offX)
      $ch = [Math]::Min($fullH, $pwBmp.Height - $offY)
      if ($cw -ge 120 -and $ch -ge 100 -and ($offX -gt 0 -or $offY -gt 0 -or $cw -lt $pwBmp.Width -or $ch -lt $pwBmp.Height)) {
        $captured = $pwBmp.Clone((New-Object System.Drawing.Rectangle($offX, $offY, $cw, $ch)), $pwBmp.PixelFormat)
        $pwBmp.Dispose()
      } else {
        $captured = $pwBmp
      }
    } else {
      $pwBmp.Dispose()
    }
  } catch {}

  # 2. 若窗口采用不支持 PrintWindow 的渲染层，则回落到 Per-Monitor V2 真实物理像素 CopyFromScreen
  if ($null -eq $captured) {
    $vScreen = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $x = [Math]::Max($vScreen.Left, $wr.Left)
    $y = [Math]::Max($vScreen.Top, $wr.Top)
    $right = [Math]::Min($vScreen.Right, $wr.Right)
    $bottom = [Math]::Min($vScreen.Bottom, $wr.Bottom)
    $w = $right - $x
    $h = $bottom - $y
    if ($w -lt 120 -or $h -lt 100) { return '' }
    $scrBmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($scrBmp)
    try {
      $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $h)))
    } finally {
      $g.Dispose()
    }
    $captured = $scrBmp
  }

  try {
    if ($CropTopRatio -gt 0 -and $CropTopRatio -lt 0.4) {
      $cutY = [int]($captured.Height * $CropTopRatio)
      $newH = $captured.Height - $cutY
      if ($newH -ge 120) {
        $cropped = $captured.Clone((New-Object System.Drawing.Rectangle(0, $cutY, $captured.Width, $newH)), $captured.PixelFormat)
        $captured.Dispose()
        $captured = $cropped
      }
    }
    $captured.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $captured.Dispose()
  }
  Add-CapturedFile -Path $outPath -Kind 'screenshot'
  return $outPath
}

function Get-WeChatReceivedFileDirs {
  $dirs = New-Object System.Collections.Generic.List[string]
  $roots = New-Object System.Collections.Generic.List[string]
  $iniDir = Join-Path $env:APPDATA 'Tencent\xwechat\config'
  if (Test-Path -LiteralPath $iniDir) {
    Get-ChildItem -LiteralPath $iniDir -Filter '*.ini' -File -ErrorAction SilentlyContinue | ForEach-Object {
      try {
        $raw = (Get-Content -LiteralPath $_.FullName -Raw -ErrorAction SilentlyContinue).Trim()
        if ($raw -and (Test-Path -LiteralPath $raw)) {
          $cand = Join-Path $raw 'xwechat_files'
          if (Test-Path -LiteralPath $cand) { $roots.Add($cand) | Out-Null }
        }
      } catch {}
    }
  }
  $docs = [Environment]::GetFolderPath('MyDocuments')
  foreach ($fallback in @(
    (Join-Path $env:USERPROFILE 'xwechat_files'),
    (Join-Path $docs 'xwechat_files'),
    (Join-Path $docs 'WeChat Files')
  )) {
    if ((Test-Path -LiteralPath $fallback) -and -not $roots.Contains($fallback)) {
      $roots.Add($fallback) | Out-Null
    }
  }
  foreach ($r in $roots) {
    $wxDirs = @(Get-ChildItem -LiteralPath $r -Directory -Filter 'wxid_*' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 2)
    foreach ($wd in $wxDirs) {
      foreach ($rel in @('msg\file', 'msg\video', 'FileStorage\File', 'FileStorage\Video')) {
        $full = Join-Path $wd.FullName $rel
        if (Test-Path -LiteralPath $full) { $dirs.Add($full) | Out-Null }
      }
    }
  }
  return $dirs.ToArray()
}

function Collect-MatchingReceivedFiles {
  param([string]$CapturedText)
  Emit-Progress -Pct 91 -Label '正在匹配微信接收目录的图片、视频与文件原件…'
  $dirs = Get-WeChatReceivedFileDirs
  if ($dirs.Count -eq 0) { return }
  $rawText = [string]$CapturedText
  $normText = ([regex]::Replace($rawText, '\s+', ' ')).ToLowerInvariant()
  $mentioned = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $fileMatches = [regex]::Matches($rawText, '([^\r\n\[\]<>:"/\\|?*]{1,120}\.(?:pptx?|docx?|xlsx?|pdf|zip|rar|7z|tar|gz|csv|txt|md|json|xml|html?|mp4|mov|mkv|avi|webm|m4v|mp3|m4a|wav|aac|flac|ogg|png|jpe?g|webp|gif|bmp|svg))', 'IgnoreCase')
  foreach ($m in $fileMatches) {
    $fn = ([regex]::Replace($m.Groups[1].Value.Trim(), '^(?:文件|图片|视频|音频)\s*', '')).Trim()
    if ($fn.Length -ge 3) { [void]$mentioned.Add($fn) }
  }
  $textMatchCutoff = (Get-Date).AddDays(-30)
  $recentWindow = (Get-Date).AddMinutes(-15)
  $allFiles = New-Object System.Collections.Generic.List[object]
  $existingNames = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($d in $dirs) {
    $isVideoDir = ($d -match '(?:msg|FileStorage)\\video$')
    Get-ChildItem -LiteralPath $d -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
      $name = $_.Name
      if ($name -match '\.(?:tmp|part|crdownload|downloading|dat|db|db-wal|db-shm|bak|ini|lnk)$') { return }
      if ($isVideoDir -and $name -match '\.(?:jpe?g|png|webp)$') { return }
      if ($_.LastWriteTime -lt $textMatchCutoff) { return }
      [void]$existingNames.Add($name)
      $allFiles.Add([pscustomobject]@{ File = $_; IsVideoDir = $isVideoDir }) | Out-Null
    }
  }
  $exactExts = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($entry in $allFiles) {
    $ln = $entry.File.Name.ToLowerInvariant()
    if ($mentioned.Contains($entry.File.Name) -or ($ln.Length -ge 5 -and $normText.Contains($ln))) {
      [void]$exactExts.Add([System.IO.Path]::GetExtension($ln))
    }
  }
  $mentionedSizesMb = New-Object System.Collections.Generic.List[double]
  foreach ($sm in ([regex]::Matches($rawText, '(?i)\b(\d+(?:\.\d+)?)\s*([MG])B?\b'))) {
    $v = [double]$sm.Groups[1].Value
    if ($sm.Groups[2].Value -match 'G') { $v *= 1024.0 }
    $mentionedSizesMb.Add($v) | Out-Null
  }
  $candidates = New-Object System.Collections.Generic.List[object]
  foreach ($entry in $allFiles) {
    $f = $entry.File
    $name = $f.Name
    # 微信 4.2 视频目录常同时存 xxx.mp4 与 xxx_raw.mp4，优先保留主 .mp4 避免重复占槽
    if ($entry.IsVideoDir -and $name -match '^(.+)_raw(\.[^.]+)$') {
      $mainVid = "$($Matches[1])$($Matches[2])"
      if ($existingNames.Contains($mainVid)) { continue }
    }
    $lowerName = $name.ToLowerInvariant()
    $stem = [System.IO.Path]::GetFileNameWithoutExtension($lowerName)
    $ext = [System.IO.Path]::GetExtension($lowerName)
    $stemNoCopy = [regex]::Replace($stem, '\(\d+\)$', '').Trim()
    $nameNoCopy = "$stemNoCopy$ext"
    $isExact = $mentioned.Contains($name) -or ($lowerName.Length -ge 5 -and $normText.Contains($lowerName))
    $isCopyOfExact = (-not $isExact) -and ($nameNoCopy -ne $lowerName) -and ($mentioned.Contains($nameNoCopy) -or $normText.Contains($nameNoCopy))
    $fileMb = $f.Length / 1048576.0
    $sizeMatched = $false
    foreach ($mb in $mentionedSizesMb) {
      if ([Math]::Abs($fileMb - $mb) -le [Math]::Max(0.15, $mb * 0.02)) { $sizeMatched = $true; break }
    }
    $isPrefixMatch = $false
    if (-not $isExact -and -not $isCopyOfExact -and -not $exactExts.Contains($ext) -and $stem.Length -ge 8 -and $ext.Length -ge 2) {
      $probeLen = [Math]::Min(14, $stem.Length)
      $prefix = $stem.Substring(0, $probeLen)
      if ($normText.Contains($prefix) -and $normText.Contains($ext.TrimStart('.'))) {
        $isPrefixMatch = $true
      }
    }
    if ($isExact -or $isCopyOfExact) {
      $prio = if ($sizeMatched) { 5 } elseif ($isExact) { 4 } else { 3 }
      $candidates.Add([pscustomobject]@{ File = $f; Priority = $prio; BaseKey = $nameNoCopy }) | Out-Null
    } elseif ($isPrefixMatch) {
      $candidates.Add([pscustomobject]@{ File = $f; Priority = 2; BaseKey = $nameNoCopy }) | Out-Null
    } elseif ($f.LastWriteTime -ge $recentWindow) {
      $candidates.Add([pscustomobject]@{ File = $f; Priority = 1; BaseKey = $lowerName }) | Out-Null
    }
  }
  $ordered = $candidates | Sort-Object @{ Expression = 'Priority'; Descending = $true }, @{ Expression = { $_.File.LastWriteTime }; Descending = $true }
  $pickedBaseKeys = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($c in $ordered) {
    if ($capturedFiles.Count -ge 24) { break }
    if ($script:CopiedFileNames.Contains($c.File.Name)) { continue }
    if ($c.Priority -ge 3 -and -not $pickedBaseKeys.Add($c.BaseKey)) { continue }
    Add-CapturedFile -Path $c.File.FullName -Kind 'file'
  }
}

function Find-MatchingLocalFileInfo {
  param(
    [string]$FileName,
    [double]$ExpectedMb = -1.0,
    [datetime]$MinWriteTime = ([datetime]::MinValue)
  )
  $dirs = Get-WeChatReceivedFileDirs
  if ($dirs.Count -eq 0 -or [string]::IsNullOrWhiteSpace($FileName)) { return $null }
  $targetLower = $FileName.Trim().ToLowerInvariant()
  $targetStem = [System.IO.Path]::GetFileNameWithoutExtension($targetLower)
  $targetExt = [System.IO.Path]::GetExtension($targetLower)
  $targetBase = "$([regex]::Replace($targetStem, '\(\d+\)$', '').Trim())$targetExt"
  $cutoff = if ($MinWriteTime -gt [datetime]::MinValue) { $MinWriteTime } else { (Get-Date).AddDays(-30) }
  $best = $null
  foreach ($d in $dirs) {
    $isVideoDir = ($d -match '(?:msg|FileStorage)\\video$')
    Get-ChildItem -LiteralPath $d -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
      $nm = $_.Name
      if ($nm -match '\.(?:tmp|part|crdownload|downloading|dat|db|db-wal|db-shm|bak|ini|lnk)$') { return }
      if ($isVideoDir -and $nm -match '\.(?:jpe?g|png|webp)$') { return }
      if ($_.Length -le 0 -or $_.LastWriteTime -lt $cutoff) { return }
      $ln = $nm.ToLowerInvariant()
      $st = [System.IO.Path]::GetFileNameWithoutExtension($ln)
      $ex = [System.IO.Path]::GetExtension($ln)
      $base = "$([regex]::Replace($st, '\(\d+\)$', '').Trim())$ex"
      if ($ln -ne $targetLower -and $base -ne $targetBase) { return }
      if ($ExpectedMb -gt 0) {
        $fMb = $_.Length / 1048576.0
        $tol = [Math]::Max(0.08, $ExpectedMb * 0.03)
        if ([Math]::Abs($fMb - $ExpectedMb) -gt $tol) { return }
      }
      if ($null -eq $best -or $_.LastWriteTime -gt $best.LastWriteTime) {
        $best = $_
      }
    }
  }
  return $best
}

function Get-WeChatVideoFilesMap {
  $map = @{}
  foreach ($d in (Get-WeChatReceivedFileDirs)) {
    if ($d -notmatch '(?:msg|FileStorage)\\video$') { continue }
    Get-ChildItem -LiteralPath $d -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
      $nm = $_.Name
      if ($nm -notmatch '\.(?:mp4|mov|mkv|avi|webm|m4v)$') { return }
      if ($nm -match '\.(?:tmp|part|crdownload|downloading)$') { return }
      $map[$_.FullName] = [pscustomobject]@{
        File = $_
        Length = [int64]$_.Length
        LastWriteTime = $_.LastWriteTime
      }
    }
  }
  return $map
}

function Find-NewDownloadedVideoInfo {
  param(
    [hashtable]$BeforeMap,
    [datetime]$StartedAt
  )
  $cur = Get-WeChatVideoFilesMap
  $changed = New-Object System.Collections.Generic.List[object]
  $names = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($kv in $cur.GetEnumerator()) {
    $entry = $kv.Value
    if ($entry.Length -le 0) { continue }
    $prev = if ($BeforeMap.ContainsKey($kv.Key)) { $BeforeMap[$kv.Key] } else { $null }
    if ($null -eq $prev -or $entry.Length -ne $prev.Length -or $entry.LastWriteTime -ge $StartedAt) {
      $changed.Add($entry.File) | Out-Null
      [void]$names.Add($entry.File.Name)
    }
  }
  if ($changed.Count -eq 0) { return $null }
  $preferred = $changed | Where-Object {
    if ($_.Name -match '^(.+)_raw(\.[^.]+)$') {
      return (-not $names.Contains("$($Matches[1])$($Matches[2])"))
    }
    return $true
  }
  $pool = if ($preferred) { $preferred } else { $changed }
  return ($pool | Sort-Object LastWriteTime -Descending | Select-Object -First 1)
}

function Save-ClipboardBackup {
  $backup = @{ kind = 'empty'; data = $null }
  for ($try = 0; $try -lt 3; $try++) {
    try {
      if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
        $list = [System.Windows.Forms.Clipboard]::GetFileDropList()
        if ($null -ne $list -and $list.Count -gt 0) {
          $arr = New-Object string[] $list.Count
          $list.CopyTo($arr, 0)
          $backup.kind = 'files'
          $backup.data = $arr
        }
      } elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) {
        $img = [System.Windows.Forms.Clipboard]::GetImage()
        if ($null -ne $img) {
          try {
            $backup.kind = 'image'
            $backup.data = New-Object System.Drawing.Bitmap($img)
          } finally {
            $img.Dispose()
          }
        }
      } elseif ([System.Windows.Forms.Clipboard]::ContainsText([System.Windows.Forms.TextDataFormat]::UnicodeText)) {
        $backup.kind = 'text'
        $backup.data = [System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::UnicodeText)
      }
      break
    } catch {
      Start-Sleep -Milliseconds 45
    }
  }
  return $backup
}

function Restore-ClipboardBackup {
  param($Backup)
  if ($null -eq $Backup) { return }
  try {
    for ($try = 0; $try -lt 3; $try++) {
      try {
        if ($Backup.kind -eq 'files' -and $null -ne $Backup.data -and $Backup.data.Length -gt 0) {
          $sc = New-Object System.Collections.Specialized.StringCollection
          [void]$sc.AddRange($Backup.data)
          [System.Windows.Forms.Clipboard]::SetFileDropList($sc)
        } elseif ($Backup.kind -eq 'image' -and $null -ne $Backup.data) {
          [System.Windows.Forms.Clipboard]::SetImage($Backup.data)
        } elseif ($Backup.kind -eq 'text' -and $null -ne $Backup.data) {
          [System.Windows.Forms.Clipboard]::SetText([string]$Backup.data, [System.Windows.Forms.TextDataFormat]::UnicodeText)
        } else {
          [System.Windows.Forms.Clipboard]::Clear()
        }
        break
      } catch {
        Start-Sleep -Milliseconds 45
      }
    }
  } finally {
    if ($Backup.kind -eq 'image' -and $null -ne $Backup.data) {
      try { $Backup.data.Dispose() } catch {}
    }
  }
}

function Invoke-ClipboardClear {
  for ($try = 0; $try -lt 3; $try++) {
    try {
      [System.Windows.Forms.Clipboard]::Clear()
      return $true
    } catch {
      Start-Sleep -Milliseconds 40
    }
  }
  return $false
}

function Get-WeChatAllPopupRoots {
  param(
    $HostWin,
    [switch]$IncludeDialogs
  )
  $out = New-Object System.Collections.Generic.List[object]
  $seen = New-Object 'System.Collections.Generic.HashSet[long]'
  if ($null -ne $HostWin -and $null -ne $HostWin.Element) {
    try {
      $childCond = New-Object System.Windows.Automation.OrCondition(
        (New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Window
        )),
        (New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Menu
        ))
      )
      $kids = $HostWin.Element.FindAll([System.Windows.Automation.TreeScope]::Children, $childCond)
      for ($i = 0; $i -lt $kids.Count; $i++) {
        $el = $kids.Item($i)
        try {
          $cls = [string]$el.Current.ClassName
          $ct = $el.Current.ControlType.ProgrammaticName
          $isMenu = ($ct -eq 'ControlType.Menu') -or ($cls -match 'Menu')
          $isDialog = ($cls -match 'Dialog|Popup|MessageBox') -or ($ct -eq 'ControlType.Window' -and -not $isMenu)
          if (-not $isMenu -and (-not $IncludeDialogs -or -not $isDialog)) { continue }
          $hwnd = [IntPtr]$el.Current.NativeWindowHandle
          $hInt = $hwnd.ToInt64()
          if ($hInt -ne 0 -and $hInt -eq $HostWin.HwndInt) { continue }
          if ($hInt -ne 0 -and -not [WxNative]::IsWindowVisible($hwnd)) { continue }
          $r = $el.Current.BoundingRectangle
          if ($r.IsEmpty -or [double]::IsInfinity($r.Width) -or $r.Width -lt 40 -or $r.Height -lt 24) { continue }
          if ($hInt -ne 0 -and -not $seen.Add($hInt)) { continue }
          $out.Add([pscustomobject]@{
            Element = $el
            Hwnd = $hwnd
            HwndInt = if ($hInt -eq 0) { -1L - $i } else { $hInt }
            ControlType = $ct
            ClassName = $cls
            Name = [string]$el.Current.Name
            Rect = $r
            IsMenu = $isMenu
          }) | Out-Null
        } catch {}
      }
    } catch {}
  }
  $procs = Get-WeChatProcesses
  if ($procs.Count -eq 0) { return $out.ToArray() }
  $pidConds = New-Object System.Collections.Generic.List[System.Windows.Automation.Condition]
  foreach ($pr in $procs) {
    $pidConds.Add((New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
      [int]$pr.Id
    ))) | Out-Null
  }
  $procCond = if ($pidConds.Count -eq 1) {
    $pidConds[0]
  } else {
    New-Object System.Windows.Automation.OrCondition($pidConds.ToArray())
  }
  try {
    $children = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $procCond)
    for ($i = 0; $i -lt $children.Count; $i++) {
      $el = $children.Item($i)
      try {
        $hwnd = [IntPtr]$el.Current.NativeWindowHandle
        $hInt = $hwnd.ToInt64()
        if ($null -ne $HostWin -and $hInt -eq $HostWin.HwndInt) { continue }
        if ($hInt -ne 0 -and -not [WxNative]::IsWindowVisible($hwnd)) { continue }
        $r = $el.Current.BoundingRectangle
        if ($r.IsEmpty -or [double]::IsInfinity($r.Width) -or $r.Width -lt 40 -or $r.Height -lt 24) { continue }
        if ($hInt -ne 0 -and -not $seen.Add($hInt)) { continue }
        $cls = [string]$el.Current.ClassName
        $ct = $el.Current.ControlType.ProgrammaticName
        $out.Add([pscustomobject]@{
          Element = $el
          Hwnd = $hwnd
          HwndInt = $hInt
          ControlType = $ct
          ClassName = $cls
          Name = [string]$el.Current.Name
          Rect = $r
          IsMenu = ($ct -eq 'ControlType.Menu') -or ($cls -match 'Menu')
        }) | Out-Null
      } catch {}
    }
  } catch {}
  return $out.ToArray()
}

function Close-WeChatChildDialogs {
  param(
    $HostWin,
    [System.Collections.Generic.HashSet[long]]$BeforeHwnds
  )
  try {
    $cur = @(Get-WeChatAllPopupRoots -HostWin $HostWin -IncludeDialogs)
    foreach ($pw in $cur) {
      if ($pw.HwndInt -gt 0 -and $null -ne $BeforeHwnds -and $BeforeHwnds.Contains($pw.HwndInt)) { continue }
      if ($pw.ClassName -match 'MainWindow|RecordDetailWindow') { continue }
      Close-WeChatPopupWindow -Win $pw
    }
  } catch {}
}

function Wait-WeChatContextMenuAndClick {
  param(
    [System.Collections.Generic.HashSet[long]]$BeforeWins,
    [string]$Pattern,
    [int]$WaitMs = 560,
    $HostWin = $null,
    [switch]$IncludeDialogs
  )
  $cond = New-Object System.Windows.Automation.OrCondition(
    (New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::MenuItem
    )),
    (New-Object System.Windows.Automation.OrCondition(
      (New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::ListItem
      )),
      (New-Object System.Windows.Automation.OrCondition(
        (New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Button
        )),
        (New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Text
        ))
      ))
    ))
  )
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $WaitMs) {
    Start-Sleep -Milliseconds 75
    try {
      $allPopups = @(Get-WeChatAllPopupRoots -HostWin $HostWin -IncludeDialogs:$IncludeDialogs)
      $menuWins = @($allPopups | Where-Object {
        ($_.HwndInt -lt 0) -or
        $_.IsMenu -or
        (-not $BeforeWins.Contains($_.HwndInt))
      })
      if ($menuWins.Count -eq 0) { continue }
      $sawAnyNamedItem = $false
      foreach ($mw in $menuWins) {
        if ($null -ne $HostWin -and $mw.HwndInt -eq $HostWin.HwndInt) { continue }
        $items = $mw.Element.FindAll([System.Windows.Automation.TreeScope]::Subtree, $cond)
        for ($mi = 0; $mi -lt $items.Count; $mi++) {
          $mEl = $items.Item($mi)
          $mName = ([string]$mEl.Current.Name).Trim()
          if ($mName) { $sawAnyNamedItem = $true }
          if ($mName -match $Pattern) {
            $mr = $mEl.Current.BoundingRectangle
            if (-not $mr.IsEmpty -and -not [double]::IsInfinity($mr.Width) -and $mr.Width -gt 4 -and $mr.Height -gt 4) {
              [WxNative]::ClickAt([int]($mr.Left + $mr.Width * 0.5), [int]($mr.Top + $mr.Height * 0.5), $false)
              return $true
            }
          }
        }
      }
      if ($sawAnyNamedItem -and $sw.ElapsedMilliseconds -ge 200) { break }
    } catch {}
  }
  return $false
}

function Get-SafeUniqueInboxPath {
  param(
    [string]$FileName,
    [string]$FallbackExt = ''
  )
  $raw = [System.IO.Path]::GetFileName([string]$FileName).Trim()
  $raw = [regex]::Replace($raw, '[<>:"/\\|?*\x00-\x1F]', '_')
  if ([string]::IsNullOrWhiteSpace($raw) -or $raw -eq '.' -or $raw -eq '..') {
    $raw = "wechat-media-$(Get-Date -Format 'HHmmss')$FallbackExt"
  }
  $ext = [System.IO.Path]::GetExtension($raw)
  $stem = [System.IO.Path]::GetFileNameWithoutExtension($raw)
  if ([string]::IsNullOrWhiteSpace($ext) -and $FallbackExt) { $ext = $FallbackExt }
  if ($stem.Length -gt 80) { $stem = $stem.Substring(0, 80).TrimEnd(' ', '.') }
  if ([string]::IsNullOrWhiteSpace($stem)) { $stem = "wechat-media-$(Get-Date -Format 'HHmmss')" }
  $candidate = Join-Path $InboxDir "$stem$ext"
  $idx = 2
  while (Test-Path -LiteralPath $candidate) {
    $candidate = Join-Path $InboxDir "${stem}_${idx}${ext}"
    $idx++
  }
  return $candidate
}

function Read-ListItemCurrentText {
  param([System.Windows.Automation.AutomationElement]$Element)
  if ($null -eq $Element) { return '' }
  try {
    $nm = ([string]$Element.Current.Name).Trim()
    $lns = Extract-ElementLines -RootElement $Element -MaxNodes 40 -MaxDepth 6
    $joined = ($lns -join ' ').Trim()
    if ($joined) { return "$nm $joined".Trim() }
    return $nm
  } catch {
    return ''
  }
}

function Find-MediaCardClickPoint {
  param(
    $ListItem,
    $WinRect,
    [ValidateSet('video', 'image', 'file')]
    [string]$MediaType = 'video',
    [switch]$PreferDownloadButton,
    [switch]$RightAligned
  )
  $vr = $ListItem.Rect
  $safeTop = $WinRect.Top + 56
  $safeBot = $WinRect.Bottom - 12
  try {
    $btnCond = New-Object System.Windows.Automation.OrCondition(
      (New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Button
      )),
      (New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Image
      ))
    )
    $subs = $ListItem.Element.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    $bestArea = 0.0
    $bestPt = $null
    for ($i = 0; $i -lt $subs.Count; $i++) {
      $el = $subs.Item($i)
      $er = $el.Current.BoundingRectangle
      if ($er.IsEmpty -or [double]::IsInfinity($er.Width) -or [double]::IsInfinity($er.Height)) { continue }
      $nm = ([string]$el.Current.Name).Trim()
      if ($PreferDownloadButton -and $MediaType -eq 'video' -and $nm -match '^(?:下载|下载视频|Download|下载\s*\d{1,2}:\d{2})$') {
        if ($er.Width -ge 12 -and $er.Height -ge 12 -and $er.Top -ge ($WinRect.Top + 48) -and $er.Bottom -le ($WinRect.Bottom - 4)) {
          return @([int]($er.Left + $er.Width * 0.5), [int]($er.Top + $er.Height * 0.5))
        }
      }
      # 跳过聊天头像小方框，避免右键点中头像弹出个人菜单（兼容 125%+ DPI）
      $isLeftAvatar = (-not $RightAligned) -and $er.Width -le 60 -and $er.Height -le 60 -and $er.Left -le ($vr.Left + 78)
      $isRightAvatar = $RightAligned -and $er.Width -le 60 -and $er.Height -le 60 -and $er.Right -ge ($vr.Right - 78)
      if ($isLeftAvatar -or $isRightAvatar) { continue }
      $vTop = [Math]::Max($er.Top, $safeTop)
      $vBot = [Math]::Min($er.Bottom, $safeBot)
      $vLeft = [Math]::Max($er.Left, $WinRect.Left + 10)
      $vRight = [Math]::Min($er.Right, $WinRect.Right - 10)
      $vW = $vRight - $vLeft
      $vH = $vBot - $vTop
      if ($vW -ge 44 -and $vH -ge 44 -and $er.Width -lt ($vr.Width * 0.96)) {
        $area = $vW * $vH
        if ($area -gt $bestArea) {
          $bestArea = $area
          $bestPt = @([int](($vLeft + $vRight) * 0.5), [int](($vTop + $vBot) * 0.5))
        }
      }
    }
    if ($null -ne $bestPt) { return $bestPt }
  } catch {}

  $cx = if ($MediaType -eq 'file') {
    if ($RightAligned) {
      [int]($vr.Right - [Math]::Min(180, [Math]::Max(86, $vr.Width * 0.28)))
    } else {
      [int]($vr.Left + [Math]::Min(180, [Math]::Max(86, $vr.Width * 0.34)))
    }
  } else {
    if ($RightAligned) {
      [int]($vr.Right - [Math]::Min(155, [Math]::Max(95, $vr.Width * 0.28)))
    } else {
      [int]($vr.Left + [Math]::Min(155, [Math]::Max(95, $vr.Width * 0.28)))
    }
  }
  $visTop = [Math]::Max($vr.Top, $safeTop)
  $visBot = [Math]::Min($vr.Bottom, $safeBot)
  $cy = [int](($visTop + $visBot) * 0.5)
  return @($cx, $cy)
}

function Try-CopyCardViaClipboard {
  param(
    $HostWin,
    [int]$ClickX,
    [int]$ClickY,
    [ValidateSet('video', 'image', 'file')]
    [string]$MediaType,
    [string]$LabelHint = ''
  )
  if (-not (Ensure-InboxDir)) { return @{ status = 'no_inbox' } }
  $beforeWins = New-Object 'System.Collections.Generic.HashSet[long]'
  foreach ($w in (Get-WeChatAllPopupRoots -HostWin $HostWin)) { if ($w.HwndInt -gt 0) { [void]$beforeWins.Add($w.HwndInt) } }
  [void](Invoke-ClipboardClear)
  [WxNative]::ForceForeground($HostWin.Hwnd)
  [WxNative]::RightClickAt($ClickX, $ClickY)

  $clicked = Wait-WeChatContextMenuAndClick -BeforeWins $beforeWins -Pattern '^(?:复制|Copy)$' -WaitMs 560 -HostWin $HostWin
  if (-not $clicked) {
    [WxNative]::PressEscape()
    Start-Sleep -Milliseconds 110
    return @{ status = 'no_menu' }
  }

  $waitLimitMs = if ($MediaType -eq 'image') { 1600 } else { 2600 }
  $fallbackExt = if ($MediaType -eq 'video') { '.mp4' } elseif ($MediaType -eq 'image') { '.png' } else { '' }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $waitLimitMs) {
    Start-Sleep -Milliseconds 85
    try {
      if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
        $dropList = [System.Windows.Forms.Clipboard]::GetFileDropList()
        if ($null -ne $dropList -and $dropList.Count -gt 0) {
          $copiedAny = $null
          $sawDup = $false
          $sawLarge = $false
          foreach ($src in $dropList) {
            $srcPath = [string]$src
            if ([string]::IsNullOrWhiteSpace($srcPath) -or -not (Test-Path -LiteralPath $srcPath -PathType Leaf)) { continue }
            $fi = Get-Item -LiteralPath $srcPath -ErrorAction SilentlyContinue
            if ($null -eq $fi -or $fi.Length -le 0) { continue }
            if ($fi.Name -match '\.(?:tmp|part|crdownload|downloading|lnk|db|db-wal|db-shm|ini)$') { continue }
            if ($fi.Length -gt 47185920) {
              $mbStr = "$([Math]::Round($fi.Length / 1048576.0, 1))MB"
              $tag = if ($MediaType -eq 'video' -and $LabelHint) { "视频($LabelHint, $mbStr)" } else { "$($fi.Name) ($mbStr)" }
              if (-not $script:SkippedLargeFiles.Contains($tag)) {
                $script:SkippedLargeFiles.Add($tag) | Out-Null
              }
              $sawLarge = $true
              continue
            }
            $hash = Get-FileSha256 -Path $fi.FullName
            if ($hash -and $script:SeenContentHashes.Contains($hash)) {
              $sawDup = $true
              continue
            }
            $targetFileName = $fi.Name
            $baseNoExt = [System.IO.Path]::GetFileNameWithoutExtension($targetFileName)
            if ($MediaType -eq 'video' -and ($baseNoExt -match '^\d{1,3}$')) {
              $extV = [System.IO.Path]::GetExtension($targetFileName)
              if ([string]::IsNullOrWhiteSpace($extV)) { $extV = '.mp4' }
              $durSlug = if ($LabelHint -match '^(\d{1,2}):(\d{2})$') { "-$($Matches[1])m$($Matches[2])s" } else { '' }
              $targetFileName = "wechat-video-$(Get-Date -Format 'HHmmss')$durSlug$extV"
            } elseif ($MediaType -eq 'image' -and ($baseNoExt -match '^\d{1,3}$')) {
              $extI = [System.IO.Path]::GetExtension($targetFileName)
              if ([string]::IsNullOrWhiteSpace($extI)) { $extI = '.jpg' }
              $script:CopiedImgSeq++
              $targetFileName = "wechat-img-$(Get-Date -Format 'HHmmss')-$($script:CopiedImgSeq)$extI"
            }
            $destPath = Get-SafeUniqueInboxPath -FileName $targetFileName -FallbackExt $fallbackExt
            Copy-Item -LiteralPath $fi.FullName -Destination $destPath -Force
            Add-CapturedFile -Path $destPath -Kind 'file' -ContentHash $hash
            $copiedAny = @{ status = 'copied'; path = $destPath; name = [System.IO.Path]::GetFileName($destPath); size = $fi.Length }
          }
          if ($null -ne $copiedAny) { return $copiedAny }
          if ($sawLarge) { return @{ status = 'too_large' } }
          if ($sawDup) { return @{ status = 'duplicate' } }
        }
      } elseif ($MediaType -eq 'image' -and [System.Windows.Forms.Clipboard]::ContainsImage()) {
        $img = [System.Windows.Forms.Clipboard]::GetImage()
        if ($null -ne $img) {
          $bytes = $null
          $w = $img.Width
          $h = $img.Height
          try {
            if ($w -ge 48 -and $h -ge 48) {
              $ms = New-Object System.IO.MemoryStream
              try {
                $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
                $bytes = $ms.ToArray()
              } finally {
                $ms.Dispose()
              }
            }
          } finally {
            $img.Dispose()
          }
          if ($null -ne $bytes -and $bytes.Length -gt 0) {
            $hash = Get-BytesSha256 -Bytes $bytes
            if ($hash -and $script:SeenContentHashes.Contains($hash)) {
              return @{ status = 'duplicate' }
            }
            $script:CopiedImgSeq++
            $destPath = Get-SafeUniqueInboxPath -FileName "wechat-img-$(Get-Date -Format 'HHmmss')-$($script:CopiedImgSeq).png" -FallbackExt '.png'
            [System.IO.File]::WriteAllBytes($destPath, $bytes)
            Add-CapturedFile -Path $destPath -Kind 'file' -ContentHash $hash
            return @{ status = 'copied'; path = $destPath; name = [System.IO.Path]::GetFileName($destPath); size = $bytes.Length }
          }
        }
      }
    } catch {}
  }
  return @{ status = 'empty_clip' }
}

function Try-CopyVisibleMediaCards {
  param(
    $HostWin,
    $ListEl,
    $WinRect,
    [double]$MinItemTop = -1e9,
    [switch]$RightAligned
  )
  if ($null -eq $HostWin -or $null -eq $ListEl) { return }
  if ($script:CopyMediaCount -ge $script:MaxCopiedMedia) { return }
  if ($script:RunTimer.Elapsed.TotalSeconds -ge $script:CopyMediaDeadlineSec) { return }

  $visItems = Get-DirectListItems -ListEl $ListEl
  if ($visItems.Count -eq 0) { return }

  $rtCounts = @{}
  foreach ($vi in $visItems) {
    if ($vi.RuntimeKey) {
      $rtCounts[$vi.RuntimeKey] = ([int]$rtCounts[$vi.RuntimeKey]) + 1
    }
  }

  $extPattern = '([^\r\n\[\]<>:"/\\|?*]{1,120}\.(?:pptx?|docx?|xlsx?|pdf|zip|rar|7z|tar|gz|csv|txt|md|json|xml|html?|mp4|mov|mkv|avi|webm|m4v|mp3|m4a|wav|aac|flac|ogg))'
  $videoTargets = New-Object System.Collections.Generic.List[object]
  $fileTargets = New-Object System.Collections.Generic.List[object]
  $imageTargets = New-Object System.Collections.Generic.List[object]
  $fallbackSeq = @{}

  foreach ($vi in $visItems) {
    $vt = ([string]$vi.Text).Trim()
    if ([string]::IsNullOrWhiteSpace($vt)) { continue }
    if ($vt -match '聊天记录|Chat History|已过期|已被清理|文件已失效|视频已过期|动画表情') { continue }

    $vr = $vi.Rect
    if ($vr.Top -lt $MinItemTop) { continue }
    $visH = [Math]::Min($vr.Bottom, $WinRect.Bottom - 8) - [Math]::Max($vr.Top, $WinRect.Top + 54)
    $hasUniqueRt = ($vi.RuntimeKey -and $rtCounts[$vi.RuntimeKey] -eq 1)
    $normTxt = Normalize-WeChatLineForOverlap $vt

    $isUndownloadedVid = ($vt -match '(?:^|\s)视频\s*(?:未)?下载(?:\s*\d{1,2}:\d{2})?|\[视频\].*(?:未下载|下载)')
    $vidMatch = [regex]::Match($vt, '(?:^|\s)视频\s*(?:播放\s*)?(\d{1,2}:\d{2})(?:\s|$)')
    $isVideo = (-not $isUndownloadedVid) -and ($vidMatch.Success -or ($vt -match '(?m)^(?:视频|\[视频\])(?:\s+\d{4}年|\s*\d{1,2}:\d{2}|\s*$)'))
    if ($isVideo) {
      if ($visH -lt 58) { continue }
      $durLabel = if ($vidMatch.Success) { $vidMatch.Groups[1].Value } else { '' }
      $baseKey = if ($hasUniqueRt) { "video|rt|$($vi.RuntimeKey)" } else { $k = "video|txt|$normTxt"; $fallbackSeq[$k] = ([int]$fallbackSeq[$k]) + 1; "$k#$($fallbackSeq[$k])" }
      if ($script:CopiedCardKeys.Contains($baseKey)) { continue }
      $videoTargets.Add([pscustomobject]@{ Item = $vi; MediaType = 'video'; Key = $baseKey; Label = if ($durLabel) { "视频（$durLabel）" } else { '视频' }; Hint = $durLabel }) | Out-Null
      continue
    }

    $fm = [regex]::Match($vt, $extPattern, 'IgnoreCase')
    if ($fm.Success -and $vt -notmatch '未下载|下载中|接收中|正在下载|正在接收') {
      if ($visH -lt 36) { continue }
      $fileName = ([regex]::Replace($fm.Groups[1].Value.Trim(), '^(?:文件|图片|视频|音频)\s*', '')).Trim()
      if ($fileName.Length -lt 3) { continue }
      $expectedMb = -1.0
      $sizeLabel = ''
      $sm = [regex]::Match($vt, '(?i)\b(\d+(?:\.\d+)?)\s*([KMG])B?\b')
      if ($sm.Success) {
        $val = [double]$sm.Groups[1].Value
        $unit = $sm.Groups[2].Value.ToUpperInvariant()
        $expectedMb = if ($unit -eq 'G') { $val * 1024.0 } elseif ($unit -eq 'M') { $val } else { $val / 1024.0 }
        $sizeLabel = "$($sm.Groups[1].Value)$unit"
      }
      $baseKey = if ($hasUniqueRt) { "file|rt|$($vi.RuntimeKey)" } else { "file|name|$fileName|$sizeLabel" }
      if ($script:CopiedCardKeys.Contains($baseKey)) { continue }
      if ($expectedMb -gt 45.0) {
        [void]$script:CopiedCardKeys.Add($baseKey)
        $tag = "$fileName ($sizeLabel)"
        if (-not $script:SkippedLargeFiles.Contains($tag)) { $script:SkippedLargeFiles.Add($tag) | Out-Null }
        continue
      }
      if ($script:CopiedFileNames.Contains($fileName) -or $null -ne (Find-MatchingLocalFileInfo -FileName $fileName -ExpectedMb $expectedMb)) {
        [void]$script:CopiedCardKeys.Add($baseKey)
        continue
      }
      $shortName = if ($fileName.Length -gt 24) { "$($fileName.Substring(0, 24))…" } else { $fileName }
      $fileTargets.Add([pscustomobject]@{ Item = $vi; MediaType = 'file'; Key = $baseKey; Label = "附件：$shortName"; Hint = $fileName }) | Out-Null
      continue
    }

    $isImage = (-not $fm.Success) -and ($vt -match '(?m)^(?:\[图片\]|图片)(?:\s+\d{4}年|\s+\d{1,2}:\d{2}|\s*$)')
    if ($isImage) {
      if ($visH -lt 58) { continue }
      $baseKey = if ($hasUniqueRt) { "image|rt|$($vi.RuntimeKey)" } else { $k = "image|txt|$normTxt"; $fallbackSeq[$k] = ([int]$fallbackSeq[$k]) + 1; "$k#$($fallbackSeq[$k])" }
      if ($script:CopiedCardKeys.Contains($baseKey)) { continue }
      $imageTargets.Add([pscustomobject]@{ Item = $vi; MediaType = 'image'; Key = $baseKey; Label = '图片原图'; Hint = '' }) | Out-Null
    }
  }

  $ordered = New-Object System.Collections.Generic.List[object]
  foreach ($t in $videoTargets) { $ordered.Add($t) | Out-Null }
  foreach ($t in $fileTargets) { $ordered.Add($t) | Out-Null }
  foreach ($t in $imageTargets) { $ordered.Add($t) | Out-Null }
  if ($ordered.Count -eq 0) { return }

  $clipBackup = Save-ClipboardBackup
  try {
    foreach ($t in $ordered) {
      if ($script:CopyMediaCount -ge $script:MaxCopiedMedia) { break }
      if ($script:RunTimer.Elapsed.TotalSeconds -ge $script:CopyMediaDeadlineSec) { break }
      if (-not $script:CopiedCardKeys.Add($t.Key)) { continue }
      $pt = Find-MediaCardClickPoint -ListItem $t.Item -WinRect $WinRect -MediaType $t.MediaType -RightAligned:$RightAligned
      Emit-Progress -Pct ([Math]::Min(90, 74 + $script:CopyMediaCount * 2)) -Label "正在提取微信$($t.Label)…"
      $res = Try-CopyCardViaClipboard -HostWin $HostWin -ClickX $pt[0] -ClickY $pt[1] -MediaType $t.MediaType -LabelHint $t.Hint
      if ($res.status -eq 'copied') {
        $script:CopyMediaCount++
      } elseif ($res.status -eq 'no_menu' -or $res.status -eq 'empty_clip') {
        # 当前位置露出不全时允许下一页再试一次
        $vr = $t.Item.Rect
        if ($vr.Top -lt ($WinRect.Top + 54) -or $vr.Bottom -gt ($WinRect.Bottom - 10)) {
          [void]$script:CopiedCardKeys.Remove($t.Key)
        }
      }
    }
  } finally {
    Restore-ClipboardBackup -Backup $clipBackup
  }
}

function Find-VideoCardClickPoint {
  param(
    $ListItem,
    $WinRect,
    [switch]$RightAligned
  )
  return (Find-MediaCardClickPoint -ListItem $ListItem -WinRect $WinRect -MediaType 'video' -PreferDownloadButton -RightAligned:$RightAligned)
}

function Try-DownloadMissingFileCards {
  param(
    $HostWin,
    $ListEl,
    $WinRect,
    [double]$MinItemTop = -1e9,
    [switch]$RightAligned
  )
  if ($null -eq $HostWin -or $null -eq $ListEl) { return }
  if ($script:AutoDownloadCount -ge $script:MaxAutoDownloads) { return }
  if ($script:RunTimer.Elapsed.TotalSeconds -ge $script:AutoDownloadDeadlineSec) { return }

  $visItems = Get-DirectListItems -ListEl $ListEl
  $extPattern = '([^\r\n\[\]<>:"/\\|?*]{1,120}\.(?:pptx?|docx?|xlsx?|pdf|zip|rar|7z|tar|gz|csv|txt|md|json|xml|html?|mp4|mov|mkv|avi|webm|m4v|mp3|m4a|wav|aac|flac|ogg))'
  foreach ($vi in $visItems) {
    if ($script:AutoDownloadCount -ge $script:MaxAutoDownloads) { break }
    if ($script:RunTimer.Elapsed.TotalSeconds -ge $script:AutoDownloadDeadlineSec) { break }
    if ($vi.Rect.Top -lt $MinItemTop) { continue }
    $vt = [string]$vi.Text
    if ($vt -match '聊天记录|Chat History|已过期|已被清理|文件已失效|视频已过期') { continue }

    # 微信 4.2 未下载视频卡片 UIA 文本形如「视频 下载0:58 2026年12月9日 20:06」，无「未下载」与扩展名
    $vidMatch = [regex]::Match($vt, '(?:^|\s)视频\s*(?:未)?下载\s*(\d{1,2}:\d{2})?')
    $isUndownloadedVideo = $vidMatch.Success -or ($vt -match '\[视频\].*(?:未下载|下载)')
    if ($isUndownloadedVideo) {
      $vr = $vi.Rect
      $visH = [Math]::Min($vr.Bottom, $WinRect.Bottom - 6) - [Math]::Max($vr.Top, $WinRect.Top + 52)
      if ($visH -lt 54) { continue }
      $durLabel = if ($vidMatch.Success -and $vidMatch.Groups[1].Value) { $vidMatch.Groups[1].Value } else { '未知时长' }
      $vidKey = "video|$durLabel|$([regex]::Replace($vt, '\s+', ' ').Trim())"
      if (-not $script:AttemptedDownloadKeys.Add($vidKey)) { continue }

      $pt = Find-VideoCardClickPoint -ListItem $vi -WinRect $WinRect -RightAligned:$RightAligned
      $cx = $pt[0]
      $cy = $pt[1]
      $script:AutoDownloadCount++
      Emit-Progress -Pct ([Math]::Min(89, 70 + $script:AutoDownloadCount * 8)) -Label "检测到未下载视频（$durLabel），正在让电脑微信下载…"

      $beforeVideos = Get-WeChatVideoFilesMap
      $startedAt = (Get-Date).AddSeconds(-2)
      $beforeWins = New-Object 'System.Collections.Generic.HashSet[long]'
      foreach ($w in (Get-WeChatTopWindows)) { [void]$beforeWins.Add($w.HwndInt) }

      $downloadedVid = $null
      try {
        $triggeredViaMenu = $false
        $cardReadyByText = $false
        $beforeMenuHwnds = New-Object 'System.Collections.Generic.HashSet[long]'
        foreach ($w in (Get-WeChatAllPopupRoots -HostWin $HostWin)) { if ($w.HwndInt -gt 0) { [void]$beforeMenuHwnds.Add($w.HwndInt) } }
        [WxNative]::ForceForeground($HostWin.Hwnd)
        [WxNative]::RightClickAt($cx, $cy)
        $triggeredViaMenu = Wait-WeChatContextMenuAndClick -BeforeWins $beforeMenuHwnds -Pattern '^(?:下载|下载视频|接收|Download)$' -WaitMs 560 -HostWin $HostWin

        if (-not $triggeredViaMenu) {
          [WxNative]::PressEscape()
          Start-Sleep -Milliseconds 140
          [WxNative]::ForceForeground($HostWin.Hwnd)
          [WxNative]::ClickAt($cx, $cy, $false)
          [void](Wait-WeChatContextMenuAndClick -BeforeWins $beforeMenuHwnds -Pattern '^(?:接收视频|接收文件|接收|下载视频|下载|Download)$' -WaitMs 700 -HostWin $HostWin -IncludeDialogs)
        }

        $maxWaitSec = [Math]::Min(16.0, [Math]::Max(4.0, ($script:AutoDownloadDeadlineSec + 2) - $script:RunTimer.Elapsed.TotalSeconds))
        $waitSw = [System.Diagnostics.Stopwatch]::StartNew()
        $lastPath = ''
        $lastLen = -1L
        $stableHits = 0
        while ($waitSw.Elapsed.TotalSeconds -lt $maxWaitSec) {
          Start-Sleep -Milliseconds 550
          $hit = Find-NewDownloadedVideoInfo -BeforeMap $beforeVideos -StartedAt $startedAt
          if ($null -ne $hit) {
            if ($hit.FullName -eq $lastPath -and $hit.Length -eq $lastLen -and $hit.Length -gt 0) {
              $stableHits++
              if ($stableHits -ge 2) {
                $downloadedVid = $hit
                break
              }
            } else {
              $lastPath = $hit.FullName
              $lastLen = $hit.Length
              $stableHits = 0
            }
          }
          $curTxt = Read-ListItemCurrentText -Element $vi.Element
          if ($curTxt -and $curTxt -match '视频' -and $curTxt -notmatch '(?:^|\s)视频\s+(?:未)?下载|下载中|接收中|正在下载|正在接收|\[视频\].*(?:未下载|下载)') {
            $cardReadyByText = $true
            Start-Sleep -Milliseconds 450
            break
          }
        }
      } finally {
        # 关闭因触发视频下载而弹出的微信视频播放/预览或确认窗口
        Close-WeChatChildDialogs -HostWin $HostWin -BeforeHwnds $beforeMenuHwnds
        try {
          $extraWins = Get-WeChatTopWindows | Where-Object { -not $beforeWins.Contains($_.HwndInt) }
          foreach ($ew in $extraWins) {
            Close-WeChatPopupWindow -Win $ew
          }
        } catch {}
        [WxNative]::ForceForeground($HostWin.Hwnd)
        Start-Sleep -Milliseconds 180
      }

      if ($null -ne $downloadedVid) {
        if ($vi.RuntimeKey) { [void]$script:CopiedCardKeys.Add("video|rt|$($vi.RuntimeKey)") }
        if ($downloadedVid.Length -gt 47185920) {
          $mbStr = "$([Math]::Round($downloadedVid.Length / 1048576.0, 1))MB"
          $script:SkippedLargeFiles.Add("视频($durLabel, $mbStr)") | Out-Null
        } else {
          Add-CapturedFile -Path $downloadedVid.FullName -Kind 'file'
        }
      } else {
        $copiedOk = $false
        if ($script:RunTimer.Elapsed.TotalSeconds -lt $script:CopyMediaDeadlineSec) {
          $clipBackup = Save-ClipboardBackup
          try {
            Emit-Progress -Pct 89 -Label "视频（$durLabel）已下载，正在提取原件…"
            $copyPt = Find-MediaCardClickPoint -ListItem $vi -WinRect $WinRect -MediaType 'video' -RightAligned:$RightAligned
            $copyRes = Try-CopyCardViaClipboard -HostWin $HostWin -ClickX $copyPt[0] -ClickY $copyPt[1] -MediaType 'video' -LabelHint $durLabel
            if ($copyRes.status -in @('copied', 'duplicate', 'too_large')) {
              $copiedOk = $true
              if ($copyRes.status -eq 'copied') { $script:CopyMediaCount++ }
              if ($vi.RuntimeKey) { [void]$script:CopiedCardKeys.Add("video|rt|$($vi.RuntimeKey)") }
            }
          } finally {
            Restore-ClipboardBackup -Backup $clipBackup
          }
        }
        if (-not $copiedOk) {
          $script:PendingDownloadNames.Add("视频($durLabel)") | Out-Null
        }
      }
      continue
    }

    if ($vt -notmatch '未下载') { continue }
    $fm = [regex]::Match($vt, $extPattern, 'IgnoreCase')
    if (-not $fm.Success) { continue }
    $fileName = ([regex]::Replace($fm.Groups[1].Value.Trim(), '^(?:文件|图片|视频|音频)\s*', '')).Trim()
    if ($fileName.Length -lt 3) { continue }

    $expectedMb = -1.0
    $sizeLabel = ''
    $sm = [regex]::Match($vt, '(?i)\b(\d+(?:\.\d+)?)\s*([KMG])B?\b')
    if ($sm.Success) {
      $val = [double]$sm.Groups[1].Value
      $unit = $sm.Groups[2].Value.ToUpperInvariant()
      $expectedMb = if ($unit -eq 'G') { $val * 1024.0 } elseif ($unit -eq 'M') { $val } else { $val / 1024.0 }
      $sizeLabel = "$($sm.Groups[1].Value)$unit"
    }

    $dedupeKey = "$fileName|$sizeLabel"
    if (-not $script:AttemptedDownloadKeys.Add($dedupeKey)) { continue }

    if ($expectedMb -gt 45.0) {
      $script:SkippedLargeFiles.Add("$fileName ($sizeLabel)") | Out-Null
      continue
    }

    # 本地接收目录已有同名且体积一致的原件时直接复用，不重复触发点击
    if ($null -ne (Find-MatchingLocalFileInfo -FileName $fileName -ExpectedMb $expectedMb)) {
      continue
    }

    $vr = $vi.Rect
    if ($vr.Top -lt ($WinRect.Top + 56) -or $vr.Bottom -gt ($WinRect.Bottom - 16) -or $vr.Height -lt 36) {
      [void]$script:AttemptedDownloadKeys.Remove($dedupeKey)
      continue
    }

    $cx = if ($RightAligned) {
      [int]($vr.Right - [Math]::Min(180, [Math]::Max(86, $vr.Width * 0.28)))
    } else {
      [int]($vr.Left + [Math]::Min(180, [Math]::Max(86, $vr.Width * 0.34)))
    }
    $cy = [int]($vr.Top + $vr.Height * 0.5)
    $shortName = if ($fileName.Length -gt 24) { "$($fileName.Substring(0, 24))…" } else { $fileName }
    $script:AutoDownloadCount++
    Emit-Progress -Pct ([Math]::Min(89, 70 + $script:AutoDownloadCount * 8)) -Label "检测到未下载附件，正在让电脑微信下载：$shortName…"

    $startedAt = (Get-Date).AddSeconds(-2)
    $beforeWins = New-Object 'System.Collections.Generic.HashSet[long]'
    foreach ($w in (Get-WeChatTopWindows)) { [void]$beforeWins.Add($w.HwndInt) }

    # 优先右键选择「下载/接收」菜单项；若未提供则左键点开并在微信 4.2 确认弹窗中自动点击「接收文件」
    $triggeredViaMenu = $false
    $beforeDocMenus = New-Object 'System.Collections.Generic.HashSet[long]'
    foreach ($w in (Get-WeChatAllPopupRoots -HostWin $HostWin -IncludeDialogs)) { if ($w.HwndInt -gt 0) { [void]$beforeDocMenus.Add($w.HwndInt) } }
    $downloaded = $false
    try {
      [WxNative]::ForceForeground($HostWin.Hwnd)
      [WxNative]::RightClickAt($cx, $cy)
      $triggeredViaMenu = Wait-WeChatContextMenuAndClick -BeforeWins $beforeDocMenus -Pattern '^(?:下载|下载文件|接收|接收文件|Download)$' -WaitMs 560 -HostWin $HostWin

      if (-not $triggeredViaMenu) {
        [WxNative]::PressEscape()
        Start-Sleep -Milliseconds 140
        [WxNative]::ForceForeground($HostWin.Hwnd)
        [WxNative]::ClickAt($cx, $cy, $false)
        [void](Wait-WeChatContextMenuAndClick -BeforeWins $beforeDocMenus -Pattern '^(?:接收文件|接收|下载文件|下载|Download)$' -WaitMs 1000 -HostWin $HostWin -IncludeDialogs)
      }

      $maxWaitSec = [Math]::Min(15.0, [Math]::Max(4.0, ($script:AutoDownloadDeadlineSec + 2) - $script:RunTimer.Elapsed.TotalSeconds))
      $waitSw = [System.Diagnostics.Stopwatch]::StartNew()
      $lastLen = -1L
      $stableHits = 0
      while ($waitSw.Elapsed.TotalSeconds -lt $maxWaitSec) {
        Start-Sleep -Milliseconds 500
        $hit = Find-MatchingLocalFileInfo -FileName $fileName -ExpectedMb $expectedMb -MinWriteTime $startedAt
        if ($null -ne $hit) {
          if ($hit.Length -eq $lastLen -and $hit.Length -gt 0) {
            $stableHits++
            if ($stableHits -ge 1) {
              $downloaded = $true
              break
            }
          } else {
            $lastLen = $hit.Length
            $stableHits = 0
          }
        }
        $curDocTxt = Read-ListItemCurrentText -Element $vi.Element
        if ($curDocTxt -and $curDocTxt -notmatch '未下载|下载中|接收中|正在下载|正在接收|等待下载') {
          Start-Sleep -Milliseconds 450
          $hitAfter = Find-MatchingLocalFileInfo -FileName $fileName -ExpectedMb $expectedMb
          if ($null -ne $hitAfter) {
            $downloaded = $true
          }
          break
        }
      }
    } finally {
      Close-WeChatChildDialogs -HostWin $HostWin -BeforeHwnds $beforeDocMenus
      [WxNative]::ForceForeground($HostWin.Hwnd)
      Start-Sleep -Milliseconds 160
    }
    if (-not $downloaded -and $script:RunTimer.Elapsed.TotalSeconds -lt $script:CopyMediaDeadlineSec) {
      $clipBackup = Save-ClipboardBackup
      try {
        $copyRes = Try-CopyCardViaClipboard -HostWin $HostWin -ClickX $cx -ClickY $cy -MediaType 'file' -LabelHint $fileName
        if ($copyRes.status -in @('copied', 'duplicate', 'too_large')) {
          $downloaded = $true
          if ($copyRes.status -eq 'copied') { $script:CopyMediaCount++ }
          if ($vi.RuntimeKey) { [void]$script:CopiedCardKeys.Add("file|rt|$($vi.RuntimeKey)") }
        }
      } finally {
        Restore-ClipboardBackup -Backup $clipBackup
      }
    }
    if (-not $downloaded) {
      $script:PendingDownloadNames.Add($fileName) | Out-Null
    }
    [WxNative]::ForceForeground($HostWin.Hwnd)
    Start-Sleep -Milliseconds 180
  }
}

function Normalize-WeChatLineForOverlap {
  param([string]$Line)
  $s = [regex]::Replace([string]$Line, '\s+', ' ').Trim()
  $s = [regex]::Replace($s, '(^|\s)视频\s+(?:未)?下载(?=\s*\d{1,2}:\d{2}|\s|$)', '$1视频 ')
  $s = [regex]::Replace($s, '\s+(?:未下载|下载中|接收中|正在下载|正在接收)(?=\s|$)', '')
  return [regex]::Replace($s, '\s+', ' ').Trim()
}

function Capture-RecordWindowAllPages {
  param(
    $RecWin,
    [int]$Depth = 1
  )
  [WxNative]::ForceForeground($RecWin.Hwnd)
  Start-Sleep -Milliseconds 680
  $listEl = Find-MessageListControl -RootWindow $RecWin.Element -MinLeftRatio 0.0
  $scrollContainer = if ($listEl) { $listEl } else { $RecWin.Element }
  $wr = [WxNative]::GetPhysicalWindowRect($RecWin.Hwnd)
  $winW = [Math]::Max(200, $wr.Right - $wr.Left)
  $winH = [Math]::Max(200, $wr.Bottom - $wr.Top)
  $scrollX = [int]($wr.Left + $winW * 0.89)
  $scrollY = [int]($wr.Top + $winH * 0.50)

  # 确保回到列表最顶部
  $sp = $null
  $hasScroll = $scrollContainer.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$sp)
  if ($hasScroll -and $sp.Current.VerticallyScrollable) {
    try {
      $sp.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, 0.0)
      Start-Sleep -Milliseconds 260
    } catch {}
  }

  $allLines = New-Object System.Collections.Generic.List[string]
  $seenOrder = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  $prevPageLines = New-Object System.Collections.Generic.List[string]
  $prevPageJoined = ''
  $stagnant = 0
  $shotPrefix = (Get-Date).ToString('HHmmss')
  $pageCap = if ($Depth -gt 1) { [Math]::Min(6, $MaxPages) } else { $MaxPages }

  for ($page = 1; $page -le $pageCap; $page++) {
    if ($Depth -eq 1) {
      $pct = [Math]::Min(82, 48 + ($page * 4))
      Emit-Progress -Pct $pct -Label "正在翻页提取第 $page 页聊天记录…"
    }
    $pageLines = New-Object System.Collections.Generic.List[string]
    if ($null -ne $listEl) {
      $rawVis = Get-DirectListItems -ListEl $listEl
      foreach ($rv in $rawVis) {
        $rvText = ([string]$rv.Text).Trim()
        if ([string]::IsNullOrWhiteSpace($rvText)) { continue }
        foreach ($subLn in ($rvText -split "`n")) {
          $st = $subLn.Trim()
          if ($st.Length -gt 0 -and -not $script:NoiseSet.Contains($st)) {
            $pageLines.Add($st) | Out-Null
          }
        }
      }
    }
    if ($pageLines.Count -eq 0) {
      $pageLines = Extract-ElementLines -RootElement $scrollContainer -MaxNodes 1800 -MaxDepth 16
    }
    $addedThisPage = 0
    $pageJoined = ($pageLines -join "`n")
    $pageNormJoined = (($pageLines | ForEach-Object { Normalize-WeChatLineForOverlap $_ }) -join "`n")
    if ($page -eq 1 -or $prevPageLines.Count -eq 0) {
      foreach ($ln in $pageLines) {
        $allLines.Add($ln) | Out-Null
        [void]$seenOrder.Add($ln)
        $addedThisPage++
      }
    } elseif ($pageNormJoined -cne $prevPageJoined -and $pageLines.Count -gt 0) {
      $maxOverlap = [Math]::Min($prevPageLines.Count, $pageLines.Count)
      $overlap = 0
      for ($ov = $maxOverlap; $ov -ge 1; $ov--) {
        $allMatch = $true
        $baseIdx = $prevPageLines.Count - $ov
        for ($k = 0; $k -lt $ov; $k++) {
          if ((Normalize-WeChatLineForOverlap $prevPageLines[$baseIdx + $k]) -cne (Normalize-WeChatLineForOverlap $pageLines[$k])) {
            $allMatch = $false
            break
          }
        }
        if ($allMatch) { $overlap = $ov; break }
      }
      if ($overlap -gt 0) {
        for ($k = $overlap; $k -lt $pageLines.Count; $k++) {
          $ln = $pageLines[$k]
          $allLines.Add($ln) | Out-Null
          [void]$seenOrder.Add($ln)
          $addedThisPage++
        }
      } else {
        foreach ($ln in $pageLines) {
          $isMediaLine = ($ln -match '^(?:\[(?:图片|视频|语音|动画表情)\]|(?:图片|视频|语音|动画表情)(?:\s|$))')
          if ($isMediaLine -or $seenOrder.Add($ln)) {
            $allLines.Add($ln) | Out-Null
            $addedThisPage++
          }
        }
      }
    }
    $prevPageLines = $pageLines
    $prevPageJoined = $pageNormJoined
    $hasDirectImage = ($pageJoined -match '\[(?:图片|视频|链接|位置|小程序)\]') -or
                      ($pageJoined -match '(?m)^(?:图片|视频|链接|位置|小程序)(?:\s|$)')
    $isOnlyNestedRef = ($Depth -eq 1) -and ($pageJoined -match '聊天记录') -and (-not ($pageJoined -match '(?m)^(?:图片|视频)(?:\s|$)'))
    if ($CaptureScreenshots -and ($hasDirectImage -or $pageLines.Count -eq 0) -and -not $isOnlyNestedRef -and $script:TotalShotCount -lt $MaxScreenshots -and ($addedThisPage -gt 0 -or $page -eq 1)) {
      $script:TotalShotCount++
      Emit-Progress -Pct ([Math]::Min(86, 52 + $script:TotalShotCount * 5)) -Label "正在截取第 $($script:TotalShotCount) 张内嵌图片画面…"
      [WxNative]::ForceForeground($RecWin.Hwnd)
      Start-Sleep -Milliseconds 160
      [void](Save-WindowScreenshot -Hwnd $RecWin.Hwnd -FileName "wechat-record-$shotPrefix-d$Depth-p$($script:TotalShotCount).png")
    }

    # 自动触发本地尚未落盘的「未下载」文件/视频卡片下载（优先复用已有原件，受单次时长上限保护）
    if ($null -ne $listEl -and $pageJoined -match '未下载|(?:^|\s)视频\s+(?:未)?下载|\[视频\].*下载') {
      Try-DownloadMissingFileCards -HostWin $RecWin -ListEl $listEl -WinRect $wr
    }

    # 通过微信官方右键「复制」合规提取已下载视频、未落盘附件与独立图片原图（操作前后自动备份恢复剪贴板）
    if ($null -ne $listEl) {
      Try-CopyVisibleMediaCards -HostWin $RecWin -ListEl $listEl -WinRect $wr
    }

    # 自动展开可见的二级嵌套“聊天记录”子卡片（例如转发里套着的客户原聊天记录与截图）
    if ($Depth -lt $MaxNestedDepth -and $script:NestedOpenedCount -lt $MaxNestedCards -and $null -ne $listEl) {
      $visItems = Get-DirectListItems -ListEl $listEl
      foreach ($vi in $visItems) {
        if ($script:NestedOpenedCount -ge $MaxNestedCards) { break }
        $vt = [string]$vi.Text
        if ($vt -notmatch '聊天记录|Chat History') { continue }
        $normKey = ([regex]::Replace($vt, '\s+', ' ')).Trim()
        if ($normKey.Length -lt 4 -or -not $script:VisitedNestedKeys.Add($normKey)) { continue }
        $vr = $vi.Rect
        if ($vr.Top -lt ($wr.Top + 56) -or $vr.Bottom -gt ($wr.Bottom - 16) -or $vr.Height -lt 36) {
          # 若卡片仅露出半截，撤销已访问标记，滚到下一页完整露出时再点
          [void]$script:VisitedNestedKeys.Remove($normKey)
          continue
        }
        $beforeSub = New-Object 'System.Collections.Generic.HashSet[long]'
        foreach ($w in (Get-WeChatTopWindows)) { [void]$beforeSub.Add($w.HwndInt) }
        $subWin = $null
        $cx = [int]($vr.Left + [Math]::Min(180, [Math]::Max(86, $vr.Width * 0.36)))
        $cy = [int]($vr.Top + $vr.Height * 0.5)
        [WxNative]::ForceForeground($RecWin.Hwnd)
        [WxNative]::ClickAt($cx, $cy, $false)
        for ($sw = 0; $sw -lt 6; $sw++) {
          Start-Sleep -Milliseconds 200
          $subWin = Get-WeChatTopWindows | Where-Object { -not $beforeSub.Contains($_.HwndInt) } | Select-Object -First 1
          if ($null -ne $subWin) { break }
        }
        if ($null -ne $subWin) {
          $script:NestedOpenedCount++
          Emit-Progress -Pct ([Math]::Min(88, 60 + $script:NestedOpenedCount * 7)) -Label "正在展开嵌套记录：$($subWin.Title)…"
          try {
            $subText = Capture-RecordWindowAllPages -RecWin $subWin -Depth ($Depth + 1)
            if ($subText.Length -gt 0) {
              $headerLine = "【嵌套记录：$($subWin.Title)】"
              if ($seenOrder.Add("$headerLine::$($script:NestedOpenedCount)")) {
                $allLines.Add($headerLine) | Out-Null
                $allLines.Add($subText) | Out-Null
                $allLines.Add("【/嵌套记录】") | Out-Null
              }
            }
          } finally {
            Close-WeChatPopupWindow -Win $subWin
            [WxNative]::ForceForeground($RecWin.Hwnd)
            Start-Sleep -Milliseconds 220
          }
        }
      }
    }

    if ($addedThisPage -eq 0 -and $page -gt 1) {
      $stagnant++
      if ($stagnant -ge 2) { break }
    } else {
      $stagnant = 0
    }
    if ($page -eq $pageCap) { break }

    # 先尝试 ScrollPattern；微信 4.2 Qt 列表若汇报百分比无变化则直接用真鼠标滚轮下滑
    $scrolledByUia = $false
    if ($hasScroll -and $sp.Current.VerticallyScrollable) {
      try {
        $beforePct = $sp.Current.VerticalScrollPercent
        if ($beforePct -ge 0 -and $beforePct -lt 99.0) {
          $sp.ScrollVertical([System.Windows.Automation.ScrollAmount]::LargeIncrement)
          Start-Sleep -Milliseconds 300
          $afterPct = $sp.Current.VerticalScrollPercent
          if ([Math]::Abs($afterPct - $beforePct) -ge 0.5) {
            $scrolledByUia = $true
          }
        }
      } catch {}
    }
    if (-not $scrolledByUia) {
      [WxNative]::ForceForeground($RecWin.Hwnd)
      $wheelSteps = if ($stagnant -eq 1) { 8 } else { 5 }
      [WxNative]::WheelScrollAt($scrollX, $scrollY, -120, $wheelSteps)
      Start-Sleep -Milliseconds 420
    }
  }
  return ($allLines -join "`n").Trim()
}

if ([WxNative]::IsDesktopLocked()) {
  $result.warning = '实验室电脑当前处于锁屏状态，Windows 已暂停界面自动化。请解锁电脑后再试（消息仍安全保留在微信文件传输助手里）。'
  $result | ConvertTo-Json -Depth 4 -Compress
  exit 0
}

if ($SkipIfUserActiveSec -gt 0) {
  $idleSec = [WxNative]::GetIdleSeconds()
  if ($idleSec -lt $SkipIfUserActiveSec) {
    $result.ok = $true
    $result.skipped = $true
    $result.skipReason = "user_active_$([int]$idleSec)s"
    $result | ConvertTo-Json -Depth 4 -Compress
    exit 0
  }
}

$prevFg = [WxNative]::GetForegroundWindow()
$openedRecordWin = $null
$mainWin = $null
try {
  Emit-Progress -Pct 12 -Label '正在唤起电脑微信…'
  $mainWin = Ensure-WeChatMainWindow
  if ($null -eq $mainWin) {
    $result.warning = '未检测到运行中的电脑微信（Weixin / WeChat），请先在实验室电脑登录微信桌面端。'
    $result | ConvertTo-Json -Depth 4 -Compress
    exit 0
  }

  Emit-Progress -Pct 24 -Label '正在定位「文件传输助手」…'
  $switched = Select-FileTransferChat -MainWin $mainWin
  if (-not $switched) {
    $result.warning = '已唤起电脑微信，但未能自动切换到「文件传输助手」。'
    $result | ConvertTo-Json -Depth 4 -Compress
    exit 0
  }

  Emit-Progress -Pct 35 -Label '正在读取「文件传输助手」最新消息…'
  $msgList = Find-MessageListControl -RootWindow $mainWin.Element -MinLeftRatio 0.25
  if ($null -eq $msgList) {
    $fallbackLines = Extract-ElementLines -RootElement $mainWin.Element -MinLeft ($mainWin.Rect.Left + $mainWin.Rect.Width * 0.28)
    $fbText = ($fallbackLines -join "`n").Trim()
    $result.sourceWindow = '文件传输助手'
    $result.text = $fbText
    $result.ok = ($fbText.Length -gt 0)
    if ($result.ok) {
      Collect-MatchingReceivedFiles -CapturedText $fbText
      $result.warning = '未精准定位到消息列表控件，已提取右侧聊天区可见文字。'
    } else {
      $result.warning = '已切换到「文件传输助手」，但未读取到消息列表（请确认电脑微信已登录且无弹窗遮挡）。'
    }
    $result.files = @(Get-PrioritizedCapturedFiles -Limit 10)
    $result | ConvertTo-Json -Depth 4 -Compress
    exit 0
  }

  $msp = $null
  $needWheelBottom = $false
  if ($msgList.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$msp) -and $msp.Current.VerticallyScrollable) {
    try {
      $msp.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, 100.0)
      Start-Sleep -Milliseconds 260
      $afterPct = $msp.Current.VerticalScrollPercent
      if ($afterPct -ge 0 -and $afterPct -lt 99.0) { $needWheelBottom = $true }
    } catch {
      $needWheelBottom = $true
    }
  }
  if ($needWheelBottom) {
    try {
      $mlrScroll = $msgList.Current.BoundingRectangle
      if (-not $mlrScroll.IsEmpty -and $mlrScroll.Width -gt 80 -and $mlrScroll.Height -gt 80) {
        $sx = [int]($mlrScroll.Left + $mlrScroll.Width * 0.52)
        $sy = [int]($mlrScroll.Top + $mlrScroll.Height * 0.6)
        [WxNative]::ForceForeground($mainWin.Hwnd)
        for ($ws = 0; $ws -lt 2; $ws++) {
          [WxNative]::WheelScrollAt($sx, $sy, -120, 12)
          Start-Sleep -Milliseconds 240
          try {
            if ($msp.Current.VerticalScrollPercent -ge 99.0) { break }
          } catch {}
        }
      }
    } catch {}
  }

  $items = Get-DirectListItems -ListEl $msgList
  $timeSepRe = '^(?:\d{1,2}:\d{2}|昨天\s*\d{1,2}:\d{2}|前天\s*\d{1,2}:\d{2}|星期[一二三四五六日天]\s*\d{1,2}:\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}日.*)$'
  $mergedRe = '聊天记录|Chat History|\[聊天记录\]'
  $mediaOrCardRe = '(?i)(?:^|\s)视频\s*(?:(?:未)?下载|播放)?\s*\d{1,2}:\d{2}(?:\s|$)|(?m)^(?:\[(?:视频|图片|文件|语音|链接|小程序|视频号|音乐|位置)\]|(?:视频|图片|文件|语音|链接|小程序|视频号))(?:\s|$)|[^\r\n\[\]<>:"/\\|?*]{1,120}\.(?:pptx?|docx?|xlsx?|pdf|zip|rar|7z|tar|gz|csv|txt|md|json|xml|html?|mp4|mov|mkv|avi|webm|m4v|mp3|m4a|wav|aac|flac|ogg|jpe?g|png|webp|gif)(?:\s|$)'
  $nonTimeEntries = New-Object System.Collections.Generic.List[object]
  $groupId = 0
  foreach ($it in $items) {
    $t = ([string]$it.Text).Trim()
    if ([string]::IsNullOrWhiteSpace($t)) { continue }
    if ($t -match $timeSepRe) {
      $groupId++
      continue
    }
    $isMerged = ($t -match $mergedRe)
    $isMedia = (-not $isMerged) -and ($t -match $mediaOrCardRe)
    $nonTimeEntries.Add([pscustomobject]@{
      Item = $it
      Text = $t
      GroupId = $groupId
      IsMerged = $isMerged
      IsMedia = $isMedia
    }) | Out-Null
  }

  if ($nonTimeEntries.Count -eq 0) {
    $result.sourceWindow = '文件传输助手'
    $result.warning = '「文件传输助手」当前可见区域暂无消息，请先在手机微信把需求转发到「文件传输助手」。'
    $result | ConvertTo-Json -Depth 4 -Compress
    exit 0
  }

  # 以最新一条消息为准：仅当最新一条本身是合并转发记录，或紧跟在同一时间段合并记录后的简短纯文字备注（≤80字）时才展开合并记录；
  # 避免新发单条视频/图片/文件或跨时间段新消息被更早的旧合并聊天记录抢占。
  $recordCard = $null
  $trailingNotes = New-Object System.Collections.Generic.List[string]
  $lastEntry = $nonTimeEntries[$nonTimeEntries.Count - 1]
  if ($lastEntry.IsMerged) {
    $recordCard = $lastEntry.Item
  } elseif ((-not $lastEntry.IsMedia) -and $lastEntry.Text.Length -le 80) {
    $minLookback = [Math]::Max(0, $nonTimeEntries.Count - 3)
    for ($i = $nonTimeEntries.Count - 2; $i -ge $minLookback; $i--) {
      $cand = $nonTimeEntries[$i]
      if ($cand.GroupId -ne $lastEntry.GroupId) { break }
      if ($cand.IsMedia) { break }
      if ($cand.IsMerged) {
        $recordCard = $cand.Item
        for ($j = $i + 1; $j -lt $nonTimeEntries.Count; $j++) {
          $trailingNotes.Add($nonTimeEntries[$j].Text) | Out-Null
        }
        break
      }
      if ($cand.Text.Length -gt 80) { break }
    }
  }

  if ($null -ne $recordCard) {
    Emit-Progress -Pct 44 -Label '检测到合并转发聊天记录，正在展开…'
    $beforeHwnds = New-Object 'System.Collections.Generic.HashSet[long]'
    foreach ($w in (Get-WeChatTopWindows)) { [void]$beforeHwnds.Add($w.HwndInt) }

    $cr = $recordCard.Rect
    $mlr = $msgList.Current.BoundingRectangle
    $clickPoints = @(
      @([int]($cr.Right - [Math]::Min(180, [Math]::Max(86, $cr.Width * 0.28))), [int]($cr.Top + $cr.Height * 0.5)),
      @([int]($mlr.Left + $mlr.Width * 0.56), [int]($cr.Top + $cr.Height * 0.5)),
      @([int]($cr.Left + [Math]::Min(180, [Math]::Max(86, $cr.Width * 0.28))), [int]($cr.Top + $cr.Height * 0.5))
    )

    foreach ($pt in $clickPoints) {
      [WxNative]::ForceForeground($mainWin.Hwnd)
      [WxNative]::ClickAt($pt[0], $pt[1], $false)
      for ($wait = 0; $wait -lt 7; $wait++) {
        Start-Sleep -Milliseconds 220
        $afterWins = Get-WeChatTopWindows
        $openedRecordWin = $afterWins | Where-Object { -not $beforeHwnds.Contains($_.HwndInt) } | Select-Object -First 1
        if ($null -ne $openedRecordWin) { break }
      }
      if ($null -ne $openedRecordWin) { break }
    }

    if ($null -ne $openedRecordWin) {
      $result.isMergedRecord = $true
      $result.recordTitle = $openedRecordWin.Title
      $result.sourceWindow = "文件传输助手 · $($openedRecordWin.Title)"
      $recText = Capture-RecordWindowAllPages -RecWin $openedRecordWin
      if ($recText.Length -gt 0) {
        $result.text = $recText
        $result.ok = $true
      } else {
        $result.text = $recordCard.Text
        $result.ok = ($capturedFiles.Count -gt 0 -or $recordCard.Text.Length -gt 0)
        $result.warning = '已打开合并转发记录窗口，但仅读取到摘要（已附上可视区截图）。'
      }
      if ($trailingNotes.Count -gt 0) {
        $noteBlock = "[补充说明]`n" + ($trailingNotes -join "`n")
        $result.text = if ($result.text) { "$($result.text)`n`n$noteBlock" } else { $noteBlock }
      }
      Collect-MatchingReceivedFiles -CapturedText "$($recordCard.Text)`n$recText"
      if ($script:SkippedLargeFiles.Count -gt 0) {
        $largeHint = "以下附件超过单文件 45 MB 上限，已跳过自动下载：$($script:SkippedLargeFiles -join '、')。"
        $result.warning = if ($result.warning) { "$($result.warning) $largeHint" } else { $largeHint }
      }
      $stillPending = @($script:PendingDownloadNames | Where-Object { -not $script:CopiedFileNames.Contains($_) } | Select-Object -Unique)
      if ($stillPending.Count -gt 0) {
        $pendHint = "已触发电脑微信下载，但以下文件仍在传输中或暂未落盘，请稍等几秒后重试导入：$($stillPending -join '、')。"
        $result.warning = if ($result.warning) { "$($result.warning) $pendHint" } else { $pendHint }
      } elseif (($result.text -match '\[文件\]|(?m)^文件$|(?m)^未下载\b') -and ($capturedFiles | Where-Object { $_.kind -eq 'file' }).Count -eq 0) {
        $hint = '记录中提及了文件附件，但电脑微信接收目录暂未找到对应原件（建议在电脑微信「设置 → 文件管理」开启自动下载文件）。'
        $result.warning = if ($result.warning) { "$($result.warning) $hint" } else { $hint }
      }
    } else {
      $result.sourceWindow = '文件传输助手（卡片摘要）'
      $result.text = $recordCard.Text
      $result.ok = $true
      $result.warning = '检测到合并转发聊天记录卡片，但点击未能弹出独立窗口，已先抓回卡片摘要。'
      Collect-MatchingReceivedFiles -CapturedText $recordCard.Text
    }
  } else {
    $batchEntries = New-Object System.Collections.Generic.List[object]
    $minIdx = [Math]::Max(0, $nonTimeEntries.Count - $RecentCount)
    for ($i = $nonTimeEntries.Count - 1; $i -ge $minIdx; $i--) {
      $e = $nonTimeEntries[$i]
      if ($e.GroupId -ne $lastEntry.GroupId) { break }
      if ($e.IsMerged) { break }
      $batchEntries.Insert(0, $e)
    }
    if ($batchEntries.Count -eq 0) {
      $batchEntries.Add($lastEntry) | Out-Null
    }
    $chunks = New-Object System.Collections.Generic.List[string]
    foreach ($be in $batchEntries) {
      $chunks.Add($be.Text) | Out-Null
    }
    $joined = ($chunks -join "`n`n").Trim()
    $result.sourceWindow = '文件传输助手'
    $result.text = $joined
    $result.ok = ($joined.Length -gt 0)
    $hasTransferMedia = ($joined -match '\[(?:图片|视频|链接|小程序)\]') -or
                        ($joined -match '(?m)^(?:图片|视频|链接|小程序)(?:\s+\d{4}年|\s*\d{1,2}:\d{2}|\s+(?:未)?下载|\s*$)')
    if ($CaptureScreenshots -and $hasTransferMedia) {
      $shotTs = (Get-Date).ToString('HHmmss')
      [void](Save-WindowScreenshot -Hwnd $mainWin.Hwnd -FileName "wechat-transfer-$shotTs.png")
    }
    $mainRect = [WxNative]::GetPhysicalWindowRect($mainWin.Hwnd)
    $listClipRect = $mainRect
    try {
      $mlr = $msgList.Current.BoundingRectangle
      if (-not $mlr.IsEmpty -and -not [double]::IsInfinity($mlr.Bottom) -and $mlr.Width -gt 80 -and $mlr.Height -gt 80) {
        $listClipRect = [pscustomobject]@{
          Left = [Math]::Max($mainRect.Left, [int]$mlr.Left)
          Top = $mainRect.Top
          Right = [Math]::Min($mainRect.Right, [int]$mlr.Right)
          Bottom = [Math]::Min($mainRect.Bottom, [int]$mlr.Bottom)
        }
      }
    } catch {}
    $batchMinTop = $batchEntries[0].Item.Rect.Top - 8.0
    if ($joined -match '未下载|(?:^|\s)视频\s*(?:未)?下载|\[视频\].*下载') {
      Try-DownloadMissingFileCards -HostWin $mainWin -ListEl $msgList -WinRect $listClipRect -MinItemTop $batchMinTop -RightAligned
    }
    Try-CopyVisibleMediaCards -HostWin $mainWin -ListEl $msgList -WinRect $listClipRect -MinItemTop $batchMinTop -RightAligned
    Collect-MatchingReceivedFiles -CapturedText $joined
    if ($script:SkippedLargeFiles.Count -gt 0) {
      $largeHint = "以下附件超过单文件 45 MB 上限，已跳过自动下载：$($script:SkippedLargeFiles -join '、')。"
      $result.warning = if ($result.warning) { "$($result.warning) $largeHint" } else { $largeHint }
    }
    $stillPending = @($script:PendingDownloadNames | Where-Object { -not $script:CopiedFileNames.Contains($_) } | Select-Object -Unique)
    if ($stillPending.Count -gt 0) {
      $pendHint = "已触发电脑微信下载，但以下文件仍在传输中或暂未落盘，请稍等几秒后重试导入：$($stillPending -join '、')。"
      $result.warning = if ($result.warning) { "$($result.warning) $pendHint" } else { $pendHint }
    }
  }

  $result.files = @(Get-PrioritizedCapturedFiles -Limit 10)
} finally {
  if ($null -ne $openedRecordWin -and -not $KeepRecordWindowOpen) {
    Close-WeChatPopupWindow -Win $openedRecordWin
  }
  if ($prevFg -ne [IntPtr]::Zero -and ($null -eq $mainWin -or $prevFg -ne $mainWin.Hwnd)) {
    Start-Sleep -Milliseconds 120
    try { [WxNative]::SetForegroundWindow($prevFg) | Out-Null } catch {}
  }
}

$result | ConvertTo-Json -Depth 4 -Compress
