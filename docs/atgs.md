# AT-GS generation and review

Open **Splat → AT-GS Generate** or **Splat → AT-GS Review**. Each workspace also has an **Open in new window** link. The existing 3DGS, 4DGS and DA3 workflows remain available.

## Generate a sequence

1. Enter the capture folder containing `frame-manifest.json`. Transferred sessions in the configured output folder appear as suggestions.
2. Select the matching `calibration-summary.json`. The images are resized and undistorted once, the calibrated world-to-camera poses are converted to COLMAP camera records, and fixed-pose COLMAP triangulation initializes the point cloud. No 4DGS training is required. Alternatively, leave calibration empty to reuse an existing complete calibrated dataset for this capture; an explicit folder containing `train_meta.json` can also be supplied under **Reuse a prepared dataset**. Reused datasets retain their existing resolution.
3. Choose image resolution and subject image orientation, then **Prepare new run**. All available cameras and timestamps are included. Missing images are omitted; no synthetic views are inserted.
4. Draw a box around the subject in every camera. Use **+ Foreground** or **− Background** points to disambiguate the selection. Coordinates refer to the displayed, rotated image. Save all selections.
5. **Preview SAM** checks the first available image in each camera. Review the original / overlay / cutout panels. Adjust and save selections if needed, then **Generate all masks** to propagate SAM 2.1 through each camera's sequence. Choose different frames to inspect tracking.
6. **Train AT-GS** runs canonical training, NTC warmup and temporal training. The default preset uses 15,000 canonical iterations, 10,000 upstream warmup iterations and 200 + 800 iterations per subsequent frame, matching the independent experiment.

Preparation creates a unique folder under `<configured outputRoot>/atgs/`. Subject prompts, masks, camera geometry, configuration, logs, checkpoints and timing remain in that folder. Reopening the workspace restores them. Training fingerprints its inputs: after training starts, changing the subject or parameters requires a new run. **Stop generation** stops the process tree; **Resume AT-GS** reuses completed checkpoints. An interrupted frame may be recomputed, and the first resumed frame lacks the preceding in-memory normal history.

If reduced-resolution images produce too few initial points or insufficient support for an individual camera, preparation retries feature matching at source resolution. Camera poses and training resolution stay fixed, and the resulting geometry must still pass every quality check at the training resolution.

Closing a browser window does not stop training. The Node dashboard server must keep running. If that process exits, the Windows supervisor stops its AT-GS descendants; the next dashboard launch shows an interrupted run. Preparation that fails before producing a manifest should be retried with **Prepare new run**.

## Review results

Select a trained run and choose **Open viewer**. Existing completed experiments from the local standalone registry are discovered automatically. **Open an existing experiment** also accepts a run directory with `manifest.json`, `config.json`, `training-status.json` and `output/`. Imported experiments are read-only in Generate; the application stores viewer status separately.

Playback uses the native AT-GS surface rasterizer on the local NVIDIA GPU, with a bounded cache of three frame models. The browser receives rendered images. Drag to orbit, Shift-drag to pan, scroll to zoom, use the timeline to select time, or switch to a calibrated camera. **Hide controls** (H), **Fullscreen** and **Viewer window** provide more viewing space. Space toggles playback and R resets the view. Display FPS depends on GPU rendering, model loading and image transfer; playback can skip frames to follow capture time.

If the run already contains a version-1 `crop-box.json` in PLY coordinates, its saved box is enabled at startup and applied throughout the sequence. This integration does not include a new box editor or copy boxes between unrelated captures. SuperSplat's ordinary 3DGS renderer is not used for AT-GS surface checkpoints. Current integration covers local desktop generation and review; it does not export a Unity/Quest player.

**Stop renderer** releases the application viewer's GPU memory. The application allows one AT-GS renderer at a time and requires stopping it before generation. Separately launched experiment viewers are not managed or stopped by the dashboard. SAM removes background supervision, but cannot recover unseen geometry; sparse-view artifacts can still appear away from calibrated cameras.

## Runtime and implementation

This Windows integration reuses the installed AT-GS/CUDA and SAM runtime. It does not install weights or Python packages automatically. Discovery checks `ATGS_RUNTIME_ROOT`, the workspace's `experiments/at-gs-20261007`, then the user's `Documents/Multi-Phone-Splat/experiments/at-gs-20261007`. To select another compatible installation before starting the server:

```powershell
$env:ATGS_RUNTIME_ROOT = 'D:\runtimes\at-gs'
npm start
```

The runtime needs `.venv/Scripts/python.exe`, `env.ps1` (CUDA/MSVC environment), `AT-GS/` with its compiled native extensions and `models/raft-things.pth`, plus `sam-segmentation/sam2/`, `sam-segmentation/python-packages/` and `sam-segmentation/sam2.1_hiera_large.pt`. Dataset export uses the application's `.venv-calibration`. The verified installation is AT-GS commit `3fe2934944f7e0ab0b52a012889f18351593d996`, SAM2 commit `2b90b9f5ceec907a1c18123530e92e794ad901a4`, Python 3.12, PyTorch 2.7.1/CUDA 12.8 and an RTX 5090. Native Windows compatibility patches already present in that runtime are required; copying this repository alone does not install the CUDA runtime.

`lib/atgs.js` manages run discovery, exclusive jobs, status, cancellation and the loopback renderer proxy. `scripts/atgs/` contains the application adapters and default preset, without depending on the standalone experiment scripts. `train_dynamic.py` checks the expected upstream source before applying its in-memory missing-view adaptation. A reappearing camera contributes RGB/mask/surface losses while skipping unavailable temporal correspondences.

The API uses same-origin JSON writes and run IDs rather than arbitrary file download paths. Viewer launches use fresh tokens, separate status files and a fixed loopback proxy; Windows redirector PIDs are not treated as readiness signals. Raw process logs are available for diagnosing runtime failures. For a separate development server without automatically configuring phones, set `SPLAT_SKIP_DEVICE_STARTUP=1` and a different `PORT`.

## Integration validation

Validated on 2026-10-09 using a separate two-frame sample from `lounges_jamol_1`: raw-image calibration export, 11 cameras / 21 available views, browser-drawn SAM selection, preview, full masks, stop/resume, all three training stages and native rendering of both frames. The completed resumed training took 195 seconds using the standard preset. The sample remains labeled `capture-two-frames` in the library.

The imported 150-frame result was also tested in the dashboard with timeline playback, camera selection, high-resolution rendering and hidden controls. Native PNG renders at frames 0, 49 and 149 matched the original standalone renderer pixel for pixel. Automated coverage includes 12 AT-GS lifecycle/path/prompt tests, three interrupted-checkpoint tests, and existing Splat regressions. The broader JavaScript run had two transient Windows rename failures in unrelated calibration tests; their isolated rerun passed.
