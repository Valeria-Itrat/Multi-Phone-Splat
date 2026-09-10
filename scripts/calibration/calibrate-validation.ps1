$ErrorActionPreference = "Stop"

$Root = "C:\Users\EXP_Research\OneDrive - Rice University\Documents\Multi-Phone-Splat"
Set-Location $Root

$Python = "$Root\.venv-calibration\Scripts\python.exe"

$CalibrationSession = "$Root\captures\multi-phone-splat\calibration\charuco-20260903T193027670Z\session.json"
$ValidationSession = "$Root\captures\multi-phone-splat\calibration\charuco-20260904T184234349Z\session.json"

$Intrinsics = "$Root\captures\multi-phone-splat\calibration\charuco-20260903T193027670Z\analysis\calibration-k1-filtered\intrinsics.json"
$Extrinsics = "$Root\captures\multi-phone-splat\calibration\charuco-20260903T193027670Z\analysis\calibration-k1-filtered\extrinsics-camera-frame.json"

$ValidationOutput = "$Root\captures\multi-phone-splat\calibration\charuco-20260904T184234349Z\analysis\validation-k1-filtered"

New-Item -ItemType Directory -Force -Path $ValidationOutput | Out-Null

$Validation = Get-Content -LiteralPath $ValidationSession -Raw | ConvertFrom-Json
$UsefulPoses = @(2, 5, 6, 7, 9, 10, 11, 12)

foreach ($Pose in $Validation.poses) {
    if ($UsefulPoses -notcontains [int]$Pose.index) {
        continue
    }

    Write-Host ""
    Write-Host "Validando pose $($Pose.index)..." -ForegroundColor Cyan
    $FrameDir = Get-ChildItem -LiteralPath $Pose.frameDirectory -Directory |
        Where-Object Name -Like "frame-*" |
        Select-Object -First 1

    if (-not $FrameDir) {
        throw "No se encontró la carpeta frame-* para la pose $($Pose.index)"
    }
    $Output = Join-Path $ValidationOutput (
        "pose-{0:D3}.json" -f [int]$Pose.index
    )

    $FrameDirPath = $FrameDir.FullName

    if (-not $FrameDirPath -or -not (Test-Path -LiteralPath $FrameDirPath)) {
        throw "Directorio de imágenes inválido para pose $($Pose.index): $FrameDirPath"
    }

    Write-Host "Imágenes: $FrameDirPath"

    & $Python .\scripts\calibration\04_validate_charuco_frame.py `
        --session "$CalibrationSession" `
        --frame-dir "$FrameDirPath" `
        --intrinsics "$Intrinsics" `
        --extrinsics "$Extrinsics" `
        --min-corners 9 `
        --output "$Output"
    
    if ($LASTEXITCODE -ne 0) {
    throw "Falló la validación de la pose $($Pose.index)"
    }
}

Write-Host ""
Write-Host "Generando resumen..." -ForegroundColor Cyan

$Rows = foreach (
    $File in Get-ChildItem -LiteralPath $ValidationOutput -Filter "pose-*.json"
) {
    $Result = Get-Content -LiteralPath $File.FullName -Raw |
        ConvertFrom-Json

    $PoseIndex = [int]($File.BaseName -replace "pose-", "")

    foreach ($Camera in $Result.cameraResults.PSObject.Properties) {
        $Disagreement = $Result.individualPoseDisagreement |
            Where-Object cameraId -eq $Camera.Name

        [pscustomobject]@{
            Pose        = $PoseIndex
            Camera      = $Camera.Name
            Corners     = $Camera.Value.cornerCount
            RMS         = [math]::Round(
                [double]$Camera.Value.rmsPx, 3
            )
            P95         = [math]::Round(
                [double]$Camera.Value.p95Px, 3
            )
            PositionMM  = [math]::Round(
                1000 * [double]$Disagreement.translationM, 2
            )
            RotationDeg = [math]::Round(
                [double]$Disagreement.rotationDeg, 3
            )
        }
    }
}

$Rows |
    Sort-Object Pose, Camera |
    Format-Table -AutoSize

$SummaryPath = Join-Path $ValidationOutput "validation-summary.csv"
$Rows |
    Sort-Object Pose, Camera |
    Export-Csv -LiteralPath $SummaryPath -NoTypeInformation

Write-Host ""
Write-Host "Validación terminada." -ForegroundColor Green
Write-Host "Resultados: $ValidationOutput"
Write-Host "Resumen CSV: $SummaryPath"
