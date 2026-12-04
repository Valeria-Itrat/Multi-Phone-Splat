# Multi-Phone Splat

Multi-Phone Splat is a local platform for synchronizing Android camera arrays,
calibrating camera rigs, capturing multi-view sequences, and reconstructing
3D/4D Gaussian splats at Rice University's EXP Lab.

See the [User Guide](https://app.notion.com/p/User-Guide-3f01981a601d808b84a2cf49259c5572)
for setup and platform instructions.

## Workflow

1. **Connect** Android phones running [CameraScope](https://github.com/rice-exp-lab/CameraScope) on the same network.
2. **Calibrate** camera intrinsics and rig geometry with ChArUco; update camera poses with AprilTags when needed.
3. **Capture** synchronized image sequences, transfer them over USB or Wi-Fi, and inspect frames and timing.
4. **Reconstruct** with official 3DGS, 4DGaussians, AT-GS with SAM subject masks, or a per-frame Depth Anything 3 demo.
5. **Review** results with interactive playback, free-view navigation, and workflow-specific crop/export tools.

## Quick start

On Windows, install **Git**, **Node.js 20+**, and **Python 3.11+**:

```powershell
git clone https://github.com/Valeria-Itrat/Multi-Phone-Splat.git
cd Multi-Phone-Splat
npm ci
.\scripts\start-dashboard.ps1 -InstallShortcut
```

Double-click **Synced Splat Control** on the Windows desktop to open the dashboard.
You can also run `npm start` and open **http://127.0.0.1:4173**. Configure device addresses and local paths in
**System Settings**. CameraScope is required on the phones and PC for capture.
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

This project integrates external research software; see the linked guides for
upstream repositories, required patches, and their licenses.
