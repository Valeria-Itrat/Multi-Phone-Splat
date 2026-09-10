# Calibration pipeline

The application uses a single ChArUco calibration path. The resulting rig coordinate system is fixed to `cam-1`; no validation or recalibration stage modifies camera poses.

The **Solve Calibration** action in the web interface delegates to
`lib/calibration-pipeline.js`, which owns the parameters, stage order, Python
process execution, progress messages, output paths, and final summary. It runs:

1. `00_audit_observation_geometry.py` audits coverage and pose diversity.
2. `01_diagnose_k1_model.py` measures K1 intrinsic stability on held-out subsets.
3. `01_filter_k1_observations.py` rejects bad observations independently per camera and pose.
4. `02_export_k1_selection.py` records the accepted, review, and rejected observations.
5. `01_calibrate_intrinsics.py` solves filtered `pinhole_k1` intrinsics.
6. `02_calibrate_extrinsics.py` solves the connected rig relative to `cam-1`.

The generated artifacts live under `analysis/calibration-k1-filtered/`, while the audit, diagnostics, and selection JSON files live directly under `analysis/`. The main files consumed by reconstruction are:

- `intrinsics.json`
- `extrinsics-camera-frame.json`
- `calibration-summary.json`

The extrinsic matrices use the `cameraFromReferenceCamera` convention and the summary reports `camera:cam-1` as its coordinate frame.

## Optional AprilTag map

`03_build_tag_map.py` is intentionally retained as a manual, optional utility. It is not called by the web interface and is not part of the normal solve. It can later create an AprilTag map without changing the relative ChArUco camera geometry:

```powershell
& $Python .\scripts\calibration\03_build_tag_map.py `
  --session $Session `
  --intrinsics "$Analysis\calibration-k1-filtered\intrinsics.json" `
  --extrinsics "$Analysis\calibration-k1-filtered\extrinsics-camera-frame.json" `
  --image-set "C:\path\to\tag-map-images.json" `
  --output-dir "$Analysis\tag-map"
```

Validation and quick/selective/full-array recalibration scripts and API/UI flows were removed. If cameras move, capture a new ChArUco session and solve a new complete profile.
