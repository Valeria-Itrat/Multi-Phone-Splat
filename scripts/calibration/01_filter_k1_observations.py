#!/usr/bin/env python3
"""Robustly filter ChArUco views per camera/pose for k1 or k1+k2 models."""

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
    value = cv2.aruco.calibrateCameraCharucoExtended(
        corners, ids, board, image_size, None, None, flags=calibration_model_flags(model)
    )
    rms, matrix, distortion = value[:3]
    per_view = np.asarray(value[7], np.float64).reshape(-1)
    d = np.asarray(distortion, np.float64).reshape(-1)
    params = [float(matrix[0, 0]), float(matrix[1, 1]), float(matrix[0, 2]), float(matrix[1, 2]), *[float(v) for v in d[:len(radial_parameter_names(model)) - 4]]]
    return float(rms), matrix, d, per_view, params


def coverage(rows, image_size):
    width, height = image_size
    points = np.concatenate([np.asarray(r["charucoCorners"], np.float32).reshape(-1, 2) for r in rows])
    normalized = points / np.asarray([width, height])
    cells = {(min(3, int(x * 4)), min(2, int(y * 3))) for x, y in normalized}
    hull_fraction = float(cv2.contourArea(cv2.convexHull(points)) / (width * height))
    centroids = np.asarray([
        np.asarray(r["charucoCorners"], np.float64).reshape(-1, 2).mean(axis=0) / np.asarray([width, height])
        for r in rows
    ])
    return {
        "gridCells4x3": len(cells), "gridCellIds": sorted([list(v) for v in cells]),
        "hullFraction": hull_fraction,
        "centroidBounds": [float(centroids[:, 0].min()), float(centroids[:, 0].max()), float(centroids[:, 1].min()), float(centroids[:, 1].max())],
    }


def is_geometrically_unique(index, rows, image_size, full_coverage):
    if len(rows) <= 8:
        return True, ["minimum_view_count"]
    remaining = rows[:index] + rows[index + 1:]
    reduced = coverage(remaining, image_size)
    reasons = []
    if reduced["gridCells4x3"] < full_coverage["gridCells4x3"]:
        reasons.append("unique_grid_cell")
    if full_coverage["hullFraction"] - reduced["hullFraction"] > 0.03:
        reasons.append("hull_loss_over_3pct")
    before = full_coverage["centroidBounds"]
    after = reduced["centroidBounds"]
    if max(abs(a - b) for a, b in zip(before, after)) > 0.06:
        reasons.append("centroid_extent_loss_over_6pct")
    return bool(reasons), reasons


def stability(rows, board, image_size, camera_seed, samples=30, fraction=0.70, model="pinhole_k1"):
    rng = np.random.default_rng(camera_seed)
    count = max(8, int(round(len(rows) * fraction)))
    values = []
    failures = 0
    for _ in range(samples):
        indices = np.sort(rng.choice(len(rows), count, replace=False))
        try:
            _rms, _m, _d, _per, params = calibrate([rows[i] for i in indices], board, image_size, model)
            if np.all(np.isfinite(params)):
                values.append(params)
            else:
                failures += 1
        except cv2.error:
            failures += 1
    values = np.asarray(values, np.float64)
    names = radial_parameter_names(model)
    result = {"successful": len(values), "failures": failures, "subsetSize": count, "parameters": {}}
    for i, name in enumerate(names):
        p05, p95 = np.percentile(values[:, i], [5, 95])
        result["parameters"][name] = {"p05": float(p05), "p95": float(p95), "span": float(p95-p05), "std": float(np.std(values[:, i]))}
    result["parameters"]["fx"]["relativeSpanPercent"] = 100 * result["parameters"]["fx"]["span"] / float(np.median(values[:, 0]))
    result["parameters"]["fy"]["relativeSpanPercent"] = 100 * result["parameters"]["fy"]["span"] / float(np.median(values[:, 1]))
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--min-corners", type=int, default=8)
    parser.add_argument("--model", choices=("pinhole_k1", "pinhole_k1_k2"), default="pinhole_k1")
    parser.add_argument("--absolute-threshold-px", type=float, default=1.2)
    parser.add_argument("--sigma", type=float, default=3.0)
    parser.add_argument("--max-reject-fraction", type=float, default=0.15)
    parser.add_argument("--iterations", type=int, default=3)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    session_path = args.session.resolve()
    session, board, observations = selected_charuco_observations(session_path, args.min_corners)
    grouped = defaultdict(list)
    for row in observations:
        grouped[row["cameraId"]].append(row)
    payload = {"sessionId": session["id"], "model": args.model, "flags": calibration_model_flags(args.model), "filterScope": "camera_and_pose", "policy": vars(args).copy(), "cameras": {}}
    payload["policy"]["session"] = str(session_path)
    payload["policy"]["output"] = None if args.output is None else str(args.output)
    print("camera input accepted review rejected rmsBefore rmsAfter hullBefore hullAfter gridBefore gridAfter fxSpanBefore fxSpanAfter")
    for camera_number, camera in enumerate(session["cameras"]):
        camera_id = camera["id"]
        original = grouped[camera_id]
        image_size = tuple(original[0]["imageSize"])
        before_rms, before_matrix, before_d, before_per, before_params = calibrate(original, board, image_size, args.model)
        before_coverage = coverage(original, image_size)
        before_stability = stability(original, board, image_size, 20260814 + camera_number, model=args.model)
        active = list(original)
        rejected = []
        review = []
        max_rejections = max(1, int(np.floor(len(original) * args.max_reject_fraction)))
        passes = []
        for iteration in range(args.iterations):
            rms, _matrix, _dist, errors, _params = calibrate(active, board, image_size, args.model)
            median = float(np.median(errors))
            mad = float(np.median(np.abs(errors - median)))
            robust_sigma = 1.4826 * mad
            threshold = max(args.absolute_threshold_px, median + args.sigma * robust_sigma)
            candidates = [i for i, error in enumerate(errors) if error > threshold]
            candidates.sort(key=lambda i: errors[i], reverse=True)
            pass_info = {"iteration": iteration + 1, "rmsPx": rms, "medianPx": median, "madPx": mad, "thresholdPx": threshold, "candidates": []}
            remove_indices = []
            full_cov = coverage(active, image_size)
            for index in candidates:
                row = active[index]
                unique, reasons = is_geometrically_unique(index, active, image_size, full_cov)
                entry = {"poseIndex": int(row["poseIndex"]), "rmsPx": float(errors[index]), "cornerCount": int(row["charucoCornerCount"]), "path": row["path"], "geometricallyUnique": unique, "geometryReasons": reasons}
                if unique:
                    if not any(x["poseIndex"] == entry["poseIndex"] for x in review):
                        review.append(entry)
                    entry["decision"] = "review_keep"
                elif len(rejected) + len(remove_indices) < max_rejections:
                    remove_indices.append(index)
                    review = [x for x in review if x["poseIndex"] != entry["poseIndex"]]
                    rejected.append(entry)
                    entry["decision"] = "reject"
                else:
                    if not any(x["poseIndex"] == entry["poseIndex"] for x in review):
                        review.append(entry)
                    entry["decision"] = "review_rejection_cap"
                pass_info["candidates"].append(entry)
            passes.append(pass_info)
            if not remove_indices:
                break
            for index in sorted(remove_indices, reverse=True):
                del active[index]
        after_rms, after_matrix, after_d, after_per, after_params = calibrate(active, board, image_size, args.model)
        after_coverage = coverage(active, image_size)
        after_stability = stability(active, board, image_size, 20260814 + camera_number, model=args.model)
        before_focal_span = max(
            before_stability["parameters"]["fx"]["relativeSpanPercent"],
            before_stability["parameters"]["fy"]["relativeSpanPercent"],
        )
        after_focal_span = max(
            after_stability["parameters"]["fx"]["relativeSpanPercent"],
            after_stability["parameters"]["fy"]["relativeSpanPercent"],
        )
        stability_accepted = after_focal_span <= before_focal_span * 1.10
        if not stability_accepted:
            review.extend([{**entry, "decision": "review_stability_rollback"} for entry in rejected])
            rejected = []
            active = list(original)
            after_rms, after_matrix, after_d, after_per, after_params = calibrate(active, board, image_size, args.model)
            after_coverage = coverage(active, image_size)
            after_stability = before_stability
        accepted = [{"poseIndex": int(row["poseIndex"]), "cornerCount": int(row["charucoCornerCount"]), "path": row["path"], "rmsPx": float(error)} for row, error in zip(active, after_per)]
        payload["cameras"][camera_id] = {
            "inputViews": len(original), "acceptedViews": accepted, "reviewViews": review, "rejectedViews": rejected,
            "stabilityGate": {"accepted": stability_accepted, "maximumAllowedDegradationFraction": 0.10},
            "passes": passes,
            "before": {"rmsPx": before_rms, "cameraMatrix": before_matrix.tolist(), "distortion": before_d.tolist(), "parameters": dict(zip(radial_parameter_names(args.model), before_params)), "coverage": before_coverage, "stability": before_stability},
            "after": {"rmsPx": after_rms, "cameraMatrix": after_matrix.tolist(), "distortion": after_d.tolist(), "parameters": dict(zip(radial_parameter_names(args.model), after_params)), "coverage": after_coverage, "stability": after_stability},
        }
        bspan=before_stability['parameters']['fx']['relativeSpanPercent']; aspan=after_stability['parameters']['fx']['relativeSpanPercent']
        print(f"{camera_id} {len(original)} {len(active)} {len(review)} {len(rejected)} {before_rms:.3f} {after_rms:.3f} "
              f"{100*before_coverage['hullFraction']:.1f} {100*after_coverage['hullFraction']:.1f} {before_coverage['gridCells4x3']} {after_coverage['gridCells4x3']} {bspan:.2f} {aspan:.2f}")
    model_label = "k1-k2" if args.model == "pinhole_k1_k2" else "k1"
    output = args.output or session_path.parent / "analysis" / f"intrinsic-{model_label}-filtered-diagnostic.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Wrote: {output.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
