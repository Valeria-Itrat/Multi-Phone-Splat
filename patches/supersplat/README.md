# Embedded SuperSplat temporal playback

The dashboard's **Splat review** embeds SuperSplat for trained 3DGS results and 4DGS sequences.
3DGS uses the editor's `load` and `filename` URL parameters to import the trained
Gaussian PLY directly as `point_cloud.ply`. The `/api/dynamic4d/3dgs-file.ply`
endpoint includes the extension required by the editor's format detection.
The server provides `/api/supersplat/sequence`, and the editor loads its manifest
through the `sequence` URL parameter. Frames are fetched on demand as Gaussian
PLY files, using SuperSplat's timeline and persistent scene.

`temporal-sequence.patch` preserves the local editor changes required by this
integration. It modifies `src/file-handler.ts`, `src/main.ts`, and
`src/sequence.ts` to accept frame URLs, load a manifest, initialize frame zero,
and update the timeline through its setter events.

`sequence-crop.patch` applies **after** the temporal patch. It adds a persistent
oriented crop box to official 4DGS playback, filters Gaussian centers while each
frame is loaded, and freezes the current frame while a splat file is exported.

- Upstream: https://github.com/playcanvas/supersplat
- Version: 3.3.0
- Base commit: `f345ae5d667f4134e21be7dec01b09b78893203a`
- License: MIT; the upstream notice is included in `LICENSE`.

The editor remains an external dependency. This repository stores the patch,
not its generated `dist` bundle or `node_modules`.

## Install from a fresh checkout

Use Node.js 20.19 or newer. Run these PowerShell commands from the
Multi-Phone-Splat project directory, using a new directory for the editor:

```powershell
$projectRoot = (Get-Location).Path
$supersplatRoot = Join-Path $env:USERPROFILE 'repo\supersplat'
$sequencePatch = Join-Path $projectRoot 'patches\supersplat\temporal-sequence.patch'
$cropPatch = Join-Path $projectRoot 'patches\supersplat\sequence-crop.patch'

git clone https://github.com/playcanvas/supersplat.git $supersplatRoot
git -C $supersplatRoot checkout --detach f345ae5d667f4134e21be7dec01b09b78893203a
git -C $supersplatRoot apply --check $sequencePatch
git -C $supersplatRoot apply $sequencePatch
git -C $supersplatRoot apply --check $cropPatch
git -C $supersplatRoot apply $cropPatch

Push-Location $supersplatRoot
npm ci
npm run build
Pop-Location

$env:SUPERSPLAT_ROOT = $supersplatRoot
npm start
```

`SUPERSPLAT_ROOT` points to the editor repository, whose `dist` directory is
served by the dashboard. Set it in the same shell before starting the server.
The existing workstation defaults to `C:\Users\EXP_Research\repo\supersplat`.

An existing installation with these edits already applied needs no second
application. Check its patch state with:

```powershell
git -C $supersplatRoot apply --reverse --check $cropPatch
```

Successful completion confirms that the patched hunks are present. Rebuild with
`npm run build` inside the editor repository after changing its source.

For an older installation with only `temporal-sequence.patch`, apply just
`sequence-crop.patch` and rebuild. Restart the dashboard backend as well so the
manifest includes the crop endpoint.

## Persistent crop in Splat review

1. Open an official 4DGS result. The **Sequence crop** panel appears in the editor.
2. Choose **Edit box**, then use SuperSplat's box position, size and rotation
   controls. You can also place the box with its existing toolbar first.
3. Choose **Save & apply**. Do not invert the selection or press Delete: the box
   itself defines what to keep, and its coordinates apply to every timestamp.
4. **Show all** reloads the current frame without the crop and retains the saved
   box. **Apply saved** turns the saved crop back on. **Edit box** restores its
   position, orientation and size for adjustment.
5. After reopening the result, choose **Apply saved** to reuse the stored box.
   Loading the result alone does not automatically enable a saved crop.

Use **Hide** in the panel header to reduce it to a small **Crop / export** button.
Click that button to reopen the controls. The browser remembers this preference
across reloads; hiding the panel does not change the active crop or export settings.

The backend stores `official-4dgs/training/crop-box-<iterations>.json` inside the
run. It records a versioned, column-major `boxToModel` affine matrix mapping the
unit cube `[-0.5, 0.5]^3` to original PLY coordinates. This includes translation,
rotation and dimensions while removing the editor's display transform. Different
runs and checkpoints have separate saved boxes. Invalid or singular matrices are
rejected; saves replace the small metadata file atomically. Original PLYs and
training checkpoints are not overwritten.

The test uses each frame's deformed positions, not row IDs from a reference
frame. It keeps Gaussian **centers** inside the volume; a large Gaussian may
extend across a boundary. Frames with no centers inside the box are supported.
Changing the crop reloads the current frame, discarding its unsaved manual
per-Gaussian edits, just as changing the timeline already does. Whole-layer color
adjustments are retained across frames and crop reloads. Export frame-local edits
first if they are needed. Crop state is independent of selection and undo history;
use **Show all** to disable it.

## Export behavior

SuperSplat's **File > Export > PLY / SPLAT / SOG / SPZ** exports the currently
displayed scene, including the applied crop and manual edits. Pause on the desired
frame and export under a new filename. Export also pauses playback and holds the
frame's resource stable for the file writer. A plain Gaussian PLY retains the
available spherical-harmonic coefficients; the `.splat` format has fewer attributes.

This menu exports a static snapshot of the current timestamp. For the full
sequence, use the separate **Export sequence PLY** button described below. Neither
option creates a new HUST 4DGS checkpoint or registers a new dashboard result.
Video export still advances through the sequence and applies the crop at each frame.

### Whole-sequence PLY export for Unity / VR

1. Apply the desired saved crop (or **Show all** for an uncropped export).
2. Deselect Gaussians before adjusting **Colors**, so the grade applies to the
   whole layer. Press **Apply** to preserve that grade during playback. Sequence
   export also includes the current uncommitted color preview when it targets
   the whole layer. Mixed per-Gaussian color grades cannot be transferred between
   timestamps; the exporter reports this instead of copying row IDs.
3. Set **Export FPS** to the intended playback rate. It starts at the editor's
   timeline rate (normally 30); it does not infer the capture rate from filenames.
4. Choose **Export sequence PLY**, then a parent output folder. Chrome/Edge folder
   access is required. The editor creates a uniquely named `splat-sequence-…`
   subfolder, leaving the input files intact.

The output contains `frame_000000.ply`, `frame_000001.ply`, …, `sequence.json`
and `README.txt`. Every timestamp is reloaded from its original data, cropped
using that frame's positions, and serialized with the same global color/opacity
grade and model transform. The native Gaussian PLY writer preserves available
SH coefficients, rotations and scales. It writes one frame at a time, retaining
the preview frame separately, rather than buffering the whole sequence in RAM.

`sequence.json` records frame order, FPS, per-frame times and counts, duration,
the original-coordinate crop matrix, the color grade and `modelToPly` matrix.
These adjustments are **already baked into the files** and must not be reapplied
by a player. Zero-Gaussian frames remain in the sequence as valid empty PLYs;
a player should clear the displayed splats at those times. Counts and row order
may vary: do not assume correspondence or interpolate matching row indices.

A progress dialog offers **Cancel export**. Interrupted/failed folders retain
`INCOMPLETE.txt` and do not have a successful `sequence.json`. A completed export
has the manifest and no incomplete marker. The current edited preview is preserved.
Manual point deletion/position edits remain frame-local; use the saved volume
for spatial edits that must apply to every frame. Display background, camera and
post-processing effects are not Gaussian color adjustments and are not baked.

This is a portable interchange sequence, not a ready-to-run Unity asset or Quest
application. Unity requires a Gaussian renderer and sequence playback logic that
loads/prepares frames at the manifest rate. For example, the official
[UnityGaussianSplatting project](https://github.com/aras-p/UnityGaussianSplatting)
documents Gaussian PLY import and reports VR support on some devices, including
Quest; runtime streaming, stereo performance and memory use must be tested on
the target hardware. No Unity or headset execution was performed here.

Validate with the project's `test/splat-crop.test.js` and
`test/supersplat-crop-runtime.test.js`. The latter exercises the patched editor's
TypeScript using its installed compiler and PlayCanvas math, including global
color persistence, sequence output, empty frames, cancellation and failed writes;
it is skipped when
that dependency is absent. Set `SUPERSPLAT_ROOT` if it is installed elsewhere.
