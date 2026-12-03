# Multi-Phone Splat workflow

The dashboard connects CameraScope capture to calibration, reconstruction, and
result review. CameraScope owns UDP clock synchronization, sensor phase alignment,
sequence scheduling, and timing reports. See [setup and usage](setup-and-usage.md)
for installation and connection settings.

## Dashboard acquisition workspace

**Devices** keeps live previews above **Calibration**, **Synchronization**, and
**Capture and Transfer**. Capture configuration and saved color settings are
applied when acquisition starts. **Frame Review** loads any transferred
volumetric session; calibration sessions have their own review workflow.

## Geometric calibration

1. Capture multiple ChArUco board poses in **ChArUco Capture**. The board profile
   in `config/charuco-board.json` uses 8 by 11 squares, 0.067 m squares, 0.050 m
   markers, and `DICT_4X4_50`. Confirm these dimensions against the printed board.
2. Finish and transfer the session. **Continue Selected Session** adds poses to
   an existing session without replacing its images; solve again afterward.
3. Run **Solve Calibration** automatically or one stage at a time. The pipeline
   audits coverage, diagnoses and filters observations, then estimates K1
   intrinsics and the connected rig in the `cam-1` reference frame.
4. If cameras move while their lenses and image settings remain unchanged, use
   **Calibrate Poses** with the saved intrinsics and measured AprilTags. It saves
   a separate profile referenced to a tag, preserving the original calibration.

Profiles include per-camera quality and explicit coordinate conventions.
Incomplete or invalidated profiles are unavailable for reconstruction. See the
[calibration reference](../scripts/calibration/README.md) for stages and outputs.

## Reconstruction and review

**Splat Gen** accepts a transferred dataset, at least three selected cameras,
and either a saved calibration profile or COLMAP-estimated geometry. Choose
**Official 3DGS** for one timestamp or **Official 4DGS** for the sequence, then
press **Train**. Preparation, geometry checks, export, and training run in order.
Each execution receives its own output directory and configuration record.

**Splat review** opens trained 3DGS PLYs and 4DGS temporal sequences in the
patched [SuperSplat editor](../patches/supersplat/README.md). Sequence crop and
export preserve the selected box across timestamps.

**AT-GS Generate / AT-GS Review** provides a separate calibrated, masked surface
reconstruction workflow with SAM selection and a native CUDA viewer. See the
[AT-GS guide](atgs.md). **DA3 Pseudo-4D** generates independent per-frame splats
for quick demonstrations, as described below.

### Pseudo-4D DA3 demo

Open **Splat > DA3 > Generate**. Choose a transferred capture, camera subset, and **All Frames** or **Single Frame**. Set **Pose Source** to **Saved Calibration** and select the matching **Calibration Profile**, or choose **DA3 Estimated Poses**. Saved profiles include ChArUco calibrations and completed AprilTag pose recalibrations that reuse existing intrinsics. Select the profile matching the camera positions at capture time; every selected camera needs solved intrinsics and poses. Then press **Generate DA3 Pseudo-4D Splats**. This calls the sequential DA3 runner and writes one independent Gaussian PLY per synchronized frame under:

```text
captures/multi-phone-splat/splats/<session>/<frame>/gs_ply/0000.ply
```

Generating again replaces the splats for the selected frames using the chosen camera geometry.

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

## Phase-Aligned Capture

Synchronized capture uses CameraScope clock synchronization and sequence scheduling:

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

With **System Settings > General > Phone Connection > Wireless (no USB)**, the same exact
paths are requested through CameraScope's UDP `uploadFile` command. Phones push
the original bytes to a temporary HTTP receiver bound to the configured PC IP
and wireless transfer port (default TCP 8080). The localhost dashboard API is
not exposed on that port. A unique URL and token associate every upload with its
expected phone file; full and chunked uploads are checked for filename, chunk
order and total size before publishing the local file. Failed transfers appear
in the manifest and can be retried. Current configured IPs are resolved by stable
camera ID, while the manifest retains the capture report's original host/timing.

Wireless mode runs without ADB, including calibration and configuration review.
Open CameraScope manually, keep the phones on the PC network, and allow the
configured TCP port through the firewall. Missing UDP capture notifications
cannot currently be recovered over Wi-Fi; incomplete capture reports remain
errors. `transferTransport` in each new frame manifest records `usb` or `wireless`.

It does not use `upload-file --capture-report` for sequence transfer. Files are grouped into one folder per `sequenceIndex`, with one manifest record per selected phone, including saved, dropped, and transfer-failure states.

```text
captures\multi-phone-splat\frames\<session>\
  session.json
  frame-manifest.json
  reports\
    camerascope-sequence.json
    camerascope-sequence.csv
  frame-000000-leader-<ns>\
    cam-1-<CameraScope JPEG>
    ...
    cam-8-<CameraScope JPEG>
```

## Dashboard Operation

1. Start with `npm start` and open `http://127.0.0.1:4173`.
2. Open Config and verify CameraScope root, Python, ADB, phone IPs, serials, and selected phones.
3. In **Capture Settings > Color Processing**, either apply manual fleet settings or select a leader and run Sync Automatic Color. The automatic operation waits for leader AWB convergence and lock, freezes the resulting manual snapshot, applies it to every follower, and verifies the requested state phone by phone.
4. Choose the prefix, frame count, JPEG quality, and Align Before Capture. Saved color settings are reapplied immediately before the synchronized sequence.
5. Use Wake / Relaunch First only when the operator wants ADB to wake, unlock, and restart CameraScope visibly as part of preflight.
6. Capture and transfer a sequence, then select the transferred dataset in the desired reconstruction workspace.
7. Review per-phone counts and leader-domain spans, then inspect images by `sequenceIndex` in Frame Review.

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
