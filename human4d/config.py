from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path
from typing import Any


DEFAULT_CONFIG: dict[str, Any] = {
    "schemaVersion": 1,
    "stages": ["prepare", "perception", "triangulate"],
    "frames": {"start": 0, "count": None, "stride": 1},
    "prepare": {
        "jpegQuality": 95,
        "applyPhotometricProfile": True,
        "cameraRotations": "fromCalibration",
        "worldUpAxis": "-y",
    },
    "perception": {
        "provider": "rtmpose",
        "device": "cuda",
        "rtmposeMode": "balanced",
        "personScoreThreshold": 0.35,
        "personSelection": "center",
        "keypointScoreThreshold": 0.35,
        "objectScoreThreshold": 0.55,
    },
    "triangulation": {
        "minimumViews": 2,
        "ransacReprojectionThresholdPx": 8.0,
        "minimumInliers": 2,
        "refineLoss": "soft_l1",
        "temporalSmoothness": 2.0,
        "associationThresholdPx": 60.0,
    },
    "body": {
        "enabled": True,
        "provider": "anny",
        "rig": "soma",
        "topology": "default",
        "device": "cuda",
        "globalSteps": 80,
        "poseSteps": 160,
        "learningRate": 0.035,
        "posePrior": 0.015,
        "temporalPose": 0.08,
        "temporalTranslation": 0.2,
    },
    "gaussians": {
        "enabled": False,
        "provider": "gsplat-smpl",
        "iterations": 30000,
    },
}


def _merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    result = deepcopy(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _merge(result[key], value)
        else:
            result[key] = value
    return result


def load_config(path: Path | None) -> dict[str, Any]:
    config = deepcopy(DEFAULT_CONFIG)
    if path:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict):
            raise ValueError("Human4D configuration must be a JSON object")
        config = _merge(config, data)
    validate_config(config)
    return config


def validate_config(config: dict[str, Any]) -> None:
    allowed_stages = {"prepare", "perception", "triangulate", "body", "gaussians"}
    unknown = set(config["stages"]) - allowed_stages
    if unknown:
        raise ValueError(f"Unknown Human4D stages: {', '.join(sorted(unknown))}")
    frames = config["frames"]
    if int(frames["start"]) < 0 or int(frames["stride"]) < 1:
        raise ValueError("Frame start must be >= 0 and stride must be >= 1")
    if frames["count"] is not None and int(frames["count"]) < 1:
        raise ValueError("Frame count must be null or >= 1")
    rotations = config["prepare"].get("cameraRotations", "fromCalibration")
    if rotations != "fromCalibration" and not isinstance(rotations, dict):
        raise ValueError("Camera rotations must be fromCalibration or a camera-to-degrees object")
    if isinstance(rotations, dict):
        for camera_id, degrees in rotations.items():
            if int(degrees) % 360 not in {0, 90, 180, 270}:
                raise ValueError(f"{camera_id} rotation must be 0, 90, 180, or 270 degrees")
    if config["prepare"].get("worldUpAxis") not in {"x", "-x", "y", "-y", "z", "-z"}:
        raise ValueError("World up axis must be x, -x, y, -y, z, or -z")
    if config["perception"].get("personSelection") not in {"score", "center"}:
        raise ValueError("Person selection must be score or center")
    triangulation = config["triangulation"]
    if float(triangulation.get("associationThresholdPx", 60.0)) <= 0:
        raise ValueError("Multi-view association threshold must be positive")
    if int(triangulation["minimumViews"]) < 2:
        raise ValueError("Triangulation requires at least two views")
    if float(triangulation["ransacReprojectionThresholdPx"]) <= 0:
        raise ValueError("RANSAC reprojection threshold must be positive")
