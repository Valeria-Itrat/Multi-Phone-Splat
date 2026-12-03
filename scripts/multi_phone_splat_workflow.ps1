param(
    [string]$CameraScopeRoot = "C:\Users\EXP_Research\OneDrive - Rice University\Documents\GitHub\CameraScope",

    [string]$DepthAnythingRoot = "C:\Users\EXP_Research\repo\Depth-Anything-3",

    [string[]]$Hosts = @(
        "192.168.50.101",
        "192.168.50.102",
        "192.168.50.103",
        "192.168.50.104",
        "192.168.50.105",
        "192.168.50.106",
        "192.168.50.107",
        "192.168.50.108"
    ),

    [string]$Python = "python",

    [string]$OutputRoot = "captures\multi-phone-splat",

    [string]$Prefix = "multi-phone-splat",

    [string]$CaptureReport = "",

    [string]$PcIp = "",

    [int]$UploadPort = 8080,

    [int]$SyncSamples = 30,

    [int]$PhaseIterations = 5,

    [double]$PhaseToleranceMs = 1.0,

    [int]$CaptureDelayMs = 2500,

    [int]$Iso = 100,

    [double]$ExposureMs = 8.0,

    [double]$FrameMs = 33.333,

    [double]$CaptureDurationSec = 0,

    [ValidateRange(1, 300)]
    [int]$FrameCount = 90,

    [ValidateSet("yuv-jpeg", "raw")]
    [string]$CaptureKind = "yuv-jpeg",

    [ValidateRange(1, 100)]
    [int]$JpegQuality = 90,

    [string]$PhoneInventoryPath = "config\phone-inventory.json",

    [string]$AdbExecutable = "adb",

    [int]$Da3ProcessRes = 504,

    [ValidateSet("upper_bound_resize", "lower_bound_resize", "upper_bound_crop")]
    [string]$Da3ProcessResMethod = "upper_bound_resize",

    [ValidateSet("low", "medium", "high")]
    [string]$Da3VideoQuality = "high",

    [ValidateSet("first", "middle", "saddle_balanced", "saddle_sim_range")]
    [string]$Da3RefViewStrategy = "saddle_balanced",

    [switch]$UseDa3Backend,

    [string]$Da3BackendUrl = "http://localhost:8008",

    [switch]$UseSequentialDa3,

    [switch]$OverwriteDa3,

    [string]$CalibrationSummary = "",

    [string]$Da3CameraIds = "",

    [string]$FrameSession = "",

    [string]$FrameFolder = "",

    [switch]$SkipCameraConfig,

    [switch]$SkipCapture,

    [switch]$SkipTimedCapture,

    [switch]$SkipUpload,

    [switch]$SkipImagePrep,

    [switch]$SkipDa3,

    [switch]$OpenPreview
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-FullPath {
    param([Parameter(Mandatory = $true)][string]$Path)

    $executionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
}

function Invoke-CameraScope {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)

    $cameraScopeCli = Join-Path $CameraScopeRoot "scripts\camerascope_cli.py"
    Push-Location $PSScriptRoot\..
    try {
        Write-Host ""
        Write-Host "CameraScope> $Python $cameraScopeCli $($Arguments -join ' ')"
        & $Python $cameraScopeCli @Arguments
        if ($LASTEXITCODE -ne 0) {
            throw "CameraScope command failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

function Convert-DngDirectory {
    param(
        [Parameter(Mandatory = $true)][string]$SourceDir,
        [Parameter(Mandatory = $true)][string]$ImageDir
    )

    New-Item -ItemType Directory -Force -Path $ImageDir | Out-Null

    $dngs = Get-ChildItem -LiteralPath $SourceDir -Recurse -File -Filter "*.dng" |
        Sort-Object FullName

    if ($dngs.Count -eq 0) {
        throw "No DNG files found under $SourceDir"
    }

    $magick = Get-Command "magick" -ErrorAction SilentlyContinue
    if ($null -eq $magick) {
        throw @"
Image preparation needs ImageMagick's 'magick' command to convert CameraScope DNG files to DA3-readable JPGs.
Install ImageMagick, or pre-convert the DNGs into $ImageDir and rerun with -SkipImagePrep.
"@
    }

    foreach ($dng in $dngs) {
        $targetDir = if ($dng.Directory.Name -like "frame-*") { Join-Path $ImageDir $dng.Directory.Name } else { $ImageDir }
        New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
        $jpg = Join-Path $targetDir "$([IO.Path]::GetFileNameWithoutExtension($dng.Name)).jpg"

        Write-Host "Converting $($dng.Name) -> $([IO.Path]::GetFileName($jpg))"
        & $magick.Source $dng.FullName -auto-orient -colorspace sRGB -quality 95 $jpg
        if ($LASTEXITCODE -ne 0) {
            throw "ImageMagick failed while converting $($dng.FullName)"
        }
    }
}

function Prepare-JpegDirectory {
    param(
        [Parameter(Mandatory = $true)][string]$SourceDir,
        [Parameter(Mandatory = $true)][string]$ImageDir
    )

    New-Item -ItemType Directory -Force -Path $ImageDir | Out-Null
    $jpgs = Get-ChildItem -LiteralPath $SourceDir -Recurse -File |
        Where-Object { $_.Extension -in @(".jpg", ".jpeg") } |
        Sort-Object FullName
    if ($jpgs.Count -eq 0) {
        throw "No synchronized JPEG files found under $SourceDir"
    }
    foreach ($jpg in $jpgs) {
        $targetDir = if ($jpg.Directory.Name -like "frame-*") { Join-Path $ImageDir $jpg.Directory.Name } else { $ImageDir }
        New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
        $destination = Join-Path $targetDir $jpg.Name
        Copy-Item -LiteralPath $jpg.FullName -Destination $destination -Force
        Write-Host "Prepared synchronized JPEG: $($jpg.Name)"
    }
}

function Get-OptionalValue {
    param(
        [Parameter(Mandatory = $true)]$Object,
        [Parameter(Mandatory = $true)][string]$Name
    )
    $property = $Object.PSObject.Properties[$Name]
    if ($null -ne $property) { return $property.Value }
    return $null
}

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Text
    )
    [IO.File]::WriteAllText($Path, $Text, [Text.UTF8Encoding]::new($false))
}

function Expand-CaptureReports {
    param(
        [Parameter(Mandatory = $true)][string[]]$Reports,
        [Parameter(Mandatory = $true)][string]$OutputDir
    )

    New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
    $expanded = @()
    foreach ($reportPath in $Reports) {
        $data = Get-Content -LiteralPath $reportPath -Raw | ConvertFrom-Json
        $frameCountProperty = $data.PSObject.Properties["frameCount"]
        $isSequence = ($null -ne $frameCountProperty) -and ([int]$frameCountProperty.Value -gt 0)
        if (-not $isSequence) {
            $expanded += (Resolve-Path -LiteralPath $reportPath).Path
            continue
        }

        for ($sequenceIndex = 0; $sequenceIndex -lt [int]$data.frameCount; $sequenceIndex++) {
            $rows = @()
            foreach ($hostResult in @($data.results)) {
                $framesProperty = $hostResult.PSObject.Properties["frames"]
                $hostFrames = if ($null -ne $framesProperty) { @($framesProperty.Value) } else { @() }
                $frameEvent = @($hostFrames | Where-Object { [int]$_.sequenceIndex -eq $sequenceIndex } | Select-Object -First 1)
                if ($frameEvent.Count -gt 0) {
                    $event = $frameEvent[0]
                    $saved = ([string](Get-OptionalValue -Object $event -Name "event") -eq "sequenceFrameSaved") -and [bool](Get-OptionalValue -Object $event -Name "ok")
                    $rows += [pscustomobject]@{
                        host = [string]$hostResult.host
                        ok = $saved
                        event = [string](Get-OptionalValue -Object $event -Name "event")
                        sequenceIndex = $sequenceIndex
                        targetLeaderNs = Get-OptionalValue -Object $event -Name "targetLeaderNs"
                        actualLeaderNs = Get-OptionalValue -Object $event -Name "actualLeaderNs"
                        targetLeaderErrorNs = Get-OptionalValue -Object $event -Name "targetLeaderErrorNs"
                        frameNumber = Get-OptionalValue -Object $event -Name "frameNumber"
                        file = Get-OptionalValue -Object $event -Name "file"
                        fileName = Get-OptionalValue -Object $event -Name "fileName"
                        sizeBytes = Get-OptionalValue -Object $event -Name "sizeBytes"
                        error = Get-OptionalValue -Object $event -Name "error"
                    }
                } else {
                    $rows += [pscustomobject]@{
                        host = [string]$hostResult.host
                        ok = $false
                        event = "sequenceFrameMissing"
                        sequenceIndex = $sequenceIndex
                        targetLeaderNs = [Int64]$data.targetLeaderNs + ([Int64]$data.intervalNs * $sequenceIndex)
                        actualLeaderNs = $null
                        targetLeaderErrorNs = $null
                        frameNumber = $null
                        file = $null
                        fileName = $null
                        sizeBytes = $null
                        error = "No saved or dropped event was reported for this sequence index"
                    }
                }
            }
            $targetLeaderNs = [Int64]$data.targetLeaderNs + ([Int64]$data.intervalNs * $sequenceIndex)
            $expandedReport = [pscustomobject]@{
                createdAt = [string]$data.createdAt
                prefix = [string]$data.prefix
                kind = [string]$data.kind
                sourceSequenceReport = (Resolve-Path -LiteralPath $reportPath).Path
                sequenceIndex = $sequenceIndex
                targetLeaderNs = $targetLeaderNs
                results = $rows
                summary = [pscustomobject]@{
                    count = $rows.Count
                    ok = @($rows | Where-Object { $_.ok }).Count
                    dropped = @($rows | Where-Object { -not $_.ok }).Count
                }
            }
            $expandedPath = Join-Path $OutputDir ("{0}-frame-{1:D6}.json" -f [IO.Path]::GetFileNameWithoutExtension($reportPath), $sequenceIndex)
            Write-Utf8NoBom -Path $expandedPath -Text ($expandedReport | ConvertTo-Json -Depth 8)
            $expanded += $expandedPath
        }
    }
    return $expanded
}

function Group-CapturedFiles {
    param(
        [Parameter(Mandatory = $true)][string[]]$Reports,
        [Parameter(Mandatory = $true)][string]$SourceDir,
        [Parameter(Mandatory = $true)][string]$FramesRoot
    )

    $reportData = @(
        @(
            foreach ($reportPath in $Reports) {
                $data = Get-Content -LiteralPath $reportPath -Raw | ConvertFrom-Json
                [pscustomobject]@{ Path = $reportPath; Data = $data }
            }
        ) | Sort-Object { [Int64]$_.Data.targetLeaderNs }
    )
    if ($reportData.Count -eq 0) { throw "No capture reports were available for grouping" }

    $createdAt = [DateTime]::Parse([string]$reportData[0].Data.createdAt)
    $sessionDir = Join-Path $FramesRoot ("capture-{0}" -f $createdAt.ToString("yyyyMMdd-HHmmss"))
    New-Item -ItemType Directory -Force -Path $sessionDir | Out-Null

    $filesByName = @{}
    Get-ChildItem -LiteralPath $SourceDir -Recurse -File | ForEach-Object {
        if (-not $filesByName.ContainsKey($_.Name)) { $filesByName[$_.Name] = $_.FullName }
    }

    $manifestFrames = @()
    for ($frameIndex = 0; $frameIndex -lt $reportData.Count; $frameIndex++) {
        $report = $reportData[$frameIndex].Data
        $allResults = @($report.results)
        $results = @($allResults | Where-Object { (Get-OptionalValue -Object $_ -Name "ok") -and (Get-OptionalValue -Object $_ -Name "fileName") -and $null -ne (Get-OptionalValue -Object $_ -Name "actualLeaderNs") })
        $leaderValues = @($results | ForEach-Object { [Int64]$_.actualLeaderNs } | Sort-Object)
        if ($leaderValues.Count -gt 0) {
            $middle = [int][Math]::Floor($leaderValues.Count / 2)
            $groupLeaderNs = if (($leaderValues.Count % 2) -eq 0) { [Int64][Math]::Floor(([decimal]$leaderValues[$middle - 1] + [decimal]$leaderValues[$middle]) / 2) } else { $leaderValues[$middle] }
        } else {
            $groupLeaderNs = [Int64]$report.targetLeaderNs
        }
        $frameName = "frame-{0:D6}-leader-{1}" -f $frameIndex, $groupLeaderNs
        $frameDir = Join-Path $sessionDir $frameName
        New-Item -ItemType Directory -Force -Path $frameDir | Out-Null
        $frameFiles = @()

        foreach ($result in $results) {
            $source = $filesByName[[string]$result.fileName]
            if ([string]::IsNullOrWhiteSpace($source)) { throw "Uploaded file not found for $($result.host): $($result.fileName)" }
            $deviceNumber = ([string]$result.host).Split('.')[-1]
            $destinationName = "cam$deviceNumber-$($result.fileName)"
            Copy-Item -LiteralPath $source -Destination (Join-Path $frameDir $destinationName) -Force
            $frameFiles += [pscustomobject]@{
                device = "cam$deviceNumber"
                host = [string]$result.host
                file = $destinationName
                actualLeaderNs = [Int64]$result.actualLeaderNs
                frameNumber = [Int64]$result.frameNumber
                dropped = $false
                error = $null
            }
        }
        foreach ($result in @($allResults | Where-Object { -not (Get-OptionalValue -Object $_ -Name "ok") })) {
            $deviceNumber = ([string]$result.host).Split('.')[-1]
            $errorValue = Get-OptionalValue -Object $result -Name "error"
            $eventValue = Get-OptionalValue -Object $result -Name "event"
            $frameFiles += [pscustomobject]@{
                device = "cam$deviceNumber"
                host = [string]$result.host
                file = $null
                actualLeaderNs = $null
                frameNumber = $null
                dropped = $true
                error = if ($errorValue) { [string]$errorValue } else { [string]$eventValue }
            }
        }
        $manifestFrames += [pscustomobject]@{
            frameIndex = $frameIndex
            folder = $frameName
            groupedLeaderNs = $groupLeaderNs
            targetLeaderNs = [Int64]$report.targetLeaderNs
            files = $frameFiles
            savedCount = $results.Count
            droppedCount = @($allResults | Where-Object { -not (Get-OptionalValue -Object $_ -Name "ok") }).Count
        }
        Write-Host "Grouped frame $frameIndex at leader $groupLeaderNs with $($results.Count) saved and $(@($allResults | Where-Object { -not (Get-OptionalValue -Object $_ -Name "ok") }).Count) dropped"
    }

    [pscustomobject]@{ createdAt = (Get-Date).ToString("o"); sourceReports = $Reports; frames = $manifestFrames } |
        ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $sessionDir "frame-manifest.json") -Encoding UTF8
    return $sessionDir
}

function Get-LatestCaptureReport {
    if (-not [string]::IsNullOrWhiteSpace($CaptureReport)) {
        if (-not (Test-Path -LiteralPath $CaptureReport)) {
            throw "Capture report not found: $CaptureReport"
        }

        return (Resolve-Path -LiteralPath $CaptureReport).Path
    }

    $captureDir = Join-Path (Resolve-FullPath ".") ".camerascope\captures"
    $report = Get-ChildItem -LiteralPath $captureDir -File -Filter "$Prefix-*.json" |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1

    if ($null -eq $report) {
        throw "No capture report matching $Prefix-*.json was found in $captureDir"
    }

    $report.FullName
}

if (((-not $SkipCameraConfig) -or (-not $SkipCapture) -or (-not $SkipUpload)) -and (-not (Test-Path -LiteralPath $CameraScopeRoot))) {
    throw "CameraScope root not found: $CameraScopeRoot"
}

$Hosts = @(
    foreach ($hostName in $Hosts) {
        foreach ($part in ($hostName -split ",")) {
            $trimmed = $part.Trim()
            if (-not [string]::IsNullOrWhiteSpace($trimmed)) {
                $trimmed
            }
        }
    }
)

$da3Runner = Join-Path $DepthAnythingRoot "scripts\run_da3_gaussian_splats.ps1"
if (-not $SkipDa3) {
    if (-not (Test-Path -LiteralPath $DepthAnythingRoot)) {
        throw "Depth-Anything-3 root not found: $DepthAnythingRoot"
    }
    if (-not (Test-Path -LiteralPath $da3Runner)) {
        throw "DA3 Gaussian splat runner not found: $da3Runner"
    }
}

$outputRootFull = Resolve-FullPath $OutputRoot
$uploadDir = Join-Path $outputRootFull "uploads"
$imageDir = Join-Path $outputRootFull "images"
$splatDir = Join-Path $outputRootFull "splats"
$framesRoot = Join-Path $outputRootFull "frames"
$logsDir = Join-Path $outputRootFull "logs"
$captureReportManifest = Join-Path $outputRootFull "capture-reports.json"
$latestFramesPointer = Join-Path $outputRootFull "latest-frames.txt"
$groupedFramesDir = $null

New-Item -ItemType Directory -Force -Path $uploadDir, $imageDir, $splatDir, $framesRoot, $logsDir | Out-Null

Write-Host "Multi-phone splat workflow"
Write-Host "  Phones: $($Hosts -join ', ')"
Write-Host "  Output: $outputRootFull"

if (-not $SkipCameraConfig) {
    foreach ($hostName in $Hosts) {
        $rawFlag = if ($CaptureKind -eq "raw") { "--raw" } else { "--no-raw" }
        Invoke-CameraScope -Arguments @("--host", $hostName, "set", "--capture", $rawFlag, "--iso", "$Iso", "--exposure-ms", "$ExposureMs", "--frame-ms", "$FrameMs")
    }
}

$captureReports = @()
if (-not $SkipCapture) {
    Invoke-CameraScope -Arguments (@("sync-many", "--hosts") + $Hosts + @("--count", "$SyncSamples", "--jobs", "$($Hosts.Count)"))
    if (-not $SkipTimedCapture) {
        $frameCount = if ($CaptureDurationSec -gt 0) { [Math]::Max(1, [int][Math]::Round(($CaptureDurationSec * 1000) / $FrameMs, [MidpointRounding]::AwayFromZero)) } else { $FrameCount }
        Write-Host "Capturing $frameCount synchronized time frame(s) over $CaptureDurationSec second(s)..."
        if ($CaptureKind -eq "yuv-jpeg") {
            if ($frameCount -gt 300) {
                throw "CameraScope capture-sequence supports at most 300 frames. Reduce duration or frame rate (requested $frameCount frames)."
            }
            $sequenceTimeoutSec = [Math]::Max(60, [Math]::Ceiling(($frameCount * $FrameMs) / 1000) + 30)
            $captureArgs = @("capture-sequence", "--hosts") + $Hosts + @("--jobs", "$($Hosts.Count)", "--align-first", "--frame-count", "$frameCount", "--jpeg-quality", "$JpegQuality", "--completion-timeout", "$sequenceTimeoutSec", "--prefix", $Prefix)
            Invoke-CameraScope -Arguments $captureArgs
            $sequenceReportPath = Get-LatestCaptureReport
            $captureReports += $sequenceReportPath
            $sequenceReport = Get-Content -LiteralPath $sequenceReportPath -Raw | ConvertFrom-Json
            Write-Host "Sequence complete: saved $($sequenceReport.summary.savedFrames) / dropped $($sequenceReport.summary.droppedFrames)"
        } else {
            Invoke-CameraScope -Arguments (@("phase-align", "--hosts") + $Hosts + @("--anchor-delay-ms", "15000", "--iterations", "$PhaseIterations", "--tolerance-ms", "$PhaseToleranceMs"))
            Invoke-CameraScope -Arguments (@("phase-status", "--hosts") + $Hosts)
            for ($frameIndex = 0; $frameIndex -lt $frameCount; $frameIndex++) {
                $framePrefix = if ($frameCount -gt 1) { "$Prefix-frame-$($frameIndex.ToString('D5'))" } else { $Prefix }
                $delay = if ($frameIndex -eq 0) { $CaptureDelayMs } else { [Math]::Max(50, [int][Math]::Ceiling($FrameMs)) }
                $captureArgs = @("capture-at", "--hosts") + $Hosts + @("--delay-ms", "$delay", "--kind", $CaptureKind, "--prefix", $framePrefix)
                Invoke-CameraScope -Arguments $captureArgs
                $captureReports += Get-LatestCaptureReport
            }
        }
        $captureReports | ConvertTo-Json | Set-Content -LiteralPath $captureReportManifest -Encoding UTF8
        Write-Host "Saved $($captureReports.Count) capture report(s) for the transfer stage: $captureReportManifest"
    }
}

if (($captureReports.Count -eq 0) -and (-not $SkipUpload)) {
    if (-not [string]::IsNullOrWhiteSpace($CaptureReport)) {
        $captureReports = @(Get-LatestCaptureReport)
    } elseif (Test-Path -LiteralPath $captureReportManifest) {
        $captureReports = @((Get-Content -LiteralPath $captureReportManifest -Raw | ConvertFrom-Json))
        $captureReports = @($captureReports | ForEach-Object { [string]$_ } | Where-Object { Test-Path -LiteralPath $_ })
        if ($captureReports.Count -eq 0) {
            throw "The latest capture manifest contains no reports that still exist: $captureReportManifest"
        }
    } else {
        $captureReports = @(Get-LatestCaptureReport)
    }
}
if ($captureReports.Count -gt 0) {
    Write-Host "Capture reports selected: $($captureReports.Count)"
}

if (-not $SkipUpload) {
    $sequenceReport = $null
    if ($captureReports.Count -eq 1) {
        $candidateReport = Get-Content -LiteralPath $captureReports[0] -Raw | ConvertFrom-Json
        if ($null -ne $candidateReport.PSObject.Properties["frameCount"]) {
            $sequenceReport = $captureReports[0]
        }
    }

    if ($null -ne $sequenceReport) {
        $inventoryFull = Resolve-FullPath $PhoneInventoryPath
        if (-not (Test-Path -LiteralPath $inventoryFull)) {
            throw "Phone inventory not found: $inventoryFull"
        }
        $transferHelper = Join-Path (Resolve-FullPath ".") "scripts\transfer_sequence_report.js"
        if (-not (Test-Path -LiteralPath $transferHelper)) {
            throw "Sequence transfer helper not found: $transferHelper"
        }
        $node = Get-Command "node" -ErrorAction SilentlyContinue
        if ($null -eq $node) {
            throw "Node.js is required for exact sequence-report ADB transfer"
        }

        Write-Host "Pulling exact frames[].file paths from the CameraScope sequence report..."
        & $node.Source $transferHelper --report $sequenceReport --output-root $OutputRoot --inventory $inventoryFull --adb $AdbExecutable
        if ($LASTEXITCODE -ne 0) {
            throw "CameraScope sequence ADB transfer failed with exit code $LASTEXITCODE"
        }
        $groupedFramesDir = (Get-Content -LiteralPath $latestFramesPointer -Raw).Trim()
        Write-Host "Latest grouped frame session: $groupedFramesDir"
    } else {
        if ([string]::IsNullOrWhiteSpace($PcIp)) {
            throw "Provide -PcIp for RAW phone HTTP uploads, for example -PcIp 192.168.50.10"
        }

        $expandedReportDir = Join-Path $logsDir "expanded-capture-reports"
        $frameReports = @(Expand-CaptureReports -Reports $captureReports -OutputDir $expandedReportDir)
        Write-Host "Expanded $($captureReports.Count) capture report(s) into $($frameReports.Count) transferable frame report(s)"
        $receiverOutLog = Join-Path $logsDir "receive-uploads.out.log"
        $receiverErrLog = Join-Path $logsDir "receive-uploads.err.log"
        $receiverArgs = @(
            (Join-Path $CameraScopeRoot "scripts\camerascope_cli.py"),
            "receive-uploads",
            "--bind", "0.0.0.0",
            "--port", "$UploadPort",
            "--output-dir", $uploadDir
        )

        Write-Host "Starting upload receiver on port $UploadPort..."
        $receiver = Start-Process -FilePath $Python -ArgumentList $receiverArgs -WorkingDirectory (Resolve-FullPath ".") -PassThru -WindowStyle Hidden -RedirectStandardOutput $receiverOutLog -RedirectStandardError $receiverErrLog
        Start-Sleep -Seconds 2

        try {
            $uploadUrl = "http://${PcIp}:$UploadPort/upload"
            foreach ($report in $frameReports) {
                $frameReport = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
                $uploadHosts = @($frameReport.results | Where-Object { $_.ok -and $_.file } | ForEach-Object { [string]$_.host })
                if ($uploadHosts.Count -eq 0) {
                    Write-Host "No saved files to upload for frame report: $report"
                    continue
                }
                Invoke-CameraScope -Arguments (@("--completion-timeout", "60", "upload-file", "--hosts") + $uploadHosts + @("--upload-url", $uploadUrl, "--capture-report", $report, "--jobs", "1"))
            }
            Start-Sleep -Seconds 2
        } finally {
            if ($null -ne $receiver -and -not $receiver.HasExited) {
                Stop-Process -Id $receiver.Id
            }
        }
        $groupedFramesDir = Group-CapturedFiles -Reports $frameReports -SourceDir $uploadDir -FramesRoot $framesRoot
        Set-Content -LiteralPath $latestFramesPointer -Value $groupedFramesDir -Encoding UTF8
        Write-Host "Latest grouped frame session: $groupedFramesDir"
    }
}

if (-not [string]::IsNullOrWhiteSpace($FrameSession)) {
    $selectedSession = (Resolve-Path -LiteralPath $FrameSession).Path
    $resolvedFramesRoot = (Resolve-Path -LiteralPath $framesRoot).Path.TrimEnd("\")
    $framesPrefix = "$resolvedFramesRoot\"
    if (-not $selectedSession.StartsWith($framesPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Selected frame session is outside the configured frames root: $selectedSession"
    }
    $groupedFramesDir = $selectedSession
    Write-Host "Selected grouped frame session: $groupedFramesDir"
}
elseif ($null -eq $groupedFramesDir -and (Test-Path -LiteralPath $latestFramesPointer)) {
    $candidateFramesDir = (Get-Content -LiteralPath $latestFramesPointer -Raw).Trim()
    if (Test-Path -LiteralPath $candidateFramesDir) { $groupedFramesDir = $candidateFramesDir }
}

$activeImageDir = $imageDir
$activeSplatDir = $splatDir
if ($null -ne $groupedFramesDir) {
    $sessionName = Split-Path -Leaf $groupedFramesDir
    $activeImageDir = Join-Path $imageDir $sessionName
    $activeSplatDir = Join-Path $splatDir $sessionName
}

$isUnitySession = $false
if ($groupedFramesDir -and (Test-Path -LiteralPath (Join-Path $groupedFramesDir "frame-manifest.json"))) {
    $inputManifest = Get-Content -LiteralPath (Join-Path $groupedFramesDir "frame-manifest.json") -Encoding UTF8 -Raw | ConvertFrom-Json
    $isUnitySession = (Get-OptionalValue -Object $inputManifest -Name "source") -eq "unity"
}
if (-not $SkipImagePrep -and $isUnitySession) {
    & node (Join-Path $PSScriptRoot "prepare_unity_da3.js") $groupedFramesDir $activeImageDir $FrameFolder
    if ($LASTEXITCODE -ne 0) { throw "Could not prepare Unity images for DA3." }
} elseif (-not $SkipImagePrep) {
    if ($null -eq $groupedFramesDir) { throw "No grouped capture session is available. Transfer files before computing splats." }
    $frameSourceDir = $groupedFramesDir
    if (-not [string]::IsNullOrWhiteSpace($FrameFolder)) {
        $frameSourceDir = Join-Path $groupedFramesDir $FrameFolder
        if (-not (Test-Path -LiteralPath $frameSourceDir -PathType Container)) {
            throw "Selected frame folder is unavailable: $FrameFolder"
        }
    }
    $groupedJpegs = @(Get-ChildItem -LiteralPath $frameSourceDir -Recurse -File | Where-Object { $_.Extension -in @(".jpg", ".jpeg") })
    if ($groupedJpegs.Count -gt 0) {
        Prepare-JpegDirectory -SourceDir $frameSourceDir -ImageDir $activeImageDir
    } else {
        Convert-DngDirectory -SourceDir $frameSourceDir -ImageDir $activeImageDir
    }
}

if (-not $SkipDa3) {
    $frameImageDirs = @(Get-ChildItem -LiteralPath $activeImageDir -Directory | Where-Object { $_.Name -match '^frame[-_]' } | Sort-Object Name)
    if (-not [string]::IsNullOrWhiteSpace($FrameFolder)) {
        $frameImageDirs = @($frameImageDirs | Where-Object { $_.Name -eq $FrameFolder })
    }
    if ($frameImageDirs.Count -eq 0) { throw "No prepared frame folders found under $activeImageDir" }
    if ($UseSequentialDa3) {
        $sequentialRunner = Join-Path (Resolve-FullPath ".") "scripts\run_da3_sequential.py"
        $da3Python = Join-Path $DepthAnythingRoot "venv\Scripts\python.exe"
        if (-not (Test-Path -LiteralPath $da3Python)) { throw "DA3 venv Python not found: $da3Python" }
        $da3Args = @(
            $sequentialRunner,
            "--da3-root", $DepthAnythingRoot,
            "--image-root", $activeImageDir,
            "--output-root", $activeSplatDir,
            "--process-res", "$Da3ProcessRes",
            "--process-res-method", $Da3ProcessResMethod,
            "--ref-view-strategy", $Da3RefViewStrategy,
            "--preview-video",
            "--preview-fps", "30"
        )
        if (-not [string]::IsNullOrWhiteSpace($FrameFolder)) { $da3Args += @("--frame-folder", $FrameFolder) }
        if ($OverwriteDa3) { $da3Args += "--overwrite-existing" }
        if (-not [string]::IsNullOrWhiteSpace($CalibrationSummary)) {
            $calibrationPath = (Resolve-Path -LiteralPath $CalibrationSummary).Path
            $da3Args += @("--calibration-summary", $calibrationPath)
            Write-Host "DA3 calibrated cameras: $calibrationPath"
        } else { Write-Host "DA3 will estimate camera poses" }
        if (-not [string]::IsNullOrWhiteSpace($Da3CameraIds)) {
            $da3Args += @("--camera-ids", $Da3CameraIds)
            Write-Host "DA3 selected cameras: $Da3CameraIds"
        }
        Write-Host "DA3 persistent sequence: loading the model once for $($frameImageDirs.Count) frame(s)"
        & $da3Python @da3Args
        if ($LASTEXITCODE -ne 0) { throw "DA3 Gaussian splat sequence export failed with exit code $LASTEXITCODE" }
    } else {
        foreach ($frameImageDir in $frameImageDirs) {
            $frameSplatDir = Join-Path $activeSplatDir $frameImageDir.Name
            New-Item -ItemType Directory -Force -Path $frameSplatDir | Out-Null
            if (-not [string]::IsNullOrWhiteSpace($CalibrationSummary)) {
                throw "Calibrated DA3 input currently requires -UseSequentialDa3"
            }
            # PowerShell script parameters must be splatted by name. An array
            # splat is positional and causes strings such as "-ProcessRes" to
            # be bound as values instead of being recognized as parameter names.
            $da3Params = @{
                ImageDir = $frameImageDir.FullName
                OutputDir = $frameSplatDir
                ProcessRes = $Da3ProcessRes
                ProcessResMethod = $Da3ProcessResMethod
                GsVideoQuality = $Da3VideoQuality
                RefViewStrategy = $Da3RefViewStrategy
                AutoCleanup = $true
            }

            if ($UseDa3Backend) {
                $da3Params.UseBackend = $true
                $da3Params.BackendUrl = $Da3BackendUrl
            }
            if ($OpenPreview) { $da3Params.OpenPreview = $true }

            $da3DisplayArgs = @(
                "-ImageDir", $frameImageDir.FullName,
                "-OutputDir", $frameSplatDir,
                "-ProcessRes", "$Da3ProcessRes",
                "-ProcessResMethod", $Da3ProcessResMethod,
                "-GsVideoQuality", $Da3VideoQuality,
                "-RefViewStrategy", $Da3RefViewStrategy,
                "-AutoCleanup"
            )
            if ($UseDa3Backend) { $da3DisplayArgs += @("-UseBackend", "-BackendUrl", $Da3BackendUrl) }
            if ($OpenPreview) { $da3DisplayArgs += "-OpenPreview" }

            Write-Host ""
            Write-Host "DA3> $da3Runner $($da3DisplayArgs -join ' ')"
            & $da3Runner @da3Params
            if ($LASTEXITCODE -ne 0) {
                throw "DA3 Gaussian splat export failed for $($frameImageDir.Name) with exit code $LASTEXITCODE"
            }
        }
    }
}

Write-Host ""
Write-Host "Workflow complete."
Write-Host "  Upload staging: $uploadDir"
Write-Host "  Grouped frames: $groupedFramesDir"
Write-Host "  DA3 images:     $activeImageDir"
Write-Host "  Splat outputs:  $activeSplatDir"
