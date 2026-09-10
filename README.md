# Multi-Phone Splat

CameraScope phase-aligned multi-phone capture connected to Depth-Anything-3 Gaussian splat generation.

## First-Time Setup (Windows)

### Requirements

Install these tools before cloning the project:

- Git
- Node.js 20 or newer (includes `npm`)
- Python 3.11
- Android SDK Platform Tools (`adb`)
- CameraScope installed on every Android phone

Verify that the command-line tools are available in PowerShell:

```powershell
git --version
node --version
npm --version
py -3.11 --version
adb version
```

### Clone this repository

```powershell
git clone https://github.com/rice-exp-lab/Multi-Phone-Splat.git
cd Multi-Phone-Splat
```

### Install external repositories

CameraScope and the official Gaussian Splatting implementations are external
dependencies. Clone them outside `Multi-Phone-Splat`; do not copy or commit
their repositories under this project:

```powershell
New-Item -ItemType Directory -Force C:\Users\EXP_Research\repo
git clone https://github.com/rice-exp-lab/CameraScope.git C:\Users\EXP_Research\repo\CameraScope
git clone --recursive https://github.com/graphdeco-inria/gaussian-splatting.git C:\Users\EXP_Research\repo\gaussian-splatting
git clone --recursive https://github.com/hustvl/4DGaussians.git C:\Users\EXP_Research\repo\4DGaussians
```

Install each upstream project in its own Python environment following its
official instructions. Configure their local paths in the dashboard or the
corresponding JSON configuration. These repositories and environments are not
part of this Git repository; a fresh checkout recreates them from their official
upstream sources.

COLMAP is also an external dependency. Install it system-wide or unpack a local
distribution under `tools\colmap-<version>`. Local COLMAP binaries and downloaded
archives are intentionally ignored by Git.

Depth-Anything-3 is optional when the PC is used only for capture, transfer, and
calibration. Clone and install it before using splat generation:

```powershell
git clone https://github.com/ByteDance-Seed/Depth-Anything-3.git C:\Users\EXP_Research\repo\Depth-Anything-3
```

Follow the upstream Depth-Anything-3 installation instructions to create its
`venv`. On Windows, this project expects that environment under
`Depth-Anything-3\venv`.

### Install the dashboard

From the `Multi-Phone-Splat` directory:

```powershell
npm install
```

`npm install` reads `package.json` and prepares the local Node.js project. Run it
once after cloning and again whenever the Node dependencies change.

### Install the calibration environment

The calibration backend specifically looks for
`.venv-calibration\Scripts\python.exe` inside this repository:

```powershell
py -3.11 -m venv .venv-calibration
.\.venv-calibration\Scripts\python.exe -m pip install --upgrade pip
.\.venv-calibration\Scripts\python.exe -m pip install -r requirements-calibration.txt
```

This installs NumPy, OpenCV with ArUco/ChArUco support, and SciPy. It is required
for ChArUco calibration, AprilTag pose refinement, and quick recalibration, but
not for simply opening the dashboard.

### Connect the phones

1. Connect each phone by USB and accept the Android debugging authorization.
2. Run `adb devices -l` and confirm that every phone reports `device`, not
   `unauthorized` or `offline`.
3. Put the PC and all phones on the same LAN.
4. Open CameraScope and leave its activity visible in the foreground.
5. Give every phone a stable camera ID, IP address, and ADB serial in the
   dashboard configuration.

To inspect a phone's current Wi-Fi address:

```powershell
adb -s <PHONE_SERIAL> shell ip -o -4 addr show wlan0
```

When Windows Firewall prompts appear, allow Node.js, Python, and MediaMTX on the
private lab network. CameraScope uses UDP for commands, timing, metadata, and
video preview.

### First dashboard configuration

Start the dashboard, open **System Config**, and verify:

- **PC IP Address**: the PC address on the same LAN as the phones.
- **CameraScope Root**: the local CameraScope repository directory.
- **Python Executable**: `python` or its absolute executable path.
- **ADB Executable**: `adb` or the absolute `adb.exe` path.
- **Output Folder**: a writable path, normally
  `captures\multi-phone-splat`.
- **Phone inventory**: stable camera IDs, current Wi-Fi IPs, ADB serials, and
  enabled state.

Save the configuration before starting the preview gateway or a capture.

## Dashboard

```powershell
npm start
```

`npm start` runs `node server.js`. Keep that PowerShell window open and open
`http://127.0.0.1:4173` in a browser. Stop the server with `Ctrl+C`.

The dashboard provides configurable phone selection, CameraScope/Python paths,
session prefix, frame count, JPEG quality, fleet-level color processing,
optional ADB wake/relaunch, alignment state, per-phone saved/dropped counts,
measured frame intervals, and cross-phone timing statistics.

**Devices** keeps the live camera previews fixed at the top and organizes the
workspace below them into three tabs: **Calibration** (ChArUco Capture, Solve
Calibration, and Quick Recalibration), **Synchronization**, and **Capture and
Transfer**. Capture configuration is applied automatically when a capture
starts, so the operator rail follows the working order without a separate
Apply Config step. **Frame Review** includes a session selector for inspecting
any transferred volumetric session, not only the most recent capture.

Run the automated checks after installation:

```powershell
npm test
```

## Full-Scene Dynamic Reconstruction

The workflow in `docs/dynamic4d-pipeline.md` exports the synchronized RGB scene
and the tag0 calibration as a standard COLMAP text model. It also writes the
grouped temporal metadata expected by the official HUST 4DGaussians loader.
Training is delegated to the upstream HexPlane implementation and its CUDA
rasterizer; this repository only owns capture preparation, calibration
conversion, dashboard orchestration, and result indexing.

### Common startup problems

- `node` or `npm` is not recognized: install Node.js 20+ and reopen PowerShell.
- The browser cannot reach port 4173: confirm that `npm start` is still running
  and that another process is not using the port.
- A phone reports `unauthorized`: unlock it and accept the USB debugging prompt.
- CameraScope commands time out: confirm the app is foreground-visible, verify
  the phone IP, and check that the PC and phone can reach each other.
- Previews remain `WAITING`: verify the configured PC IP, allow MediaMTX through
  the firewall, and reconnect the phone streams.
- Calibration environment missing: recreate `.venv-calibration` using the
  commands above.

Version 0.2 adds synchronized ChArUco acquisition under **Devices > Calibration > ChArUco Capture**. The tracked board profile is `config/charuco-board.json`: 8 by 11 squares, 0.067 m square length, 0.050 m marker length, and `DICT_4X4_50`. The operator chooses a pose count and interval before starting. Session creation validates the array, applies color once, pauses H.264 preview, arms the synchronized YUV/JPEG pipeline, aligns phase once, and schedules the complete pose timeline on every phone. No PC command is required between poses. **Finish + Transfer Session** performs one batched ADB transfer and restores previews once; cancelling also restores them.

During ChArUco acquisition, **New Auto Session** arms the selected phones and then records one synchronized image per phone automatically. The default pause between completed poses is two seconds and can be changed before starting. **Stop Auto Capture** prevents the next pose without interrupting an image currently being saved; **Resume Auto Capture** continues the same session. Images remain on the phones until **Finish + Transfer Session** performs one batch transfer.

If a solved session has cameras with insufficient views, select it under **Session to Extend** and press **Continue Selected Session**. The dashboard retains every transferred pose, resumes numbering at the next pose, and transfers only the new captures when the session is finished again. The profile is marked **Needs Re-solve** until the calibration solver is run over the accumulated dataset.

After transfer, **Solve Calibration** selects a session and runs `scripts/charuco_calibrate.py`. ChArUco observations solve the OpenCV intrinsics and initial camera poses. The solver iteratively rejects high-error intrinsic views, estimates every board pose with PnP RANSAC, filters inconsistent pairwise transforms, and reports all accepted and rejected observations. The selected initial reference camera is only a temporary origin used to connect the ChArUco pose graph. With the intrinsics fixed, AprilTags seen by multiple cameras refine the rig poses using a robust Huber loss and a second outlier-filtered pass. The solver then changes the coordinate basis of every camera and tag so AprilTag `0` is the final world origin. A ready profile requires tag `0` to have robust multicamera support.

**Splat Review** loads each generated `gs_ply/0000.ply` directly as a Gaussian scene. The renderer uses the stored Gaussian position, scale, rotation, opacity, and color rather than the `scene.glb` point-cloud preview.

For fast demos, the independent **DA3 Pseudo-4D** tab exposes a calibrated per-frame generator that writes only Gaussian PLY output and compact pose metadata. It does not create GLB, depth images, or videos. Its review mode keeps the free-view camera persistent, applies conservative canonical drift stabilization, prefetches upcoming PLYs, and cross-fades frame changes. It is intentionally separate from—and does not alter—the official **Splat Gen** HUST 4DGaussians/HexPlane workflow. See [docs/multi-phone-splat-workflow.md](docs/multi-phone-splat-workflow.md#pseudo-4d-da3-demo).

**Quick Recalibration** selects the camera that moved and captures one synchronized JPEG from every calibrated camera. Tags mapped by only one camera are excluded. The stationary cameras validate the saved tag map while the target camera is solved jointly from all accepted tag corners using RANSAC and nonlinear PnP refinement. The result reports position and rotation deltas, reprojection RMS, inlier corners, accepted and rejected tags, and stationary-camera health before all previews are restored. Saved results remain candidates until an operator reviews a `READY` result and presses **Use Pose for Splats**. Promotion backs up the current profile and replaces only that camera's active extrinsic pose; subsequent calibrated Splat Gen runs use the promoted value automatically.

**Splat Gen** explicitly separates capture data from camera geometry. Select an **Input Session**, choose **All Frames** or one **Single Frame**, and independently select the tag0-anchored calibration profile. **Capture + Transfer 1 Frame** records a new synchronized instant without launching reconstruction; select the newly created session and press **Compute Splats** when ready. With **Use Calibrated Intrinsics + Extrinsics** enabled, the runner matches each prepared JPEG to its stable `cam-N` ID, scales the intrinsic matrix when the capture resolution differs, undistorts the image, and supplies DA3 with metric `world-to-camera` matrices in the AprilTag `0` coordinate frame. Disable the option to retain DA3's original pose-estimation mode.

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
.\scripts\multi_phone_splat_workflow.ps1 `
  -FrameCount 90 `
  -Prefix take-001 `
  -DepthAnythingRoot C:\path\to\Depth-Anything-3 `
  -UseSequentialDa3
```

JPEG sequence transfer uses ADB and does not require `-PcIp`. RAW capture
retains the older HTTP transfer path and does require a PC LAN address. The
PowerShell workflow currently has a lab-PC default for `DepthAnythingRoot`, so
always provide `-DepthAnythingRoot` on a different computer.

See [docs/multi-phone-splat-workflow.md](docs/multi-phone-splat-workflow.md) for operation and timing details.
