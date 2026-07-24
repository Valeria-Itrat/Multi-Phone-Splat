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
        for frame in manifest.get("frames", []):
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
        sizes = {tuple(row["imageSize"]) for row in rows}
        if len(rows) < 2 or len(sizes) != 1:
            results[camera_id] = {
                "solved": False,
                "status": "insufficient_views" if len(rows) < 2 else "mixed_image_sizes",
                "validViews": len(rows),
            }
            continue
        image_size = next(iter(sizes))
        corners = [np.asarray(row["charucoCorners"], dtype=np.float32).reshape(-1, 1, 2) for row in rows]
        ids = [np.asarray(row["charucoIds"], dtype=np.int32).reshape(-1, 1) for row in rows]
        try:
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
                "status": "ready" if len(rows) >= 10 else "provisional",
                "validViews": len(rows),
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


def board_poses(board, detections: list[dict[str, Any]], intrinsics: dict[str, Any]) -> dict[tuple[int, str], np.ndarray]:
    chessboard = np.asarray(board.getChessboardCorners(), dtype=np.float32)
    poses: dict[tuple[int, str], np.ndarray] = {}
    for row in detections:
        camera = intrinsics.get(row["cameraId"], {})
        if not row.get("valid") or not camera.get("solved"):
            continue
        ids = np.asarray(row["charucoIds"], dtype=np.int32).reshape(-1)
        object_points = chessboard[ids].reshape(-1, 1, 3)
        image_points = np.asarray(row["charucoCorners"], dtype=np.float32).reshape(-1, 1, 2)
        matrix = np.asarray(camera["cameraMatrix"], dtype=np.float64)
        distortion = np.asarray(camera["distortionCoefficients"], dtype=np.float64)
        ok, rvec, tvec = cv2.solvePnP(object_points, image_points, matrix, distortion, flags=cv2.SOLVEPNP_ITERATIVE)
        if ok:
            poses[(int(row["poseIndex"]), row["cameraId"])] = matrix_from_pose(rvec, tvec)
    return poses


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
                pair_edges[(left, right)] = {
                    "transform": average_transforms(observations),
                    "observations": len(observations),
                    "poseIndices": shared,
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
        "poseIndices": edge["poseIndices"],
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
    for marker_id, rows in sorted(observations.items()):
        transform = average_transforms([row["transform"] for row in rows])
        tags[str(marker_id)] = {
            "id": marker_id,
            "observations": len(rows),
            "status": "ready" if len(rows) >= 3 else "provisional",
            "seenBy": sorted({row["cameraId"] for row in rows}),
            "poseIndices": sorted({row["poseIndex"] for row in rows}),
            **pose_json(transform),
        }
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

    def corner_errors(value):
        cameras, tags = unpack(value)
        residuals = []
        for row in usable:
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

    initial_errors = corner_errors(x0)
    solved = least_squares(corner_errors, x0, loss="huber", f_scale=2.0, max_nfev=250)
    refined_errors = corner_errors(solved.x)
    cameras, tags = unpack(solved.x)
    for camera_id, transform in cameras.items():
        extrinsics["cameras"][camera_id].update(pose_json(transform))
    for tag_id, transform in tags.items():
        tag_map["tags"][str(tag_id)].update(pose_json(transform))

    per_camera = {}
    for camera_id in sorted({row["cameraId"] for row in usable}):
        count = sum(1 for row in usable if row["cameraId"] == camera_id)
        per_camera[camera_id] = count
    rms = lambda values: float(np.sqrt(np.mean(np.square(values)))) if len(values) else None
    result = {
        "status": "ready" if solved.success else "provisional",
        "observationCount": len(usable),
        "sharedTagIds": tag_ids,
        "perCameraObservations": per_camera,
        "initialRmsReprojectionErrorPx": rms(initial_errors),
        "refinedRmsReprojectionErrorPx": rms(refined_errors),
        "intrinsicsFixed": True,
    }
    extrinsics["aprilTagRefinement"] = result
    tag_map["poseRefinement"] = result
    return result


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
    poses = board_poses(board, inspection["selectedDetections"], intrinsics)
    extrinsics = solve_extrinsics(camera_ids, inspection["referenceCameraId"], poses)
    tag_map = detect_tag_poses(inspection["selectedDetections"], intrinsics, extrinsics, family, tag_size_m)
    tag_refinement = refine_extrinsics_with_tags(intrinsics, extrinsics, tag_map)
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
    summary = {
        "schemaVersion": 1,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "sessionId": session["id"],
        "status": "ready" if (
            all(item.get("status") == "ready" for item in intrinsics.values())
            and extrinsics["connected"]
            and str(tag_map["referenceTagId"]) in tag_map["tags"]
            and tag_refinement["status"] == "ready"
        ) else "provisional",
        "intrinsicsSolved": sum(1 for item in intrinsics.values() if item.get("solved")),
        "extrinsicsSolved": sum(1 for item in extrinsics["cameras"].values() if item.get("solved")),
        "extrinsicsConnected": extrinsics["connected"],
        "aprilTagsMapped": tag_map["tagCount"],
        "aprilTagFamily": tag_map["family"],
        "aprilTagSizeM": tag_map["tagSizeM"],
        "referenceTagId": tag_map["referenceTagId"],
        "referenceTagMapped": str(tag_map["referenceTagId"]) in tag_map["tags"],
        "aprilTagPoseRefinement": tag_refinement,
        "outputs": {key: str(value.resolve()) for key, value in outputs.items()},
        "cameraQuality": {camera_id: {
            "intrinsicsStatus": intrinsics[camera_id]["status"],
            "validViews": intrinsics[camera_id].get("validViews", 0),
            "rmsReprojectionErrorPx": intrinsics[camera_id].get("rmsReprojectionErrorPx"),
            "extrinsicsStatus": extrinsics["cameras"][camera_id]["status"],
            "tagRefinementObservations": tag_refinement["perCameraObservations"].get(camera_id, 0),
        } for camera_id in camera_ids},
    }
    summary_path = output_dir / "calibration-summary.json"
    summary["outputs"]["summary"] = str(summary_path.resolve())
    summary_path.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    return summary


def quick_recalibrate(calibration_path: Path, camera_id: str, image_path: Path) -> dict[str, Any]:
    summary = load_json(calibration_path)
    intrinsics_payload = load_json(Path(summary["outputs"]["intrinsics"]))
    tag_map = load_json(Path(summary["outputs"]["aprilTagMap"]))
    camera = intrinsics_payload["cameras"].get(camera_id, {})
    if not camera.get("solved"):
        raise ValueError(f"No solved intrinsics are available for {camera_id}")
    image = cv2.imread(str(image_path), cv2.IMREAD_GRAYSCALE)
    if image is None:
        raise ValueError(f"Image could not be decoded: {image_path}")
    dictionary = dictionary_from_name(tag_map["family"])
    detector = cv2.aruco.ArucoDetector(dictionary, cv2.aruco.DetectorParameters())
    corners, ids, _rejected = detector.detectMarkers(image)
    if ids is None:
        raise ValueError("No AprilTags were detected in the recalibration image")
    matrix = np.asarray(camera["cameraMatrix"], dtype=np.float64)
    distortion = np.asarray(camera["distortionCoefficients"], dtype=np.float64)
    object_points = tag_object_points(float(tag_map["tagSizeM"]))
    candidates = []
    used_tags = []
    for marker_corners, marker_id in zip(corners, ids.reshape(-1)):
        known = tag_map["tags"].get(str(int(marker_id)))
        if not known:
            continue
        ok, rvec, tvec = cv2.solvePnP(
            object_points,
            np.asarray(marker_corners, dtype=np.float32).reshape(-1, 1, 2),
            matrix,
            distortion,
            flags=cv2.SOLVEPNP_IPPE_SQUARE,
        )
        if not ok:
            continue
        camera_from_tag = matrix_from_pose(rvec, tvec)
        reference_from_tag = np.asarray(known["matrix4x4"], dtype=np.float64)
        candidates.append(camera_from_tag @ np.linalg.inv(reference_from_tag))
        used_tags.append(int(marker_id))
    if not candidates:
        raise ValueError("Detected tags are not present in the saved rig map")
    camera_from_reference = average_transforms(candidates)
    result = {
        "schemaVersion": 1,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "sessionId": summary["sessionId"],
        "cameraId": camera_id,
        "imagePath": str(image_path.resolve()),
        "usedTagIds": sorted(set(used_tags)),
        "observationCount": len(candidates),
        "status": "ready" if len(candidates) >= 2 else "provisional",
        **pose_json(camera_from_reference),
    }
    output_dir = calibration_path.parent / "quick-recalibration"
    output_dir.mkdir(parents=True, exist_ok=True)
    output_path = output_dir / f"{camera_id}-{datetime.now().strftime('%Y%m%dT%H%M%S')}.json"
    output_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    result["outputPath"] = str(output_path.resolve())
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("inspect", "solve", "recalibrate"), default="inspect")
    parser.add_argument("--session", type=Path, help="Path to a transferred ChArUco session.json")
    parser.add_argument("--min-corners", type=int, default=8, help="Minimum interpolated corners for a valid view")
    parser.add_argument("--annotations", action="store_true", help="Write annotated previews for selected frames")
    parser.add_argument("--april-tag-family", default="36H11", help="OpenCV AprilTag dictionary suffix")
    parser.add_argument("--april-tag-size-m", type=float, default=0.16, help="Physical black-square tag size in meters")
    parser.add_argument("--calibration", type=Path, help="Path to calibration-summary.json")
    parser.add_argument("--camera-id", help="Camera to update during quick recalibration")
    parser.add_argument("--image", type=Path, help="New camera image containing a mapped AprilTag")
    args = parser.parse_args()
    if args.mode == "recalibrate":
        if not args.calibration or not args.camera_id or not args.image:
            parser.error("recalibrate requires --calibration, --camera-id, and --image")
        print(json.dumps(quick_recalibrate(args.calibration.resolve(), args.camera_id, args.image.resolve()), indent=2))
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
