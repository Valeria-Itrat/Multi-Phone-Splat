#!/usr/bin/env python3
"""Audit ChArUco observation coverage before accepting an intrinsic calibration."""

from __future__ import annotations

import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path

import cv2
import numpy as np

from common import calibration_model_flags, selected_charuco_observations


def percentile(values, q):
    return float(np.percentile(np.asarray(values, dtype=np.float64), q))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--min-corners", type=int, default=8)
    parser.add_argument("--model", choices=("opencv_pinhole", "pinhole_k1", "pinhole_k1_k2"), default="opencv_pinhole")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    session_path = args.session.resolve()
    session, board, observations = selected_charuco_observations(
        session_path, args.min_corners
    )
    by_camera = defaultdict(list)
    for row in observations:
        by_camera[row["cameraId"]].append(row)

    board_points = board.getChessboardCorners().astype(np.float64)
    board_corner_count = len(board_points)
    flags = calibration_model_flags(args.model)
    payload = {"sessionId": session["id"], "minCorners": args.min_corners, "model": args.model, "flags": int(flags), "cameras": {}}

    print("camera views hull% grid centroidX centroidY bboxArea% tiltSpan distanceRatio idCoverage rms")
    for camera in session["cameras"]:
        camera_id = camera["id"]
        rows = by_camera[camera_id]
        if len(rows) < 8:
            payload["cameras"][camera_id] = {"status": "insufficient_views", "views": len(rows)}
            continue
        image_size = tuple(rows[0]["imageSize"])
        width, height = image_size
        corners = [np.asarray(r["charucoCorners"], np.float32).reshape(-1, 1, 2) for r in rows]
        ids = [np.asarray(r["charucoIds"], np.int32).reshape(-1, 1) for r in rows]
        calibration = cv2.aruco.calibrateCameraCharucoExtended(
            corners, ids, board, image_size, None, None, flags=flags
        )
        rms, matrix, distortion, rvecs, tvecs = calibration[:5]

        all_points = np.concatenate([v.reshape(-1, 2) for v in corners])
        hull = cv2.convexHull(all_points.astype(np.float32))
        hull_fraction = float(cv2.contourArea(hull) / (width * height))
        centroids = np.asarray([v.reshape(-1, 2).mean(axis=0) for v in corners])
        normalized_centroids = centroids / np.asarray([width, height])
        occupied = set()
        for x, y in all_points / np.asarray([width, height]):
            occupied.add((min(3, int(x * 4)), min(2, int(y * 3))))
        bbox_fractions = []
        for values in corners:
            points = values.reshape(-1, 2)
            span = points.max(axis=0) - points.min(axis=0)
            bbox_fractions.append(float(np.prod(span) / (width * height)))

        tilts = []
        distances = []
        for rvec, tvec in zip(rvecs, tvecs):
            rotation = cv2.Rodrigues(rvec)[0]
            normal = rotation[:, 2]
            tilts.append(float(np.degrees(np.arccos(np.clip(abs(normal[2]), 0, 1)))))
            distances.append(float(np.linalg.norm(tvec)))

        id_counts = Counter(int(i) for row in rows for i in row["charucoIds"])
        result = {
            "status": "audited",
            "views": len(rows),
            "imageSize": list(image_size),
            "preliminaryRmsPx": float(rms),
            "sensorCornerHullFraction": hull_fraction,
            "occupiedGridCells4x3": len(occupied),
            "centroidRangeNormalized": {
                "x": [float(normalized_centroids[:, 0].min()), float(normalized_centroids[:, 0].max())],
                "y": [float(normalized_centroids[:, 1].min()), float(normalized_centroids[:, 1].max())],
            },
            "boardBoundingBoxAreaFraction": {
                "p10": percentile(bbox_fractions, 10), "median": percentile(bbox_fractions, 50),
                "p90": percentile(bbox_fractions, 90),
            },
            "tiltDegrees": {"min": min(tilts), "median": percentile(tilts, 50), "max": max(tilts), "span": max(tilts)-min(tilts)},
            "distanceM": {"min": min(distances), "median": percentile(distances, 50), "max": max(distances), "ratio": max(distances)/min(distances)},
            "charucoIdCoverage": len(id_counts) / board_corner_count,
            "leastObservedIds": sorted(id_counts.items(), key=lambda x: (x[1], x[0]))[:10],
            "cameraMatrix": matrix.tolist(),
            "distortionCoefficients": distortion.reshape(-1).tolist(),
        }
        payload["cameras"][camera_id] = result
        xr=result['centroidRangeNormalized']['x']; yr=result['centroidRangeNormalized']['y']
        print(f"{camera_id} {len(rows)} {100*hull_fraction:.1f} {len(occupied)}/12 "
              f"{xr[0]:.2f}-{xr[1]:.2f} {yr[0]:.2f}-{yr[1]:.2f} "
              f"{100*result['boardBoundingBoxAreaFraction']['median']:.1f} "
              f"{result['tiltDegrees']['span']:.1f} {result['distanceM']['ratio']:.2f} "
              f"{100*result['charucoIdCoverage']:.0f}% {rms:.3f}")

    output = args.output or session_path.parent / "analysis" / "observation-geometry-audit.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Wrote: {output.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
