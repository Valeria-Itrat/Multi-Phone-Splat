#!/usr/bin/env python3
"""Validate fixed rig calibration with AprilTags in one synchronized frame.

The primary metric is leave-one-camera-out (LOO): for every tag/camera pair,
the tag pose is fitted using observations from the other cameras and then
reprojected into the held-out camera.  This avoids evaluating a camera with
the same corners that were allowed to determine the tag pose.
"""

from __future__ import annotations

import argparse
import json
import re
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.spatial.transform import Rotation

from common import detect_apriltags, load_json, make_apriltag_detector, tag_object_points


def encode(transform: np.ndarray) -> np.ndarray:
    return np.r_[Rotation.from_matrix(transform[:3, :3]).as_rotvec(), transform[:3, 3]]


def decode(values: np.ndarray) -> np.ndarray:
    transform = np.eye(4)
    transform[:3, :3] = Rotation.from_rotvec(values[:3]).as_matrix()
    transform[:3, 3] = values[3:]
    return transform


def camera_id_from_path(path: Path) -> str | None:
    match = re.match(r"(cam-\d+)-", path.name)
    return match.group(1) if match else None


def project(observation: dict, reference_from_tag: np.ndarray, points: np.ndarray) -> np.ndarray:
    camera_from_tag = observation["cameraFromReference"] @ reference_from_tag
    projected, _ = cv2.projectPoints(
        points,
        cv2.Rodrigues(camera_from_tag[:3, :3])[0],
        camera_from_tag[:3, 3],
        observation["matrix"],
        observation["distortion"],
    )
    return projected.reshape(-1, 2)


def initial_tag_pose(observation: dict, points: np.ndarray) -> np.ndarray | None:
    ok, rvec, tvec = cv2.solvePnP(
        points, observation["corners"], observation["matrix"],
        observation["distortion"], flags=cv2.SOLVEPNP_IPPE_SQUARE,
    )
    if not ok:
        return None
    camera_from_tag = np.eye(4)
    camera_from_tag[:3, :3] = cv2.Rodrigues(rvec)[0]
    camera_from_tag[:3, 3] = np.asarray(tvec).reshape(3)
    return np.linalg.inv(observation["cameraFromReference"]) @ camera_from_tag


def fit_tag(observations: list[dict], points: np.ndarray) -> np.ndarray | None:
    candidates = [initial_tag_pose(row, points) for row in observations]
    candidates = [pose for pose in candidates if pose is not None]
    if not candidates:
        return None
    # Use the candidate with the smallest robust multi-camera reprojection cost.
    def residuals(values):
        pose = decode(values)
        return np.concatenate([
            (project(row, pose, points) - row["corners"]).reshape(-1)
            for row in observations
        ])
    seeds = [encode(pose) for pose in candidates]
    initial = min(seeds, key=lambda seed: np.median(np.abs(residuals(seed))))
    fit = least_squares(residuals, initial, loss="soft_l1", f_scale=1.5, max_nfev=200)
    return decode(fit.x)


def stats(errors: list[float]) -> dict:
    values = np.asarray(errors, dtype=np.float64)
    return {
        "cornerCount": int(len(values)),
        "rmsPx": float(np.sqrt(np.mean(values ** 2))),
        "medianPx": float(np.median(values)),
        "p95Px": float(np.percentile(values, 95)),
        "maxPx": float(np.max(values)),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--frame-dir", type=Path, required=True)
    parser.add_argument("--intrinsics", type=Path, required=True)
    parser.add_argument("--extrinsics", type=Path, required=True)
    parser.add_argument("--april-tag-family", default="36H11")
    parser.add_argument("--april-tag-size-m", type=float, default=0.17)
    parser.add_argument("--min-other-cameras", type=int, default=2,
                        help="Other cameras required to predict a held-out observation")
    parser.add_argument("--pass-rms-px", type=float, default=2.0)
    parser.add_argument("--annotations-dir", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    frame_dir = args.frame_dir.resolve()
    # Accept either the actual frame-* directory or its capture parent.
    image_paths = sorted(frame_dir.glob("*.jpg"))
    if not image_paths:
        image_paths = sorted(frame_dir.glob("frame-*/*.jpg"))
    if not image_paths:
        raise ValueError(f"No JPG images found in {frame_dir} or frame-* below it")

    intrinsics = load_json(args.intrinsics.resolve())["cameras"]
    extrinsics = load_json(args.extrinsics.resolve())
    _, detector = make_apriltag_detector(args.april_tag_family)
    observations_by_tag: dict[int, list[dict]] = defaultdict(list)
    detection_report = []

    for image_path in image_paths:
        camera_id = camera_id_from_path(image_path)
        calibration = intrinsics.get(camera_id or "", {})
        camera = extrinsics.get("cameras", {}).get(camera_id or "", {})
        if not camera_id or not calibration.get("solved") or not camera.get("solved"):
            continue
        detections = detect_apriltags(detector, image_path)
        detection_report.append({
            "cameraId": camera_id, "imagePath": str(image_path),
            "detectedTagIds": sorted(row["tagId"] for row in detections),
        })
        for detection in detections:
            observations_by_tag[detection["tagId"]].append({
                "cameraId": camera_id,
                "imagePath": str(image_path),
                "corners": np.asarray(detection["corners"], np.float64),
                "matrix": np.asarray(calibration["cameraMatrix"], np.float64),
                "distortion": np.asarray(calibration["distortionCoefficients"], np.float64),
                "cameraFromReference": np.asarray(camera["matrix4x4"], np.float64),
            })

    points = tag_object_points(args.april_tag_size_m)
    errors_by_camera: dict[str, list[float]] = defaultdict(list)
    rows_by_camera: dict[str, list[dict]] = defaultdict(list)
    unsupported = []

    for tag_id, tag_observations in sorted(observations_by_tag.items()):
        camera_ids = sorted({row["cameraId"] for row in tag_observations})
        if len(camera_ids) <= args.min_other_cameras:
            unsupported.append({"tagId": tag_id, "cameraIds": camera_ids})
            continue
        for held_out in tag_observations:
            training = [row for row in tag_observations if row["cameraId"] != held_out["cameraId"]]
            if len({row["cameraId"] for row in training}) < args.min_other_cameras:
                continue
            pose = fit_tag(training, points)
            if pose is None:
                continue
            errors = np.linalg.norm(project(held_out, pose, points) - held_out["corners"], axis=1)
            errors_by_camera[held_out["cameraId"]].extend(errors.tolist())
            rows_by_camera[held_out["cameraId"]].append({
                "tagId": tag_id,
                "trainingCameraIds": sorted({row["cameraId"] for row in training}),
                "trainingCameraCount": len({row["cameraId"] for row in training}),
                "rmsPx": float(np.sqrt(np.mean(errors ** 2))),
                "cornerErrorsPx": errors.tolist(),
            })

    camera_results = {}
    for camera_id in sorted({row["cameraId"] for row in detection_report}, key=lambda x: int(x.split("-")[1])):
        errors = errors_by_camera.get(camera_id, [])
        if errors:
            summary = stats(errors)
            camera_results[camera_id] = {
                "status": "pass" if summary["rmsPx"] <= args.pass_rms_px else "fail",
                **summary, "tagCount": len(rows_by_camera[camera_id]),
                "tags": rows_by_camera[camera_id],
            }
        else:
            camera_results[camera_id] = {
                "status": "not_testable", "cornerCount": 0, "tagCount": 0,
                "reason": "No tag was also visible in enough other cameras",
            }

    payload = {
        "schemaVersion": 1,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "type": "apriltag-leave-one-camera-out-calibration-validation",
        "modifiesCalibration": False,
        "frameDirectory": str(frame_dir),
        "intrinsicsPath": str(args.intrinsics.resolve()),
        "extrinsicsPath": str(args.extrinsics.resolve()),
        "tagFamily": args.april_tag_family,
        "tagSizeM": args.april_tag_size_m,
        "passThresholdRmsPx": args.pass_rms_px,
        "cameraResults": camera_results,
        "detectionReport": detection_report,
        "untestableTags": unsupported,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Wrote: {args.output.resolve()}")
    print("camera tags corners RMS p95 max status")
    for camera_id, row in camera_results.items():
        if row["status"] == "not_testable":
            print(f"{camera_id} 0 0 n/a n/a n/a NOT_TESTABLE")
        else:
            print(f"{camera_id} {row['tagCount']} {row['cornerCount']} "
                  f"{row['rmsPx']:.3f} {row['p95Px']:.3f} {row['maxPx']:.3f} {row['status'].upper()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
