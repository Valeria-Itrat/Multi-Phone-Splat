"""Small shared helpers for the calibration-v2 scripts.

The goal of this module is deliberately modest: file IO, ChArUco/AprilTag
detection, and rigid-transform utilities.  Calibration decisions live in the
numbered scripts so they remain easy to audit.
"""

from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from scipy.spatial.transform import Rotation


def calibration_model_flags(model: str) -> int:
    """Keep tangential and higher radial terms zero for the restricted models."""
    if model == "opencv_pinhole":
        return 0
    if model == "pinhole_k1":
        return cv2.CALIB_ZERO_TANGENT_DIST | cv2.CALIB_FIX_K2 | cv2.CALIB_FIX_K3
    if model == "pinhole_k1_k2":
        return cv2.CALIB_ZERO_TANGENT_DIST | cv2.CALIB_FIX_K3
    raise ValueError(f"Unsupported intrinsic model: {model}")


def radial_parameter_names(model: str) -> tuple[str, ...]:
    if model == "pinhole_k1":
        return ("fx", "fy", "cx", "cy", "k1")
    if model == "pinhole_k1_k2":
        return ("fx", "fy", "cx", "cy", "k1", "k2")
    raise ValueError(f"Unsupported radial model: {model}")


def load_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")


def dictionary_from_name(name: str):
    dictionary_id = getattr(cv2.aruco, name, None)
    if dictionary_id is None:
        raise ValueError(f"Unsupported ArUco dictionary: {name}")
    return cv2.aruco.getPredefinedDictionary(dictionary_id)


def make_charuco(session: dict[str, Any]):
    config = session["board"]
    dictionary = dictionary_from_name(config["dictionaryName"])
    board = cv2.aruco.CharucoBoard(
        (int(config["squaresX"]), int(config["squaresY"])),
        float(config["squareLengthM"]),
        float(config["markerLengthM"]),
        dictionary,
    )
    detector_parameters = cv2.aruco.DetectorParameters()
    detector_parameters.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
    detector = cv2.aruco.CharucoDetector(
        board, cv2.aruco.CharucoParameters(), detector_parameters
    )
    return board, detector


def detect_charuco(detector, image_path: Path) -> dict[str, Any]:
    image = cv2.imread(str(image_path), cv2.IMREAD_GRAYSCALE)
    if image is None:
        return {"ok": False, "path": str(image_path), "error": "decode_failed"}
    corners, ids, _marker_corners, marker_ids = detector.detectBoard(image)
    height, width = image.shape
    return {
        "ok": True,
        "path": str(image_path.resolve()),
        "imageSize": [width, height],
        "charucoIds": [] if ids is None else ids.reshape(-1).astype(int).tolist(),
        "charucoCorners": [] if corners is None else corners.reshape(-1, 2).astype(float).tolist(),
        "charucoCornerCount": 0 if ids is None else int(len(ids)),
        "markerCount": 0 if marker_ids is None else int(len(marker_ids)),
    }


def selected_charuco_observations(
    session_path: Path, min_corners: int = 8
) -> tuple[dict[str, Any], Any, list[dict[str, Any]]]:
    """Read the existing session/manifest format and pick one image per pose/camera.

    This intentionally matches the old script's input convention.  Selection is
    simple and visible: for each recorded board pose and camera, keep the frame
    with the largest number of detected ChArUco corners.
    """
    session = load_json(session_path)
    board, detector = make_charuco(session)
    observations: list[dict[str, Any]] = []

    for pose in session.get("poses", []):
        manifest_value = pose.get("manifestPath")
        if not manifest_value or not Path(manifest_value).is_file():
            continue
        manifest = load_json(Path(manifest_value))
        candidates: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for frame in manifest.get("frames", []):
            frame_dir = Path(pose["frameDirectory"]) / frame["folder"]
            for item in frame.get("files", []):
                if item.get("dropped") or item.get("transferFailed"):
                    continue
                row = detect_charuco(detector, frame_dir / item["file"])
                row.update({
                    "poseIndex": int(pose["index"]),
                    "cameraId": item.get("cameraId") or item.get("device"),
                })
                candidates[row["cameraId"]].append(row)

        for camera in session["cameras"]:
            rows = candidates.get(camera["id"], [])
            if not rows:
                continue
            best = max(rows, key=lambda r: (r["charucoCornerCount"], r["markerCount"]))
            if best["ok"] and best["charucoCornerCount"] >= min_corners:
                observations.append(best)

    return session, board, observations


def filter_observations_by_selection(
    observations: list[dict[str, Any]], selection_path: Path | None
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    """Keep only explicitly accepted (camera, pose) observations."""
    if selection_path is None:
        return observations, None
    selection = load_json(selection_path.resolve())
    accepted = {
        (str(camera_id), int(row["poseIndex"]))
        for camera_id, camera in selection.get("cameras", {}).items()
        for row in camera.get("accepted", [])
    }
    filtered = [
        row for row in observations
        if (str(row["cameraId"]), int(row["poseIndex"])) in accepted
    ]
    return filtered, selection


def session_image_observations(session_path: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Return every successfully transferred session image without ChArUco filtering."""
    session = load_json(session_path)
    observations: list[dict[str, Any]] = []
    for pose in session.get("poses", []):
        manifest_value = pose.get("manifestPath")
        if not manifest_value or not Path(manifest_value).is_file():
            continue
        manifest = load_json(Path(manifest_value))
        for frame in manifest.get("frames", []):
            frame_dir = Path(pose["frameDirectory"]) / frame["folder"]
            for item in frame.get("files", []):
                if item.get("dropped") or item.get("transferFailed") or not item.get("file"):
                    continue
                image_path = (frame_dir / item["file"]).resolve()
                if image_path.is_file():
                    observations.append({
                        "cameraId": str(item.get("cameraId") or item.get("device")),
                        "path": str(image_path),
                        "poseIndex": int(pose["index"]),
                    })
    return session, observations


def matrix_from_pose(rvec: np.ndarray, tvec: np.ndarray) -> np.ndarray:
    transform = np.eye(4, dtype=np.float64)
    transform[:3, :3] = cv2.Rodrigues(np.asarray(rvec, dtype=np.float64).reshape(3, 1))[0]
    transform[:3, 3] = np.asarray(tvec, dtype=np.float64).reshape(3)
    return transform


def average_transforms(transforms: list[np.ndarray]) -> np.ndarray:
    if not transforms:
        raise ValueError("Cannot average an empty transform list")
    result = np.eye(4, dtype=np.float64)
    result[:3, :3] = Rotation.from_matrix(
        np.stack([value[:3, :3] for value in transforms])
    ).mean().as_matrix()
    result[:3, 3] = np.median(
        np.stack([value[:3, 3] for value in transforms]), axis=0
    )
    return result


def transform_spread(transforms: list[np.ndarray], center: np.ndarray) -> dict[str, float]:
    translation = np.asarray([
        np.linalg.norm(value[:3, 3] - center[:3, 3]) for value in transforms
    ])
    rotation = np.asarray([
        np.degrees(Rotation.from_matrix(value[:3, :3] @ center[:3, :3].T).magnitude())
        for value in transforms
    ])
    return {
        "translationRmsM": float(np.sqrt(np.mean(translation ** 2))),
        "rotationRmsDeg": float(np.sqrt(np.mean(rotation ** 2))),
        "translationMaxM": float(np.max(translation)),
        "rotationMaxDeg": float(np.max(rotation)),
    }


def robust_average_transforms(
    transforms: list[np.ndarray],
    *,
    max_translation_m: float = 0.05,
    max_rotation_deg: float = 5.0,
) -> tuple[np.ndarray, list[int], list[int]]:
    """Estimate a rigid-transform center after deterministic medoid filtering.

    The medoid prevents a first bad mean from attracting the inlier set.  The
    fixed physical limits are intentionally explicit because MAD alone cannot
    identify a bad cluster when most observations are bad.
    """
    if not transforms:
        raise ValueError("Cannot robustly average an empty transform list")
    if len(transforms) == 1:
        return transforms[0].copy(), [0], []
    translations = np.stack([value[:3, 3] for value in transforms])
    rotations = [Rotation.from_matrix(value[:3, :3]) for value in transforms]
    costs = []
    for index, rotation in enumerate(rotations):
        translation_distance = np.linalg.norm(translations - translations[index], axis=1)
        rotation_distance = np.asarray([
            np.degrees((candidate * rotation.inv()).magnitude()) for candidate in rotations
        ])
        costs.append(np.median(translation_distance / max_translation_m + rotation_distance / max_rotation_deg))
    medoid_index = int(np.argmin(costs))
    translation_distance = np.linalg.norm(translations - translations[medoid_index], axis=1)
    rotation_distance = np.asarray([
        np.degrees((candidate * rotations[medoid_index].inv()).magnitude())
        for candidate in rotations
    ])
    inliers = [
        index for index in range(len(transforms))
        if translation_distance[index] <= max_translation_m
        and rotation_distance[index] <= max_rotation_deg
    ]
    center = average_transforms([transforms[index] for index in inliers])
    # Recheck against the refined center once, keeping the same physical gates.
    center_rotation = Rotation.from_matrix(center[:3, :3])
    inliers = [
        index for index, value in enumerate(transforms)
        if np.linalg.norm(value[:3, 3] - center[:3, 3]) <= max_translation_m
        and np.degrees((Rotation.from_matrix(value[:3, :3]) * center_rotation.inv()).magnitude()) <= max_rotation_deg
    ]
    center = average_transforms([transforms[index] for index in inliers])
    rejected = [index for index in range(len(transforms)) if index not in inliers]
    return center, inliers, rejected


def pose_json(transform: np.ndarray) -> dict[str, Any]:
    return {
        "matrix4x4": transform.tolist(),
        "rotation3x3": transform[:3, :3].tolist(),
        "translationM": transform[:3, 3].tolist(),
    }


def april_dictionary_name(family: str) -> str:
    normalized = family.strip().upper().replace("-", "_")
    normalized = normalized.replace("DICT_APRILTAG_", "").replace("APRILTAG_", "")
    names = {
        "16H5": "DICT_APRILTAG_16h5",
        "25H9": "DICT_APRILTAG_25h9",
        "36H10": "DICT_APRILTAG_36h10",
        "36H11": "DICT_APRILTAG_36h11",
    }
    if normalized not in names:
        raise ValueError(f"Unsupported AprilTag family: {family}")
    return names[normalized]


def tag_object_points(size_m: float) -> np.ndarray:
    half = size_m / 2.0
    return np.asarray([
        [-half, half, 0.0],
        [half, half, 0.0],
        [half, -half, 0.0],
        [-half, -half, 0.0],
    ], dtype=np.float64)


def make_apriltag_detector(family: str):
    dictionary_name = april_dictionary_name(family)
    parameters = cv2.aruco.DetectorParameters()
    parameters.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
    return dictionary_name, cv2.aruco.ArucoDetector(
        dictionary_from_name(dictionary_name), parameters
    )


def detect_apriltags(detector, image_path: Path) -> list[dict[str, Any]]:
    image = cv2.imread(str(image_path), cv2.IMREAD_GRAYSCALE)
    if image is None:
        raise ValueError(f"Image could not be decoded: {image_path}")
    corners, ids, _rejected = detector.detectMarkers(image)
    if ids is None:
        return []
    return [
        {
            "tagId": int(tag_id),
            "corners": np.asarray(tag_corners, dtype=np.float64).reshape(4, 2),
        }
        for tag_corners, tag_id in zip(corners, ids.reshape(-1))
    ]


def reprojection_errors(
    object_points: np.ndarray,
    image_points: np.ndarray,
    camera_from_world: np.ndarray,
    camera_matrix: np.ndarray,
    distortion: np.ndarray,
) -> np.ndarray:
    projected, _ = cv2.projectPoints(
        np.asarray(object_points, dtype=np.float64).reshape(-1, 3),
        cv2.Rodrigues(camera_from_world[:3, :3])[0],
        camera_from_world[:3, 3],
        camera_matrix,
        distortion,
    )
    return np.linalg.norm(
        projected.reshape(-1, 2) - np.asarray(image_points).reshape(-1, 2), axis=1
    )


def default_output_dir(session_path: Path) -> Path:
    return session_path.parent / "analysis" / "calibration-v2"
