#!/usr/bin/env python3
"""Run official 4DGaussians while caching repeated fixed-camera setup.

PanopticSports metadata repeats the same calibrated camera at every timestamp.
The upstream loader rebuilds its CUDA raster settings for every image; on
Windows those tiny synchronized CUDA operations dominate startup.  This
adapter preserves the official loader and training code but memoizes settings
by the exact intrinsic/extrinsic matrices.
"""
from __future__ import annotations

import argparse
import runpy
import sys
from pathlib import Path

import numpy as np


def main() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--repository", type=Path, required=True)
    known, upstream = parser.parse_known_args()
    repository = known.repository.resolve()
    sys.path.insert(0, str(repository))

    import scene.dataset_readers as readers
    import torch

    original = readers.setup_camera
    cache = {}

    def cached_setup(w, h, k, w2c, near=0.01, far=100):
        key = (
            int(w), int(h), float(near), float(far),
            np.asarray(k, dtype=np.float64).tobytes(),
            np.asarray(w2c, dtype=np.float64).tobytes(),
        )
        if key not in cache:
            cache[key] = original(w, h, k, w2c, near, far)
        return cache[key]

    readers.setup_camera = cached_setup

    def single_copy_pil_to_torch(image, resolution):
        if resolution is not None:
            image = image.resize(resolution)
        array = np.array(image, copy=True)
        tensor = torch.from_numpy(array)
        if tensor.dtype == torch.uint8:
            tensor = tensor.to(torch.float32).div_(255.0)
        else:
            tensor = tensor.to(torch.float32)
        return tensor.permute(2, 0, 1) if tensor.ndim == 3 else tensor.unsqueeze(0)

    readers.PILtoTorch = single_copy_pil_to_torch
    sys.argv = [str(repository / "train.py"), *upstream]
    runpy.run_path(str(repository / "train.py"), run_name="__main__")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
