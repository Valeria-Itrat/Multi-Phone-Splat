#!/usr/bin/env python3
"""Diagnose ChArUco intrinsic residuals and subset stability without publishing a profile."""

from __future__ import annotations

import argparse
import json
from collections import defaultdict
from pathlib import Path

import cv2
import numpy as np

from common import selected_charuco_observations


PARAM_NAMES = ("fx", "fy", "cx", "cy", "k1", "k2", "p1", "p2", "k3")


def calibrate(rows, board, image_size):
    corners = [np.asarray(row["charucoCorners"], np.float32).reshape(-1, 1, 2) for row in rows]
    ids = [np.asarray(row["charucoIds"], np.int32).reshape(-1, 1) for row in rows]
    result = cv2.aruco.calibrateCameraCharucoExtended(
        corners, ids, board, image_size, None, None, flags=0
    )
    rms, matrix, distortion = result[:3]
    per_view = np.asarray(result[7], np.float64).reshape(-1)
    d = np.zeros(5, np.float64)
    source_d = np.asarray(distortion, np.float64).reshape(-1)
    d[: min(5, len(source_d))] = source_d[:5]
    params = np.asarray([
        matrix[0, 0], matrix[1, 1], matrix[0, 2], matrix[1, 2], *d
    ], np.float64)
    return float(rms), matrix, distortion.reshape(-1), per_view, params


def stats(values):
    values = np.asarray(values, np.float64)
    return {
        "mean": float(np.mean(values)), "std": float(np.std(values)),
        "min": float(np.min(values)), "p05": float(np.percentile(values, 5)),
        "median": float(np.median(values)), "p95": float(np.percentile(values, 95)),
        "max": float(np.max(values)), "range": float(np.max(values) - np.min(values)),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", required=True, type=Path)
    parser.add_argument("--min-corners", type=int, default=8)
    parser.add_argument("--subsets", type=int, default=40)
    parser.add_argument("--subset-fraction", type=float, default=0.70)
    parser.add_argument("--seed", type=int, default=20260813)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    session_path = args.session.resolve()
    session, board, observations = selected_charuco_observations(session_path, args.min_corners)
    by_camera = defaultdict(list)
    for row in observations:
        by_camera[row["cameraId"]].append(row)
    payload = {
        "sessionId": session["id"], "purpose": "diagnostic_only",
        "subsetCount": args.subsets, "subsetFraction": args.subset_fraction,
        "cameras": {},
    }
    print("camera views rms outliers fx fx95span% fy95span% cx95span_px cy95span_px k1span k2span")
    for camera_index, camera in enumerate(session["cameras"]):
        camera_id = camera["id"]
        rows = by_camera[camera_id]
        if len(rows) < 8:
            payload["cameras"][camera_id] = {"status": "insufficient_views", "views": len(rows)}
            continue
        image_size = tuple(rows[0]["imageSize"])
        rms, matrix, distortion, per_view, baseline = calibrate(rows, board, image_size)
        median = float(np.median(per_view))
        mad = float(np.median(np.abs(per_view - median)))
        robust_sigma = 1.4826 * mad
        threshold = max(1.0, median + 3.0 * robust_sigma)
        outlier_indices = np.flatnonzero(per_view > threshold)

        rng = np.random.default_rng(args.seed + camera_index)
        subset_size = max(8, int(round(len(rows) * args.subset_fraction)))
        samples = []
        subset_rms = []
        failures = 0
        for _ in range(args.subsets):
            indices = np.sort(rng.choice(len(rows), size=subset_size, replace=False))
            try:
                srms, _sm, _sd, _spv, params = calibrate([rows[i] for i in indices], board, image_size)
                if np.all(np.isfinite(params)):
                    samples.append(params)
                    subset_rms.append(srms)
                else:
                    failures += 1
            except cv2.error:
                failures += 1
        samples = np.asarray(samples, np.float64)
        parameter_stats = {name: stats(samples[:, i]) for i, name in enumerate(PARAM_NAMES)}
        result = {
            "status": "diagnosed", "views": len(rows), "imageSize": list(image_size),
            "baseline": {
                "rmsPx": rms, "cameraMatrix": matrix.tolist(),
                "distortionCoefficients": distortion.tolist(),
                "parameters": {name: float(baseline[i]) for i, name in enumerate(PARAM_NAMES)},
            },
            "perView": [
                {"poseIndex": int(row["poseIndex"]), "cornerCount": int(row["charucoCornerCount"]), "rmsPx": float(error), "path": row["path"]}
                for row, error in zip(rows, per_view)
            ],
            "outlierRule": {"medianPx": median, "madPx": mad, "thresholdPx": threshold},
            "outliers": [
                {"poseIndex": int(rows[i]["poseIndex"]), "cornerCount": int(rows[i]["charucoCornerCount"]), "rmsPx": float(per_view[i]), "path": rows[i]["path"]}
                for i in outlier_indices
            ],
            "subsets": {"requested": args.subsets, "successful": len(samples), "failures": failures, "size": subset_size, "rmsPx": stats(subset_rms), "parameters": parameter_stats},
        }
        payload["cameras"][camera_id] = result
        fxspan = 100 * (parameter_stats['fx']['p95'] - parameter_stats['fx']['p05']) / baseline[0]
        fyspan = 100 * (parameter_stats['fy']['p95'] - parameter_stats['fy']['p05']) / baseline[1]
        cxspan = parameter_stats['cx']['p95'] - parameter_stats['cx']['p05']
        cyspan = parameter_stats['cy']['p95'] - parameter_stats['cy']['p05']
        k1span = parameter_stats['k1']['p95'] - parameter_stats['k1']['p05']
        k2span = parameter_stats['k2']['p95'] - parameter_stats['k2']['p05']
        print(f"{camera_id} {len(rows)} {rms:.3f} {len(outlier_indices)} {baseline[0]:.1f} {fxspan:.2f} {fyspan:.2f} {cxspan:.1f} {cyspan:.1f} {k1span:.4f} {k2span:.4f}")

    output = args.output or session_path.parent / "analysis" / "intrinsic-stability-diagnostic.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Wrote: {output.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
