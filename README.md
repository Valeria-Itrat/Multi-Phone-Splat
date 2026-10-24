# Multi-Phone Splat

A local dashboard for synchronized multi-phone capture, camera calibration, and
3D/4D Gaussian splat reconstruction, developed at Rice University's EXP Lab.

## Workflow

1. **Connect** Android phones running [CameraScope](https://github.com/rice-exp-lab/CameraScope) on the same network.
2. **Calibrate** camera intrinsics and rig geometry with ChArUco; update camera poses with AprilTags when needed.
3. **Capture** synchronized image sequences, transfer them over USB or Wi-Fi, and inspect frames and timing.
4. **Reconstruct** with official 3DGS, 4DGaussians, AT-GS with SAM subject masks, or a per-frame Depth Anything 3 demo.
5. **Review** results with interactive playback, free-view navigation, and workflow-specific crop/export tools.

## Quick start

On Windows, install **Git**, **Node.js 20+**, and **Python 3.11+**:

```powershell
git clone https://github.com/rice-exp-lab/Multi-Phone-Splat.git
cd Multi-Phone-Splat
npm ci
npm start
```

Open **http://127.0.0.1:4173** and configure device addresses and local paths in
**System Config**. CameraScope is required on the phones and PC for capture.
Calibration needs its Python environment; reconstruction needs the selected
upstream implementation, model weights where applicable, and a compatible
NVIDIA/CUDA runtime. Follow the [setup guide](docs/setup-and-usage.md) before
running those workflows.

## Documentation

- [Setup and usage](docs/setup-and-usage.md) — installation, connections, dashboard controls, and troubleshooting.
- [Capture workflow](docs/multi-phone-splat-workflow.md) — synchronization, transfer, and timing reports.
- [Calibration](scripts/calibration/README.md) — ChArUco intrinsics and AprilTag pose calibration.
- [4DGaussians](docs/dynamic4d-pipeline.md) and [AT-GS](docs/atgs.md) — reconstruction pipelines and runtime requirements.
- [3DGS patch](patches/gaussian-splatting/README.md) and [SuperSplat integration](patches/supersplat/README.md) — upstream setup and result editing.

`main` is the canonical project version. Captures, trained models, local
environments, and exported demos are kept outside version control.
Run `npm test` for the JavaScript checks.

## Contributors

**[Valeria Itrat Herrera](https://github.com/Valeria-Itrat)** — Rice University ·
[vi6@rice.edu](mailto:vi6@rice.edu)

This project integrates external research software; see the linked guides for
upstream repositories, required patches, and their licenses.
