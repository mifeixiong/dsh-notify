param(
    [Parameter(Position = 0)]
    [string]$Uri
)

# dsh-notify-action.ps1 - Windows protocol activation helper for dsh-notify toasts.
# Compatible with Windows PowerShell 5.1. ASCII-only on purpose so it parses
# identically regardless of the system ANSI code page.

$ErrorActionPreference = 'Stop'

$script:DebugEnabled = ($env:DSH_NOTIFY_DEBUG -eq '1')
$script:DebugLog = $null
if ($script:DebugEnabled) {
    if (-not [string]::IsNullOrWhiteSpace($env:DSH_NOTIFY_DEBUG_LOG)) {
        $script:DebugLog = $env:DSH_NOTIFY_DEBUG_LOG
    } else {
        $script:DebugLog = Join-Path $env:TEMP 'dsh-notify-action-debug.log'
    }
}

function Write-DebugLog {
    param([string]$Message)
    if (-not $script:DebugEnabled) { return }
    $line = '[{0}] {1}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff'), $Message
    try {
        Add-Content -LiteralPath $script:DebugLog -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
    } catch { }
    try {
        [Console]::Error.WriteLine($line)
    } catch { }
}

function Stop-Silent {
    param([int]$Code)
    exit $Code
}

function ConvertFrom-QueryValue {
    param([string]$Value)
    if ($null -eq $Value) { return '' }
    if ($Value -match '%(?![0-9A-Fa-f]{2})') { return $null }
    try {
        return [System.Uri]::UnescapeDataString($Value.Replace('+', ' '))
    } catch {
        return $null
    }
}

function Test-LoopbackOrigin {
    param([string]$OriginRaw)
    if ([string]::IsNullOrWhiteSpace($OriginRaw)) { return $null }
    if ($OriginRaw -match '\s') { return $null }
    $origin = $null
    if (-not [System.Uri]::TryCreate($OriginRaw, [System.UriKind]::Absolute, [ref]$origin)) { return $null }
    if (-not $origin.IsAbsoluteUri) { return $null }
    $scheme = $origin.Scheme.ToLowerInvariant()
    if ($scheme -ne 'http' -and $scheme -ne 'https') { return $null }
    if (-not [string]::IsNullOrEmpty($origin.UserInfo)) { return $null }
    # .NET Framework expands IPv6 literals ("[::1]" becomes "[0000:...:0001]").
    $hostName = $origin.Host.ToLowerInvariant()
    $hostAllowed = $false
    if ($hostName -eq '127.0.0.1' -or $hostName -eq 'localhost') {
        $hostAllowed = $true
    } elseif ($origin.HostNameType -eq [System.UriHostNameType]::IPv6) {
        try {
            $address = [System.Net.IPAddress]::Parse($hostName.Trim('[', ']'))
            if ($address.Equals([System.Net.IPAddress]::IPv6Loopback)) { $hostAllowed = $true }
        } catch { }
    }
    if (-not $hostAllowed) { return $null }
    if ($origin.Port -lt 1 -or $origin.Port -gt 65535) { return $null }
    if ($origin.AbsolutePath -ne '/' -and $origin.AbsolutePath -ne '') { return $null }
    if (-not [string]::IsNullOrEmpty($origin.Query)) { return $null }
    if (-not [string]::IsNullOrEmpty($origin.Fragment)) { return $null }
    return $origin
}

try {
    if ([string]::IsNullOrWhiteSpace($Uri) -and -not [string]::IsNullOrWhiteSpace($env:DSH_NOTIFY_URI)) {
        $Uri = [string]$env:DSH_NOTIFY_URI
    }
    if ([string]::IsNullOrWhiteSpace($Uri)) {
        Write-DebugLog 'reject: empty uri'
        Stop-Silent 1
    }

    $raw = $Uri.Trim()
    if ($raw.Length -ge 2 -and $raw.StartsWith('"') -and $raw.EndsWith('"')) {
        $raw = $raw.Substring(1, $raw.Length - 2)
    }

    $parsed = $null
    if (-not [System.Uri]::TryCreate($raw, [System.UriKind]::Absolute, [ref]$parsed) -or -not $parsed.IsAbsoluteUri) {
        Write-DebugLog 'reject: invalid uri'
        Stop-Silent 1
    }

    # Parse the query string. Values may contain percent-encoded &, =, Chinese, etc.
    $query = $parsed.Query
    if ($query.StartsWith('?')) { $query = $query.Substring(1) }
    $params = @{}
    if ($query.Length -gt 0) {
        foreach ($pair in $query.Split('&')) {
            if ($pair.Length -eq 0) { continue }
            $eq = $pair.IndexOf('=')
            if ($eq -ge 0) {
                $rawKey = $pair.Substring(0, $eq)
                $rawVal = $pair.Substring($eq + 1)
            } else {
                $rawKey = $pair
                $rawVal = ''
            }
            $key = ConvertFrom-QueryValue $rawKey
            $val = ConvertFrom-QueryValue $rawVal
            if ($null -eq $key -or $null -eq $val) {
                Write-DebugLog 'reject: malformed percent-encoding'
                Stop-Silent 1
            }
            $key = $key.ToLowerInvariant()
            if (-not $params.ContainsKey($key)) { $params[$key] = $val }
        }
    }

    # action comes from ?action=... when present; otherwise from the URI host
    # (e.g. dsh-notify://view?session=... means action=view).
    $action = ''
    if ($params.ContainsKey('action') -and -not [string]::IsNullOrWhiteSpace([string]$params['action'])) {
        $action = ([string]$params['action']).Trim().ToLowerInvariant()
    } else {
        $action = $parsed.Host.ToLowerInvariant()
    }

    if ($action -eq 'dismiss') {
        Write-DebugLog 'action=dismiss: nothing to do'
        Stop-Silent 0
    }

    if ($action -ne 'view' -and $action -ne 'prompt') {
        Write-DebugLog ('reject: unsupported action ' + $action)
        Stop-Silent 1
    }

    $session = ''
    if ($params.ContainsKey('session')) { $session = [string]$params['session'] }
    $token = ''
    if ($params.ContainsKey('token')) { $token = [string]$params['token'] }
    $originRaw = ''
    if ($params.ContainsKey('origin')) { $originRaw = [string]$params['origin'] }

    if ([string]::IsNullOrWhiteSpace($session)) {
        Write-DebugLog 'reject: missing session'
        Stop-Silent 1
    }
    if ([string]::IsNullOrWhiteSpace($token)) {
        Write-DebugLog 'reject: missing token'
        Stop-Silent 1
    }

    $origin = Test-LoopbackOrigin $originRaw
    if ($null -eq $origin) {
        Write-DebugLog ('reject: origin not allowed: ' + $originRaw)
        Stop-Silent 1
    }

    $base = $origin.GetLeftPart([System.UriPartial]::Authority)
    $target = $base + '/dsh-notify/activate'

    $payload = [ordered]@{
        token = $token
        sessionId = $session
        action = $action
    }
    $json = $payload | ConvertTo-Json -Compress
    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($json)

    # POST with a strict 3 second timeout; bypass any system proxy for loopback.
    try {
        $request = [System.Net.HttpWebRequest]::Create([System.Uri]$target)
        $request.Method = 'POST'
        $request.ContentType = 'application/json; charset=utf-8'
        $request.Accept = 'application/json'
        $request.Timeout = 3000
        $request.ReadWriteTimeout = 3000
        $request.Proxy = $null
        $request.KeepAlive = $false
        $request.ContentLength = $bodyBytes.Length
        $requestStream = $request.GetRequestStream()
        try {
            $requestStream.Write($bodyBytes, 0, $bodyBytes.Length)
        } finally {
            $requestStream.Close()
        }
        $response = $request.GetResponse()
        try {
            $status = [int]$response.StatusCode
            Write-DebugLog ('POST ' + $target + ' -> ' + $status)
        } finally {
            $response.Close()
        }
    } catch {
        Write-DebugLog ('POST ' + $target + ' failed: ' + $_.Exception.Message)
    }

    if ($env:DSH_NOTIFY_NO_FOCUS -ne '1') {
        try {
            Start-Process -FilePath 'dsh://open' -ErrorAction Stop
            Write-DebugLog 'focus: launched dsh://open'
        } catch {
            Write-DebugLog ('focus: failed: ' + $_.Exception.Message)
        }
    } else {
        Write-DebugLog 'focus: skipped (DSH_NOTIFY_NO_FOCUS=1)'
    }

    Stop-Silent 0
} catch {
    Write-DebugLog ('unhandled error: ' + $_.Exception.Message)
    Stop-Silent 1
}
