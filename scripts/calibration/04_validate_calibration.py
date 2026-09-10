#!/usr/bin/env python3
"""Validate a saved calibration on a fresh tag-only image set; never changes poses."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np

from common import detect_apriltags, load_json, make_apriltag_detector, tag_object_points, write_json


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--calibration", type=Path, required=True, help="calibration-summary.json")
    parser.add_argument("--image-set", type=Path, required=True, help="JSON with images[{cameraId,imagePath}]")
    parser.add_argument("--pass-rms-px", type=float, default=1.5)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--annotations-dir", type=Path)
    args = parser.parse_args()

    summary = load_json(args.calibration.resolve())
    intrinsics = load_json(Path(summary["outputs"]["intrinsics"]))["cameras"]
    extrinsics = load_json(Path(summary["outputs"]["extrinsics"]))
    tag_map = load_json(Path(summary["outputs"]["aprilTagMap"]))
    manifest = load_json(args.image_set.resolve())
    _dictionary_name, detector = make_apriltag_detector(tag_map["family"])
    results = {}

    for item in manifest.get("images", []):
        camera_id = str(item["cameraId"])
        image_path = Path(item["imagePath"]).resolve()
        calibration = intrinsics.get(camera_id, {})
        camera = extrinsics["cameras"].get(camera_id, {})
        if not calibration.get("solved") or not camera.get("solved"):
            results[camera_id] = {"status": "unavailable", "imagePath": str(image_path)}
            continue

        matrix = np.asarray(calibration["cameraMatrix"], dtype=np.float64)
        distortion = np.asarray(calibration["distortionCoefficients"], dtype=np.float64)
        camera_from_tag0 = np.asarray(camera["matrix4x4"], dtype=np.float64)
        detections = detect_apriltags(detector, image_path)
        detected_tag_ids = sorted({detection["tagId"] for detection in detections})
        residuals = []
        tag_rows = []

        annotation = cv2.imread(str(image_path), cv2.IMREAD_COLOR) if args.annotations_dir else None
        for detection in detections:
            known = tag_map["tags"].get(str(detection["tagId"]))
            if not known or known.get("status") != "ready":
                continue
            tag0_from_tag = np.asarray(known["matrix4x4"], dtype=np.float64)
            local_points = tag_object_points(float(known.get("sizeM", tag_map["tagSizeM"])))
            points_tag0 = (tag0_from_tag[:3, :3] @ local_points.T).T + tag0_from_tag[:3, 3]
            projected, _ = cv2.projectPoints(
                points_tag0,
                cv2.Rodrigues(camera_from_tag0[:3, :3])[0],
                camera_from_tag0[:3, 3],
                matrix,
                distortion,
            )
            projected = projected.reshape(4, 2)
            errors = np.linalg.norm(projected - detection["corners"], axis=1)
            residuals.extend(errors.tolist())
            tag_rows.append({
                "tagId": detection["tagId"],
                "rmsReprojectionErrorPx": float(np.sqrt(np.mean(errors ** 2))),
            })
            if annotation is not None:
                for actual, predicted in zip(detection["corners"], projected):
                    cv2.circle(annotation, tuple(np.round(actual).astype(int)), 5, (0, 220, 0), 2)
                    cv2.drawMarker(annotation, tuple(np.round(predicted).astype(int)), (0, 0, 255), cv2.MARKER_CROSS, 11, 2)

        rms = float(np.sqrt(np.mean(np.square(residuals)))) if residuals else None
        results[camera_id] = {
            "status": "pass" if rms is not None and rms <= args.pass_rms_px else "fail" if rms is not None else "no_ready_mapped_tags",
            "imagePath": str(image_path),
            "detectedTagsSeen": len(detected_tag_ids),
            "detectedTagIds": detected_tag_ids,
            "mappedTagsSeen": len(tag_rows),
            "readyMappedTagIds": sorted({row["tagId"] for row in tag_rows}),
            "rmsReprojectionErrorPx": rms,
            "tagResiduals": tag_rows,
        }
        if annotation is not None:
            args.annotations_dir.mkdir(parents=True, exist_ok=True)
            cv2.imwrite(str(args.annotations_dir / f"{camera_id}.jpg"), annotation)

    pass_count = sum(row["status"] == "pass" for row in results.values())
    payload = {
        "schemaVersion": 2,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "type": "calibration-validation",
        "modifiesCalibration": False,
        "passThresholdRmsPx": args.pass_rms_px,
        "cameraCount": len(results),
        "passCameraCount": pass_count,
        "status": "pass" if results and pass_count == len(results) else "fail",
        "cameras": results,
    }
    output = args.output or args.calibration.parent / "validation.json"
    write_json(output, payload)
    print(f"Wrote: {output.resolve()}")
    for camera_id, result in results.items():
        rms = result.get("rmsReprojectionErrorPx")
        rms_text = "n/a" if rms is None else f"{rms:.3f} px"
        print(f"{camera_id}: {result['status'].upper()} ({rms_text})")
    # A completed validation can legitimately fail its quality policy.  Keep
    # that result in JSON instead of turning it into a process/transport error.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
