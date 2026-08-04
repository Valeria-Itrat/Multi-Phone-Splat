# Official HUST 4DGaussians Pipeline

This workflow trains the synchronized full RGB scene with the official
`hustvl/4DGaussians` implementation. Camera geometry remains in the permanent
AprilTag 0 coordinate frame established by CameraScope calibration.

## Data Conversion

The exporter does not ask COLMAP to estimate camera poses. It converts each
calibrated phone into a COLMAP `PINHOLE` camera and writes the known
world-to-camera transform as a COLMAP quaternion and translation. It produces:

```text
run/official-4dgs/dataset/
  ims/                         # training images
  train_meta.json              # synchronized training views grouped by time
  test_meta.json               # temporal reference camera grouped by time
  init_pt_cld.npz              # initial xyz + RGB points
  initial-points.ply
  colmap/
    images/
    sparse/0/
      cameras.txt
      images.txt
      points3D.txt
      points3D.ply
```

The COLMAP folder is a standard interoperable sparse model. The temporal JSON
files are also necessary because the upstream generic COLMAP loader assigns a
different time to every image and therefore cannot represent several cameras
capturing the same instant. The upstream PanopticSports loader preserves those
synchronized groups while consuming the same intrinsic and extrinsic matrices.

## Dashboard Workflow

1. **Prepare dataset** validates timing, excludes failed cameras, undistorts
   images, and records every usable synchronized frame group.
2. **Build COLMAP dataset** exports calibrated cameras, grouped temporal
   metadata, and resized RGB images. PyCOLMAP extracts and matches features in
   the selected synchronized timestamp, then triangulates the initial point
   cloud while the supplied camera poses and intrinsics remain fixed. No DA3
   geometry is used. By default all cameras train the model; optionally reserve
   the reference camera to obtain an unbiased viewpoint metric.
3. **Train official 4DGS** invokes the upstream `train.py` unchanged. The model
   uses 4D HexPlane features plus the official differentiable Gaussian
   rasterizer and writes its model, checkpoints, log, and canonical PLY beneath
   `official-4dgs/training/`.
4. **Export temporal PLYs** evaluates the learned deformation at every capture
   timestamp and writes `model/gaussian_pertimestamp/time_XXXXX.ply`. Splat
   Review presents these files as a timeline while retaining free-view camera
   control between frames.

## Installation

Clone the upstream repository recursively outside this project and use a
dedicated virtual environment. Keeping it separate isolates the official
PyTorch and CUDA-extension versions:

```powershell
git clone --recursive https://github.com/hustvl/4DGaussians C:\Users\EXP_Research\repo\4DGaussians
python -m venv C:\Users\EXP_Research\repo\4DGaussians\.venv
C:\Users\EXP_Research\repo\4DGaussians\.venv\Scripts\python.exe -m pip install torch==2.7.1 torchvision==0.22.1 --index-url https://download.pytorch.org/whl/cu128
C:\Users\EXP_Research\repo\4DGaussians\.venv\Scripts\python.exe -m pip install -r requirements-dynamic4d.txt
C:\Users\EXP_Research\repo\4DGaussians\.venv\Scripts\python.exe -m pip install C:\Users\EXP_Research\repo\4DGaussians\submodules\simple-knn
C:\Users\EXP_Research\repo\4DGaussians\.venv\Scripts\python.exe -m pip install C:\Users\EXP_Research\repo\4DGaussians\submodules\depth-diff-gaussian-rasterization
C:\Users\EXP_Research\Documents\Multi-Phone-Splat\.venv-calibration\Scripts\python.exe -m pip install -r requirements-dynamic4d.txt
```

The CUDA extensions require a CUDA toolkit compatible with the installed
PyTorch build and a supported MSVC C++ toolchain. Set `official4dgsRoot` and
`official4dgsPython` in the dashboard configuration when those paths differ.

## CLI

```powershell
python scripts/run_dynamic4d.py prepare --config config/dynamic4d-baseline.json
python scripts/run_dynamic4d.py static --config config/dynamic4d-baseline.json
python scripts/run_dynamic4d.py dynamic --config config/dynamic4d-baseline.json
```

## Official CUDA free-view renderer

Splat Review uses the trained HexPlane checkpoint directly instead of displaying
the exported PLY timeline. The Node server starts
`scripts/serve_official_4dgs_renderer.py` on demand with the configured official
4DGaussians Python environment. The process stays resident, keeps the Gaussian
model and deformation field in GPU memory, and renders arbitrary camera poses
through the upstream `depth-diff-gaussian-rasterization` CUDA extension.

The first frame can take roughly 30 seconds because it loads the model. Later
frames reuse the resident process. Drag to orbit, use the wheel to zoom, use the
timeline to choose time, and use Play/Pause for temporal playback. Playback
skips temporal samples when rendering is slower than the capture frame rate so
that displayed time remains synchronized.

The exported temporal PLY files remain available as interoperable artifacts and
as a fallback, but they are not the primary quality viewer.

Start with 4x downscale and a short training run to verify projection and time
grouping. Use 2x only after that smoke test succeeds. Synchronization errors,
rolling shutter, blur, and exposure differences become direct training errors
because this full-scene mode intentionally does not use masks.
# Dynamic-region supervision

Run `segment` after `prepare` and before `static`. The generic segmenter combines
temporal-background disagreement with optical flow; it does not require a person
or a known COCO class. It writes one mask per frame and camera and records mask
coverage/confidence in `segmentation/dynamic-segmentation-report.json`.
Results are cached by the prepared-dataset signature and segmentation options.
Mask R-CNN instances that overlap measured motion complete known-object
silhouettes; motion-only regions remain as a fallback for objects outside COCO.

The `static` export rectifies those masks with the same OpenCV maps used for the
RGB images and adds `mask_fn` to the upstream PanopticSports metadata. During
`dynamic`, `scripts/train_official_4dgs_masked.py` loads the unmodified official
repository, checks exact training-source anchors, and adds foreground-weighted
photometric loss. HexPlane, Gaussian densification, CUDA rasterization, checkpoint
format, and timeline export remain upstream implementations.

If the mean mask coverage exceeds `maximumMeanCoverage`, segmentation is marked
`review-required`; inspect it before training. Set `requireDynamicMasks` to true
when an unattended run must fail instead of falling back to the official RGB-only
loss.
