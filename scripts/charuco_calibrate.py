#!/usr/bin/env python3
"""Inspect transferred ChArUco sessions and select the best frame per pose/camera."""

from __future__ import annotations

import argparse
import json
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from statistics import median
from typing import Any

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.spatial.transform import Rotation


def load_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def dictionary_from_name(name: str):
    dictionary_id = getattr(cv2.aruco, name, None)
    if dictionary_id is None:
        raise ValueError(f"Unsupported ArUco dictionary: {name}")
    return cv2.aruco.getPredefinedDictionary(dictionary_id)


def make_detector(board_config: dict[str, Any]):
    dictionary = dictionary_from_name(board_config["dictionaryName"])
    board = cv2.aruco.CharucoBoard(
        (int(board_config["squaresX"]), int(board_config["squaresY"])),
        float(board_config["squareLengthM"]),
        float(board_config["markerLengthM"]),
        dictionary,
    )
    detector_parameters = cv2.aruco.DetectorParameters()
    detector_parameters.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
    charuco_parameters = cv2.aruco.CharucoParameters()
    return board, cv2.aruco.CharucoDetector(board, charuco_parameters, detector_parameters)


def detect(detector, image_path: Path) -> dict[str, Any]:
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        return {"ok": False, "error": "Image could not be decoded", "path": str(image_path)}
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    charuco_corners, charuco_ids, marker_corners, marker_ids = detector.detectBoard(gray)
    ids = [] if charuco_ids is None else charuco_ids.reshape(-1).astype(int).tolist()
    corners = [] if charuco_corners is None else charuco_corners.reshape(-1, 2).astype(float).tolist()
    markers = 0 if marker_ids is None else int(len(marker_ids))
    height, width = gray.shape
    return {
        "ok": True,
        "path": str(image_path.resolve()),
        "imageSize": [width, height],
        "charucoCornerCount": len(ids),
        "markerCount": markers,
        "charucoIds": ids,
        "charucoCorners": corners,
    }


def write_annotation(detection: dict[str, Any], destination: Path) -> None:
    image = cv2.imread(detection["path"], cv2.IMREAD_COLOR)
    if image is None:
        return
    ids = np.asarray(detection["charucoIds"], dtype=np.int32).reshape(-1, 1)
    corners = np.asarray(detection["charucoCorners"], dtype=np.float32).reshape(-1, 1, 2)
    if len(ids):
        cv2.aruco.drawDetectedCornersCharuco(image, corners, ids, (35, 220, 35))
    height, width = image.shape[:2]
    if width > 1280:
        image = cv2.resize(image, (1280, round(height * 1280 / width)), interpolation=cv2.INTER_AREA)
    destination.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(destination), image, [cv2.IMWRITE_JPEG_QUALITY, 86])


def inspect_session(session_path: Path, min_corners: int, annotations: bool) -> dict[str, Any]:
    session = load_json(session_path)
    board, detector = make_detector(session["board"])
    del board
    camera_ids = [camera["id"] for camera in session["cameras"]]
    selected: list[dict[str, Any]] = []
    failures: list[dict[str, Any]] = []
    analysis_root = session_path.parent / "analysis"

    for pose in session.get("poses", []):
        manifest_value = pose.get("manifestPath")
        if not manifest_value or not Path(manifest_value).is_file():
            failures.append({"poseIndex": pose["index"], "error": "Transferred frame manifest is missing"})
            continue
        manifest = load_json(Path(manifest_value))
        candidates: dict[str, list[dict[str, Any]]] = defaultdict(list)
        pose_sequence_index = pose.get("batchSequenceIndex")
        for frame in manifest.get("frames", []):
            if pose_sequence_index is not None and int(frame.get("sequenceIndex", -1)) != int(pose_sequence_index):
                continue
            frame_dir = Path(pose["frameDirectory"]) / frame["folder"]
            for item in frame.get("files", []):
                if item.get("dropped") or item.get("transferFailed"):
                    continue
                image_path = frame_dir / item["file"]
                result = detect(detector, image_path)
                result.update({
                    "poseIndex": int(pose["index"]),
                    "cameraId": item.get("cameraId") or item.get("device"),
                    "sequenceIndex": int(item.get("sequenceIndex", frame.get("sequenceIndex", 0))),
                })
                candidates[result["cameraId"]].append(result)
        for camera_id in camera_ids:
            options = candidates.get(camera_id, [])
            if not options:
                failures.append({"poseIndex": pose["index"], "cameraId": camera_id, "error": "No transferred image"})
                continue
            best = max(options, key=lambda item: (item.get("charucoCornerCount", 0), item.get("markerCount", 0)))
            best["valid"] = bool(best.get("ok") and best.get("charucoCornerCount", 0) >= min_corners)
            selected.append(best)
            if annotations:
                write_annotation(best, analysis_root / "annotated" / f"pose-{pose['index']:03d}" / f"{camera_id}.jpg")

    by_camera = {}
    valid_by_pose: dict[int, set[str]] = defaultdict(set)
    for camera_id in camera_ids:
        rows = [row for row in selected if row["cameraId"] == camera_id]
        valid = [row for row in rows if row["valid"]]
        for row in valid:
            valid_by_pose[row["poseIndex"]].add(camera_id)
        counts = [row["charucoCornerCount"] for row in valid]
        image_sizes = sorted({tuple(row["imageSize"]) for row in rows if row.get("imageSize")})
        by_camera[camera_id] = {
            "selectedPoses": len(rows),
            "validPoses": len(valid),
            "medianCorners": float(median(counts)) if counts else 0,
            "maxCorners": max(counts, default=0),
            "imageSizes": [list(size) for size in image_sizes],
            "intrinsicsReady": len(valid) >= 8 and len(image_sizes) == 1,
        }

    overlaps = []
    adjacency = {camera_id: set() for camera_id in camera_ids}
    for left_index, left in enumerate(camera_ids):
        for right in camera_ids[left_index + 1:]:
            poses = sorted(index for index, cameras in valid_by_pose.items() if left in cameras and right in cameras)
            if poses:
                adjacency[left].add(right)
                adjacency[right].add(left)
            overlaps.append({"cameraA": left, "cameraB": right, "sharedPoses": len(poses), "poseIndices": poses})

    reference = session["board"].get("referenceCameraId") or camera_ids[0]
    reachable = {reference}
    frontier = [reference]
    while frontier:
        current = frontier.pop()
        for neighbor in adjacency.get(current, set()):
            if neighbor not in reachable:
                reachable.add(neighbor)
                frontier.append(neighbor)

    report = {
        "schemaVersion": 1,
        "sessionId": session["id"],
        "sessionPath": str(session_path.resolve()),
        "board": session["board"],
        "minimumCorners": min_corners,
        "poseCount": len(session.get("poses", [])),
        "cameraCount": len(camera_ids),
        "referenceCameraId": reference,
        "cameras": by_camera,
        "overlaps": overlaps,
        "reachableFromReference": sorted(reachable),
        "extrinsicsGraphConnected": len(reachable) == len(camera_ids),
        "selectedDetections": selected,
        "failures": failures,
    }
    analysis_root.mkdir(parents=True, exist_ok=True)
    output_path = analysis_root / "charuco-detections.json"
    output_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    report["outputPath"] = str(output_path.resolve())
    return report


def matrix_from_pose(rvec: np.ndarray, tvec: np.ndarray) -> np.ndarray:
    transform = np.eye(4, dtype=np.float64)
    transform[:3, :3] = cv2.Rodrigues(np.asarray(rvec, dtype=np.float64).reshape(3, 1))[0]
    transform[:3, 3] = np.asarray(tvec, dtype=np.float64).reshape(3)
    return transform


def average_transforms(transforms: list[np.ndarray]) -> np.ndarray:
    if not transforms:
        raise ValueError("Cannot average an empty transform set")
    result = np.eye(4, dtype=np.float64)
    result[:3, :3] = Rotation.from_matrix(np.stack([item[:3, :3] for item in transforms])).mean().as_matrix()
    result[:3, 3] = np.median(np.stack([item[:3, 3] for item in transforms]), axis=0)
    return result


def robust_threshold(values: np.ndarray, floor: float) -> float:
    if not len(values):
        return floor
    center = float(np.median(values))
    mad = float(np.median(np.abs(values - center)))
    return max(floor, center + 3.0 * 1.4826 * mad)


def transform_residuals(
    transforms: list[np.ndarray],
    center: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    translations = np.asarray([
        np.linalg.norm(item[:3, 3] - center[:3, 3]) for item in transforms
    ], dtype=np.float64)
    rotations = np.asarray([
        np.degrees(
            Rotation.from_matrix(item[:3, :3] @ center[:3, :3].T).magnitude()
        )
        for item in transforms
    ], dtype=np.float64)
    return translations, rotations


def robust_average_transforms(
    transforms: list[np.ndarray],
    translation_floor_m: float = 0.08,
    rotation_floor_deg: float = 3.0,
) -> tuple[np.ndarray, list[int], dict[str, Any]]:
    if not transforms:
        raise ValueError("Cannot robustly average an empty transform set")
    if len(transforms) < 3:
        center = average_transforms(transforms)
        translations, rotations = transform_residuals(transforms, center)
        return center, list(range(len(transforms))), {
            "translationThresholdM": translation_floor_m,
            "rotationThresholdDeg": rotation_floor_deg,
            "translationRmsM": float(np.sqrt(np.mean(np.square(translations)))),
            "rotationRmsDeg": float(np.sqrt(np.mean(np.square(rotations)))),
        }

    pair_costs = []
    for candidate in transforms:
        translations, rotations = transform_residuals(transforms, candidate)
        pair_costs.append(
            float(np.sum(translations / translation_floor_m + rotations / rotation_floor_deg))
        )
    center = transforms[int(np.argmin(pair_costs))]
    inliers = list(range(len(transforms)))
    translation_threshold = translation_floor_m
    rotation_threshold = rotation_floor_deg
    for _ in range(2):
        subset = [transforms[index] for index in inliers]
        center = average_transforms(subset)
        translations, rotations = transform_residuals(transforms, center)
        translation_threshold = robust_threshold(translations[inliers], translation_floor_m)
        rotation_threshold = robust_threshold(rotations[inliers], rotation_floor_deg)
        filtered = [
            index for index in inliers
            if translations[index] <= translation_threshold
            and rotations[index] <= rotation_threshold
        ]
        if not filtered or filtered == inliers:
            break
        inliers = filtered
    center = average_transforms([transforms[index] for index in inliers])
    translations, rotations = transform_residuals(
        [transforms[index] for index in inliers], center
    )
    return center, inliers, {
        "translationThresholdM": float(translation_threshold),
        "rotationThresholdDeg": float(rotation_threshold),
        "translationRmsM": float(np.sqrt(np.mean(np.square(translations)))),
        "rotationRmsDeg": float(np.sqrt(np.mean(np.square(rotations)))),
    }


def pose_json(transform: np.ndarray) -> dict[str, Any]:
    return {
        "matrix4x4": transform.tolist(),
        "rotation3x3": transform[:3, :3].tolist(),
        "translationM": transform[:3, 3].tolist(),
    }


def pose_vector(transform: np.ndarray) -> np.ndarray:
    rvec = cv2.Rodrigues(np.asarray(transform[:3, :3], dtype=np.float64))[0].reshape(3)
    return np.concatenate((rvec, np.asarray(transform[:3, 3], dtype=np.float64)))


def transform_from_vector(value: np.ndarray) -> np.ndarray:
    return matrix_from_pose(value[:3], value[3:6])


def solve_intrinsics(board, detections: list[dict[str, Any]], camera_ids: list[str]) -> dict[str, Any]:
    results: dict[str, Any] = {}
    for camera_id in camera_ids:
        rows = [row for row in detections if row["cameraId"] == camera_id and row.get("valid")]
        candidate_count = len(rows)
        sizes = {tuple(row["imageSize"]) for row in rows}
        if len(rows) < 2 or len(sizes) != 1:
            results[camera_id] = {
                "solved": False,
                "status": "insufficient_views" if len(rows) < 2 else "mixed_image_sizes",
                "validViews": len(rows),
            }
            continue
        image_size = next(iter(sizes))
        try:
            active_indices = list(range(len(rows)))
            rejected_views = []
            calibration = None
            per_view_errors = np.asarray([], dtype=np.float64)
            for _iteration in range(4):
                active_rows = [rows[index] for index in active_indices]
                corners = [
                    np.asarray(row["charucoCorners"], dtype=np.float32).reshape(-1, 1, 2)
                    for row in active_rows
                ]
                ids = [
                    np.asarray(row["charucoIds"], dtype=np.int32).reshape(-1, 1)
                    for row in active_rows
                ]
                try:
                    calibration = cv2.aruco.calibrateCameraCharucoExtended(
                        corners, ids, board, image_size, None, None, flags=0,
                    )
                except cv2.error:
                    focal = float(max(image_size))
                    initial_matrix = np.asarray([
                        [focal, 0.0, image_size[0] / 2.0],
                        [0.0, focal, image_size[1] / 2.0],
                        [0.0, 0.0, 1.0],
                    ], dtype=np.float64)
                    calibration = cv2.aruco.calibrateCameraCharucoExtended(
                        corners,
                        ids,
                        board,
                        image_size,
                        initial_matrix,
                        np.zeros((5, 1), dtype=np.float64),
                        flags=cv2.CALIB_USE_INTRINSIC_GUESS,
                    )
                per_view_errors = np.asarray(calibration[7], dtype=np.float64).reshape(-1)
                threshold = robust_threshold(per_view_errors, 1.5)
                outlier_positions = np.flatnonzero(per_view_errors > threshold)
                if (
                    not len(outlier_positions)
                    or len(active_indices) - len(outlier_positions) < 8
                    or _iteration == 3
                ):
                    break
                for position in sorted(outlier_positions.tolist(), reverse=True):
                    row_index = active_indices.pop(position)
                    rejected_views.append({
                        "poseIndex": int(rows[row_index]["poseIndex"]),
                        "rmsReprojectionErrorPx": float(per_view_errors[position]),
                    })
            rms, camera_matrix, distortion, _rvecs, _tvecs = calibration[:5]
            if not np.isfinite(rms) or float(rms) > 10.0:
                results[camera_id] = {
                    "solved": False,
                    "status": "unstable_solution",
                    "validViews": len(rows),
                    "rmsReprojectionErrorPx": float(rms),
                }
                continue
            results[camera_id] = {
                "solved": True,
                "status": "ready" if len(active_indices) >= 10 else "provisional",
                "candidateViews": candidate_count,
                "validViews": len(active_indices),
                "acceptedPoseIndices": sorted(
                    int(rows[index]["poseIndex"]) for index in active_indices
                ),
                "rejectedViews": sorted(rejected_views, key=lambda item: item["poseIndex"]),
                "perViewRmsReprojectionErrorPx": [
                    float(value) for value in per_view_errors
                ],
                "imageSize": list(image_size),
                "rmsReprojectionErrorPx": float(rms),
                "cameraMatrix": camera_matrix.tolist(),
                "distortionCoefficients": distortion.reshape(-1).tolist(),
                "model": "opencv_pinhole",
            }
        except cv2.error as error:
            results[camera_id] = {
                "solved": False,
                "status": "solver_failed",
                "validViews": len(rows),
                "error": str(error),
            }
    return results


def board_poses(
    board,
    detections: list[dict[str, Any]],
    intrinsics: dict[str, Any],
) -> tuple[dict[tuple[int, str], np.ndarray], dict[str, Any]]:
    chessboard = np.asarray(board.getChessboardCorners(), dtype=np.float32)
    poses: dict[tuple[int, str], np.ndarray] = {}
    quality: dict[str, Any] = defaultdict(lambda: {"accepted": [], "rejected": []})
    for row in detections:
        camera = intrinsics.get(row["cameraId"], {})
        pose_index = int(row["poseIndex"])
        if (
            not row.get("valid")
            or not camera.get("solved")
            or pose_index not in camera.get("acceptedPoseIndices", [])
        ):
            continue
        ids = np.asarray(row["charucoIds"], dtype=np.int32).reshape(-1)
        object_points = chessboard[ids].reshape(-1, 1, 3)
        image_points = np.asarray(row["charucoCorners"], dtype=np.float32).reshape(-1, 1, 2)
        matrix = np.asarray(camera["cameraMatrix"], dtype=np.float64)
        distortion = np.asarray(camera["distortionCoefficients"], dtype=np.float64)
        ok, rvec, tvec, inliers = cv2.solvePnPRansac(
            object_points,
            image_points,
            matrix,
            distortion,
            iterationsCount=300,
            reprojectionError=3.0,
            confidence=0.999,
            flags=cv2.SOLVEPNP_SQPNP,
        )
        minimum_inliers = max(6, int(np.ceil(len(object_points) * 0.6)))
        if not ok or inliers is None or len(inliers) < minimum_inliers:
            quality[row["cameraId"]]["rejected"].append({
                "poseIndex": pose_index,
                "reason": "insufficient_pnp_inliers",
                "cornerCount": int(len(object_points)),
                "inlierCount": int(len(inliers)) if inliers is not None else 0,
            })
            continue
        inlier_indices = inliers.reshape(-1)
        rvec, tvec = cv2.solvePnPRefineLM(
            object_points[inlier_indices],
            image_points[inlier_indices],
            matrix,
            distortion,
            rvec,
            tvec,
        )
        transform = matrix_from_pose(rvec, tvec)
        errors = reprojection_errors(
            object_points[inlier_indices].reshape(-1, 3),
            image_points[inlier_indices].reshape(-1, 2),
            transform,
            matrix,
            distortion,
        )
        rms = float(np.sqrt(np.mean(np.square(errors))))
        if rms > 3.0:
            quality[row["cameraId"]]["rejected"].append({
                "poseIndex": pose_index,
                "reason": "high_reprojection_error",
                "cornerCount": int(len(object_points)),
                "inlierCount": int(len(inliers)),
                "rmsReprojectionErrorPx": rms,
            })
            continue
        poses[(pose_index, row["cameraId"])] = transform
        quality[row["cameraId"]]["accepted"].append({
            "poseIndex": pose_index,
            "cornerCount": int(len(object_points)),
            "inlierCount": int(len(inliers)),
            "rmsReprojectionErrorPx": rms,
        })
    return poses, dict(quality)


def solve_extrinsics(
    camera_ids: list[str],
    reference: str,
    poses: dict[tuple[int, str], np.ndarray],
) -> dict[str, Any]:
    pair_edges: dict[tuple[str, str], dict[str, Any]] = {}
    pose_indices = sorted({key[0] for key in poses})
    for left_index, left in enumerate(camera_ids):
        for right in camera_ids[left_index + 1:]:
            observations = []
            shared = []
            for pose_index in pose_indices:
                left_pose = poses.get((pose_index, left))
                right_pose = poses.get((pose_index, right))
                if left_pose is None or right_pose is None:
                    continue
                observations.append(right_pose @ np.linalg.inv(left_pose))
                shared.append(pose_index)
            if observations:
                transform, inlier_indices, robust_metrics = robust_average_transforms(
                    observations
                )
                inlier_poses = [shared[index] for index in inlier_indices]
                rejected_poses = [
                    pose_index for index, pose_index in enumerate(shared)
                    if index not in inlier_indices
                ]
                pair_edges[(left, right)] = {
                    "transform": transform,
                    "observations": len(inlier_indices),
                    "totalObservations": len(observations),
                    "poseIndices": inlier_poses,
                    "rejectedPoseIndices": rejected_poses,
                    **robust_metrics,
                }

    camera_to_reference: dict[str, np.ndarray] = {reference: np.eye(4, dtype=np.float64)}
    tree_edges = []
    while True:
        candidates = []
        for (left, right), edge in pair_edges.items():
            if left in camera_to_reference and right not in camera_to_reference:
                candidates.append((edge["observations"], left, right, edge["transform"]))
            elif right in camera_to_reference and left not in camera_to_reference:
                candidates.append((edge["observations"], right, left, np.linalg.inv(edge["transform"])))
        if not candidates:
            break
        observations, parent, child, child_from_parent = max(candidates, key=lambda item: item[0])
        camera_to_reference[child] = child_from_parent @ camera_to_reference[parent]
        tree_edges.append({"parent": parent, "child": child, "sharedPoses": observations})

    cameras = {}
    for camera_id in camera_ids:
        transform = camera_to_reference.get(camera_id)
        cameras[camera_id] = {
            "solved": transform is not None,
            "status": "reference" if camera_id == reference else "ready" if transform is not None else "disconnected",
            **(pose_json(transform) if transform is not None else {}),
        }
    edges = [{
        "cameraA": left,
        "cameraB": right,
        "sharedPoses": edge["observations"],
        "totalSharedPoses": edge["totalObservations"],
        "poseIndices": edge["poseIndices"],
        "rejectedPoseIndices": edge["rejectedPoseIndices"],
        "translationRmsM": edge["translationRmsM"],
        "rotationRmsDeg": edge["rotationRmsDeg"],
        "cameraBFromCameraA": pose_json(edge["transform"]),
    } for (left, right), edge in pair_edges.items()]
    return {
        "referenceCameraId": reference,
        "connected": len(camera_to_reference) == len(camera_ids),
        "cameras": cameras,
        "pairEdges": edges,
        "spanningTree": tree_edges,
    }


def april_dictionary_name(family: str) -> str:
    normalized = family.strip().upper().replace("-", "_")
    normalized = normalized.replace("DICT_APRILTAG_", "").replace("APRILTAG_", "")
    dictionaries = {
        "16H5": "DICT_APRILTAG_16h5",
        "25H9": "DICT_APRILTAG_25h9",
        "36H10": "DICT_APRILTAG_36h10",
        "36H11": "DICT_APRILTAG_36h11",
    }
    try:
        return dictionaries[normalized]
    except KeyError as error:
        raise ValueError(f"Unsupported AprilTag family: {family}") from error


def tag_object_points(size_m: float) -> np.ndarray:
    half = size_m / 2.0
    return np.asarray([
        [-half, half, 0.0],
        [half, half, 0.0],
        [half, -half, 0.0],
        [-half, -half, 0.0],
    ], dtype=np.float32).reshape(-1, 1, 3)


def detect_tag_poses(
    detections: list[dict[str, Any]],
    intrinsics: dict[str, Any],
    extrinsics: dict[str, Any],
    family: str,
    size_m: float,
) -> dict[str, Any]:
    dictionary_name = april_dictionary_name(family)
    dictionary = dictionary_from_name(dictionary_name)
    parameters = cv2.aruco.DetectorParameters()
    parameters.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
    detector = cv2.aruco.ArucoDetector(dictionary, parameters)
    object_points = tag_object_points(size_m)
    observations: dict[int, list[dict[str, Any]]] = defaultdict(list)
    corner_observations = []
    seen_images: set[tuple[int, str]] = set()
    for row in detections:
        key = (int(row["poseIndex"]), row["cameraId"])
        if key in seen_images:
            continue
        seen_images.add(key)
        camera = intrinsics.get(row["cameraId"], {})
        camera_pose = extrinsics["cameras"].get(row["cameraId"], {})
        if not camera.get("solved") or not camera_pose.get("solved"):
            continue
        image = cv2.imread(row["path"], cv2.IMREAD_GRAYSCALE)
        if image is None:
            continue
        marker_corners, marker_ids, _rejected = detector.detectMarkers(image)
        if marker_ids is None:
            continue
        matrix = np.asarray(camera["cameraMatrix"], dtype=np.float64)
        distortion = np.asarray(camera["distortionCoefficients"], dtype=np.float64)
        camera_from_reference = np.asarray(camera_pose["matrix4x4"], dtype=np.float64)
        for corners, marker_id in zip(marker_corners, marker_ids.reshape(-1)):
            image_corners = np.asarray(corners, dtype=np.float32).reshape(-1, 1, 2)
            ok, rvec, tvec = cv2.solvePnP(
                object_points,
                image_corners,
                matrix,
                distortion,
                flags=cv2.SOLVEPNP_IPPE_SQUARE,
            )
            if not ok:
                continue
            camera_from_tag = matrix_from_pose(rvec, tvec)
            reference_from_tag = np.linalg.inv(camera_from_reference) @ camera_from_tag
            observations[int(marker_id)].append({
                "cameraId": row["cameraId"],
                "poseIndex": int(row["poseIndex"]),
                "transform": reference_from_tag,
            })
            corner_observations.append({
                "cameraId": row["cameraId"],
                "poseIndex": int(row["poseIndex"]),
                "tagId": int(marker_id),
                "corners": image_corners.reshape(4, 2).astype(float).tolist(),
            })

    tags = {}
    accepted_observation_keys = set()
    for marker_id, rows in sorted(observations.items()):
        transform, inlier_indices, robust_metrics = robust_average_transforms(
            [row["transform"] for row in rows],
            translation_floor_m=0.15,
            rotation_floor_deg=8.0,
        )
        accepted_rows = [rows[index] for index in inlier_indices]
        for row in accepted_rows:
            accepted_observation_keys.add((
                int(marker_id), row["cameraId"], int(row["poseIndex"])
            ))
        seen_by = sorted({row["cameraId"] for row in accepted_rows})
        tags[str(marker_id)] = {
            "id": marker_id,
            "observations": len(accepted_rows),
            "detectedObservations": len(rows),
            "rejectedObservations": len(rows) - len(accepted_rows),
            "status": "ready" if len(accepted_rows) >= 3 and len(seen_by) >= 2 else "provisional",
            "seenBy": seen_by,
            "poseIndices": sorted({row["poseIndex"] for row in accepted_rows}),
            "initialPoseRobustness": robust_metrics,
            **pose_json(transform),
        }
    corner_observations = [
        row for row in corner_observations
        if (row["tagId"], row["cameraId"], row["poseIndex"]) in accepted_observation_keys
    ]
    return {
        "family": dictionary_name,
        "tagSizeM": size_m,
        "referenceCameraId": extrinsics["referenceCameraId"],
        "referenceTagId": 0,
        "tagCount": len(tags),
        "tags": tags,
        "_cornerObservations": corner_observations,
    }


def refine_extrinsics_with_tags(
    intrinsics: dict[str, Any],
    extrinsics: dict[str, Any],
    tag_map: dict[str, Any],
) -> dict[str, Any]:
    observations = tag_map.pop("_cornerObservations", [])
    reference_camera = extrinsics["referenceCameraId"]
    shared_tags = {
        int(tag_id) for tag_id, tag in tag_map["tags"].items()
        if len(tag.get("seenBy", [])) >= 2
    }
    usable = [
        row for row in observations
        if row["tagId"] in shared_tags
        and intrinsics.get(row["cameraId"], {}).get("solved")
        and extrinsics["cameras"].get(row["cameraId"], {}).get("solved")
    ]
    camera_ids = sorted({
        row["cameraId"] for row in usable if row["cameraId"] != reference_camera
    })
    tag_ids = sorted({row["tagId"] for row in usable})
    if not usable or not tag_ids:
        return {
            "status": "insufficient_shared_tags",
            "observationCount": len(usable),
            "sharedTagIds": tag_ids,
            "perCameraObservations": {},
        }

    initial_cameras = {
        camera_id: np.asarray(extrinsics["cameras"][camera_id]["matrix4x4"], dtype=np.float64)
        for camera_id in camera_ids
    }
    initial_tags = {
        tag_id: np.asarray(tag_map["tags"][str(tag_id)]["matrix4x4"], dtype=np.float64)
        for tag_id in tag_ids
    }
    camera_index = {camera_id: index for index, camera_id in enumerate(camera_ids)}
    tag_index = {tag_id: index for index, tag_id in enumerate(tag_ids)}
    camera_offset = 6 * len(camera_ids)
    x0 = np.concatenate([
        *[pose_vector(initial_cameras[camera_id]) for camera_id in camera_ids],
        *[pose_vector(initial_tags[tag_id]) for tag_id in tag_ids],
    ])
    object_points = tag_object_points(float(tag_map["tagSizeM"])).reshape(4, 3)

    def unpack(value):
        cameras = {
            reference_camera: np.eye(4, dtype=np.float64),
            **{
                camera_id: transform_from_vector(value[index * 6:(index + 1) * 6])
                for camera_id, index in camera_index.items()
            },
        }
        tags = {
            tag_id: transform_from_vector(
                value[camera_offset + index * 6:camera_offset + (index + 1) * 6]
            )
            for tag_id, index in tag_index.items()
        }
        return cameras, tags

    def corner_errors(value, rows=usable):
        cameras, tags = unpack(value)
        residuals = []
        for row in rows:
            camera = cameras[row["cameraId"]]
            tag = tags[row["tagId"]]
            reference_points = (tag[:3, :3] @ object_points.T).T + tag[:3, 3]
            calibration = intrinsics[row["cameraId"]]
            projected, _ = cv2.projectPoints(
                reference_points,
                cv2.Rodrigues(camera[:3, :3])[0],
                camera[:3, 3],
                np.asarray(calibration["cameraMatrix"], dtype=np.float64),
                np.asarray(calibration["distortionCoefficients"], dtype=np.float64),
            )
            residuals.extend(
                (projected.reshape(4, 2) - np.asarray(row["corners"], dtype=np.float64)).reshape(-1)
            )
        return np.asarray(residuals, dtype=np.float64)

    initial_errors = corner_errors(x0, usable)
    first_pass = least_squares(
        lambda value: corner_errors(value, usable),
        x0,
        loss="huber",
        f_scale=2.0,
        max_nfev=250,
    )
    first_pass_errors = corner_errors(first_pass.x, usable).reshape(len(usable), 8)
    observation_rms = np.sqrt(np.mean(np.square(first_pass_errors), axis=1))
    observation_threshold = robust_threshold(observation_rms, 4.0)
    accepted_indices = np.flatnonzero(observation_rms <= observation_threshold).tolist()
    if len(accepted_indices) < max(3, int(np.ceil(len(usable) * 0.6))):
        accepted_indices = list(range(len(usable)))
    filtered_usable = [usable[index] for index in accepted_indices]
    rejected_observations = [
        {
            "cameraId": row["cameraId"],
            "poseIndex": int(row["poseIndex"]),
            "tagId": int(row["tagId"]),
            "rmsReprojectionErrorPx": float(observation_rms[index]),
        }
        for index, row in enumerate(usable)
        if index not in accepted_indices
    ]
    solved = least_squares(
        lambda value: corner_errors(value, filtered_usable),
        first_pass.x,
        loss="huber",
        f_scale=2.0,
        max_nfev=250,
    )
    refined_errors = corner_errors(solved.x, filtered_usable)
    cameras, tags = unpack(solved.x)
    for camera_id, transform in cameras.items():
        extrinsics["cameras"][camera_id].update(pose_json(transform))
    for tag_id, transform in tags.items():
        tag_map["tags"][str(tag_id)].update(pose_json(transform))

    per_camera = {}
    per_camera_rms = {}
    per_tag_rms = {}
    final_error_rows = refined_errors.reshape(len(filtered_usable), 8)
    final_observation_rms = np.sqrt(np.mean(np.square(final_error_rows), axis=1))
    for camera_id in sorted({row["cameraId"] for row in filtered_usable}):
        indices = [
            index for index, row in enumerate(filtered_usable)
            if row["cameraId"] == camera_id
        ]
        per_camera[camera_id] = len(indices)
        per_camera_rms[camera_id] = float(
            np.sqrt(np.mean(np.square(final_error_rows[indices])))
        )
    for tag_id in sorted({row["tagId"] for row in filtered_usable}):
        indices = [
            index for index, row in enumerate(filtered_usable)
            if row["tagId"] == tag_id
        ]
        seen_by = sorted({filtered_usable[index]["cameraId"] for index in indices})
        per_tag_rms[str(tag_id)] = float(
            np.sqrt(np.mean(np.square(final_error_rows[indices])))
        )
        tag = tag_map["tags"][str(tag_id)]
        tag["refinementObservations"] = len(indices)
        tag["refinementSeenBy"] = seen_by
        tag["refinedRmsReprojectionErrorPx"] = per_tag_rms[str(tag_id)]
        tag["status"] = (
            "ready"
            if len(indices) >= 3 and len(seen_by) >= 2
            else "provisional"
        )
    rms = lambda values: float(np.sqrt(np.mean(np.square(values)))) if len(values) else None
    result = {
        "status": "ready" if solved.success else "provisional",
        "candidateObservationCount": len(usable),
        "observationCount": len(filtered_usable),
        "rejectedObservationCount": len(rejected_observations),
        "rejectedObservations": rejected_observations,
        "observationRejectionThresholdPx": float(observation_threshold),
        "sharedTagIds": tag_ids,
        "perCameraObservations": per_camera,
        "perCameraRmsReprojectionErrorPx": per_camera_rms,
        "perTagRmsReprojectionErrorPx": per_tag_rms,
        "initialRmsReprojectionErrorPx": rms(initial_errors),
        "firstPassRmsReprojectionErrorPx": rms(first_pass_errors),
        "refinedRmsReprojectionErrorPx": rms(refined_errors),
        "intrinsicsFixed": True,
    }
    extrinsics["aprilTagRefinement"] = result
    tag_map["poseRefinement"] = result
    return result


def rebase_to_reference_tag(
    extrinsics: dict[str, Any],
    tag_map: dict[str, Any],
    reference_tag_id: int = 0,
) -> None:
    reference_tag = tag_map["tags"].get(str(reference_tag_id))
    if not reference_tag:
        raise ValueError(
            f"Reference AprilTag {reference_tag_id} was not mapped; "
            "capture it from at least one calibrated camera"
        )
    initial_reference_camera = extrinsics["referenceCameraId"]
    initial_reference_from_tag0 = np.asarray(reference_tag["matrix4x4"], dtype=np.float64)
    tag0_from_initial_reference = np.linalg.inv(initial_reference_from_tag0)

    for camera_id, camera in extrinsics["cameras"].items():
        if not camera.get("solved"):
            continue
        camera_from_initial_reference = np.asarray(camera["matrix4x4"], dtype=np.float64)
        camera.update(pose_json(camera_from_initial_reference @ initial_reference_from_tag0))
        camera["wasInitialReference"] = camera_id == initial_reference_camera
        if camera.get("status") == "reference":
            camera["status"] = "ready"
    for tag in tag_map["tags"].values():
        initial_reference_from_tag = np.asarray(tag["matrix4x4"], dtype=np.float64)
        tag.update(pose_json(tag0_from_initial_reference @ initial_reference_from_tag))

    extrinsics.pop("referenceCameraId", None)
    tag_map.pop("referenceCameraId", None)
    extrinsics.update({
        "initialReferenceCameraId": initial_reference_camera,
        "referenceTagId": reference_tag_id,
        "coordinateFrame": f"apriltag:{reference_tag_id}",
        "poseConvention": "cameraFromReferenceTag",
    })
    tag_map.update({
        "initialReferenceCameraId": initial_reference_camera,
        "referenceTagId": reference_tag_id,
        "coordinateFrame": f"apriltag:{reference_tag_id}",
        "poseConvention": "referenceTagFromTag",
    })


def solve_session(
    session_path: Path,
    min_corners: int,
    family: str,
    tag_size_m: float,
    annotations: bool,
) -> dict[str, Any]:
    inspection = inspect_session(session_path, min_corners, annotations)
    session = load_json(session_path)
    board, _detector = make_detector(session["board"])
    camera_ids = [camera["id"] for camera in session["cameras"]]
    intrinsics = solve_intrinsics(board, inspection["selectedDetections"], camera_ids)
    poses, board_pose_quality = board_poses(
        board, inspection["selectedDetections"], intrinsics
    )
    extrinsics = solve_extrinsics(camera_ids, inspection["referenceCameraId"], poses)
    extrinsics["boardPoseQuality"] = board_pose_quality
    tag_map = detect_tag_poses(inspection["selectedDetections"], intrinsics, extrinsics, family, tag_size_m)
    tag_refinement = refine_extrinsics_with_tags(intrinsics, extrinsics, tag_map)
    rebase_to_reference_tag(extrinsics, tag_map, reference_tag_id=0)
    output_dir = session_path.parent / "analysis" / "calibration"
    output_dir.mkdir(parents=True, exist_ok=True)
    outputs = {
        "intrinsics": output_dir / "intrinsics.json",
        "extrinsics": output_dir / "extrinsics.json",
        "aprilTagMap": output_dir / "apriltag-map.json",
    }
    outputs["intrinsics"].write_text(json.dumps({"sessionId": session["id"], "cameras": intrinsics}, indent=2), encoding="utf-8")
    outputs["extrinsics"].write_text(json.dumps({"sessionId": session["id"], **extrinsics}, indent=2), encoding="utf-8")
    outputs["aprilTagMap"].write_text(json.dumps({"sessionId": session["id"], **tag_map}, indent=2), encoding="utf-8")
    reference_tag = tag_map["tags"].get(str(tag_map["referenceTagId"]))
    ready_tag_count = sum(
        1 for tag in tag_map["tags"].values() if tag.get("status") == "ready"
    )
    summary = {
        "schemaVersion": 1,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "sessionId": session["id"],
        "status": "ready" if (
            all(item.get("status") == "ready" for item in intrinsics.values())
            and extrinsics["connected"]
            and reference_tag is not None
            and reference_tag.get("status") == "ready"
            and tag_refinement["status"] == "ready"
        ) else "provisional",
        "intrinsicsSolved": sum(1 for item in intrinsics.values() if item.get("solved")),
        "extrinsicsSolved": sum(1 for item in extrinsics["cameras"].values() if item.get("solved")),
        "extrinsicsConnected": extrinsics["connected"],
        "aprilTagsMapped": tag_map["tagCount"],
        "aprilTagsReady": ready_tag_count,
        "aprilTagsProvisional": tag_map["tagCount"] - ready_tag_count,
        "aprilTagFamily": tag_map["family"],
        "aprilTagSizeM": tag_map["tagSizeM"],
        "referenceTagId": tag_map["referenceTagId"],
        "referenceTagMapped": reference_tag is not None,
        "referenceTagStatus": reference_tag.get("status") if reference_tag else "not_mapped",
        "coordinateFrame": tag_map["coordinateFrame"],
        "robustEstimation": {
            "intrinsicViewFiltering": True,
            "charucoPoseRansac": True,
            "pairwiseTransformFiltering": True,
            "aprilTagHuberRefinement": True,
            "aprilTagObservationFiltering": True,
        },
        "aprilTagPoseRefinement": tag_refinement,
        "outputs": {key: str(value.resolve()) for key, value in outputs.items()},
        "cameraQuality": {camera_id: {
            "intrinsicsStatus": intrinsics[camera_id]["status"],
            "validViews": intrinsics[camera_id].get("validViews", 0),
            "rejectedIntrinsicViews": len(intrinsics[camera_id].get("rejectedViews", [])),
            "rmsReprojectionErrorPx": intrinsics[camera_id].get("rmsReprojectionErrorPx"),
            "extrinsicsStatus": extrinsics["cameras"][camera_id]["status"],
            "acceptedBoardPoses": len(board_pose_quality.get(camera_id, {}).get("accepted", [])),
            "rejectedBoardPoses": len(board_pose_quality.get(camera_id, {}).get("rejected", [])),
            "tagRefinementObservations": tag_refinement["perCameraObservations"].get(camera_id, 0),
            "tagRefinementRmsReprojectionErrorPx": tag_refinement.get(
                "perCameraRmsReprojectionErrorPx", {}
            ).get(camera_id),
        } for camera_id in camera_ids},
    }
    summary_path = output_dir / "calibration-summary.json"
    summary["outputs"]["summary"] = str(summary_path.resolve())
    summary_path.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    return summary


def camera_center(transform: np.ndarray) -> np.ndarray:
    return -transform[:3, :3].T @ transform[:3, 3]


def pose_delta(candidate: np.ndarray, baseline: np.ndarray) -> tuple[float, float]:
    rotation_delta = candidate[:3, :3] @ baseline[:3, :3].T
    cosine = np.clip((np.trace(rotation_delta) - 1.0) / 2.0, -1.0, 1.0)
    return (
        float(np.linalg.norm(camera_center(candidate) - camera_center(baseline))),
        float(np.degrees(np.arccos(cosine))),
    )


def detect_apriltags(
    image_path: Path,
    detector,
) -> list[dict[str, Any]]:
    image = cv2.imread(str(image_path), cv2.IMREAD_GRAYSCALE)
    if image is None:
        raise ValueError(f"Image could not be decoded: {image_path}")
    corners, ids, _rejected = detector.detectMarkers(image)
    if ids is None:
        return []
    return [
        {
            "tagId": int(marker_id),
            "corners": np.asarray(marker_corners, dtype=np.float64).reshape(4, 2),
        }
        for marker_corners, marker_id in zip(corners, ids.reshape(-1))
    ]


def tag_points_in_reference(tag: dict[str, Any], local_points: np.ndarray) -> np.ndarray:
    reference_from_tag = np.asarray(tag["matrix4x4"], dtype=np.float64)
    return (
        reference_from_tag[:3, :3] @ local_points.T
    ).T + reference_from_tag[:3, 3]


def reprojection_errors(
    object_points: np.ndarray,
    image_points: np.ndarray,
    camera_from_reference: np.ndarray,
    matrix: np.ndarray,
    distortion: np.ndarray,
) -> np.ndarray:
    rvec = cv2.Rodrigues(camera_from_reference[:3, :3])[0]
    projected, _ = cv2.projectPoints(
        object_points,
        rvec,
        camera_from_reference[:3, 3],
        matrix,
        distortion,
    )
    return np.linalg.norm(projected.reshape(-1, 2) - image_points.reshape(-1, 2), axis=1)


def quick_recalibrate(
    calibration_path: Path,
    camera_id: str,
    image_paths: dict[str, Path],
    require_stationary_validation: bool = True,
    minimum_ready_tags: int = 2,
    require_multi_camera_mapped_tag: bool = True,
    output_dir: Path | None = None,
    capture_mode: str = "multi_camera_array",
) -> dict[str, Any]:
    summary = load_json(calibration_path)
    intrinsics_payload = load_json(Path(summary["outputs"]["intrinsics"]))
    extrinsics_payload = load_json(Path(summary["outputs"]["extrinsics"]))
    tag_map = load_json(Path(summary["outputs"]["aprilTagMap"]))
    camera = intrinsics_payload["cameras"].get(camera_id, {})
    if not camera.get("solved"):
        raise ValueError(f"No solved intrinsics are available for {camera_id}")
    if camera_id not in image_paths:
        raise ValueError(f"No recalibration image was supplied for {camera_id}")

    dictionary = dictionary_from_name(tag_map["family"])
    parameters = cv2.aruco.DetectorParameters()
    parameters.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
    detector = cv2.aruco.ArucoDetector(dictionary, parameters)
    local_points = tag_object_points(float(tag_map["tagSizeM"])).reshape(4, 3)
    detections = {
        current_camera_id: detect_apriltags(image_path, detector)
        for current_camera_id, image_path in image_paths.items()
    }

    array_cameras = {}
    live_validated_tags: set[int] = set()
    for current_camera_id, rows in detections.items():
        if current_camera_id == camera_id:
            continue
        current_intrinsics = intrinsics_payload["cameras"].get(current_camera_id, {})
        current_extrinsics = extrinsics_payload["cameras"].get(current_camera_id, {})
        if not current_intrinsics.get("solved") or not current_extrinsics.get("solved"):
            array_cameras[current_camera_id] = {
                "status": "unavailable",
                "detectedTags": len(rows),
                "validatedTagIds": [],
            }
            continue
        current_matrix = np.asarray(current_intrinsics["cameraMatrix"], dtype=np.float64)
        current_distortion = np.asarray(
            current_intrinsics["distortionCoefficients"], dtype=np.float64
        )
        current_pose = np.asarray(current_extrinsics["matrix4x4"], dtype=np.float64)
        marker_results = []
        all_errors = []
        for row in rows:
            known = tag_map["tags"].get(str(row["tagId"]))
            if not known or len(known.get("seenBy", [])) < 2:
                continue
            errors = reprojection_errors(
                tag_points_in_reference(known, local_points),
                row["corners"],
                current_pose,
                current_matrix,
                current_distortion,
            )
            rms = float(np.sqrt(np.mean(np.square(errors))))
            marker_results.append({"tagId": row["tagId"], "rmsReprojectionErrorPx": rms})
            all_errors.extend(errors.tolist())
            if rms <= 4.0:
                live_validated_tags.add(row["tagId"])
        camera_rms = (
            float(np.sqrt(np.mean(np.square(all_errors)))) if all_errors else None
        )
        status = (
            "no_shared_tags"
            if camera_rms is None
            else "ready"
            if camera_rms <= 4.0
            else "warning"
            if camera_rms <= 8.0
            else "drift_suspected"
        )
        array_cameras[current_camera_id] = {
            "status": status,
            "detectedTags": len(rows),
            "validatedTagIds": sorted(
                row["tagId"]
                for row in marker_results
                if row["rmsReprojectionErrorPx"] <= 4.0
            ),
            "rmsReprojectionErrorPx": camera_rms,
            "tagResiduals": marker_results,
        }

    target_rows = detections[camera_id]
    if not target_rows:
        raise ValueError("No AprilTags were detected in the target camera image")
    accepted_rows = []
    rejected_tags = []
    detected_tag_ids = sorted({row["tagId"] for row in target_rows})
    for row in target_rows:
        known = tag_map["tags"].get(str(row["tagId"]))
        if not known:
            rejected_tags.append({"tagId": row["tagId"], "reason": "not_in_map"})
            continue
        if require_multi_camera_mapped_tag and len(known.get("seenBy", [])) < 2:
            rejected_tags.append({
                "tagId": row["tagId"],
                "reason": "single_camera_map",
                "seenBy": known.get("seenBy", []),
            })
            continue
        accepted_rows.append({
            **row,
            "objectPoints": tag_points_in_reference(known, local_points),
            "liveValidated": row["tagId"] in live_validated_tags,
        })
    if not accepted_rows:
        raise ValueError(
            "The target camera sees no AprilTags mapped by at least two cameras"
        )

    matrix = np.asarray(camera["cameraMatrix"], dtype=np.float64)
    distortion = np.asarray(camera["distortionCoefficients"], dtype=np.float64)
    object_points = np.concatenate([row["objectPoints"] for row in accepted_rows]).astype(np.float64)
    image_points = np.concatenate([row["corners"] for row in accepted_rows]).astype(np.float64)
    point_tag_ids = np.concatenate([
        np.full(4, row["tagId"], dtype=np.int32) for row in accepted_rows
    ])

    if len(accepted_rows) == 1:
        known = tag_map["tags"][str(accepted_rows[0]["tagId"])]
        ok, rvec, tvec = cv2.solvePnP(
            local_points,
            accepted_rows[0]["corners"],
            matrix,
            distortion,
            flags=cv2.SOLVEPNP_IPPE_SQUARE,
        )
        if not ok:
            raise ValueError("Single-tag pose estimation failed")
        camera_from_tag = matrix_from_pose(rvec, tvec)
        camera_from_reference_tag = camera_from_tag @ np.linalg.inv(
            np.asarray(known["matrix4x4"], dtype=np.float64)
        )
        inlier_indices = np.arange(4, dtype=np.int32)
        used_tag_ids = [accepted_rows[0]["tagId"]]
    else:
        ok, rvec, tvec, inliers = cv2.solvePnPRansac(
            object_points,
            image_points,
            matrix,
            distortion,
            iterationsCount=500,
            reprojectionError=4.0,
            confidence=0.999,
            flags=cv2.SOLVEPNP_SQPNP,
        )
        if not ok or inliers is None or len(inliers) < 4:
            raise ValueError("Robust multi-tag pose estimation failed")
        inlier_indices = inliers.reshape(-1)
        inlier_counts = {
            int(tag_id): int(np.count_nonzero(point_tag_ids[inlier_indices] == tag_id))
            for tag_id in sorted(set(point_tag_ids.tolist()))
        }
        used_tag_ids = sorted(
            tag_id for tag_id, count in inlier_counts.items() if count >= 3
        )
        if not used_tag_ids:
            raise ValueError("No complete AprilTag survived robust pose filtering")
        keep = np.isin(point_tag_ids, used_tag_ids)
        kept_object_points = object_points[keep]
        kept_image_points = image_points[keep]
        ok, rvec, tvec = cv2.solvePnP(
            kept_object_points,
            kept_image_points,
            matrix,
            distortion,
            rvec,
            tvec,
            True,
            flags=cv2.SOLVEPNP_ITERATIVE,
        )
        if not ok:
            raise ValueError("Joint multi-tag pose refinement failed")
        rvec, tvec = cv2.solvePnPRefineLM(
            kept_object_points,
            kept_image_points,
            matrix,
            distortion,
            rvec,
            tvec,
        )
        camera_from_reference_tag = matrix_from_pose(rvec, tvec)
        for row in accepted_rows:
            if row["tagId"] not in used_tag_ids:
                rejected_tags.append({"tagId": row["tagId"], "reason": "ransac_outlier"})

    final_rows = [row for row in accepted_rows if row["tagId"] in used_tag_ids]
    final_object_points = np.concatenate([row["objectPoints"] for row in final_rows])
    final_image_points = np.concatenate([row["corners"] for row in final_rows])
    final_errors = reprojection_errors(
        final_object_points,
        final_image_points,
        camera_from_reference_tag,
        matrix,
        distortion,
    )
    rms = float(np.sqrt(np.mean(np.square(final_errors))))
    tag_residuals = []
    for row in final_rows:
        errors = reprojection_errors(
            row["objectPoints"],
            row["corners"],
            camera_from_reference_tag,
            matrix,
            distortion,
        )
        tag_residuals.append({
            "tagId": row["tagId"],
            "rmsReprojectionErrorPx": float(np.sqrt(np.mean(np.square(errors)))),
            "liveValidated": row["liveValidated"],
        })

    previous = extrinsics_payload["cameras"].get(camera_id, {})
    previous_pose = (
        np.asarray(previous["matrix4x4"], dtype=np.float64)
        if previous.get("solved")
        else None
    )
    position_delta_m, rotation_delta_deg = (
        pose_delta(camera_from_reference_tag, previous_pose)
        if previous_pose is not None
        else (None, None)
    )
    ready_stationary = sum(
        1 for item in array_cameras.values() if item["status"] == "ready"
    )
    status = (
        "ready"
        if len(used_tag_ids) >= minimum_ready_tags
        and rms <= 4.0
        and (not require_stationary_validation or ready_stationary >= 1)
        else "provisional"
    )
    output_dir = output_dir or calibration_path.parent / "quick-recalibration"
    output_dir.mkdir(parents=True, exist_ok=True)
    output_path = output_dir / f"{camera_id}-{datetime.now().strftime('%Y%m%dT%H%M%S')}.json"
    result = {
        "schemaVersion": 2,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "sessionId": summary["sessionId"],
        "cameraId": camera_id,
        "captureMode": capture_mode,
        "imagePaths": {
            current_camera_id: str(image_path.resolve())
            for current_camera_id, image_path in sorted(image_paths.items())
        },
        "detectedTagIds": detected_tag_ids,
        "usedTagIds": used_tag_ids,
        "rejectedTags": rejected_tags,
        "observationCount": len(used_tag_ids),
        "minimumReadyTags": minimum_ready_tags,
        "multiCameraMappedTagRequired": require_multi_camera_mapped_tag,
        "inlierCornerCount": int(len(inlier_indices)),
        "totalCornerCount": int(len(object_points)),
        "rmsReprojectionErrorPx": rms,
        "tagResiduals": tag_residuals,
        "positionDeltaM": position_delta_m,
        "rotationDeltaDeg": rotation_delta_deg,
        "arrayValidation": {
            "stationaryValidationRequired": require_stationary_validation,
            "capturedCameraCount": len(image_paths),
            "stationaryCameraCount": len(array_cameras),
            "readyStationaryCameraCount": ready_stationary,
            "liveValidatedTagIds": sorted(live_validated_tags),
            "cameras": array_cameras,
        },
        "status": status,
        "referenceTagId": int(tag_map.get("referenceTagId", 0)),
        "coordinateFrame": tag_map.get("coordinateFrame", "apriltag:0"),
        "poseConvention": "cameraFromReferenceTag",
        "previousMatrix4x4": previous.get("matrix4x4"),
        "outputPath": str(output_path.resolve()),
        **pose_json(camera_from_reference_tag),
    }
    output_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    return result


def full_array_recalibrate(
    calibration_path: Path,
    image_paths: dict[str, Path],
) -> dict[str, Any]:
    summary = load_json(calibration_path)
    intrinsics_payload = load_json(Path(summary["outputs"]["intrinsics"]))
    camera_ids = sorted(
        camera_id
        for camera_id, camera in intrinsics_payload.get("cameras", {}).items()
        if camera.get("solved")
    )
    if not camera_ids:
        raise ValueError("The calibration profile has no solved camera intrinsics")

    run_id = datetime.now().strftime("%Y%m%dT%H%M%S")
    output_dir = calibration_path.parent / "quick-recalibration" / "full-array" / run_id
    output_dir.mkdir(parents=True, exist_ok=True)
    cameras = {}
    for camera_id in camera_ids:
        if camera_id not in image_paths:
            cameras[camera_id] = {
                "cameraId": camera_id,
                "status": "failed",
                "failure": "No synchronized image was supplied",
            }
            continue
        try:
            cameras[camera_id] = quick_recalibrate(
                calibration_path,
                camera_id,
                image_paths,
                require_stationary_validation=False,
                minimum_ready_tags=1,
                require_multi_camera_mapped_tag=False,
                output_dir=output_dir,
                capture_mode="full_array_tag_map",
            )
        except Exception as error:
            cameras[camera_id] = {
                "cameraId": camera_id,
                "status": "failed",
                "failure": str(error),
            }

    ready_count = sum(item.get("status") == "ready" for item in cameras.values())
    output_path = output_dir / "result.json"
    result = {
        "schemaVersion": 1,
        "type": "full-array-recalibration",
        "id": run_id,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "sessionId": summary["sessionId"],
        "status": "ready" if ready_count == len(camera_ids) else "provisional",
        "cameraCount": len(camera_ids),
        "readyCameraCount": ready_count,
        "referenceTagId": 0,
        "coordinateFrame": "apriltag:0",
        "poseConvention": "cameraFromReferenceTag",
        "imagePaths": {
            camera_id: str(image_path.resolve())
            for camera_id, image_path in sorted(image_paths.items())
        },
        "cameras": cameras,
        "outputPath": str(output_path.resolve()),
    }
    output_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("inspect", "solve", "recalibrate", "recalibrate-array"), default="inspect")
    parser.add_argument("--session", type=Path, help="Path to a transferred ChArUco session.json")
    parser.add_argument("--min-corners", type=int, default=8, help="Minimum interpolated corners for a valid view")
    parser.add_argument("--annotations", action="store_true", help="Write annotated previews for selected frames")
    parser.add_argument("--april-tag-family", default="36H11", help="OpenCV AprilTag dictionary suffix")
    parser.add_argument("--april-tag-size-m", type=float, default=0.16, help="Physical black-square tag size in meters")
    parser.add_argument("--calibration", type=Path, help="Path to calibration-summary.json")
    parser.add_argument("--camera-id", help="Camera to update during quick recalibration")
    parser.add_argument("--image", type=Path, help="New camera image containing a mapped AprilTag")
    parser.add_argument("--image-set", type=Path, help="JSON manifest containing one recalibration image per camera")
    args = parser.parse_args()
    if args.mode == "recalibrate-array":
        if not args.calibration or not args.image_set:
            parser.error("recalibrate-array requires --calibration and --image-set")
        manifest = load_json(args.image_set.resolve())
        image_paths = {
            str(item["cameraId"]): Path(item["imagePath"]).resolve()
            for item in manifest.get("images", [])
        }
        print(json.dumps(full_array_recalibrate(args.calibration.resolve(), image_paths), indent=2))
        return 0
    if args.mode == "recalibrate":
        if not args.calibration or not args.camera_id or (not args.image and not args.image_set):
            parser.error("recalibrate requires --calibration, --camera-id, and --image-set or --image")
        if args.image_set:
            manifest = load_json(args.image_set.resolve())
            image_paths = {
                str(item["cameraId"]): Path(item["imagePath"]).resolve()
                for item in manifest.get("images", [])
            }
        else:
            image_paths = {args.camera_id: args.image.resolve()}
        print(json.dumps(quick_recalibrate(args.calibration.resolve(), args.camera_id, image_paths), indent=2))
        return 0
    if not args.session:
        parser.error("inspect and solve require --session")
    if args.mode == "solve":
        if args.april_tag_size_m <= 0:
            parser.error("--april-tag-size-m must be positive")
        summary = solve_session(
            args.session.resolve(),
            max(4, args.min_corners),
            args.april_tag_family,
            args.april_tag_size_m,
            args.annotations,
        )
        print(json.dumps(summary, indent=2))
        return 0
    report = inspect_session(args.session.resolve(), max(4, args.min_corners), args.annotations)
    summary = {
        "sessionId": report["sessionId"],
        "poseCount": report["poseCount"],
        "cameraCount": report["cameraCount"],
        "extrinsicsGraphConnected": report["extrinsicsGraphConnected"],
        "reachableFromReference": report["reachableFromReference"],
        "cameras": report["cameras"],
        "outputPath": report["outputPath"],
    }
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
