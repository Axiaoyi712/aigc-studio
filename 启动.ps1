param([switch]$NoBrowser,[switch]$InstallRuntime)
$ErrorActionPreference = 'Stop'
$studioRoot = $PSScriptRoot
$startupMutex = [System.Threading.Mutex]::new($false, 'Local\MyAIGC_Studio_Startup')
$ownsStartup = $false
try {
try { $ownsStartup = $startupMutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $ownsStartup = $true }
if (-not $ownsStartup) { Write-Host '创作台正在启动，请等待已有启动窗口完成。'; return }
$nodePath = & (Join-Path $studioRoot 'scripts\ensure-node.ps1') -StudioRoot $studioRoot -InstallRuntime:$InstallRuntime
$configFile=Join-Path $studioRoot 'config.json'
$setup = !(Test-Path -LiteralPath $configFile)
if (!$setup) {
    Write-Host '正在检查 ComfyUI 与创作台…'
    try { & (Join-Path $studioRoot 'scripts\start-comfy.ps1') -StudioRoot $studioRoot }
    catch { Write-Warning ($_.Exception.Message + ' 可在工作台的环境与设置中检查。') }
} else { Write-Host '正在打开首次安装向导…' }
$statePath = Join-Path $studioRoot 'data\server.json'
$studioUrl = $null

if (Test-Path -LiteralPath $statePath) {
    try {
        $previous = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
        if ($previous.url -match '^http://127\.0\.0\.1:\d+$') {
            $status = Invoke-RestMethod -Uri ($previous.url + '/api/identity') -TimeoutSec 3
            if ($status.pid -eq $previous.pid -and $status.setup -eq $setup) { $studioUrl = $previous.url }
        }
    } catch { }
}

if (-not $studioUrl) {
    $dataDirectory = Join-Path $studioRoot 'data'
    New-Item -ItemType Directory -Path $dataDirectory -Force | Out-Null
    $serverScript = Join-Path $studioRoot 'server.mjs'
    # Let the child use an active Windows loopback proxy for HTTPS downloads.
    # Preserve explicit environment settings and keep local generation connections direct.
    if (!$env:HTTPS_PROXY -and !$env:HTTP_PROXY -and !$env:NODE_USE_ENV_PROXY) {
        try {
            $settings = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
            if ($settings.ProxyEnable -and $settings.ProxyServer -match '(?:^|;)\s*(?:https=)?(?:http://)?(?:127\.0\.0\.1|localhost):(\d{1,5})\s*(?:;|$)') {
                $proxyPort = [int]$Matches[1]
                $client = [Net.Sockets.TcpClient]::new()
                try {
                    if ($client.ConnectAsync('127.0.0.1',$proxyPort).Wait(350)) {
                        $env:HTTPS_PROXY="http://127.0.0.1:$proxyPort"
                        $env:NO_PROXY="localhost,127.0.0.1,::1,$env:NO_PROXY"
                        $env:NODE_USE_ENV_PROXY='1'
                    }
                } finally { $client.Dispose() }
            }
        } catch { Write-Host '本机代理不可用，将直接连接下载源。' }
    }
    $process = Start-Process -FilePath $nodePath -ArgumentList @('"' + $serverScript + '"') -WorkingDirectory $studioRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dataDirectory 'server.log') -RedirectStandardError (Join-Path $dataDirectory 'server-error.log')
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        Start-Sleep -Milliseconds 400
        if ($process.HasExited) { throw ('创作台未能启动，请查看 ' + (Join-Path $dataDirectory 'server-error.log')) }
        try {
            $current = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
            if ($current.pid -ne $process.Id) { continue }
            $status = Invoke-RestMethod -Uri ($current.url + '/api/identity') -TimeoutSec 3
            $studioUrl = $current.url
            break
        } catch { }
    }
    if (-not $studioUrl) { throw '启动等待超时，请查看 data 目录中的运行日志。' }
}
Write-Host ('我的 AIGC：' + $studioUrl)
if (-not $NoBrowser) { Start-Process $studioUrl }
} finally {
    if ($ownsStartup) { $startupMutex.ReleaseMutex() }
    $startupMutex.Dispose()
}
