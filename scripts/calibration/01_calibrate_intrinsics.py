#!/usr/bin/env python3
"""Calibrate each camera's intrinsics from the existing ChArUco session format."""

from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np

from common import (
    default_output_dir,
    filter_observations_by_selection,
    selected_charuco_observations,
    write_json,
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--min-corners", type=int, default=8)
    parser.add_argument("--selection", type=Path)
    parser.add_argument("--model", choices=("opencv_pinhole", "pinhole_k1"), default="opencv_pinhole")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    session_path = args.session.resolve()
    session, board, observations = selected_charuco_observations(
        session_path, max(4, args.min_corners)
    )
    observations, selection = filter_observations_by_selection(observations, args.selection)
    results = {}

    for camera in session["cameras"]:
        camera_id = camera["id"]
        rows = [row for row in observations if row["cameraId"] == camera_id]
        sizes = {tuple(row["imageSize"]) for row in rows}
        if len(rows) < 8 or len(sizes) != 1:
            results[camera_id] = {
                "solved": False,
                "status": "insufficient_views" if len(rows) < 8 else "mixed_image_sizes",
                "validViews": len(rows),
            }
            continue

        image_size = next(iter(sizes))
        corners = [
            np.asarray(row["charucoCorners"], np.float32).reshape(-1, 1, 2)
            for row in rows
        ]
        ids = [
            np.asarray(row["charucoIds"], np.int32).reshape(-1, 1)
            for row in rows
        ]
        flags = 0
        if args.model == "pinhole_k1":
            flags = cv2.CALIB_ZERO_TANGENT_DIST | cv2.CALIB_FIX_K2 | cv2.CALIB_FIX_K3
        calibration = cv2.aruco.calibrateCameraCharucoExtended(
            corners, ids, board, image_size, None, None, flags=flags
        )
        rms, matrix, distortion = calibration[:3]
        per_view = np.asarray(calibration[7], dtype=np.float64).reshape(-1)
        results[camera_id] = {
            "solved": True,
            "status": "ready",
            "validViews": len(rows),
            "acceptedPoseIndices": [int(row["poseIndex"]) for row in rows],
            "imageSize": list(image_size),
            "rmsReprojectionErrorPx": float(rms),
            "perViewRmsReprojectionErrorPx": [float(value) for value in per_view],
            "cameraMatrix": matrix.tolist(),
            "distortionCoefficients": distortion.reshape(-1).tolist(),
            "model": args.model,
            "calibrationFlags": int(flags),
            "acceptedObservations": [
                {
                    "poseIndex": int(row["poseIndex"]),
                    "path": row["path"],
                    "cornerCount": int(row["charucoCornerCount"]),
                }
                for row in rows
            ],
        }

    output = args.output or default_output_dir(session_path) / "intrinsics.json"
    payload = {
        "schemaVersion": 2,
        "sessionId": session["id"],
        "model": args.model,
        "selectionPath": str(args.selection.resolve()) if args.selection else None,
        "selectionScope": selection.get("scope") if selection else None,
        "cameras": results,
    }
    write_json(output, payload)

    print(f"Wrote: {output.resolve()}")
    for camera_id, result in results.items():
        if result.get("solved"):
            print(f"{camera_id}: RMS={result['rmsReprojectionErrorPx']:.4f} px, views={result['validViews']}")
        else:
            print(f"{camera_id}: {result['status']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
