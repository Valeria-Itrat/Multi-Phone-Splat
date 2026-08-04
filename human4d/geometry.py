from __future__ import annotations

from itertools import combinations
from typing import Any

import numpy as np
from scipy.optimize import least_squares


def project(point: np.ndarray, projection: np.ndarray) -> np.ndarray:
    homogeneous = projection @ np.append(point, 1.0)
    if abs(homogeneous[2]) < 1e-12:
        return np.array([np.inf, np.inf])
    return homogeneous[:2] / homogeneous[2]


def triangulate_dlt(observations: list[dict[str, Any]]) -> np.ndarray:
    rows = []
    for observation in observations:
        x, y = observation["point"]
        projection = np.asarray(observation["projection"], dtype=np.float64)
        weight = max(float(observation.get("confidence", 1.0)), 1e-6) ** 0.5
        rows.extend([weight * (x * projection[2] - projection[0]), weight * (y * projection[2] - projection[1])])
    _, _, vh = np.linalg.svd(np.asarray(rows, dtype=np.float64))
    homogeneous = vh[-1]
    if abs(homogeneous[3]) < 1e-12:
        raise ValueError("Degenerate triangulation")
    return homogeneous[:3] / homogeneous[3]


def triangulate_ransac(
    observations: list[dict[str, Any]],
    *,
    threshold_px: float,
    minimum_inliers: int = 2,
    refine_loss: str = "soft_l1",
) -> dict[str, Any] | None:
    if len(observations) < 2:
        return None
    best: tuple[float, np.ndarray, list[int], np.ndarray] | None = None
    for left, right in combinations(range(len(observations)), 2):
        try:
            candidate = triangulate_dlt([observations[left], observations[right]])
        except (ValueError, np.linalg.LinAlgError):
            continue
        errors = np.asarray([
            np.linalg.norm(project(candidate, np.asarray(item["projection"])) - np.asarray(item["point"]))
            for item in observations
        ])
        inliers = [index for index, error in enumerate(errors) if error <= threshold_px]
        score = sum(float(observations[index].get("confidence", 1.0)) for index in inliers)
        if len(inliers) >= minimum_inliers and (best is None or (score, -float(errors[inliers].mean())) > (best[0], -float(best[3][best[2]].mean()))):
            best = (score, candidate, inliers, errors)
    if best is None:
        return None
    inlier_observations = [observations[index] for index in best[2]]
    initial = triangulate_dlt(inlier_observations)

    def residual(point: np.ndarray) -> np.ndarray:
        values = []
        for item in inlier_observations:
            confidence = max(float(item.get("confidence", 1.0)), 1e-6) ** 0.5
            values.extend(confidence * (project(point, np.asarray(item["projection"])) - np.asarray(item["point"])))
        return np.asarray(values)

    refined = least_squares(residual, initial, loss=refine_loss).x
    errors = np.asarray([
        np.linalg.norm(project(refined, np.asarray(item["projection"])) - np.asarray(item["point"]))
        for item in observations
    ])
    inliers = [index for index, error in enumerate(errors) if error <= threshold_px]
    if len(inliers) < minimum_inliers:
        return None
    return {
        "point": refined.tolist(),
        "inliers": [observations[index]["cameraId"] for index in inliers],
        "reprojectionErrorPx": float(errors[inliers].mean()),
        "maximumReprojectionErrorPx": float(errors[inliers].max()),
        "observationCount": len(observations),
        "inlierCount": len(inliers),
    }


def smooth_trajectory(points: list[list[float] | None], weights: list[float], smoothness: float) -> list[list[float] | None]:
    valid = [index for index, point in enumerate(points) if point is not None]
    if smoothness <= 0 or len(valid) < 3:
        return points
    count = len(points)
    data_weights = np.zeros(count)
    values = np.zeros((count, 3))
    for index in valid:
        data_weights[index] = max(weights[index], 1e-3)
        values[index] = np.asarray(points[index])
    second_difference = np.zeros((max(0, count - 2), count))
    for index in range(count - 2):
        second_difference[index, index:index + 3] = [1.0, -2.0, 1.0]
    system = np.diag(data_weights) + smoothness * (second_difference.T @ second_difference)
    right = data_weights[:, None] * values
    try:
        solved = np.linalg.solve(system + np.eye(count) * 1e-8, right)
    except np.linalg.LinAlgError:
        return points
    return [solved[index].tolist() if index in valid else None for index in range(count)]
