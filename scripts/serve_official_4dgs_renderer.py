from __future__ import annotations

import argparse
import base64
import json
import math
import sys
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np
import torch


def emit(payload: dict) -> None:
    print(json.dumps(payload, separators=(",", ":")), flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Persistent official 4DGaussians CUDA renderer")
    parser.add_argument("--repository", type=Path, required=True)
    parser.add_argument("--dataset", type=Path, required=True)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--iteration", type=int, required=True)
    args = parser.parse_args()

    repository = args.repository.resolve()
    sys.path.insert(0, str(repository))
    from arguments import ModelParams, ModelHiddenParams, PipelineParams
    from gaussian_renderer import GaussianModel, render
    from scene import Scene
    from scene.cameras import MiniCam
    from utils.graphics_utils import getProjectionMatrix
    from utils.params_utils import merge_hparams
    import mmcv

    config = mmcv.Config.fromfile(str(args.config.resolve()))
    parameter_parser = argparse.ArgumentParser(add_help=False)
    model_group = ModelParams(parameter_parser)
    hidden_group = ModelHiddenParams(parameter_parser)
    pipeline_group = PipelineParams(parameter_parser)
    namespace = parameter_parser.parse_args([])
    namespace.source_path = str(args.dataset.resolve())
    namespace.model_path = str(args.model.resolve())
    namespace.white_background = True
    namespace.data_device = "cuda"
    namespace.eval = True
    namespace = merge_hparams(namespace, config)
    dataset_options = model_group.extract(namespace)
    hidden_options = hidden_group.extract(namespace)
    pipeline = pipeline_group.extract(namespace)

    torch.set_grad_enabled(False)
    gaussians = GaussianModel(dataset_options.sh_degree, hidden_options)
    scene = Scene(dataset_options, gaussians, load_iteration=args.iteration, shuffle=False)
    background = torch.tensor([1.0, 1.0, 1.0], dtype=torch.float32, device="cuda")

    xyz = gaussians.get_xyz.detach()
    seed_points = np.load(args.dataset / "init_pt_cld.npz")["data"][:, :3]
    center_array = np.median(seed_points, axis=0)
    radius = float(max(np.quantile(np.linalg.norm(seed_points - center_array, axis=1), 0.75), 0.25))
    test_meta = json.loads((args.dataset / "test_meta.json").read_text(encoding="utf-8"))
    default_camera_to_world = np.linalg.inv(np.asarray(test_meta["w2c"][0][0], dtype=np.float32))
    default_distance = float(np.linalg.norm(default_camera_to_world[:3, 3] - center_array))
    center = center_array.tolist()
    emit({"type": "ready", "center": center, "radius": radius, "pointCount": int(xyz.shape[0]),
          "frameCount": int(scene.maxtime), "iteration": args.iteration,
          "defaultCameraToWorld": default_camera_to_world.reshape(-1).tolist(),
          "defaultDistance": default_distance})

    for line in sys.stdin:
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            width = max(160, min(1920, int(request.get("width", 960))))
            height = max(120, min(1080, int(request.get("height", 540))))
            fov_y = math.radians(max(20.0, min(100.0, float(request.get("fovY", 55.0)))))
            fov_x = 2.0 * math.atan(math.tan(fov_y * 0.5) * width / height)
            camera_to_world = np.asarray(request["cameraToWorld"], dtype=np.float32).reshape(4, 4)
            world_to_camera = np.linalg.inv(camera_to_world).astype(np.float32)
            world_view = torch.from_numpy(world_to_camera).transpose(0, 1)
            projection = getProjectionMatrix(0.01, 100.0, fov_x, fov_y).transpose(0, 1)
            full_projection = world_view.unsqueeze(0).bmm(projection.unsqueeze(0)).squeeze(0)
            camera = MiniCam(width, height, fov_y, fov_x, 0.01, 100.0,
                             world_view, full_projection,
                             max(0.0, min(0.999999, float(request.get("time", 0.0)))))
            image = render(camera, gaussians, pipeline, background, cam_type="FreeView")["render"]
            rgb = (image.clamp(0, 1).mul(255).byte().permute(1, 2, 0).cpu().numpy())
            quality = max(60, min(98, int(request.get("quality", 90))))
            ok, encoded = cv2.imencode(".jpg", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR),
                                       [cv2.IMWRITE_JPEG_QUALITY, quality])
            if not ok:
                raise RuntimeError("JPEG encoding failed")
            emit({"type": "frame", "id": request_id, "mime": "image/jpeg",
                  "image": base64.b64encode(encoded).decode("ascii")})
        except Exception as error:
            emit({"type": "error", "id": request_id, "error": str(error)})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
