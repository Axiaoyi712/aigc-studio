param([string]$OutputDirectory,[switch]$Staged)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
if (!$OutputDirectory) { $OutputDirectory=Join-Path $root 'dist' }
$out=[IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $out -Force | Out-Null
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw '需要 Windows x64 与 .NET Framework 4.8。' }
$files=@(Get-Content -LiteralPath (Join-Path $PSScriptRoot 'release-files.txt') -Encoding UTF8)
if ($files.Count -ne ($files|Sort-Object -Unique).Count) {throw '发布清单中有重复条目。'}
foreach ($file in $files) {
    if ($file -notmatch '^[\w./-]+\.(?:ps1|cmd|py|txt|mjs|js|md|svg|html|css|json)$' -or
        $file -match '^/|\.{2}|^(?:config\.json|data/|runtime/|models/|output/|projects/|library/(?!catalog\.example\.json$))' -or
        ($file -like '*.json' -and $file -notmatch '^(?:(?:package|model-catalog|model-manifest|config.example|library/catalog.example)|workflows/[\w-]+)\.json$')) {
        throw "不允许的发布文件 $file"
    }
}
$tree=if ($Staged) {git -C $root write-tree} else {git -C $root rev-parse 'HEAD^{tree}'}
if ($LASTEXITCODE -or $tree -notmatch '^[0-9a-f]{40,64}$') { throw '无法获取 Git 发布树。' }
foreach ($source in @('scripts/Installer.cs','scripts/release-files.txt','scripts/build-release.ps1')) {
    git -C $root diff --quiet $tree -- $source
    if ($LASTEXITCODE) {throw "构建文件与 Git 发布树不一致 $source"}
    git -C $root cat-file -e ($tree+':'+$source)
    if ($LASTEXITCODE) {throw "缺少构建文件 $source"}
}
$zip=Join-Path $out 'AIGC-Studio-Portable.zip'
$exe=Join-Path $out 'AIGC-Studio-Windows-x64-Setup.exe'
$checksums=Join-Path $out 'SHA256SUMS.txt'
foreach ($path in @($zip,$exe,$checksums)) {
    if(Test-Path -LiteralPath $path){throw "请指定空的输出目录，保留已有文件 $path"}
}
$raw=Join-Path $out ([guid]::NewGuid().ToString('N')+'.tmp')
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$utf8=[Text.UTF8Encoding]::new($false,$true)
try {
    git -C $root archive --format=zip "--output=$raw" $tree -- $files
    if ($LASTEXITCODE) { throw '无法导出 Git 文件。' }
    $inputZip=[IO.Compression.ZipFile]::Open($raw,'Read',$utf8)
    $outputZip=[IO.Compression.ZipFile]::Open($zip,'Create',[Text.Encoding]::UTF8)
    try {
        foreach ($name in $files) {
            $item=$inputZip.GetEntry($name)
            if (!$item -or $item.Length -gt 1MB) {throw "无效的发布条目 $name"}
            $stream=$item.Open()
            $reader=[IO.StreamReader]::new($stream,$utf8,$false)
            try { $text=$reader.ReadToEnd() } finally { $reader.Dispose() }
            if ($text.Contains([char]0) -or $text -match 'version https://git-lfs.github.com/spec/v1') {throw "意外的二进制文件或 LFS 指针 $name"}
            if ($name -match '\.(cmd|ps1)$') {
                $text=$text -replace '\r?\n',[Environment]::NewLine
                if ($name -like '*.ps1' -and $text[0] -ne [char]0xFEFF -and $text -match '[^\x00-\x7F]') { $text=([string][char]0xFEFF)+$text }
            }
            $entry=$outputZip.CreateEntry($name,'Optimal')
            $entry.LastWriteTime=[DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
            $output=$entry.Open()
            try {
                $bytes=$utf8.GetBytes($text)
                $output.Write($bytes,0,$bytes.Length)
            } finally { $output.Dispose() }
        }
    } finally { $outputZip.Dispose(); $inputZip.Dispose() }
} finally { if (Test-Path -LiteralPath $raw) {Remove-Item -LiteralPath $raw} }

& $compiler /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /reference:System.IO.Compression.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/resource:$zip,studio.zip" "/out:$exe" (Join-Path $PSScriptRoot 'Installer.cs')
if ($LASTEXITCODE) {throw 'Windows 安装程序编译失败。'}
$lines=foreach ($file in @($zip,$exe)) {
    (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()+'  '+(Split-Path -Leaf $file)
}
[IO.File]::WriteAllLines($checksums,[string[]]$lines,[Text.Encoding]::ASCII)
Write-Host "构建完成 $tree 共 $($files.Count) 个文件"
$lines
