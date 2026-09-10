# Multi-Phone Splat Workflow

This workspace integrates CameraScope's tested synchronized capture CLI with Depth-Anything-3. CameraScope remains responsible for UDP clock synchronization, sensor phase alignment, shared leader timestamps, sequence scheduling, and timing reports.

## Dashboard Acquisition Workspace

**Devices** keeps the live previews fixed above three workflow tabs:
**Calibration**, **Synchronization**, and **Capture and Transfer**. Calibration
contains ChArUco Capture, Solve Calibration, and Quick Recalibration. The shared
operator rail is ordered as prepare array, acquire data, and reconstruct.
Capture configuration is applied automatically at the start of every capture;
there is no separate Apply Config command.

**Frame Review** can load any transferred volumetric session from its session
selector. Calibration sessions are excluded from that list.

## ChArUco Calibration Capture

Dashboard version 0.2 adds session-based ChArUco acquisition to **Devices > Calibration > ChArUco Capture**. The physical board profile is tracked in `config\charuco-board.json`:

- 8 columns by 11 rows
- 0.067 m square length
- 0.050 m marker length
- OpenCV dictionary `DICT_4X4_50`

Choose the participating phones, reference camera, pose count, and time between poses. Session creation performs CameraScope preflight, applies color once, pauses H.264 preview, arms the synchronized YUV/JPEG pipeline, refreshes clock synchronization, aligns sensor phase once, and sends one complete scheduled sequence to every phone. Each phone captures pose `i` locally at `T + i × interval`; no PC command is sent between poses. The batch report is expanded into independent pose records under `captures\multi-phone-splat\calibration\<session>\session.json`. **Finish + Transfer Session** pulls the batch over ADB and restores previews once; cancelling also restores them. Camera IDs come from the inventory (`cam-1`, `cam-2`, and so on), so an IP address change does not alter geometric identity.

## Geometric Calibration

Start **New Auto Session** to arm the selected phones. Once ready, the server captures one synchronized image per phone automatically, waiting two seconds by default after each completed pose before starting the next one. **Stop Auto Capture** pauses future poses without interrupting an in-progress save, and **Resume Auto Capture** continues the same session. **Finish + Transfer Session** transfers all stored poses in one batch.

To improve a provisional solution, choose a completed dataset in **Session to Extend** and press **Continue Selected Session**. The same camera selection is required. Existing manifests and pose numbers are retained, new poses continue at the next index, and the next **Finish + Transfer Session** transfers only those new captures. The session remains marked **Needs Re-solve** until **Re-solve with N Poses** completes successfully over the accumulated dataset.

Install the solver environment with `requirements-calibration.txt` in `.venv-calibration`. In **Solve Calibration**, select a transferred session, choose the AprilTag family, enter the measured black-square tag size in meters, and run **Generate Calibration Profile**. The dashboard launches `scripts\charuco_calibrate.py` and writes:

- `analysis\calibration\intrinsics.json`
- `analysis\calibration\extrinsics.json`
- `analysis\calibration\apriltag-map.json`
- `analysis\calibration\calibration-summary.json`

The summary reports valid and rejected ChArUco views, accepted and rejected board poses, and RMS reprojection error for each camera. ChArUco is the only source of intrinsics. Intrinsic calibration iteratively removes high-error views; board poses use PnP RANSAC and refinement; and inconsistent pairwise transforms are filtered before the camera graph is assembled. The selected initial reference camera is a temporary origin used only to connect that graph. The solver then freezes the intrinsics and jointly refines camera and fixed-tag poses with a Huber loss from AprilTag corner observations shared by at least two cameras, filters high-error observations, and performs a second refinement pass. Finally, it rebases every camera and tag into the AprilTag `0` coordinate frame. The output convention is `cameraFromReferenceTag` for camera poses and `referenceTagFromTag` for the tag map; the matrix for tag `0` is identity. A ready profile requires tag `0` to have robust multicamera support. A provisional or unstable camera remains visible in the report and should be recaptured before the calibration is used as a final metric result.

In **Quick Recalibration**, select a solved profile and the camera that moved. **Capture Array + Recalibrate** pauses the calibrated array, records and transfers one synchronized JPEG per camera, and restores every preview afterward. Tags mapped by only one camera are excluded. Stationary-camera observations validate the saved map, while all accepted corners in the target image are solved jointly with RANSAC and nonlinear PnP refinement. The output under `analysis\calibration\quick-recalibration` includes `cameraFromTag0`, position and rotation deltas from the saved pose, reprojection RMS, inlier count, accepted/rejected tags, and per-camera array health. A ready result requires at least two accepted tags, RMS at or below 4 px, and at least one stationary camera consistent with the saved map.

Recalibration results are pose candidates and do not alter reconstruction geometry automatically. Select a saved result, inspect its quality metrics, and press **Use Pose for Splats** to promote a `READY` candidate. The dashboard saves the previous `extrinsics.json` and calibration summary under `quick-recalibration\history`, then replaces only the selected camera in the active extrinsics file. Splat Gen reads that active file through the same calibration summary, so no additional profile selection is required after promotion.

## Calibrated Splat Generation

In **Splat > Splat Gen**, **Input Session** chooses a transferred volumetric capture. Calibration acquisition sessions are excluded. **Frame Scope** chooses every synchronized instant in that session or one specific `frame-*` folder. **Capture + Transfer 1 Frame** creates a new synchronized one-frame input session without starting DA3; after transfer, select that session and compute it.

The DA3 demo lets the operator select any subset of at least two available cameras. **My Tag 0 Calibration** scales the selected cameras' intrinsics to the image resolution, removes OpenCV lens distortion, and calls DA3 with metric world-to-camera extrinsics in the AprilTag `0` frame. **DA3 Estimated Poses** sends only the selected source images and enables DA3 ray-pose estimation, which is useful for comparing the reconstruction without custom extrinsics. The simplified runner exports only `gs_ply/0000.ply` plus a small input metadata JSON—no GLB, depth visualization, or video.

Sequence generation uses one persistent Python process and one DA3 model instance for all frames. Completed `gs_ply/0000.ply` frames are skipped when a stopped run is resumed. A selected camera missing from an individual frame produces a warning and that frame continues with the remaining selected cameras when at least two are available.

Use the same physical camera/lens selection used during calibration. A changed zoom, digital crop, camera facing, or incompatible aspect ratio requires new intrinsics. A missing camera is allowed, but every image present in a frame must have solved intrinsics and extrinsics in the selected profile.

**Splat Review** discovers each `gs_ply/0000.ply` output and renders its native Gaussian position, scale, rotation, opacity, and color. It does not use the `scene.glb` point-cloud preview.

### Pseudo-4D DA3 demo

The independent **Splat > DA3 Pseudo-4D** tab is a deliberately parallel demo path. Choose a transferred capture, camera subset, pose source, and **All Frames** or **Single Frame**, then press **Generate DA3 Pseudo-4D Splats**. This calls the simplified sequential DA3 runner and writes one independent Gaussian PLY per synchronized frame under:

```text
captures/multi-phone-splat/splats/<session>/<frame>/gs_ply/0000.ply
```

### Optional DA3 pruning

Use `scripts/prune_da3_splat.py` after generation to create a lighter PLY while
keeping `0000.ply` intact. The default profile removes Gaussians below 1%
opacity, outside a 3.5 m radius around AprilTag 0, or outside the expanded
viewing frusta of at least two calibrated cameras:

```powershell
& C:\Users\EXP_Research\repo\Depth-Anything-3\venv\Scripts\python.exe `
  scripts\prune_da3_splat.py `
  captures\multi-phone-splat\splats\<session>\<frame>\gs_ply\0000.ply
```

The result is `0000.pruned.ply` plus `0000.pruned.json`, which records the
thresholds and exact reduction. Adjust `--min-opacity`, `--min-views`,
`--frustum-margin`, or `--max-radius` only after visually comparing the result;
raising opacity or view count is more aggressive and can remove fine geometry.

Open **Splat Review** and choose an entry labeled `PSEUDO-4D DEMO / DA3 SPLATS PER FRAME`. The review service samples robust PLY bounds, aligns every frame to a shared canonical center/extent, limits residual translation and scale correction to conservative ranges, and applies a forward/backward temporal smoother. The browser retains the operator's orbit/zoom camera, prefetches upcoming frames, and cross-fades consecutive PLY scenes. Play/pause, timeline scrubbing, reset, and free-view remain available.

This is a presentation-oriented pseudo-4D sequence, not a learned deformable 4D representation. It does not modify, train, or replace the official HUST 4DGaussians/HexPlane pipeline shown below it.

For a direct command-line reconstruction using the same generator:

```powershell
.\scripts\multi_phone_splat_workflow.ps1 `
  -SkipCameraConfig -SkipCapture -SkipUpload `
  -FrameSession <path-to-transferred-session-directory> `
  -UseSequentialDa3 `
  -CalibrationSummary <path-to-calibration-summary.json>
```

Then run `npm start`, open `http://127.0.0.1:4173`, and select the generated pseudo-4D session in **Splat Review**. The first review request computes stabilization metadata; later requests use an in-memory cache until a PLY changes.

## Components

- CameraScope: `C:\Users\EXP_Research\OneDrive - Rice University\Documents\GitHub\CameraScope`
- CameraScope CLI: `scripts\camerascope_cli.py`
- Depth-Anything-3: `C:\Users\EXP_Research\repo\Depth-Anything-3`
- Configurable phone inventory: `config\phone-inventory.json`
- Dashboard backend: `server.js` and `lib\camerascope-capture.js`
- PowerShell entry point: `scripts\multi_phone_splat_workflow.ps1`

The dashboard settings can override `cameraScopeRoot`, `pythonExecutable`, `adbExecutable`, output root, phone IPs, ADB serials, and phone selection.

### Windows Triton acceleration

The DA3 virtual environment uses PyTorch 2.11 with CUDA 12.8. Its compatible Windows Triton build is pinned to 3.6:

```powershell
C:\Users\EXP_Research\repo\Depth-Anything-3\venv\Scripts\python.exe -m pip install triton-windows==3.6.0.post26
```

Do not upgrade this pin independently of PyTorch. PyTorch 2.11 expects the Triton 3.6 API.

## Phase-Aligned Capture

Every dashboard Capture or Full Pipeline run performs this sequence:

```powershell
python <CAMERASCOPE_ROOT>\scripts\camerascope_cli.py sync-many `
  --hosts <selected-hosts> `
  --count 30 `
  --jobs <selected-phone-count>

python <CAMERASCOPE_ROOT>\scripts\camerascope_cli.py capture-sequence `
  --hosts <selected-hosts> `
  --jobs <selected-phone-count> `
  --align-first `
  --frame-count 90 `
  --jpeg-quality 90 `
  --prefix take-001
```

The workflow intentionally omits `--interval-ms`. CameraScope uses the median measured `phasePeriodNs` from the fresh sync session and returns the authoritative `intervalNs` and `intervalSource` in the capture report.

The dashboard pauses H.264 preview before synchronization so the repeating YUV timing pipeline is already established before phase alignment. It restores preview after the CameraScope sequence report is complete. This avoids a camera-session reconfiguration between alignment and sequence frame 0.

Allow roughly 25-35 seconds for alignment and capture. A take supports 1-300 frames. At the measured period of approximately 33.284792 ms, 90 frames cover about three seconds and 300 frames about ten seconds.

## Timing Authority

- Match the same temporal frame across phones with `sequenceIndex`.
- Use `actualLeaderNs` to compare capture timing.
- Do not compare device-local `frameNumber` values across phones.
- Do not use JPEG save time, command arrival time, or filename time as timing evidence.
- Per-frame cross-phone span is `max(actualLeaderNs) - min(actualLeaderNs)`.

The dashboard reports median, p95, and maximum span across sequence groups, plus per-phone saved/dropped counts and observed frame interval. These are software timestamp alignment results in the CameraScope leader domain, not independent optical proof. UDP clock estimates retain a conservative network-path asymmetry bound of roughly 2 ms.

## Report And Transfer

The raw CameraScope JSON and CSV are copied into each session's `reports` directory. Important report fields retained by the workflow include:

- `targetLeaderNs`
- `frameCount`
- `intervalNs`
- `intervalSource`
- `phaseAlignment`
- `summary`
- `results[].frames[]`

Sequence JPEGs remain on each phone under CameraScope's `transfer` directory. The workflow pulls each exact `frames[].file` path:

```powershell
adb -s <serial> pull <frames[].file> <session-frame-directory>
```

It does not use `upload-file --capture-report` for sequence transfer. Files are grouped into one folder per `sequenceIndex`, with one manifest record per selected phone, including saved, dropped, and transfer-failure states.

```text
captures\multi-phone-splat\frames\<session>\
  session.json
  frame-manifest.json
  reports\
    camerascope-sequence.json
    camerascope-sequence.csv
  frame-000000-leader-<ns>\
    cam101-<CameraScope JPEG>
    ...
    cam108-<CameraScope JPEG>
```

## Dashboard Operation

1. Start with `npm start` and open `http://127.0.0.1:4173`.
2. Open Config and verify CameraScope root, Python, ADB, phone IPs, serials, and selected phones.
3. In Color Processing, either apply manual fleet settings or select a leader and run Sync Automatic Color. The automatic operation waits for leader AWB convergence and lock, freezes the resulting manual snapshot, applies it to every follower, and verifies the requested state phone by phone.
4. Choose the prefix, frame count, JPEG quality, and Align Before Capture. Saved color settings are reapplied immediately before the synchronized sequence.
5. Use Wake / Relaunch First only when the operator wants ADB to wake, unlock, and restart CameraScope visibly as part of preflight.
6. Run Capture, then Transfer Files, then Compute Splats; or use Full Pipeline.
7. Review per-phone counts and leader-domain spans, then inspect images by `sequenceIndex` in Sync Review.

The backend prevents overlapping jobs from controlling the selected phones, records all phone results before success, supports cancellation, and kills active subprocesses on Stop.

## PowerShell Variants

Capture and exact ADB transfer only:

```powershell
.\scripts\multi_phone_splat_workflow.ps1 -FrameCount 90 -Prefix take-001 -SkipImagePrep -SkipDa3
```

Run DA3 after a transferred session:

```powershell
.\scripts\multi_phone_splat_workflow.ps1 -SkipCameraConfig -SkipCapture -SkipUpload -UseSequentialDa3
```

RAW DNG mode retains scheduled `capture-at` and HTTP transfer:

```powershell
.\scripts\multi_phone_splat_workflow.ps1 -CaptureKind raw -FrameCount 1 -PcIp 192.168.50.YOUR_PC_IP
```

ImageMagick's `magick` command is needed only for DNG-to-JPEG conversion.

## Live Validation

On 2026-07-15 the integrated workflow completed an eight-phone, 90-frame aligned capture:

- Expected/saved: 720/720
- Dropped: 0
- ADB transferred: 720/720
- Frame groups: 90 with 8 files each
- `intervalNs`: 33,284,792 (`medianMeasuredPhasePeriod`)
- Median/p95/maximum eight-phone span: 76,160 ns (0.076160 ms)

The preserved report and frame manifest are under `captures\multi-phone-splat\frames\phase-aligned-90f-20260715-20260715T184947Z`.
