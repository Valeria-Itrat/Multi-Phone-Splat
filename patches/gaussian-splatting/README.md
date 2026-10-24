# Calibrated principal points in official 3DGS

`principal-point.patch` applies to graphdeco-inria/gaussian-splatting commit
`54c035f7834b564019656c3e3fcc3646292f727d`. It preserves the upstream license
notices and changes four Python files; no CUDA extension rebuild is needed.

The upstream COLMAP loader discards `cx, cy` and builds a centered projection.
Our calibrated, rectified images have noncentral principal points. The patch
carries PINHOLE and SIMPLE_PINHOLE principal points through CameraInfo, image
resizing, Camera, the projection matrix, and cameras.json. Synthetic cameras
without intrinsics retain the centered projection.

Principal points use COLMAP coordinates measured from the image corner, where
the first pixel center is 0.5. The rasterizer uses integer pixel indices:
`ndc2Pix(v, size) = ((v + 1) * size - 1) / 2`. Consequently the off-axis terms
are `P[0,2] = 2*cx/width - 1` and `P[1,2] = 2*cy/height - 1`, before transpose.
Focal lengths, image pixels, poses, and CUDA covariance derivatives stay intact.

Apply to the repository selected in System Config (adjust this path):

```powershell
$splatRepository = 'C:\Users\EXP_Research\repo\gaussian-splatting'
$principalPointPatch = Join-Path (Get-Location) 'patches\gaussian-splatting\principal-point.patch'
git -C $splatRepository apply --check $principalPointPatch
git -C $splatRepository apply $principalPointPatch
```

The dashboard preflight requires this support for 3DGS. A fresh training run is
necessary; previously trained Gaussians already compensated for the old camera
model. For historical render comparisons use the old centered projection for
those models, rather than reinterpreting their camera metadata as corrected.

Run the integration tests with the configured 3DGS Python environment:

```powershell
$env:GAUSSIAN_SPLATTING_ROOT = $splatRepository
.\.venv-3dgs\Scripts\python.exe -m unittest discover -s test -p test_3dgs_principal_point.py -v
```

The tests check projection against the pinhole equation, image resizing and
both COLMAP camera models, centered-camera compatibility, and the actual CUDA
rasterizer's off-axis image location and position gradient.
