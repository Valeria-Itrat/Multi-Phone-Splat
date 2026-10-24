#Requires -Version 5.1
<#
.SYNOPSIS
Enable Android Wireless debugging over USB and verify every rig Wi-Fi connection.
.EXAMPLE
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\scripts\connect_wireless_debugging.ps1"
#>
[CmdletBinding()]
param(
    [string]$AdbExecutable = 'adb',
    [string]$InventoryPath,
    [ValidateRange(1, 120)][int]$DiscoveryTimeoutSeconds = 30,
    [ValidateRange(1, 60)][int]$CommandTimeoutSeconds = 10
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 may not populate PSScriptRoot in parameter defaults.
# Resolve the default after parameter binding, when the script scope is active.
if ([string]::IsNullOrWhiteSpace($InventoryPath)) {
    $InventoryPath = Join-Path -Path $PSScriptRoot -ChildPath '..\config\phone-inventory.json'
}
$adbPath = (Get-Command $AdbExecutable -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

function Invoke-RigAdb {
    param([string[]]$AdbArguments)
    # All arguments are individual ADB tokens, including validated device names.
    # Avoid a shell; no command-string interpolation or visible process window.
    foreach ($argument in $AdbArguments) {
        if ($argument -notmatch '^[A-Za-z0-9_.:/\[\]-]+$') { throw "Invalid ADB argument: $argument" }
    }
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $adbPath
    $start.Arguments = $AdbArguments -join ' '
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $start
    try {
        [void]$process.Start()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($CommandTimeoutSeconds * 1000)) {
            $process.Kill()
            throw "ADB command timed out: $($AdbArguments -join ' ')"
        }
        $output = $stdout.GetAwaiter().GetResult().Trim()
        $errorText = $stderr.GetAwaiter().GetResult().Trim()
        if ($process.ExitCode -ne 0) { throw "ADB failed: $errorText $output" }
        return $output
    } finally { $process.Dispose() }
}

function Get-RigAdbDevices {
    $devices = @{}
    foreach ($line in ((Invoke-RigAdb @('devices', '-l')) -split '\r?\n')) {
        if ($line -match '^(\S+)\s+(device|unauthorized|offline)(?:\s|$)') {
            $devices[$Matches[1]] = $Matches[2]
        }
    }
    return $devices
}

# The parentheses also enumerate JSON arrays in Windows PowerShell 5.1.
$inventory = @((Get-Content -LiteralPath $InventoryPath -Raw | ConvertFrom-Json))
if (-not $inventory.Count) { throw 'The phone inventory is empty.' }
$serials = @{}
foreach ($phone in $inventory) {
    $serial = [string]$phone.serial
    if ($serial -notmatch '^[A-Za-z0-9_-]+$' -or $serial -match '^emulator-') {
        throw "Invalid hardware serial in inventory: $serial"
    }
    if ($serials.ContainsKey($serial)) { throw "Duplicate hardware serial in inventory: $serial" }
    $serials[$serial] = $true
}
$devices = Get-RigAdbDevices
$rows = @(foreach ($phone in $inventory) {
    $serial = [string]$phone.serial
    $usbState = if ($devices.ContainsKey($serial)) { $devices[$serial] } else { 'missing' }
    $row = [pscustomobject]@{
        Camera = [string]$phone.id; Serial = $serial; USB = $usbState
        Before = ''; After = ''; IP = ''; Endpoint = ''; Status = 'Skipped'; Detail = ''
    }
    if ($usbState -eq 'missing') { $row.Detail = 'Not detected through USB.' }
    elseif ($usbState -ne 'device') {
        $row.Status = 'USB unavailable'
        $row.Detail = 'Unlock the phone and accept USB debugging authorization; check the cable if offline.'
    } else {
        try {
            if ((Invoke-RigAdb @('-s', $serial, 'shell', 'getprop', 'ro.serialno')) -ne $serial) {
                throw 'USB hardware serial does not match the inventory.'
            }
            $address = Invoke-RigAdb @('-s', $serial, 'shell', 'ip', '-f', 'inet', 'addr', 'show', 'wlan0')
            if ($address -notmatch 'inet\s+([0-9.]+)/') { throw 'Connect the phone to Wi-Fi first.' }
            $row.IP = $Matches[1]
            $row.Before = Invoke-RigAdb @('-s', $serial, 'shell', 'settings', 'get', 'global', 'adb_wifi_enabled')
            if ($row.Before -ne '1') {
                [void](Invoke-RigAdb @('-s', $serial, 'shell', 'settings', 'put', 'global', 'adb_wifi_enabled', '1'))
            }
            $row.After = Invoke-RigAdb @('-s', $serial, 'shell', 'settings', 'get', 'global', 'adb_wifi_enabled')
            if ($row.After -ne '1') { throw 'Wireless debugging stayed off. Check the phone for a network authorization prompt.' }
            $row.Status = 'Waiting for Wi-Fi'
            Write-Host "$($row.Camera): Wireless debugging $($row.Before) -> $($row.After), IP $($row.IP)"
        } catch {
            $row.Status = 'Failed'
            $row.Detail = $_.Exception.Message
        }
    }
    $row
})

$deadline = [DateTime]::UtcNow.AddSeconds($DiscoveryTimeoutSeconds)
do {
    $pending = @($rows | Where-Object { $_.Status -eq 'Waiting for Wi-Fi' })
    if (-not $pending.Count) { break }
    try { $services = Invoke-RigAdb @('mdns', 'services') }
    catch { $services = ''; Write-Warning $_.Exception.Message }
    $devices = Get-RigAdbDevices
    foreach ($row in $pending) {
        $candidates = @()
        foreach ($line in ($services -split '\r?\n')) {
            if ($line.Trim() -match '^(\S+)\s+_adb-tls-connect\._tcp\.?\s+([0-9.]+):(\d+)$') {
                # Use the current USB-reported IP even if mDNS returns a stale
                # or incorrect address. The service name supplies the port.
                if ($Matches[1].StartsWith("adb-$($row.Serial)-")) { $candidates += "$($row.IP):$($Matches[3])" }
            }
        }
        # Already-connected devices remain usable even when mDNS is unavailable.
        foreach ($transport in $devices.Keys) {
            if ($devices[$transport] -eq 'device' -and (
                $transport -match ('^' + [regex]::Escape($row.IP) + ':\d+$') -or
                ($transport.StartsWith("adb-$($row.Serial)-") -and $transport -match '\._adb-tls-connect\._tcp\.?$')
            )) { $candidates += $transport }
        }
        foreach ($endpoint in @($candidates | Select-Object -Unique)) {
            try {
                if ($devices[$endpoint] -ne 'device') {
                    $connection = Invoke-RigAdb @('connect', $endpoint)
                    if ($connection -notmatch '^(already )?connected to ') { throw $connection }
                }
                $actualSerial = Invoke-RigAdb @('-s', $endpoint, 'shell', 'getprop', 'ro.serialno')
                if ($actualSerial -ne $row.Serial) { throw 'Wi-Fi hardware serial mismatch; this endpoint was not accepted.' }
                $row.Endpoint = $endpoint
                $row.Status = 'Connected'
                $row.Detail = ''
                Write-Host "$($row.Camera): verified Wi-Fi connection $endpoint"
                break
            } catch { $row.Detail = $_.Exception.Message }
        }
    }
    if (@($rows | Where-Object { $_.Status -eq 'Waiting for Wi-Fi' }).Count -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Seconds 2
    }
} while ([DateTime]::UtcNow -lt $deadline)

foreach ($row in $rows | Where-Object { $_.Status -eq 'Waiting for Wi-Fi' }) {
    $row.Status = 'Not connected'
    if (-not $row.Detail) { $row.Detail = 'No usable Wi-Fi endpoint found. Check Wireless debugging, trust this network, or pair this PC on the phone.' }
}
$rows | Format-Table Camera, Serial, USB, Before, After, Endpoint, Status -AutoSize
foreach ($row in $rows | Where-Object { $_.USB -ne 'missing' -and $_.Status -ne 'Connected' }) {
    Write-Warning "$($row.Camera): $($row.Detail)"
}
$connected = @($rows | Where-Object { $_.Status -eq 'Connected' }).Count
$attached = @($rows | Where-Object { $_.USB -ne 'missing' }).Count
Write-Host "$connected / $attached attached rig cameras connected over Wi-Fi; $($rows.Count - $attached) absent from USB."
if ($attached -eq 0 -or $connected -ne $attached) { exit 1 }
