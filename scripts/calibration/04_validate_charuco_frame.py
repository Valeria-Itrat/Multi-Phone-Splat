#!/usr/bin/env python3
"""Validate fixed rig intrinsics/extrinsics on one independent ChArUco frame."""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.spatial.transform import Rotation

from common import detect_charuco, load_json, make_charuco, matrix_from_pose, robust_average_transforms


def encode(transform):
    return np.concatenate([Rotation.from_matrix(transform[:3, :3]).as_rotvec(), transform[:3, 3]])


def decode(values):
    transform = np.eye(4)
    transform[:3, :3] = Rotation.from_rotvec(values[:3]).as_matrix()
    transform[:3, 3] = values[3:6]
    return transform


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--frame-dir", type=Path, required=True)
    parser.add_argument("--intrinsics", type=Path, required=True)
    parser.add_argument("--extrinsics", type=Path, required=True)
    parser.add_argument("--min-corners", type=int, default=8)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    session = load_json(args.session.resolve())
    board, detector = make_charuco(session)
    chessboard = np.asarray(board.getChessboardCorners(), np.float64)
    intrinsics = load_json(args.intrinsics.resolve())["cameras"]
    extrinsics = load_json(args.extrinsics.resolve())
    camera_from_reference = {
        cid: np.asarray(camera["matrix4x4"], np.float64)
        for cid, camera in extrinsics["cameras"].items() if camera.get("solved")
    }
    observations = []
    individual_board_from_reference = []
    detection_report = []
    for image_path in sorted(args.frame_dir.resolve().glob("*.jpg")):
        match = re.match(r"(cam-\d+)-", image_path.name)
        if not match:
            continue
        camera_id = match.group(1)
        detected = detect_charuco(detector, image_path)
        detection_report.append({"cameraId": camera_id, "path": str(image_path), "cornerCount": detected["charucoCornerCount"]})
        if detected["charucoCornerCount"] < args.min_corners or camera_id not in camera_from_reference:
            continue
        calibration = intrinsics[camera_id]
        matrix = np.asarray(calibration["cameraMatrix"], np.float64)
        distortion = np.asarray(calibration["distortionCoefficients"], np.float64)
        ids = np.asarray(detected["charucoIds"], np.int32)
        object_points = chessboard[ids]
        image_points = np.asarray(detected["charucoCorners"], np.float64)
        ok, rvec, tvec = cv2.solvePnP(object_points, image_points, matrix, distortion, flags=cv2.SOLVEPNP_SQPNP)
        if not ok:
            continue
        rvec, tvec = cv2.solvePnPRefineLM(object_points, image_points, matrix, distortion, rvec, tvec)
        camera_from_board = matrix_from_pose(rvec, tvec)
        board_from_reference = np.linalg.inv(camera_from_reference[camera_id]) @ camera_from_board
        individual_board_from_reference.append(board_from_reference)
        observations.append({"cameraId": camera_id, "objectPoints": object_points, "imagePoints": image_points, "matrix": matrix, "distortion": distortion})

    initial, inliers, rejected = robust_average_transforms(individual_board_from_reference, max_translation_m=0.15, max_rotation_deg=8.0)

    def residuals(values, split=False):
        board_from_reference = decode(values)
        rows = []
        for observation in observations:
            camera_from_board = camera_from_reference[observation["cameraId"]] @ board_from_reference
            projected, _ = cv2.projectPoints(
                observation["objectPoints"], cv2.Rodrigues(camera_from_board[:3, :3])[0],
                camera_from_board[:3, 3], observation["matrix"], observation["distortion"],
            )
            rows.append((projected.reshape(-1, 2) - observation["imagePoints"]).reshape(-1))
        return rows if split else np.concatenate(rows)

    initial_residual = residuals(encode(initial))
    fit = least_squares(residuals, encode(initial), loss="soft_l1", f_scale=1.5, max_nfev=200)
    final_rows = residuals(fit.x, split=True)
    final_residual = np.concatenate(final_rows).reshape(-1, 2)
    camera_results = {}
    for observation, values in zip(observations, final_rows):
        errors = np.linalg.norm(np.asarray(values).reshape(-1, 2), axis=1)
        camera_results[observation["cameraId"]] = {
            "cornerCount": len(errors), "rmsPx": float(np.sqrt(np.mean(errors ** 2))),
            "medianPx": float(np.median(errors)), "p95Px": float(np.percentile(errors, 95)), "maxPx": float(np.max(errors)),
        }
    centers = individual_board_from_reference
    optimized = decode(fit.x)
    pose_disagreement = []
    for observation, pose in zip(observations, centers):
        delta = pose @ np.linalg.inv(optimized)
        pose_disagreement.append({
            "cameraId": observation["cameraId"],
            "translationM": float(np.linalg.norm(delta[:3, 3])),
            "rotationDeg": float(np.degrees(Rotation.from_matrix(delta[:3, :3]).magnitude())),
        })
    payload = {
        "schemaVersion": 1, "frameDirectory": str(args.frame_dir.resolve()),
        "intrinsicsPath": str(args.intrinsics.resolve()), "extrinsicsPath": str(args.extrinsics.resolve()),
        "fixedIntrinsics": True, "fixedExtrinsics": True,
        "detectedCameras": [row["cameraId"] for row in observations], "detectionReport": detection_report,
        "initialPoseInlierCameraIndices": inliers, "initialPoseRejectedCameraIndices": rejected,
        "optimization": {"success": bool(fit.success), "evaluations": int(fit.nfev),
            "initialRmsPx": float(np.sqrt(np.mean(np.sum(initial_residual.reshape(-1, 2) ** 2, axis=1)))),
            "finalRmsPx": float(np.sqrt(np.mean(np.sum(final_residual ** 2, axis=1)))), "cornerCount": int(len(final_residual))},
        "cameraResults": camera_results, "individualPoseDisagreement": pose_disagreement,
        "boardFromReferenceCamera": optimized.tolist(),
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Wrote: {args.output.resolve()}")
    print(f"Cameras: {len(observations)}, corners: {len(final_residual)}, RMS: {payload['optimization']['finalRmsPx']:.4f} px")
    for camera_id, row in camera_results.items():
        print(f"{camera_id}: RMS={row['rmsPx']:.4f} p95={row['p95Px']:.4f} max={row['maxPx']:.4f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
