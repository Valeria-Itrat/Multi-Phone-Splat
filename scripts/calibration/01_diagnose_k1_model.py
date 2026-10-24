#!/usr/bin/env python3
"""Evaluate a ChArUco camera model with k1 or k1+k2 radial distortion."""

from __future__ import annotations

import argparse
import json
from collections import defaultdict
from pathlib import Path

import cv2
import numpy as np

from common import calibration_model_flags, radial_parameter_names, selected_charuco_observations


def calibrate(rows, board, image_size, model="pinhole_k1"):
    corners = [np.asarray(row["charucoCorners"], np.float32).reshape(-1, 1, 2) for row in rows]
    ids = [np.asarray(row["charucoIds"], np.int32).reshape(-1, 1) for row in rows]
    result = cv2.aruco.calibrateCameraCharucoExtended(
        corners, ids, board, image_size, None, None, flags=calibration_model_flags(model)
    )
    rms, matrix, distortion = result[:3]
    per_view = np.asarray(result[7], np.float64).reshape(-1)
    d = np.asarray(distortion, np.float64).reshape(-1)
    params = np.asarray([matrix[0, 0], matrix[1, 1], matrix[0, 2], matrix[1, 2], *d[:len(radial_parameter_names(model)) - 4]])
    return float(rms), matrix, d, per_view, params


def heldout_errors(rows, board, matrix, distortion):
    chessboard = np.asarray(board.getChessboardCorners(), np.float64)
    view_rms = []
    point_errors = []
    for row in rows:
        ids = np.asarray(row["charucoIds"], np.int32).reshape(-1)
        image_points = np.asarray(row["charucoCorners"], np.float64).reshape(-1, 2)
        object_points = chessboard[ids]
        ok, rvec, tvec = cv2.solvePnP(
            object_points, image_points, matrix, distortion,
            flags=cv2.SOLVEPNP_ITERATIVE,
        )
        if not ok:
            continue
        projected, _ = cv2.projectPoints(object_points, rvec, tvec, matrix, distortion)
        errors = np.linalg.norm(projected.reshape(-1, 2) - image_points, axis=1)
        point_errors.extend(errors.tolist())
        view_rms.append(float(np.sqrt(np.mean(errors ** 2))))
    return np.asarray(view_rms), np.asarray(point_errors)


def stats(values):
    values = np.asarray(values, np.float64)
    return {
        "mean": float(np.mean(values)), "std": float(np.std(values)),
        "median": float(np.median(values)), "p90": float(np.percentile(values, 90)),
        "p95": float(np.percentile(values, 95)), "max": float(np.max(values)),
    }


def parameter_stats(samples, baseline, model="pinhole_k1"):
    result = {}
    for index, name in enumerate(radial_parameter_names(model)):
        values = samples[:, index]
        result[name] = {
            "median": float(np.median(values)), "std": float(np.std(values)),
            "p05": float(np.percentile(values, 5)), "p95": float(np.percentile(values, 95)),
            "p05P95Span": float(np.percentile(values, 95) - np.percentile(values, 5)),
        }
    result["fx"]["relativeSpanPercent"] = 100 * result["fx"]["p05P95Span"] / baseline[0]
    result["fy"]["relativeSpanPercent"] = 100 * result["fy"]["p05P95Span"] / baseline[1]
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--min-corners", type=int, default=8)
    parser.add_argument("--model", choices=("pinhole_k1", "pinhole_k1_k2"), default="pinhole_k1")
    parser.add_argument("--splits", type=int, default=40)
    parser.add_argument("--train-fraction", type=float, default=0.70)
    parser.add_argument("--seed", type=int, default=20260813)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    session_path = args.session.resolve()
    session, board, observations = selected_charuco_observations(session_path, args.min_corners)
    by_camera = defaultdict(list)
    for row in observations:
        by_camera[row["cameraId"]].append(row)
    payload = {"sessionId": session["id"], "model": args.model, "flags": calibration_model_flags(args.model), "seed": args.seed, "trainFraction": args.train_fraction, "cameras": {}}
    print("camera views trainRMS heldViewRMS heldPointP95 fx fxSpan% fySpan% cxSpan cySpan k1 k1Span failures")
    for camera_index, camera in enumerate(session["cameras"]):
        camera_id = camera["id"]
        rows = by_camera[camera_id]
        image_size = tuple(rows[0]["imageSize"])
        rms, matrix, distortion, per_view, baseline = calibrate(rows, board, image_size, args.model)
        rng = np.random.default_rng(args.seed + camera_index)
        train_size = max(8, int(round(len(rows) * args.train_fraction)))
        samples, held_view, held_point, train_rms = [], [], [], []
        failures = 0
        splits = []
        for _ in range(args.splits):
            train_indices = np.sort(rng.choice(len(rows), train_size, replace=False))
            train_set = set(train_indices.tolist())
            test_indices = [i for i in range(len(rows)) if i not in train_set]
            try:
                srms, sm, sd, _per, params = calibrate([rows[i] for i in train_indices], board, image_size, args.model)
                vrms, per_point = heldout_errors([rows[i] for i in test_indices], board, sm, sd)
                if len(vrms) != len(test_indices) or not np.all(np.isfinite(params)):
                    failures += 1
                    continue
                samples.append(params); held_view.extend(vrms.tolist()); held_point.extend(per_point.tolist()); train_rms.append(srms)
                splits.append({"trainPoseIndices": [int(rows[i]["poseIndex"]) for i in train_indices], "testPoseIndices": [int(rows[i]["poseIndex"]) for i in test_indices], "trainRmsPx": srms, "heldoutViewRmsPx": stats(vrms)})
            except cv2.error:
                failures += 1
        samples = np.asarray(samples)
        pstats = parameter_stats(samples, baseline, args.model)
        result = {
            "views": len(rows), "baselineTrainRmsPx": rms,
            "cameraMatrix": matrix.tolist(), "distortionCoefficients": distortion.tolist(),
            "parameters": {name: float(baseline[i]) for i, name in enumerate(radial_parameter_names(args.model))},
            "fullFitPerView": [{"poseIndex": int(row["poseIndex"]), "cornerCount": int(row["charucoCornerCount"]), "rmsPx": float(error), "path": row["path"]} for row, error in zip(rows, per_view)],
            "crossValidation": {"requestedSplits": args.splits, "successfulSplits": len(samples), "failures": failures, "trainRmsPx": stats(train_rms), "heldoutViewRmsPx": stats(held_view), "heldoutPointErrorPx": stats(held_point), "parameters": pstats},
            "splits": splits,
        }
        payload["cameras"][camera_id] = result
        print(f"{camera_id} {len(rows)} {rms:.3f} {np.mean(held_view):.3f} {np.percentile(held_point,95):.3f} "
              f"{baseline[0]:.1f} {pstats['fx']['relativeSpanPercent']:.2f} {pstats['fy']['relativeSpanPercent']:.2f} "
              f"{pstats['cx']['p05P95Span']:.1f} {pstats['cy']['p05P95Span']:.1f} {baseline[4]:.4f} {pstats['k1']['p05P95Span']:.4f} {failures}")
    model_label = "k1-k2" if args.model == "pinhole_k1_k2" else "k1"
    output = args.output or session_path.parent / "analysis" / f"intrinsic-{model_label}-diagnostic.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Wrote: {output.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
