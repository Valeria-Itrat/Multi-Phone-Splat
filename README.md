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

**SuperSplat** is the embedded editor for trained 4DGS sequences in **Splat review**.
Its manifest and temporal-frame integration is preserved in
[`patches/supersplat`](patches/supersplat/README.md), including the exact upstream
revision and installation/build instructions. Set `SUPERSPLAT_ROOT` to the patched
editor repository before starting the dashboard on another machine.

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
for ChArUco calibration, but not for simply opening the dashboard.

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
workspace below them into three tabs: **Calibration** (ChArUco Capture and Solve
Calibration), **Synchronization**, and **Capture and
Transfer**. Capture configuration is applied automatically when a capture
starts, so the operator rail follows the working order without a separate
Apply Config step. **Frame Review** includes a session selector for inspecting
any transferred volumetric session, not only the most recent capture.

**Phase stagger per phone (ms)** in Capture settings sets the delay between
successive selected cameras in numeric camera-ID order. For example, `3` assigns
`cam-1`, `cam-2`, and `cam-3` offsets of 0, 3, and 6 ms when all three are selected.
Excluded cameras do not occupy a position. The default `0` retains the existing
capture behavior. Values from 0 to 1000 ms are supported, including fractions.
Positive values enable sensor phase alignment to each camera's own target and
shift every capture in its sequence by the same absolute offset; offsets larger
than one frame period do not wrap. The frame interval remains unchanged.
The setting is saved with capture configuration; ChArUco calibration remains
simultaneous. Raw reports and transferred frame metadata preserve the requested
stagger separately from measured capture timestamps and timing errors.

The stagger adapter uses the installed CameraScope CLI without modifying that
external repository. Verify its scheduling logic with
`python -m unittest discover -s test -p test_capture_stagger.py` in addition to
`npm test`.

Run the automated checks after installation:

```powershell
npm test
```

## Full-Scene Dynamic Reconstruction

The workflow in `docs/dynamic4d-pipeline.md` exports the synchronized RGB scene
and the cam-1-referenced calibration as a standard COLMAP text model. It also writes the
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

After transfer, **Solve Calibration** runs the auditable scripts in `scripts/calibration/`. It audits board coverage, diagnoses K1 stability, filters observations independently by camera and pose, solves filtered `pinhole_k1` intrinsics, and estimates the connected ChArUco rig. Every output pose is expressed directly in the `cam-1` reference frame. AprilTags do not participate in the normal solve; `03_build_tag_map.py` remains available only as an optional manual utility.

**Splat Review** loads each generated `gs_ply/0000.ply` directly as a Gaussian scene. The renderer uses the stored Gaussian position, scale, rotation, opacity, and color rather than the `scene.glb` point-cloud preview.

For fast demos, the independent **DA3 Pseudo-4D** tab exposes a calibrated per-frame generator that writes only Gaussian PLY output and compact pose metadata. It does not create GLB, depth images, or videos. Its review mode keeps the free-view camera persistent, applies conservative canonical drift stabilization, prefetches upcoming PLYs, and cross-fades frame changes. It is intentionally separate from—and does not alter—the official **Splat Gen** HUST 4DGaussians/HexPlane workflow. See [docs/multi-phone-splat-workflow.md](docs/multi-phone-splat-workflow.md#pseudo-4d-da3-demo).

**Splat Gen** has three choices and one training action:

1. Choose a transferred **Dataset** and check the **Cameras to include**. All cameras start selected; choices are remembered per dataset.
2. Choose **COLMAP** to estimate the stationary camera rig from the dataset, or a **Calibration Profile**. Profiles are converted automatically into undistorted PINHOLE images, COLMAP cameras and a triangulated initial cloud.
3. Choose **Official 3DGS** and a frame, or **Official 4DGS** to train on every frame.

**Train** performs preparation, COLMAP export and official training in sequence. 3DGS uses the selected cameras available in the chosen timestamp; 4DGS uses the selected cameras and preserves all timestamps without filtering them by synchronization spread. Camera selection applies before COLMAP estimation or calibration conversion and before training. At least three selected views must remain per timestamp, with one timestamp containing every included camera. A failed geometry check stops training and appears in the process log. Results are available in **Splat review**. Saved calibration profiles are discovered directly from their solved camera files, including legacy camera-frame summaries and mapped AprilTag profiles. Relative paths and paths from a relocated project are resolved when the run is prepared; the original profile is preserved. A calibration currently being solved or invalidated by the staged pipeline stays unavailable.

Set the repository and Python paths for each trainer in **System Config**. 3DGS uses [graphdeco-inria/gaussian-splatting](https://github.com/graphdeco-inria/gaussian-splatting); its default location is `third_party/gaussian-splatting`, with Python at `.venv-3dgs/Scripts/python.exe` in this project. Install its upstream CUDA dependencies in that environment. 4DGS uses [hustvl/4DGaussians](https://github.com/hustvl/4DGaussians) and its existing dedicated environment. Missing repositories or runtimes produce an actionable error before reconstruction starts. Automatic defaults are 4× image reduction, 30,000 iterations for 3DGS and 15,000 fine iterations for 4DGS.

If COLMAP leaves cameras unregistered, Splat Gen automatically retries the same timestamp with affine DSP-SIFT, guided matching and two-view tracks. The retry uses a separate database so old matches cannot bypass the stronger extraction. Every included camera must belong to one reconstruction before training starts; selected views and timestamps are preserved. `colmap-reconstruction/registration-report.json` records both attempts and any missing cameras.

For COLMAP runs, the filtered full-resolution reconstruction supplies the initial point cloud, with the same geometry quality checks as calibrated triangulation. Training images are still reduced and rectified; the cloud stays in the original camera coordinate frame. This avoids losing valid matches by reconstructing again from the smaller training images. Calibration-profile runs triangulate from their fixed calibrated poses as before.

Every **Splat Gen** training creates a new folder under `captures/multi-phone-splat/dynamic4d` (or the configured output root). Folder names contain the execution time in UTC, model, geometry source, frame scope, camera count, a compact dataset reference and a random run ID. For example, `20260916T031200Z_4dgs_colmap_all_c15_20260812T165555Z_a1b2c3d4`. For datasets without a capture timestamp, the reference is a short sanitized name. `run.json` records the full dataset name and configuration. Directory creation is exclusive: a collision generates a new ID rather than reusing an existing output folder. Existing runs retain their paths. **Splat review** shows the execution time and new run ID alongside the dataset so repeated reconstructions can be distinguished. Restart the server after updating to enable the new folder naming; allow any active training to finish first.

DA3's separate **Pseudo-4D Gen** panel retains its input session, frame scope, camera and calibration controls.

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
