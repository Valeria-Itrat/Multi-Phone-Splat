# Calibration v2 — minimal pipeline

This folder intentionally separates calibration into four auditable stages.
It reads the same transferred `session.json` / frame manifests used by the
previous `charuco_calibrate.py` script and writes JSON artifacts under
`analysis/calibration-v2/` by default.

## 1. Intrinsics

```bash
python scripts/calibration/01_calibrate_intrinsics.py --session /path/to/session.json
```

Output: `intrinsics.json`.

Only ChArUco observations are used. No camera poses or AprilTags are involved.

## 2. Rig extrinsics

```bash
python scripts/calibration/02_calibrate_extrinsics.py --session /path/to/session.json
```

Output: `extrinsics-camera-frame.json`.

Only ChArUco observations and the saved intrinsics are used. The matrices are
`cameraFromReferenceCamera` transforms. AprilTags cannot modify these poses.

## 3. Fixed AprilTag map

```bash
python scripts/calibration/03_build_tag_map.py \
  --session /path/to/session.json \
  --image-set /path/to/tag-map-images.json \
  --april-tag-family 36H11 \
  --april-tag-size-m 0.16 \
  --reference-tag 0
```

Outputs:

- `apriltag-map.json`
- `extrinsics.json`
- `calibration-summary.json`

The saved ChArUco camera geometry is kept fixed. This step estimates tag poses
and then changes the common coordinate frame from the reference camera to
AprilTag 0 when it is visible. If Tag 0 is absent, the tag with the strongest
multicamera/observation support becomes the reference. That rebase does not
change any camera-to-camera relationship.

`tag-map-images.json` uses the same simple manifest shape as the existing
recalibration workflow. These images may contain only the fixed AprilTags; the
ChArUco board does not need to be visible:

```json
{
  "images": [
    {"cameraId": "cam01", "imagePath": "/data/tag-map/cam01.jpg"},
    {"cameraId": "cam02", "imagePath": "/data/tag-map/cam02.jpg"}
  ]
}
```

Multiple entries for the same `cameraId` are allowed. This is useful when you
have more than one clean tag-only capture. If `--image-set` is omitted, the
script falls back to the selected ChArUco session images.

## 4. Independent validation

Use a fresh synchronized capture that was not used to calibrate the cameras or
build the tag map. The manifest keeps the existing web-app-friendly format:

```json
{
  "images": [
    {"cameraId": "cam01", "imagePath": "/data/validation/cam01.jpg"},
    {"cameraId": "cam02", "imagePath": "/data/validation/cam02.jpg"}
  ]
}
```

Run:

```bash
python scripts/calibration/04_validate_calibration.py \
  --calibration /path/to/analysis/calibration-v2/calibration-summary.json \
  --image-set /path/to/validation-images.json \
  --annotations-dir /path/to/validation-annotations
```

Output: `validation.json`. The validator is read-only: it never updates camera
or tag poses. Green circles in the optional annotations are detected corners;
red crosses are projections predicted by the saved calibration.

The default PASS threshold is 1.5 px and is deliberately visible/configurable;
it is a validation policy, not an optimizer threshold.

## Deliberately absent from v2

- Automatic AprilTag refinement of ChArUco extrinsics.
- Automatic camera pose changes during validation.
- COLMAP export.
- Initial point-cloud creation.

Those can be added as independent stages after the four calibration stages are
validated on real captures.

## 5. Selective quick recalibration

`05_recalibrate_selected.py` consumes one fresh image from every calibrated
camera. It robustly recalculates only the repeated `--camera-id` selections,
validates the fixed tag map with the unselected cameras, and writes a complete
derived profile under a new output directory. Intrinsics, the tag map, and all
unselected extrinsics are copied unchanged. The source profile is never edited.

```bash
python scripts/calibration/05_recalibrate_selected.py \
  --calibration /path/to/calibration-summary.json \
  --image-set /path/to/fresh-array-images.json \
  --camera-id cam-3 --camera-id cam-7 \
  --session-id calibration-derived-id \
  --output-dir /path/to/derived/calibration-v2
```
