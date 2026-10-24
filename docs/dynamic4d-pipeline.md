# Official HUST 4DGaussians Pipeline

This workflow trains the synchronized full RGB scene with the official
`hustvl/4DGaussians` implementation. Camera geometry uses the selected
calibration profile's reference frame
(`cam-1` or an AprilTag), or the coordinate system estimated by COLMAP.

## Data Conversion

The exporter consumes camera geometry from calibration or the preceding COLMAP
estimation step. It converts each phone into a COLMAP `PINHOLE` camera and
writes its world-to-camera transform as a quaternion and translation. It produces:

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

1. Open **Splat Gen**, choose a transferred dataset and at least three cameras,
   then select a calibration profile or **COLMAP** geometry estimation.
2. Choose **Official 4DGS**, select image resolution, and press **Train**.
   The dashboard validates the selected views, undistorts and resizes images,
   exports grouped temporal metadata, and prepares the initial point cloud.
   Calibration-profile runs keep the supplied camera geometry fixed; COLMAP
   runs estimate the stationary rig before export.
3. Training invokes the upstream `train.py` with 4D HexPlane features and the
   official CUDA rasterizer. Configuration, logs, checkpoints, and outputs stay
   in the run's unique directory. Geometry failures stop the workflow first.
4. Open **Splat review** to inspect the exported temporal Gaussian PLY sequence
   in the patched SuperSplat editor. Use playback, persistent sequence crop,
   and sequence export as described in the
   [SuperSplat guide](../patches/supersplat/README.md).

## Installation

Clone the upstream repository recursively outside this project and use a
dedicated virtual environment. Keeping it separate isolates the official
PyTorch and CUDA-extension versions:

```powershell
git clone --recursive https://github.com/hustvl/4DGaussians C:\splat-dependencies\4DGaussians
python -m venv C:\splat-dependencies\4DGaussians\.venv
C:\splat-dependencies\4DGaussians\.venv\Scripts\python.exe -m pip install torch==2.7.1 torchvision==0.22.1 --index-url https://download.pytorch.org/whl/cu128
C:\splat-dependencies\4DGaussians\.venv\Scripts\python.exe -m pip install -r requirements-dynamic4d.txt
C:\splat-dependencies\4DGaussians\.venv\Scripts\python.exe -m pip install C:\splat-dependencies\4DGaussians\submodules\simple-knn
C:\splat-dependencies\4DGaussians\.venv\Scripts\python.exe -m pip install C:\splat-dependencies\4DGaussians\submodules\depth-diff-gaussian-rasterization
.\.venv-calibration\Scripts\python.exe -m pip install -r requirements-dynamic4d.txt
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

## Native CUDA rendering

`scripts/serve_official_4dgs_renderer.py` also supports direct rendering of the
trained HexPlane checkpoint using the upstream CUDA rasterizer. It keeps the
model and deformation field resident in GPU memory. The dashboard's current
3DGS/4DGS review interface uses the SuperSplat integration described above;
AT-GS uses its own native surface renderer.

Start with a short sequence and reduced image resolution to check projection
and temporal grouping. Synchronization errors, rolling shutter, blur, and
exposure differences affect reconstruction quality. This full-scene workflow
uses RGB images without subject masks.
