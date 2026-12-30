param([Parameter(Mandatory=$true)][string]$StudioRoot, [switch]$InstallRuntime)
$ErrorActionPreference='Stop'
$local=Join-Path $StudioRoot 'runtime\node\node.exe'
$hash='48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e'
$url='https://nodejs.org/dist/v24.24.0/win-x64/node.exe'
if ((Test-Path -LiteralPath $local -PathType Leaf) -and (Get-FileHash -LiteralPath $local -Algorithm SHA256).Hash -eq $hash) {
    return $local
}
if (!$InstallRuntime) {
    $existing=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($existing) {
        $version = & $existing.Source --version
        if ($version -match '^v(\d+)\.' -and [int]$Matches[1] -ge 22) { return $existing.Source }
    }
    Add-Type -AssemblyName System.Windows.Forms
    $choice=[Windows.Forms.MessageBox]::Show("我的 AIGC 需要 Node.js 22 或更高版本。下载独立运行环境（约 87 MiB）到工作台目录？不会修改系统设置或下载模型。", '我的 AIGC · 首次安装', 'YesNo', 'Information')
    if ($choice -ne 'Yes') { throw '已取消。安装 Node.js 22 或更高版本后也可以重新启动。' }
}
if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') {throw '自动安装支持 Windows x64。'}
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $local) | Out-Null
if (Test-Path -LiteralPath $local) {throw '独立 Node.js 与发行校验值不同，已保留原文件。请检查 runtime\node 目录。'}
$temp=$local+'.'+[guid]::NewGuid().ToString('N')+'.part'
$size=91081032
[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
Write-Host '正在从 nodejs.org 获取独立运行环境，请稍候…'
try {
    for ($attempt=1; $attempt -le 5; $attempt++) {
        try {
            $offset=if (Test-Path -LiteralPath $temp) { (Get-Item -LiteralPath $temp).Length } else { 0 }
            $request=[Net.HttpWebRequest]::Create($url)
            $request.Timeout=30000
            $request.ReadWriteTimeout=60000
            if ($offset) { $request.AddRange([long]$offset) }
            $response=$request.GetResponse()
            try {
                if ([int]$response.StatusCode -eq 206) {
                    if ($response.Headers['Content-Range'] -ne "bytes $offset-91081031/$size") { throw '续传范围不正确。' }
                } else { $offset=0 }
                $source=$response.GetResponseStream()
                $dest=[IO.File]::Open($temp,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::Write,[IO.FileShare]::Read)
                try {
                    $dest.SetLength($offset)
                    $dest.Position=$offset
                    $buffer=New-Object byte[] 262144
                    $next=$offset
                    while (($count=$source.Read($buffer,0,$buffer.Length)) -gt 0) {
                        if ($dest.Position+$count -gt $size) {throw '运行环境文件大小异常。'}
                        $dest.Write($buffer,0,$count)
                        if ($dest.Position -gt $next) {
                            Write-Host ('Node.js  ' + [math]::Floor(100*$dest.Position/$size) + '%')
                            $next=$dest.Position+5MB
                        }
                    }
                    if ($dest.Position -ne $size) { throw '下载中断。' }
                } finally { $dest.Dispose();$source.Dispose() }
            } finally { $response.Dispose() }
            if ((Get-FileHash -LiteralPath $temp -Algorithm SHA256).Hash -ne $hash) { throw 'Node.js 文件校验失败。' }
            [IO.File]::Move($temp,$local)
            return $local
        } catch {
            if ($attempt -eq 5 -or ((Test-Path -LiteralPath $temp) -and (Get-Item -LiteralPath $temp).Length -ge $size)) {throw ('运行环境下载失败。请检查网络或安装 Node.js 22+ 后重试。'+$_.Exception.Message)}
            Write-Host '连接中断，正在重试…'
            Start-Sleep -Seconds 2
        }
    }
} finally { if (Test-Path -LiteralPath $temp) {Remove-Item -LiteralPath $temp -Force} }
