param(
  [ValidateSet('window', 'clipboard')]
  [string]$Mode = 'window',
  [string]$InboxDir = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$result = [ordered]@{
  ok = $false
  mode = $Mode
  sourceWindow = ''
  text = ''
  files = @()
  warning = ''
}

$capturedFiles = New-Object System.Collections.Generic.List[object]
$seenPaths = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

function Add-CapturedFile {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { return }
  if ($capturedFiles.Count -ge 10) { return }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }
  if (-not $seenPaths.Add($Path)) { return }
  $info = Get-Item -LiteralPath $Path
  if ($info.Length -le 0 -or $info.Length -gt 47185920) { return }
  $capturedFiles.Add([ordered]@{
    path = $info.FullName
    name = $info.Name
    size = [int64]$info.Length
  }) | Out-Null
}

function Strip-HtmlFragment {
  param([string]$Html)
  if ([string]::IsNullOrWhiteSpace($Html)) { return '' }
  $body = $Html
  $startMarker = '<!--StartFragment-->'
  $endMarker = '<!--EndFragment-->'
  $si = $body.IndexOf($startMarker)
  $ei = $body.IndexOf($endMarker)
  if ($si -ge 0 -and $ei -gt $si) {
    $body = $body.Substring($si + $startMarker.Length, $ei - $si - $startMarker.Length)
  }
  $body = [regex]::Replace($body, '<br\s*/?>', "`n", 'IgnoreCase')
  $body = [regex]::Replace($body, '</(?:p|div|li|tr|h[1-6])>', "`n", 'IgnoreCase')
  $body = [regex]::Replace($body, '<[^>]+>', '')
  $body = [System.Net.WebUtility]::HtmlDecode($body)
  $body = [regex]::Replace($body, "`r`n?", "`n")
  $body = [regex]::Replace($body, "`n{3,}", "`n`n")
  return $body.Trim()
}

function Read-ClipboardData {
  $clipText = ''
  try {
    if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
      $drop = [System.Windows.Forms.Clipboard]::GetFileDropList()
      foreach ($p in $drop) {
        Add-CapturedFile -Path ([string]$p)
      }
    }
  } catch {}

  try {
    if ([System.Windows.Forms.Clipboard]::ContainsImage() -and -not [string]::IsNullOrWhiteSpace($InboxDir)) {
      if (-not (Test-Path -LiteralPath $InboxDir)) {
        New-Item -ItemType Directory -Force -Path $InboxDir | Out-Null
      }
      $img = [System.Windows.Forms.Clipboard]::GetImage()
      if ($null -ne $img) {
        try {
          $ts = (Get-Date).ToString('yyyyMMdd-HHmmss')
          $imgPath = Join-Path $InboxDir "wechat-clip-$ts.png"
          $img.Save($imgPath, [System.Drawing.Imaging.ImageFormat]::Png)
          Add-CapturedFile -Path $imgPath
        } finally {
          $img.Dispose()
        }
      }
    }
  } catch {}

  try {
    if ([System.Windows.Forms.Clipboard]::ContainsText([System.Windows.Forms.TextDataFormat]::UnicodeText)) {
      $clipText = [string][System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::UnicodeText)
    } elseif ([System.Windows.Forms.Clipboard]::ContainsText([System.Windows.Forms.TextDataFormat]::Html)) {
      $clipText = Strip-HtmlFragment -Html ([string][System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::Html))
    }
  } catch {}

  return $clipText.Trim()
}

function Find-BestWeChatWindow {
  $procs = @(Get-Process -Name 'Weixin', 'WeChat' -ErrorAction SilentlyContinue)
  if ($procs.Count -eq 0) { return $null }
  $pidSet = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($pr in $procs) { [void]$pidSet.Add([int]$pr.Id) }

  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $winCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Window
  )
  $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
  $best = $null
  $bestScore = -1

  for ($i = 0; $i -lt $windows.Count; $i++) {
    $w = $windows.Item($i)
    try {
      $wpid = [int]$w.Current.ProcessId
      if (-not $pidSet.Contains($wpid)) { continue }
      if ($w.Current.IsOffscreen) { continue }
      $rect = $w.Current.BoundingRectangle
      if ($rect.Width -lt 160 -or $rect.Height -lt 160) { continue }

      $title = [string]$w.Current.Name
      $cls = [string]$w.Current.ClassName
      $score = 10
      # 优先匹配独立弹出的“合并转发聊天记录”查看窗口
      if ($cls -match 'ChatRecord|RecordWnd|MsgRecord') { $score += 90 }
      if ($title -match '聊天记录|Chat History|的聊天|群聊的聊天记录') { $score += 80 }
      if ($title -match '文件传输助手|File Transfer') { $score += 65 }
      if ($title -notin @('', '微信', 'WeChat', 'Weixin')) { $score += 30 }
      if ($cls -match 'WeChatMainWndForPC|WeixinMainWndForPC|MainWindow') { $score += 15 }

      if ($score -gt $bestScore) {
        $bestScore = $score
        $best = [pscustomobject]@{
          Element = $w
          Title = if ($title) { $title } else { '微信窗口' }
          ClassName = $cls
          Score = $score
        }
      }
    } catch {}
  }
  return $best
}

function Extract-WindowLines {
  param([System.Windows.Automation.AutomationElement]$RootWindow)
  $lines = New-Object System.Collections.Generic.List[string]
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $stack = New-Object System.Collections.Stack
  $stack.Push([pscustomobject]@{ Node = $RootWindow; Depth = 0 })

  $noiseSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  foreach ($kw in @(
    '最小化', '最大化', '向下还原', '关闭', '置顶', '取消置顶', '搜索', '发起群聊',
    '聊天', '通讯录', '收藏', '聊天文件', '朋友圈', '视频号', '看一看', '搜一搜', '小程序面板',
    '手机', '设置及其他', '更多', '表情', '发送文件', '截图(Alt+A)', '截图', '聊天记录',
    '语音聊天', '视频聊天', '发送(S)', '发送', '输入', '定位到聊天', '转发', '多选', '保存',
    'Minimize', 'Maximize', 'Restore', 'Close', 'Search', 'Send', 'Emoji'
  )) {
    [void]$noiseSet.Add($kw)
  }

  $visited = 0
  $maxNodes = 2600
  $maxDepth = 18

  while ($stack.Count -gt 0 -and $visited -lt $maxNodes -and $lines.Count -lt 450) {
    $frame = $stack.Pop()
    $node = $frame.Node
    $depth = [int]$frame.Depth
    $visited++

    try {
      $ct = $node.Current.ControlType
      $isLeafText = ($ct -eq [System.Windows.Automation.ControlType]::Text) -or
                    ($ct -eq [System.Windows.Automation.ControlType]::Document) -or
                    ($ct -eq [System.Windows.Automation.ControlType]::Edit)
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
      if ($clean.Length -gt 0 -and -not $noiseSet.Contains($clean)) {
        $prev = if ($lines.Count -gt 0) { $lines[$lines.Count - 1] } else { '' }
        if ($clean -ne $prev -and -not ($prev.Length -gt $clean.Length -and $prev.Contains($clean))) {
          $lines.Add($clean) | Out-Null
        }
      }

      if ($depth -lt $maxDepth) {
        $children = New-Object System.Collections.Generic.List[object]
        $child = $walker.GetFirstChild($node)
        while ($null -ne $child -and $children.Count -lt 250) {
          $children.Add($child) | Out-Null
          $child = $walker.GetNextSibling($child)
        }
        for ($i = $children.Count - 1; $i -ge 0; $i--) {
          $stack.Push([pscustomobject]@{ Node = $children[$i]; Depth = $depth + 1 })
        }
      }
    } catch {}
  }

  return ($lines -join "`n").Trim()
}

$clipText = Read-ClipboardData

if ($Mode -eq 'clipboard') {
  $result.sourceWindow = '电脑剪贴板'
  $result.text = $clipText
  $result.files = $capturedFiles.ToArray()
  if ($clipText.Length -gt 0 -or $capturedFiles.Count -gt 0) {
    $result.ok = $true
  } else {
    $result.warning = '电脑剪贴板目前为空。请先在电脑微信里复制聊天记录文字、截图或文件后再试。'
  }
} else {
  $win = Find-BestWeChatWindow
  if ($null -eq $win) {
    $result.text = $clipText
    $result.files = $capturedFiles.ToArray()
    if ($clipText.Length -gt 0 -or $capturedFiles.Count -gt 0) {
      $result.ok = $true
      $result.sourceWindow = '电脑剪贴板（兜底）'
      $result.warning = '未检测到展开的电脑微信窗口（可能未打开、最小化到托盘或已锁屏），已自动回落读取电脑剪贴板内容。'
    } else {
      $result.warning = '未检测到展开的电脑微信窗口，请先在电脑端打开微信及对应合并聊天记录窗口（不要最小化到托盘）。'
    }
  } else {
    $result.sourceWindow = $win.Title
    $winText = Extract-WindowLines -RootWindow $win.Element
    if ($winText.Length -gt 0) {
      $result.text = $winText
      $result.ok = $true
      if ($win.Score -lt 60) {
        $result.warning = '当前采集的是微信主窗口可见内容；推荐双击打开客户的「合并转发聊天记录」独立窗口后再点一次，结果会更纯净。'
      }
    } elseif ($clipText.Length -gt 0 -or $capturedFiles.Count -gt 0) {
      $result.text = $clipText
      $result.ok = $true
      $result.sourceWindow = "$($win.Title) · 剪贴板回落"
      $result.warning = '微信当前窗口未向 Windows 辅助功能暴露文字节点（新版微信 4.x 常见情况），已自动带入电脑剪贴板内容；可在记录窗口内多选复制后再点采集。'
    } else {
      $result.warning = "已找到微信窗口「$($win.Title)」，但未读到文本节点（可能处于锁屏或微信 4.x 自绘视图未开启无障碍树）。请在记录窗口内 Ctrl+C 复制文字/文件后点「读取剪贴板」。"
    }
    $result.files = $capturedFiles.ToArray()
  }
}

$result | ConvertTo-Json -Depth 4 -Compress