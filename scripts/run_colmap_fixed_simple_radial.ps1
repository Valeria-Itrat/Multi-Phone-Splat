param(
    [Parameter(Mandatory=$true)][string]$SourceFrame,
    [Parameter(Mandatory=$true)][string]$OutputRoot,
    [string]$ExcludedCamera = "cam-3-000000.jpg"
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$colmap = Join-Path $repo "tools\colmap-4.1.1-nocuda\COLMAP.bat"
$images = Join-Path $OutputRoot "images"
$distorted = Join-Path $OutputRoot "distorted"
$sparse = Join-Path $distorted "sparse"
$database = Join-Path $distorted "database.db"
$undistorted = Join-Path $OutputRoot "colmap"

New-Item -ItemType Directory -Force -Path $images, $sparse, $undistorted | Out-Null
Get-ChildItem -LiteralPath $SourceFrame -Filter "*.jpg" | Where-Object Name -ne $ExcludedCamera | Copy-Item -Destination $images

$timer = [Diagnostics.Stopwatch]::StartNew()
& $colmap feature_extractor --database_path $database --image_path $images --ImageReader.single_camera 1 --ImageReader.camera_model SIMPLE_RADIAL --ImageReader.camera_params "1375,960,540,0.02"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $colmap exhaustive_matcher --database_path $database
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $colmap mapper --database_path $database --image_path $images --output_path $sparse --Mapper.ba_refine_focal_length 0 --Mapper.ba_refine_principal_point 0 --Mapper.ba_refine_extra_params 0
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$timer.Stop()

& $colmap image_undistorter --image_path $images --input_path (Join-Path $sparse "0") --output_path $undistorted --output_type COLMAP
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$timings = [ordered]@{
    colmap_seconds = [math]::Round($timer.Elapsed.TotalSeconds, 3)
    colmap_elapsed = $timer.Elapsed.ToString()
    input_images = @(Get-ChildItem -LiteralPath $images -Filter "*.jpg").Count
    excluded_camera = $ExcludedCamera
    intrinsics = "SIMPLE_RADIAL 1375,960,540,0.02 fixed during mapping"
}
$timings | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $OutputRoot "timings.json")
Write-Output "COLMAP_SECONDS=$([math]::Round($timer.Elapsed.TotalSeconds, 3))"
