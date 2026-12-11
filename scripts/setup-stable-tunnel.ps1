[CmdletBinding()]
param(
    [ValidateSet('Check', 'Tailscale', 'Cloudflare')]
    [string]$Mode = 'Check',
    [ValidateRange(1024, 65535)]
    [int]$Port = 43310,
    [string]$PublicUrl = ''
)

$ErrorActionPreference = 'Stop'
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}
$origin = "http://127.0.0.1:$Port"
$healthPath = '/health?lite=1'

function Get-PublicOrigin([string]$Value) {
    $uri = $null
    if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.AbsolutePath -ne '/' -or
        $uri.Query -or $uri.Fragment) {
        throw '请填写 HTTPS 公网域名地址，形如 https://cantor.example.com。'
    }
    return $uri.GetLeftPart([UriPartial]::Authority)
}

function Get-Health([string]$BaseUrl) {
    try {
        return Invoke-RestMethod -Uri ($BaseUrl + $healthPath) -TimeoutSec 5 -MaximumRedirection 0
    } catch {
        return $null
    }
}

function Wait-PublicHealth([string]$BaseUrl, [int]$WaitSeconds = 45) {
    $expires = [DateTime]::UtcNow.AddSeconds($WaitSeconds)
    do {
        $remoteHealth = Get-Health $BaseUrl
        if ($remoteHealth.ok -and $remoteHealth.service -eq 'agent-control' -and
            $remoteHealth.bootId -ceq $localHealth.bootId) {
            return
        }
        Start-Sleep -Milliseconds 700
    } while ([DateTime]::UtcNow -lt $expires)
    throw '公网探活失败。请检查 HTTPS、公开路由和本机目标端口，确保公网返回的是当前 Cantor 实例。'
}

function Save-FixedPublicUrl([string]$BaseUrl) {
    try {
        $body = @{ publicUrl = $BaseUrl } | ConvertTo-Json -Compress
        $params = @{
            Uri = "$origin/api/tunnel/fixed-pair"
            Method = 'Post'
            Body = $body
            ContentType = 'application/json'
            TimeoutSec = 15
        }
        $null = Invoke-RestMethod @params
    } catch {
        throw '本机服务未能保存固定公网地址，请查看本机远程设置。'
    }
}

function Resolve-Cli([string]$Name, [string]$Override, [string]$ProgramFilesPath = '') {
    if ($Override -and (Test-Path -LiteralPath $Override -PathType Leaf)) { return $Override }
    $command = Get-Command "$Name.exe" -CommandType Application -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    if ($ProgramFilesPath) {
        $candidate = Join-Path $env:ProgramFiles $ProgramFilesPath
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    throw "未找到 $Name，请先安装其官方 Windows CLI。"
}

function Start-HiddenCli([string]$Path, [string]$Arguments, [string]$TunnelToken = '') {
    $launch = New-Object System.Diagnostics.ProcessStartInfo
    $launch.FileName = $Path
    $launch.Arguments = $Arguments
    $launch.UseShellExecute = $false
    $launch.CreateNoWindow = $true
    $launch.RedirectStandardOutput = $true
    $launch.RedirectStandardError = $true
    if ($TunnelToken) { $launch.EnvironmentVariables['TUNNEL_TOKEN'] = $TunnelToken }
    return [Diagnostics.Process]::Start($launch)
}

function Invoke-Tailscale([string]$Arguments) {
    $proc = Start-HiddenCli $tailscale $Arguments
    try {
        $stdout = $proc.StandardOutput.ReadToEndAsync()
        $null = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit(15000)) {
            $proc.Kill()
            throw '等待 Tailscale 命令超时。'
        }
        if ($proc.ExitCode -ne 0) {
            throw "Tailscale 操作失败（退出码 $($proc.ExitCode)）。请在 Tailscale 客户端检查登录、HTTPS 和 Funnel 权限。"
        }
        return $stdout.GetAwaiter().GetResult()
    } finally {
        $proc.Dispose()
    }
}

$localHealth = Get-Health $origin
if (-not $localHealth.ok -or $localHealth.service -ne 'agent-control' -or -not $localHealth.bootId) {
    throw "端口 $Port 的 Cantor 尚未就绪，或仍运行旧版本。请先启动支持启动标识的 Cantor。"
}

switch ($Mode) {
    'Check' {
        if (-not $PublicUrl) {
            $current = Invoke-RestMethod -Uri "$origin/api/tunnel" -TimeoutSec 5
            $PublicUrl = $current.publicUrl
        }
        $PublicUrl = Get-PublicOrigin $PublicUrl
        Wait-PublicHealth $PublicUrl 12
    }
    'Tailscale' {
        $tailscale = Resolve-Cli 'tailscale' $env:TAILSCALE_BIN 'Tailscale\tailscale.exe'
        $status = Invoke-Tailscale 'status --json' | ConvertFrom-Json
        $dnsName = ([string]$status.Self.DNSName).TrimEnd('.')
        if ($status.BackendState -ne 'Running' -or $dnsName -notmatch '^[a-z0-9.-]+\.ts\.net$') {
            throw '请先登录 Tailscale，并为当前设备启用 MagicDNS、HTTPS 和 Funnel。'
        }
        $PublicUrl = Get-PublicOrigin "https://$dnsName"
        $config = Invoke-Tailscale 'funnel status --json' | ConvertFrom-Json
        $key = "$($dnsName):443"
        $handlers = $config.Web.$key.Handlers
        $handler = $handlers.'/'
        if ($handler -and ([string]$handler.Proxy).TrimEnd('/') -cne $origin) {
            throw '当前 Tailscale 的 HTTPS 根路径已用于其他服务。请选择 Cloudflare 模式。'
        }
        $wasPublic = $config.AllowFunnel.$key -eq $true
        $otherPaths = if ($null -ne $handlers) {
            @($handlers.PSObject.Properties | Where-Object { $_.Name -and $_.Name -ne '/' })
        } else {
            @()
        }
        if (-not $wasPublic -and $otherPaths.Count -gt 0) {
            throw '当前 Tailscale HTTPS 端口还有其他私有路径。请选择 Cloudflare 模式。'
        }
        $changed = -not $handler -or -not $wasPublic
        try {
            if ($changed) { $null = Invoke-Tailscale "funnel --bg --https=443 $origin" }
            Wait-PublicHealth $PublicUrl
            Save-FixedPublicUrl $PublicUrl
        } catch {
            if ($changed -and $handler) {
                try { $null = Invoke-Tailscale "serve --bg --https=443 $origin" } catch {}
            } elseif ($changed) {
                try { $null = Invoke-Tailscale "funnel --bg --https=443 $origin off" } catch {}
            }
            throw
        }
    }
    'Cloudflare' {
        $PublicUrl = Get-PublicOrigin $PublicUrl
        $cloudflared = Resolve-Cli 'cloudflared' $env:CLOUDFLARED_BIN
        $secret = Read-Host '粘贴 Cloudflare Named Tunnel 的连接器令牌' -AsSecureString
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
        $probe = $null
        try {
            $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim()
            if (-not $token) { throw '连接器令牌为空。' }
            $probe = Start-HiddenCli $cloudflared 'tunnel --no-autoupdate --protocol http2 run' $token
            $null = $probe.StandardOutput.ReadToEndAsync()
            $registered = $false
            $line = $probe.StandardError.ReadLineAsync()
            $expires = [DateTime]::UtcNow.AddSeconds(30)
            while ([DateTime]::UtcNow -lt $expires -and -not $probe.HasExited) {
                if (-not $line.Wait(150)) { continue }
                $entry = $line.Result
                if ($null -eq $entry) { break }
                if ($entry -match 'Registered tunnel connection') {
                    $registered = $true
                    $null = $probe.StandardError.ReadToEndAsync()
                    break
                }
                $line = $probe.StandardError.ReadLineAsync()
            }
            if (-not $registered) {
                throw 'Cloudflare 连接器未能注册边缘连接。请校对令牌并检查网络。'
            }
            Wait-PublicHealth $PublicUrl
            $previous = [Environment]::GetEnvironmentVariable('CLOUDFLARED_TUNNEL_TOKEN', 'User')
            [Environment]::SetEnvironmentVariable('CLOUDFLARED_TUNNEL_TOKEN', $token, 'User')
            try {
                Save-FixedPublicUrl $PublicUrl
            } catch {
                [Environment]::SetEnvironmentVariable('CLOUDFLARED_TUNNEL_TOKEN', $previous, 'User')
                throw
            } finally {
                $previous = $null
            }
        } finally {
            if ($probe) {
                if (-not $probe.HasExited) { $probe.Kill() }
                $probe.Dispose()
            }
            $token = $null
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
            $secret.Dispose()
        }
    }
}

Write-Host 'HTTPS 公网探活通过，已比对本机和公网的 Cantor 启动标识。'
if ($Mode -eq 'Cloudflare') {
    Write-Host '固定地址已保存。验证连接器已退出，下次经授权重启 Cantor 后由守护进程接管。'
} elseif ($Mode -eq 'Tailscale') {
    Write-Host '固定地址已保存。可在本机远程设置中打开固定链接配对。'
}
