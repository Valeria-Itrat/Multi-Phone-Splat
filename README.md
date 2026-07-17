# Multi-Phone Splat

CameraScope phase-aligned multi-phone capture connected to Depth-Anything-3 Gaussian splat generation.

## Dashboard

```powershell
npm start
```

Open `http://127.0.0.1:4173`. The dashboard provides configurable phone selection, CameraScope/Python paths, session prefix, frame count, JPEG quality, fleet-level color processing, optional ADB wake/relaunch, alignment state, per-phone saved/dropped counts, measured frame intervals, and cross-phone timing statistics.

Version 0.2 adds synchronized ChArUco acquisition under **Devices > Calib / Sync**. The tracked board profile is `config/charuco-board.json`: 8 by 11 squares, 0.067 m square length, 0.050 m marker length, and `DICT_4X4_50`. Creating a session validates the selected array while previews remain live. Each pose pauses the preview pipeline, phase-aligns the phones, saves one JPEG per phone, and restores the previews; **Finish + Transfer Session** performs one batched ADB transfer.

After transfer, **Solve Calibration** selects a session and runs `scripts/charuco_calibrate.py` to generate OpenCV intrinsics, camera poses relative to the configured reference camera, a metric map of the fixed AprilTags, and a per-camera quality summary. Enter the measured black-square size of the AprilTags before solving. **Quick Recalibration** selects one camera, captures and transfers one new JPEG, recovers its pose from the saved tag map, and restores that camera's live preview.

The **MIDI Control** settings tab uses the browser Web MIDI API with no native dependency. Connect an APC40MKII or another MIDI controller, select **MIDI Learn** for an action, and press the desired hardware control. Navigation and ChArUco session commands are stored in browser local storage.

The Color Processing config tab reads and compares the requested CameraScope state across selected phones. It supports manual white balance gains, color correction matrices, tonemapping, and Camera2 post-processing modes. Saved color settings are reapplied before each synchronized capture.

Automatic color synchronization can sample one enabled leader until AWB converges and locks, then apply and verify its manual snapshot across every selected follower. Re-run the snapshot when lighting changes.

For every synchronized take the backend:

1. Checks every selected CameraScope phone.
2. Establishes the YUV capture pipeline before timing alignment.
3. Runs a fresh `sync-many`.
4. Runs one `capture-sequence --align-first` without forcing `--interval-ms`.
5. Preserves the raw CameraScope JSON/CSV report.
6. Pulls each exact `frames[].file` with its configured ADB serial.
7. Groups files by `sequenceIndex` and computes spans from `actualLeaderNs`.

The default inventory is in [config/phone-inventory.json](config/phone-inventory.json) and remains editable in the dashboard.

## PowerShell

Capture, transfer, prepare images, and compute splats:

```powershell
.\scripts\multi_phone_splat_workflow.ps1 -FrameCount 90 -Prefix take-001 -UseSequentialDa3
```

JPEG sequence transfer uses ADB and does not require `-PcIp`. RAW capture retains the older HTTP transfer path and does require a PC LAN address.

See [docs/multi-phone-splat-workflow.md](docs/multi-phone-splat-workflow.md) for operation and timing details.
