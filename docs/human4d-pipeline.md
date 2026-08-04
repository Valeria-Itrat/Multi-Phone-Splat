# Human4D articulated Gaussian baseline

This pipeline is an alternative to the static DA3 reconstruction. It consumes the
existing synchronized capture manifests and Tag 0 calibrated cameras without
estimating camera poses again.

## Stable stage contracts

| Stage | Input | Output |
| --- | --- | --- |
| `prepare` | Capture manifest + calibration summary | `dataset.json`, undistorted images |
| `perception` | Prepared images | Per-view person/object masks and multi-person COCO-17 keypoints |
| `triangulate` | Per-view keypoints + camera projections | `skeletons.json` in `apriltag:0` |
| `body` | Temporal 3D skeleton + masks | `body/sequence.npz` |
| `gaussians` | Body sequence + images + masks | `gaussians/canonical.ply` |

Every run has a `run.json` manifest with independent stage status. A failed or
changed stage can be rerun without repeating earlier work.

## Providers

The default perception provider uses RTMPose-M through ONNX Runtime CUDA and
retains every detected person candidate. Torchvision remains available as a
fallback provider. Before triangulation, torso joints generate calibrated
two-camera hypotheses and select the candidate with the strongest reprojection
support in every view. This prevents a high-confidence bystander in one camera
from replacing the subject followed by the rest of the array.

The default articulated body provider is Anny with its permissively licensed SOMA
topology. SMPL-X can remain an optional comparison provider. Advanced body and
Gaussian stages accept an external command until their optimizers are implemented
in-tree; each command receives `{workspace}` and must write the output listed in
the table above.

## Command line

Use the CUDA-enabled Python environment:

```powershell
C:\Users\EXP_Research\repo\Depth-Anything-3\venv\Scripts\python.exe `
  scripts\run_human4d.py `
  --capture-manifest <capture>\frame-manifest.json `
  --calibration-summary <calibration>\calibration-summary.json `
  --output-root captures\multi-phone-splat\human4d `
  --frame-count 1 `
  --stage prepare
```

Repeat `--stage` to run selected stages in order. Omit it to use the stages in
`config/human4d-baseline.json`.

## Skeleton review

Open **Splat > Splat Gen > 3D skeleton / Tag0 coordinates** after the
`triangulate` stage completes. Select a Human4D run and use the timeline to
inspect its COCO-17 skeleton in the calibrated `apriltag:0` coordinate frame.
Green joints have at least three inlier camera views; yellow joints have two.
The frame readout reports solved joints, mean reprojection error, and mean
multiview support. Drag to orbit, scroll to zoom, and use **Reset View** to
return to the complete trajectory framing.

Press **Fit Anny Body** to fit the open Anny topology driven by the SOMA rig to
the selected temporal skeleton. The body stage writes `body/sequence.npz` plus
binary browser frames under `body/`. A completed fit loads automatically over
the skeleton; use **Show Body / Hide Body** to compare the fitted surface with
the triangulated observations. The reported body-fit error is measured in 3D
against the accepted triangulated joints, so it does not replace silhouette or
multiview image validation.
