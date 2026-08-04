from __future__ import annotations

from itertools import combinations
from typing import Any

import numpy as np

from .geometry import project, triangulate_dlt


TORSO_JOINTS = {"left_shoulder", "right_shoulder", "left_hip", "right_hip"}


def _valid_keypoints(person: dict) -> dict[str, dict]:
    return {item["name"]: item for item in person.get("keypoints", []) if item.get("valid")}


def _pair_hypothesis(left: dict, right: dict, left_projection: np.ndarray, right_projection: np.ndarray) -> dict[str, np.ndarray]:
    left_points = _valid_keypoints(left)
    right_points = _valid_keypoints(right)
    common = TORSO_JOINTS & left_points.keys() & right_points.keys()
    hypothesis = {}
    for name in common:
        try:
            hypothesis[name] = triangulate_dlt([
                {
                    "point": [left_points[name]["x"], left_points[name]["y"]],
                    "confidence": left_points[name]["confidence"],
                    "projection": left_projection,
                },
                {
                    "point": [right_points[name]["x"], right_points[name]["y"]],
                    "confidence": right_points[name]["confidence"],
                    "projection": right_projection,
                },
            ])
        except (ValueError, np.linalg.LinAlgError):
            continue
    return hypothesis


def _reprojection_error(person: dict, hypothesis: dict[str, np.ndarray], projection: np.ndarray) -> tuple[float, int]:
    keypoints = _valid_keypoints(person)
    errors = [
        np.linalg.norm(
            project(point, projection)
            - np.asarray([keypoints[name]["x"], keypoints[name]["y"]], dtype=np.float64)
        )
        for name, point in hypothesis.items()
        if name in keypoints
    ]
    return (float(np.median(errors)), len(errors)) if errors else (float("inf"), 0)


def associate_people(
    people_by_camera: dict[str, list[dict[str, Any]]],
    projections: dict[str, list[list[float]]],
    *,
    threshold_px: float,
) -> dict[str, Any]:
    available = {camera_id: people for camera_id, people in people_by_camera.items() if people}
    if len(available) < 2:
        return {
            "selected": {camera_id: 0 for camera_id in available},
            "supportingCameras": len(available),
            "medianErrorPx": None,
        }
    best = None
    for left_camera, right_camera in combinations(sorted(available), 2):
        left_projection = np.asarray(projections[left_camera], dtype=np.float64)
        right_projection = np.asarray(projections[right_camera], dtype=np.float64)
        for left_index, left in enumerate(available[left_camera]):
            for right_index, right in enumerate(available[right_camera]):
                hypothesis = _pair_hypothesis(left, right, left_projection, right_projection)
                if len(hypothesis) < 2:
                    continue
                selected = {}
                errors = {}
                matches = {}
                for camera_id, people in available.items():
                    projection = np.asarray(projections[camera_id], dtype=np.float64)
                    ranked = [
                        (*_reprojection_error(person, hypothesis, projection), index)
                        for index, person in enumerate(people)
                    ]
                    error, count, index = min(ranked, key=lambda item: (item[0], -item[1]))
                    selected[camera_id], errors[camera_id], matches[camera_id] = index, error, count
                supported = [camera_id for camera_id, error in errors.items() if error <= threshold_px]
                supported_errors = [errors[camera_id] for camera_id in supported]
                score = (
                    len(supported),
                    sum(matches[camera_id] for camera_id in supported),
                    -float(np.median(supported_errors)) if supported_errors else -float("inf"),
                )
                if best is None or score > best[0]:
                    best = (score, selected, errors, (left_camera, left_index, right_camera, right_index))
    if best is None:
        return {
            "selected": {camera_id: 0 for camera_id in available},
            "supportingCameras": 0,
            "medianErrorPx": None,
        }
    supported_errors = [error for error in best[2].values() if error <= threshold_px]
    return {
        "selected": best[1],
        "supportingCameras": len(supported_errors),
        "medianErrorPx": float(np.median(supported_errors)) if supported_errors else None,
        "seed": {
            "leftCamera": best[3][0],
            "leftPersonIndex": best[3][1],
            "rightCamera": best[3][2],
            "rightPersonIndex": best[3][3],
        },
        "perCameraErrorPx": {camera_id: (error if np.isfinite(error) else None) for camera_id, error in best[2].items()},
    }
