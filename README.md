# Multi-Phone Splat

CameraScope phase-aligned multi-phone capture connected to Depth-Anything-3 Gaussian splat generation.

## Dashboard

```powershell
npm start
```

Open `http://127.0.0.1:4173`. The dashboard provides configurable phone selection, CameraScope/Python paths, session prefix, frame count, JPEG quality, optional ADB wake/relaunch, alignment state, per-phone saved/dropped counts, measured frame intervals, and cross-phone timing statistics.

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
