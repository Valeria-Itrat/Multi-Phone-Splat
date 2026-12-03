# Setup and usage

Complete Windows setup and operator reference for the Multi-Phone Splat dashboard. For a project overview, see the [README](../README.md).

**AT-GS** is also available under **Splat → AT-GS Generate / AT-GS Review**, with saved SAM subject masks and a dedicated native surface viewer. See the [AT-GS workflow and runtime guide](atgs.md).

## First-Time Setup (Windows)

### Requirements

Install these tools before cloning the project:

- Git
- Node.js 20 or newer (includes `npm`)
- Python 3.11 or newer (the commands below use 3.11)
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
git clone https://github.com/Valeria-Itrat/Multi-Phone-Splat.git
cd Multi-Phone-Splat
```

### Install external repositories

CameraScope and the official Gaussian Splatting implementations are external
dependencies. Clone them outside `Multi-Phone-Splat`; do not copy or commit
their repositories under this project:

```powershell
New-Item -ItemType Directory -Force C:\splat-dependencies
git clone https://github.com/rice-exp-lab/CameraScope.git C:\splat-dependencies\CameraScope
git clone --recursive https://github.com/graphdeco-inria/gaussian-splatting.git C:\splat-dependencies\gaussian-splatting
git clone --recursive https://github.com/hustvl/4DGaussians.git C:\splat-dependencies\4DGaussians
```

Install each upstream project in its own Python environment following its
official instructions. Configure their local paths in the dashboard or the
corresponding JSON configuration. These repositories and environments are not
part of this Git repository; a fresh checkout recreates them from their official
upstream sources.

For 3DGS, also apply the [calibrated principal-point patch](../patches/gaussian-splatting/README.md).
It preserves calibrated optical centers in the upstream loader and renderer;
the dashboard checks for this support before starting training.

COLMAP is also an external dependency. Install it system-wide or unpack a local
distribution under `tools\colmap-<version>`. Local COLMAP binaries and downloaded
archives are intentionally ignored by Git.

**SuperSplat** is the embedded editor for trained 3DGS results and 4DGS sequences in **Splat review**.
3DGS opens the trained Gaussian PLY directly; 4DGS uses temporal playback.
Its manifest and temporal-frame integration is preserved in
[`patches/supersplat`](../patches/supersplat/README.md), including the exact upstream
revision and installation/build instructions. Set `SUPERSPLAT_ROOT` to the patched
editor repository before starting the dashboard on another machine.

For official 4DGS results, **Sequence crop** in Splat review saves an oriented
bounding box per run and checkpoint. Place it with **Edit box**, choose **Save &
apply**, and use **Apply saved** after reopening. **Show all** disables the crop
without deleting the saved box. **Export sequence PLY** writes the entire sequence
to a new folder with the active crop, whole-layer color adjustments and playback
FPS, plus `sequence.json`. SuperSplat's **File > Export** still saves the current
frame as a static splat. See the
[SuperSplat integration guide](../patches/supersplat/README.md#persistent-crop-in-splat-review)
for installation and export details.

Depth-Anything-3 is required only for the DA3 Pseudo-4D workflow. Clone and
install it if you plan to use that generator:

```powershell
git clone https://github.com/ByteDance-Seed/Depth-Anything-3.git C:\splat-dependencies\Depth-Anything-3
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

For a portable rig without USB cables, select **System Settings > General > Phone
Connection > Wireless (no USB)**. The default **USB + Wi-Fi** retains the existing
USB transfer and recovery workflow.

In Wireless mode:

- Connect the PC and phones to the same network, open CameraScope manually, and
  keep it in the foreground. No ADB installation or wireless-debugging pairing is
  needed for this mode.
- Set **PC IP Address**, then enter the current phone IPs under **Devices**. Saved
  wireless phone IPs survive a dashboard restart. Keep each camera's ID and any
  existing serial unchanged so its calibration identity remains consistent.
- Allow inbound TCP on **Wireless Transfer Port** (default **8080**) for Node.js
  on the PC's capture network. Existing UDP preview/control access is still needed.
- Capture commands and timing use the existing UDP protocol. Original JPEGs are
  saved on the phones and then sent over HTTP using CameraScope's `uploadFile`
  command. At most two files transfer concurrently, with one retry per file,
  filename/size validation, and temporary files until reception is complete.
  ChArUco, pose calibration, configuration review and retry transfer use this mode.
- By default, wake/restart and USB capture/transfer fallback are disabled. If CameraScope
  stops responding, reopen it manually, or enable the optional Wi-Fi wake controls below. The current CameraScope protocol cannot
  recover missing sequence notifications by listing files over Wi-Fi; an
  incomplete sequence is reported instead of silently claiming success.

Wireless transfer uses the same original JPEG bytes and frame timing metadata as
USB. Transfer duration depends on the network shared by the phones and previews.
Temporary configuration-review images remain on the phones in Wireless mode;
closing the review removes the PC copies only. Restart the dashboard backend
after updating the project to make the connection selector available.

#### Optional wake/restart over Wi-Fi

The dashboard checks phone IPs once at server startup. Wi-Fi Wake / Restart
also refreshes the selected phones' addresses when pressed. With
USB debugging authorized, it reads each attached phone's current Wi-Fi address
by hardware serial, even in Wireless mode and with Wireless debugging off.
Without USB, discovery uses paired Wi-Fi ADB when Wi-Fi Wake / Restart is enabled.
Verified addresses are saved and update both Devices and camera cards automatically;
missing phones keep their last address. There is no periodic IP scan, and
unsaved edits in Devices are preserved. PC IP remains a separate setting.

With the rig connected by USB and USB debugging authorized, enable and connect
all detected inventory cameras from PowerShell:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\scripts\connect_wireless_debugging.ps1"
```

The script reads `config/phone-inventory.json`, enables Wireless debugging on
each authorized USB camera, waits for its mDNS connection port, and verifies the
hardware serial over Wi-Fi. Its table shows the setting before/after, the Wi-Fi
endpoint, and any missing, unauthorized or failed devices. Cameras absent from
USB are skipped; unauthorized cameras require accepting the prompt on the phone.
All attached inventory cameras are included, even if deselected in the dashboard.
If Android requires network approval or pairing, the script reports that camera
as unconnected. It can be run again after accepting those prompts. It does not
restart CameraScope or modify dashboard configuration. Use `-AdbExecutable` for
a custom ADB path and `-DiscoveryTimeoutSeconds 60` for slower discovery.

To use **WAKE + RESTART** or **WAKE / RELAUNCH FIRST** without a USB cable:

With USB attached and Wi-Fi Wake / Restart enabled, these controls use USB to
open CameraScope and read current IPs; Wireless debugging is not required for
those attached phones. Capture and original-image transfers still use Wi-Fi.
For phones without USB, follow the pairing steps below.

1. On each capture phone, enable Android **Wireless debugging** and pair it with
   this PC using `adb pair PHONE_IP:PAIRING_PORT`, entering the phone's pairing
   code when prompted. The pairing port differs from the debugging connection port.
2. Select **System Settings > General > Wi-Fi Wake / Restart > On** and set the
   ADB executable if it is not on PATH. Keep each phone's **hardware serial** in
   Devices; do not replace it with an IP/port or an mDNS name.
3. Set **PC IP Address** to this PC's address on the phone network and save.
   Use **WAKE + RESTART**. The dashboard discovers matching ADB services,
   verifies hardware serials, saves current phone IPs, opens CameraScope and
   waits for camera configuration to succeed. Individual failures are reported.

Wireless debugging must remain enabled and the PC must be paired. If mDNS is
blocked, connect first with `adb connect PHONE_IP:DEBUGGING_PORT` using the
address shown on the phone's main Wireless debugging screen. A phone that has
disabled debugging cannot be reached by this control. A secure lock screen may
still require manual unlocking. The assigned participant preview phone's wake
button still requires USB; open that app manually in Wireless mode.

In **Rig preview monitor**, choose a **Participant Device** from the Devices list,
then click **Open Participant Window**. The selected device is **Preview only**:
it stays out of synchronization, captures, ChArUco sessions and AprilTag pose
calibration. The assignment is saved by device ID, so IP changes do not change
its role. Choose **None** to make every device available for capture again;
manual camera selections are preserved. Finish any active workflow or ChArUco
session before changing the assignment.

Wi-Fi ADB is optional control only: original images still transfer over HTTP,
and captures without wake do not require ADB. Enabling the option also attempts
to refresh phone IPs before capture workflows; discovery failures retain the
configured addresses. Capture-only discovery updates the current run; **WAKE +
RESTART** persists addresses for the dashboard. No phone permissions or router
settings are changed by this option.

For stable addresses on one router, reserve an IP for each phone and the PC in
the router's DHCP settings, using the MAC address actually used on that Wi-Fi
network. A reservation is local to that router: a different network can use a
different subnet. For a portable rig, using the same dedicated router and DHCP
reservations keeps local addresses consistent between locations. Otherwise,
refresh phone addresses with **WAKE + RESTART** and update **PC IP Address**.

Start the dashboard, open **System Settings** in the top navigation, and verify:

- **PC IP Address**: the PC address on the same LAN as the phones.
- **CameraScope Root**: the local CameraScope repository directory.
- **Python Executable**: `python` or its absolute executable path.
- **ADB Executable**: `adb` or the absolute `adb.exe` path.
- **Output Folder**: a writable path, normally
  `captures\multi-phone-splat`. Relative paths start at the application repository
  and must stay inside it. To store data elsewhere, enter an absolute path such as
  `D:\capture-data`.
  Capture, calibration, and Frame Review use that same output folder.
- **Phone inventory**: stable camera IDs, current Wi-Fi IPs, ADB serials, and
  enabled state.

Save the configuration before starting the preview gateway or a capture.

## Dashboard

On Windows, run `.\scripts\start-dashboard.ps1 -InstallShortcut` once from the project folder. Double-click **Synced Splat Control** on the desktop to start the server in the background and open the dashboard in your default browser. Opening the shortcut again reuses the running server. Closing the browser leaves the server running.

To run the server in a terminal:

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
Calibration and Calibrate Poses), **Synchronization**, and **Capture and
Transfer**. Capture configuration is applied automatically when a capture
starts, so the operator rail follows the working order without a separate
Apply Config step. **Frame Review** includes a session selector for inspecting
any transferred volumetric session, not only the most recent capture.

**Frame Count** in Capture settings accepts 1–300 frames per phone and shows
the approximate duration at the configured frame rate. At 30 fps, 90 frames
are about 3 seconds, 180 about 6 seconds, and 300 about 10 seconds. Edits stay
in place during status updates and are saved automatically when capture starts.
The actual duration depends on the measured capture interval.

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

## Calibration

The dashboard supports synchronized ChArUco acquisition under **Devices > Calibration > ChArUco Capture**. The tracked board profile is `config/charuco-board.json`: 8 by 11 squares, 0.067 m square length, 0.050 m marker length, and `DICT_4X4_50`. The operator chooses a pose count and interval before starting. Session creation validates the array, applies color once, pauses H.264 preview, arms the synchronized YUV/JPEG pipeline, aligns phase once, and schedules the complete pose timeline on every phone. No PC command is required between poses. **Finish + Transfer Session** performs one batched ADB transfer and restores previews once; cancelling also restores them.

During ChArUco acquisition, **New Auto Session** arms the selected phones and then records one synchronized image per phone automatically. The default pause between completed poses is two seconds and can be changed before starting. **Stop Auto Capture** prevents the next pose without interrupting an image currently being saved; **Resume Auto Capture** continues the same session. Images remain on the phones until **Finish + Transfer Session** performs one batch transfer.

If a solved session has cameras with insufficient views, select it under **Session to Extend** and press **Continue Selected Session**. The dashboard retains every transferred pose, resumes numbering at the next pose, and transfers only the new captures when the session is finished again. The profile is marked **Needs Re-solve** until the calibration solver is run over the accumulated dataset.

After transfer, **Solve Calibration** runs the auditable scripts in `scripts/calibration/`. It audits board coverage, diagnoses K1 stability, filters observations independently by camera and pose, solves filtered `pinhole_k1` intrinsics, and estimates the connected ChArUco rig. Every output pose is expressed directly in the `cam-1` reference frame. AprilTags do not participate in the normal solve; `03_build_tag_map.py` remains available only as an optional manual utility.

**Calibrate Poses** reuses those saved intrinsics after moving the cameras. Select
the intrinsic profile, the AprilTag family and the measured side length of the
black square in meters (excluding the white margin). Optional per-ID sizes support
mixed prints. **Capture + Calibrate Poses** captures and transfers one image per
selected phone, with zero phase stagger and alignment enabled, then jointly solves
the camera poses and the previously unknown tag layout. No saved tag map or old
camera poses are used. A reference tag fixes the origin and orientation; automatic
selection uses the most widely observed tag. Known tag sizes set the metric scale.

The camera/tag visibility graph must connect every selected camera. Cameras can
connect through a chain of shared tags; they do not all need to see the same tag.
Use unique tag IDs and several clearly visible, shared tags where possible. Keep
the lens, zoom, focus, crop and image resolution consistent with the intrinsic
calibration. The solver rejects resolution mismatches and known device-identity
mismatches. Older intrinsic sessions may lack lens metadata, so their lens/crop
settings still need to be checked by the operator.

The result shows detected and accepted tags, shared IDs, per-camera reprojection
RMS and annotated images. Optimization keeps K and distortion fixed, tests both
planar square pose candidates, rejects observations above 3 px RMS and rechecks
connectivity. A profile is ready only when every selected camera passes the 2 px
RMS threshold, at least 75% of detected tag observations survive filtering,
optimization converges and the ambiguity checks pass. These are
geometry checks, not a guarantee of physical accuracy: incorrect printed sizes,
repeated IDs across different images, or poor viewing geometry can still produce
plausible results. Inspect the overlays and verify the first result in the lab.

Each run is saved separately under `calibration/apriltag-poses-...`, with a
byte-for-byte intrinsic snapshot and source hash. Its `analysis/apriltag-poses`
folder contains `extrinsics.json` (`cameraFromReferenceTag`), `apriltag-map.json`
(`referenceTagFromTag`), detections, overlays and a calibration summary. Ready
profiles with at least three cameras appear in **Splat Gen**; failed, cancelled,
disconnected or ambiguous runs remain available for review. **Stop Workflow**
cancels capture or the pose solver. The original ChArUco calibration is preserved.

Pose solver tests (synthetic metric scenes and real AprilTag detection):

```powershell
.\.venv-calibration\Scripts\python.exe -m unittest discover -s test -p test_tag_pose_calibration.py
node --test test/pose-calibration.test.js test/calibration-ui.test.js
```

## Reconstruction and review

### Unity laboratory simulator

1. In **Devices → Calibration → Unity rig**, choose a solved profile and click **Publish to Unity**. The web app saves a snapshot in the current output folder.
2. Open the simulator's **Studio** scene. In **Tools → Rig Simulator → Physical Rig**, select **CalibratedRig** and click **Load published calibration**. Save the scene. The editor connects to the local rig web app at port 4173 by default.
3. To align the rig, load two original, full-resolution photos from different calibrated cameras in **Physical Rig**. Choose **Mark A/B/C/D** for any visible corner and click its position. Mark at least two corners per photo and at least three distinct corners in total, matching the scene's **Corner-A/B/C/D** markers on the horizontal floor. Any pairing is supported, for example **A–D / A–B**, **B–C / C–D**, or **A–B / C–D**. Click **Calculate alignment from both photos**, check the fitted overlays and error for each photo, then **Apply selected alignment**. If multiple solutions remain, add another visible corner or compare their camera placements in Scene view. The editor preserves photo selections and marks across reloads, uses each camera's calibrated distortion and keeps the rig's metric scale fixed. Save after checking the result; **Edit → Undo** reverses the alignment.
4. In Play mode open **Tools → Rig Simulator → Capture** and click **Start capture**. In the web app open **System Settings → General**, select **Workspace → Unity simulator** and save. **Frame Review** opens with the simulator's completed takes. Choose a take to see its PNGs by camera and simulation timestamp. **Refresh** discovers takes finished while the view was open.
5. New takes default to **Unity rendered cameras**, using the recorded perspective projection and pose at the chosen render resolution. Historical takes with only field of view default to **COLMAP**. Choose one frame for 3DGS or a fixed-camera sequence for 4DGS. Training uses the usual Splat Gen controls.
6. To reconstruct with a saved calibration, open **Splat Gen → Camera source → Calibration profile**. Choose the **Unity ChArUco** solve for your rig or the **Unity rig** extrinsics file used to build the cameras. The latter uses the simulator's shared `Assets/CalibrationFiles/intrinsics.json` and pinhole rendering. After **Tools → Rig Simulator → Multicamera ChArUco → Solve and save calibration**, click **Refresh** in Splat Gen to discover the new solve. Select at least three cameras covered by the profile and use the same framing as the calibration.

The Unity workspace is the simulator's `universal-reconstruction-simulator/captures` folder. Set `SPLAT_UNITY_CAPTURES` before starting the server if that folder lives elsewhere. The dashboard indexes completed `frames.json` files under `frames/`. Frame Review and Splat Gen read the original PNGs. Official reconstructions are saved under `dynamic4d/` in this workspace. Select **Workspace → Physical rig** and save to return to the previous rig folder. The calibration published for Unity comes from that physical rig folder in either workspace.

For DA3 results, **Splat Review** loads each generated `gs_ply/0000.ply` directly as a Gaussian scene. The renderer uses the stored Gaussian position, scale, rotation, opacity, and color rather than the `scene.glb` point-cloud preview.

For fast demos, the independent **DA3 Pseudo-4D** tab exposes a calibrated per-frame generator that writes only Gaussian PLY output and compact pose metadata. It does not create GLB, depth images, or videos. Its review mode keeps the free-view camera persistent, applies conservative canonical drift stabilization, prefetches upcoming PLYs, and cross-fades frame changes. It is intentionally separate from—and does not alter—the official **Splat Gen** HUST 4DGaussians/HexPlane workflow. See [docs/multi-phone-splat-workflow.md](multi-phone-splat-workflow.md#pseudo-4d-da3-demo).

**Splat Gen** has three choices and one training action:

1. Choose a transferred **Dataset** and check the **Cameras to include**. All cameras start selected; choices are remembered per dataset.
2. Choose **COLMAP** to estimate the stationary camera rig from the dataset, or a **Calibration Profile**. Profiles are converted automatically into undistorted PINHOLE images, COLMAP cameras and a triangulated initial cloud.
3. Choose **Official 3DGS** and a frame, or **Official 4DGS** to train on every frame. **Image resolution** selects original, 1/2, 1/3 or 1/4 of the source width and height. The interface starts at 1/3 (640 × 360 for 1920 × 1080 captures) and remembers the choice in this browser. It applies to training images and calibrated triangulation; COLMAP-estimated geometry still uses the original images. Each run records its selected reduction in `config.json` and `run.json`.

**Train** performs preparation, COLMAP export and official training in sequence. 3DGS uses the selected cameras available in the chosen timestamp; 4DGS uses the selected cameras and preserves all timestamps without filtering them by synchronization spread. Camera selection applies before COLMAP estimation or calibration conversion and before training. At least three selected views must remain per timestamp, with one timestamp containing every included camera. A failed geometry check stops training and appears in the process log. Results are available in **Splat review**. Saved calibration profiles are discovered directly from their solved camera files, including legacy camera-frame summaries and mapped AprilTag profiles. Relative paths and paths from a relocated project are resolved when the run is prepared; the original profile is preserved. A calibration currently being solved or invalidated by the staged pipeline stays unavailable.

Set the repository and Python paths for each trainer in **System Settings**. 3DGS uses [graphdeco-inria/gaussian-splatting](https://github.com/graphdeco-inria/gaussian-splatting); set its path to the external clone above (the fallback is `third_party/gaussian-splatting`), with Python at `.venv-3dgs/Scripts/python.exe` in this project. Install its upstream CUDA dependencies in that environment. 4DGS uses [hustvl/4DGaussians](https://github.com/hustvl/4DGaussians) and its existing dedicated environment. Missing repositories or runtimes produce an actionable error before reconstruction starts. Training defaults are 30,000 iterations for 3DGS and 15,000 fine iterations for 4DGS. Older API requests and pipeline configurations that omit `downscale` retain 4× image reduction.

If COLMAP leaves cameras unregistered, Splat Gen automatically retries the same timestamp with affine DSP-SIFT, guided matching and two-view tracks. The retry uses a separate database so old matches cannot bypass the stronger extraction. Every included camera must belong to one reconstruction before training starts; selected views and timestamps are preserved. `colmap-reconstruction/registration-report.json` records both attempts and any missing cameras.

For COLMAP runs, the filtered full-resolution reconstruction supplies the initial point cloud, with the same geometry quality checks as calibrated triangulation. Training images are still reduced and rectified; the cloud stays in the original camera coordinate frame. This avoids losing valid matches by reconstructing again from the smaller training images.

Geometry checks also require visible initial points beyond the Gaussian rasterizer's near plane in every camera. A collapsed COLMAP model can have low reprojection error and still fail this check. For older Unity captures without recorded projection matrices, select the matching **Calibration Profile**. After 3DGS training, the app checks the PLY, opacity and final image evaluation; an empty, non-finite, nearly transparent or severely inaccurate result is rejected instead of marked complete. Details are saved in `training-quality.json`. Splat review opens accepted 3DGS results from a training camera, with automatic framing as a fallback for older outputs.

Calibration-profile runs keep the calibrated poses fixed. If reduced images yield fewer than 500 valid initial points, preparation automatically retries the same selected cameras at source resolution. It maps the rectified observations into the training camera matrices, including their principal points, and repeats every geometry check at training resolution. Neither the poses nor the quality thresholds are relaxed. The original attempt and full-resolution retry are recorded under `official-4dgs/initialization-training-resolution-report.json` and `official-4dgs/initialization-full-resolution/`; the final dataset report records the accepted point count and pixel mapping.

Every **Splat Gen** training creates a new folder under `captures/multi-phone-splat/dynamic4d` (or the configured output root). Folder names contain the execution time in UTC, model, geometry source, frame scope, camera count, a compact dataset reference and a random run ID. For example, `20260916T031200Z_4dgs_colmap_all_c15_20260812T165555Z_a1b2c3d4`. For datasets without a capture timestamp, the reference is a short sanitized name. `run.json` records the full dataset name and configuration. Directory creation is exclusive: a collision generates a new ID rather than reusing an existing output folder. Existing runs retain their paths. **Splat review** shows the execution time and new run ID alongside the dataset so repeated reconstructions can be distinguished. Restart the server after updating to enable the new folder naming; allow any active training to finish first.

DA3's separate **Pseudo-4D Gen** panel retains its input session, frame scope, camera and calibration controls.

## Capture controls and color

Open **Capture Settings > Color Processing** in the sidebar. The dialog reads and compares the requested CameraScope state across selected phones. It supports manual white balance gains, color correction matrices, tonemapping, and Camera2 post-processing modes. Saved color settings are reapplied before each synchronized capture.

Automatic color synchronization can sample one enabled leader until AWB converges and locks, then apply and verify its manual snapshot across every selected follower. Re-run the snapshot when lighting changes.

For every synchronized take the backend:

1. Checks every selected CameraScope phone.
2. Establishes the YUV capture pipeline before timing alignment.
3. Runs a fresh `sync-many`.
4. Runs one `capture-sequence --align-first` without forcing `--interval-ms`.
5. Preserves the raw CameraScope JSON/CSV report.
6. Pulls each exact `frames[].file` with its configured ADB serial.
7. Groups files by `sequenceIndex` and computes spans from `actualLeaderNs`.

The default inventory is in [config/phone-inventory.json](../config/phone-inventory.json) and remains editable in the dashboard.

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

See [docs/multi-phone-splat-workflow.md](multi-phone-splat-workflow.md) for operation and timing details.


## Development checks

`npm test` runs only the JavaScript files in this repository's `test/` directory.
Local experiments and nested worktrees are excluded from test discovery.

Run the Python suites in their respective installed environments. Reconstruction
checks additionally need `pycolmap` from `requirements-dynamic4d.txt`:

```powershell
.\.venv-calibration\Scripts\python.exe -m unittest discover -s test -p 'test_[a-z]*.py'
.\.venv-3dgs\Scripts\python.exe -m unittest discover -s test -p 'test_3dgs_principal_point.py'
```

The 3DGS suite checks the installed upstream principal-point patch and uses its
CUDA environment. SuperSplat runtime tests use `SUPERSPLAT_ROOT` and skip when
the patched editor is unavailable. Captures, generated models, exports, and
local handoff packages are ignored by Git.
