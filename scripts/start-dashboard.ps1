[CmdletBinding()]
param([switch]$InstallShortcut)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$appName = 'Synced Splat Control'

if ($InstallShortcut) {
    $desktop = [Environment]::GetFolderPath('DesktopDirectory')
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut((Join-Path $desktop "$appName.lnk"))
    $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $shortcut.Arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File "' + $PSCommandPath + '"'
    $shortcut.WorkingDirectory = $projectRoot
    $shortcut.IconLocation = (Join-Path $projectRoot 'public\assets\rig-console.ico') + ',0'
    $shortcut.Description = 'Start the local capture and reconstruction dashboard'
    $shortcut.WindowStyle = 7
    $shortcut.Save()
    return
}

function Test-Dashboard([uri]$Url) {
    $request = [Net.WebRequest]::Create($Url)
    $request.Proxy = $null
    $request.Timeout = 1200
    $request.ReadWriteTimeout = 1200
    $request.AllowAutoRedirect = $false
    try {
        $response = $request.GetResponse()
    } catch [Net.WebException] {
        if ($null -eq $_.Exception.Response) { return $false }
        $_.Exception.Response.Close()
        throw "Another service is responding at $Url."
    }
    try {
        $reader = New-Object IO.StreamReader($response.GetResponseStream())
        try { $html = $reader.ReadToEnd() } finally { $reader.Dispose() }
        if ($html.Contains('<title>Synced Splat Control | Rice EXP LAB</title>')) { return $true }
        throw "Another service is responding at $Url."
    } finally {
        $response.Close()
    }
}

$lock = $null
$ownsLock = $false
try {
    $port = if ($env:PORT) { [int]$env:PORT } else { 4173 }
    if ($port -lt 1 -or $port -gt 65535) { throw "Invalid dashboard port: $port" }
    $url = "http://127.0.0.1:$port/"
    $lock = [Threading.Mutex]::new($false, "Local\SyncedSplatControl-Launcher-$port")
    try { $ownsLock = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ownsLock = $true }
    if (!$ownsLock) { return } # Another click is already opening the dashboard.

    if (!(Test-Dashboard $url)) {
        $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (!$node) { throw 'Install Node.js 20 or newer, then open the dashboard again.' }
        $logDir = Join-Path $projectRoot '.camerascope'
        [void][IO.Directory]::CreateDirectory($logDir)
        $errorLog = Join-Path $logDir "dashboard-$port.stderr.log"
        $server = Start-Process -FilePath $node.Source -ArgumentList 'server.js' -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput (Join-Path $logDir "dashboard-$port.stdout.log") -RedirectStandardError $errorLog
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while (!(Test-Dashboard $url)) {
            if ($server.HasExited -or $timer.Elapsed.TotalSeconds -ge 45) {
                throw "The dashboard did not start. See $errorLog"
            }
            Start-Sleep -Milliseconds 250
        }
    }
    Start-Process -FilePath $url
} catch {
    $shell = New-Object -ComObject WScript.Shell
    [void]$shell.Popup($_.Exception.Message, 0, $appName, 16)
    exit 1
} finally {
    if ($ownsLock) { $lock.ReleaseMutex() }
    if ($lock) { $lock.Dispose() }
}
