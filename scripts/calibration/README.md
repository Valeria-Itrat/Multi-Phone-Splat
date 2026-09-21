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

### Execution modes

In **Solve Calibration**, select a transferred session and choose:

- **Automatic**: run all six stages without pauses and show the final profile and per-camera quality. If a session is partially processed, the button runs its remaining stages.
- **Step by step**: run exactly one stage per click. Inspect the per-camera metrics and open its full JSON report, then run the next stage. Click any completed stage to revisit its results.

You can switch modes between stages. **Restart from image audit** starts a fresh run using the selected mode. Failed or interrupted stages can be retried without rerunning completed stages.

Progress is stored per session in `analysis/calibration-progress.json`, so it survives a page reload or server restart. Changed session inputs or pipeline parameters, or missing completed output files, invalidate the saved progress. A new profile is available only after all six stages finish; intermediate results never count as a completed profile.

`POST /api/calibration/solve` accepts `sessionId`, `executionMode` (`all` or `step`, default `all`), optional `restart`, and optional `stageId` to guard against stale progress. `GET /api/calibration/pipeline` includes each session’s progress and compact stage results. `GET /api/calibration/report?sessionId=…&stageId=…` opens a completed stage’s full report.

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
