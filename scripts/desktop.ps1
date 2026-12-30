param([ValidateSet('folder','model','shortcut','open','detect')][string]$Action,[string]$Path)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
if ($Action -eq 'detect') {
    $roots=@(Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" -ErrorAction SilentlyContinue | Where-Object {
        $_.ExecutablePath -like '*\python_embeded\python*.exe' -and $_.CommandLine -match 'main\.py'
    } | ForEach-Object { Join-Path (Split-Path -Parent (Split-Path -Parent $_.ExecutablePath)) 'ComfyUI' })
    $drives=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { [ordered]@{name=$_.DeviceID+'\';free=[long]$_.FreeSpace} })
    [ordered]@{roots=$roots;drives=$drives;system=(Get-CimInstance Win32_OperatingSystem).Caption} |ConvertTo-Json -Compress -Depth 4
    return
}
if ($Action -eq 'shortcut') {
    $file=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) '我的 AIGC.lnk'
    $shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut($file)
    $target=Join-Path $Path '启动我的AIGC.cmd'
    if ((Test-Path -LiteralPath $file) -and $shortcut.TargetPath -ne $target) { throw '同名快捷方式已经存在，已保留。' }
    $shortcut.TargetPath=$target
    $shortcut.WorkingDirectory=$Path
    $shortcut.Save()
    return
}
if ($Action -eq 'open') {
    if (!(Test-Path -LiteralPath $Path -PathType Container)) {throw '文件夹不存在。'}
    Invoke-Item -LiteralPath $Path
    return
}
Add-Type -AssemblyName System.Windows.Forms
$owner=New-Object Windows.Forms.Form
$owner.TopMost=$true
$owner.ShowInTaskbar=$false
$owner.Opacity=0
$owner.Show()
if ($Action -eq 'folder') {
    $dialog=New-Object Windows.Forms.FolderBrowserDialog
    $dialog.Description='请选取安装目录、ComfyUI 或模型共享目录'
} else {
    $dialog=New-Object Windows.Forms.OpenFileDialog
    $dialog.Filter='模型文件|*.safetensors;*.pth'
}
try {
    if ($dialog.ShowDialog($owner) -eq 'OK') {
        if ($Action -eq 'folder') { $dialog.SelectedPath } else { $dialog.FileName }
    }
} finally { $dialog.Dispose();$owner.Dispose() }
