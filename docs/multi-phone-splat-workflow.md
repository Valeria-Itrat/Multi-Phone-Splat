# Multi-Phone Splat Workflow

This workspace integrates CameraScope's tested synchronized capture CLI with Depth-Anything-3. CameraScope remains responsible for UDP clock synchronization, sensor phase alignment, shared leader timestamps, sequence scheduling, and timing reports.

## ChArUco Calibration Capture

Dashboard version 0.2 adds session-based ChArUco acquisition to **Devices > Calib / Sync**. The physical board profile is tracked in `config\charuco-board.json`:

- 8 columns by 11 rows
- 0.067 m square length
- 0.050 m marker length
- OpenCV dictionary `DICT_4X4_50`

Start a session after selecting the participating phones and reference camera. Session creation performs CameraScope preflight and clock synchronization while the live previews remain active. Each **Capture synchronized pose** action pauses the preview pipeline, phase-aligns the selected phones, schedules one JPEG per phone, restores the previews, and appends its local capture report to `captures\multi-phone-splat\calibration\<session>\session.json`. **Finish + Transfer Session** pulls every recorded pose over ADB as one batch. Camera IDs come from the inventory (`cam-1`, `cam-2`, and so on), so an IP address change does not alter geometric identity.

## Geometric Calibration

Install the solver environment with `requirements-calibration.txt` in `.venv-calibration`. In **Solve Calibration**, select a transferred session, choose the AprilTag family, enter the measured black-square tag size in meters, and run **Generate Calibration Profile**. The dashboard launches `scripts\charuco_calibrate.py` and writes:

- `analysis\calibration\intrinsics.json`
- `analysis\calibration\extrinsics.json`
- `analysis\calibration\apriltag-map.json`
- `analysis\calibration\calibration-summary.json`

The summary reports valid ChArUco views and RMS reprojection error for each camera. ChArUco is the only source of intrinsics. After the initial ChArUco camera graph is solved, the solver freezes those intrinsics and jointly refines camera and fixed-tag poses from AprilTag corner observations shared by at least two cameras. It records the AprilTag RMS before and after refinement and expects tag `0` to be present in the final map. A provisional or unstable camera remains visible in the report and should be recaptured before the calibration is used as a final metric result.

In **Quick Recalibration**, select a solved profile and the camera that moved. **Capture + Recalibrate Camera** pauses only that camera, records and transfers one JPEG, estimates its new pose from all mapped fixed AprilTags visible in the image, saves the update under `analysis\calibration\quick-recalibration`, and restores its preview. One known tag is sufficient for a provisional pose; two or more observations produce a ready result.

## Components

- CameraScope: `C:\Users\EXP_Research\Documents\GitHub\CameraScope`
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
