$Root = "C:\Users\EXP_Research\OneDrive - Rice University\Documents\Multi-Phone-Splat"
$Python = "$Root\.venv-calibration\Scripts\python.exe"

$Frame = "$Root\captures\multi-phone-splat\frames\charuco-20260903T193027670Z-pose-001-20260903T193042Z"
$Calibration = "$Root\captures\multi-phone-splat\calibration\charuco-20260903T193027670Z\analysis\calibration-k1-filtered"

& $Python "$Root\scripts\calibration\04_validate_tags.py" `
    --frame-dir "$Frame" `
    --intrinsics "$Calibration\intrinsics.json" `
    --extrinsics "$Calibration\extrinsics-camera-frame.json" `
    --april-tag-family 36H11 `
    --april-tag-size-m 0.17 `
    --min-other-cameras 3 `
    --pass-rms-px 2.0 `
    --output "$Calibration\tag-validation-pose-001.json"