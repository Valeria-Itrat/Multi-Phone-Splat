from __future__ import annotations

import argparse
import json
import os
import runpy
import sys
from pathlib import Path

import numpy as np
import torch
from PIL import Image


def _patch_training_source(source: str, dynamic_weight: float) -> str:
    anchors = {
        "lists": "        gt_images = []\n        radii_list = []",
        "append": "            gt_images.append(gt_image.unsqueeze(0))\n            radii_list.append(radii.unsqueeze(0))",
        "concat": "        gt_image_tensor = torch.cat(gt_images,0)\n        # Loss",
        "loss": "        Ll1 = l1_loss(image_tensor, gt_image_tensor[:,:3,:,:])",
        "checkpoint": "            (model_params, first_iter) = torch.load(checkpoint)",
    }
    missing = [name for name, anchor in anchors.items() if source.count(anchor) != 1]
    if missing:
        raise RuntimeError(
            "The official train.py is incompatible with the mask adapter; "
            f"expected unique anchors are missing: {missing}"
        )
    source = source.replace(anchors["lists"], "        gt_images = []\n        dynamic_masks = []\n        radii_list = []")
    source = source.replace(
        anchors["append"],
        "            gt_images.append(gt_image.unsqueeze(0))\n"
        "            if scene.dataset_type == \"PanopticSports\":\n"
        "                dynamic_mask = viewpoint_cam.get(\"dynamic_mask\")\n"
        "            else:\n"
        "                dynamic_mask = None\n"
        "            if dynamic_mask is None:\n"
        "                dynamic_mask = torch.zeros((1, gt_image.shape[-2], gt_image.shape[-1]))\n"
        "            dynamic_masks.append(dynamic_mask.cuda().unsqueeze(0))\n"
        "            radii_list.append(radii.unsqueeze(0))",
    )
    source = source.replace(
        anchors["concat"],
        "        gt_image_tensor = torch.cat(gt_images,0)\n"
        "        dynamic_mask_tensor = torch.cat(dynamic_masks, 0).clamp(0.0, 1.0)\n"
        "        # Loss",
    )
    source = source.replace(
        anchors["loss"],
        "        pixel_error = torch.abs(image_tensor - gt_image_tensor[:,:3,:,:]).mean(dim=1, keepdim=True)\n"
        f"        pixel_weight = 1.0 + dynamic_mask_tensor * {float(dynamic_weight):.8g}\n"
        "        Ll1 = (pixel_error * pixel_weight).sum() / (pixel_weight.sum() + 1e-8)",
    )
    # Checkpoints are generated locally by this same official training process.
    # PyTorch 2.6+ defaults weights_only=True, while upstream checkpoints include
    # NumPy scalars in the captured optimizer/model state.
    source = source.replace(
        anchors["checkpoint"],
        "            (model_params, first_iter) = torch.load(checkpoint, weights_only=False)",
    )
    return source


def _install_mask_loader(repository: Path) -> None:
    sys.path.insert(0, str(repository))
    from scene import dataset_readers
    from utils.general_utils import PILtoTorch

    original = dataset_readers.readPanopticmeta

    def read_masked(datadir: str, json_path: str):
        cameras, max_time, scene_radius = original(datadir, json_path)
        metadata = json.loads((Path(datadir) / json_path).read_text(encoding="utf-8"))
        flattened = [name for group in metadata.get("mask_fn", []) for name in group]
        if len(flattened) != len(cameras):
            raise RuntimeError(f"Mask metadata count does not match images in {json_path}")
        for camera, name in zip(cameras, flattened):
            mask = None
            if name:
                path = Path(datadir) / "dynamic_masks" / name
                if not path.is_file():
                    raise FileNotFoundError(f"Dynamic mask is missing: {path}")
                array = np.asarray(Image.open(path).convert("L"), dtype=np.float32) / 255.0
                mask = torch.from_numpy(array).unsqueeze(0)
            camera["dynamic_mask"] = mask
        return cameras, max_time, scene_radius

    dataset_readers.readPanopticmeta = read_masked


def main() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--repository", type=Path, required=True)
    parser.add_argument("--dynamic-mask-weight", type=float, default=3.0)
    args, upstream = parser.parse_known_args()
    repository = args.repository.resolve()
    train_path = repository / "train.py"
    source = train_path.read_text(encoding="utf-8")
    patched = _patch_training_source(source, max(0.0, args.dynamic_mask_weight))
    _install_mask_loader(repository)
    compiled = compile(patched, str(train_path), "exec")
    sys.argv = [str(train_path), *upstream]
    globals_dict = {"__name__": "__main__", "__file__": str(train_path), "__package__": None}
    exec(compiled, globals_dict)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
