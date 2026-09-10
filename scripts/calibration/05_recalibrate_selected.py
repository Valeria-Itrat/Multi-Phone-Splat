#!/usr/bin/env python3
"""Create an immutable derived profile after recalibrating selected cameras."""

from __future__ import annotations

import argparse
import shutil
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np
from scipy.spatial.transform import Rotation

from common import detect_apriltags, load_json, make_apriltag_detector, pose_json, tag_object_points, write_json


def project_tag(camera_from_tag0, tag0_from_tag, local_points, matrix, distortion):
    points = (tag0_from_tag[:3, :3] @ local_points.T).T + tag0_from_tag[:3, 3]
    projected, _ = cv2.projectPoints(
        points, cv2.Rodrigues(camera_from_tag0[:3, :3])[0], camera_from_tag0[:3, 3], matrix, distortion
    )
    return points, projected.reshape(-1, 2)


def validate_saved_camera(image_path, calibration, camera, tags, detector, default_size_m, pass_rms_px):
    matrix = np.asarray(calibration["cameraMatrix"], np.float64)
    distortion = np.asarray(calibration["distortionCoefficients"], np.float64)
    camera_from_tag0 = np.asarray(camera["matrix4x4"], np.float64)
    errors, seen = [], []
    for detection in detect_apriltags(detector, image_path):
        known = tags.get(str(detection["tagId"]))
        if not known:
            continue
        local_points = tag_object_points(float(known.get("sizeM", default_size_m)))
        _points, projected = project_tag(
            camera_from_tag0, np.asarray(known["matrix4x4"], np.float64), local_points, matrix, distortion
        )
        errors.extend(np.linalg.norm(projected - detection["corners"], axis=1).tolist())
        seen.append(detection["tagId"])
    rms = float(np.sqrt(np.mean(np.square(errors)))) if errors else None
    return {
        "status": "pass" if rms is not None and rms <= pass_rms_px else "fail",
        "mappedTagIds": sorted(set(seen)), "rmsReprojectionErrorPx": rms,
    }


def solve_camera(image_path, calibration, previous, tags, detector, default_size_m, args):
    matrix = np.asarray(calibration["cameraMatrix"], np.float64)
    distortion = np.asarray(calibration["distortionCoefficients"], np.float64)
    object_rows, image_rows, corner_tags, detected = [], [], [], []
    for detection in detect_apriltags(detector, image_path):
        known = tags.get(str(detection["tagId"]))
        if not known or known.get("status") != "ready":
            continue
        local_points = tag_object_points(float(known.get("sizeM", default_size_m)))
        points, _projected = project_tag(
            np.eye(4), np.asarray(known["matrix4x4"], np.float64), local_points, matrix, distortion
        )
        object_rows.extend(points)
        image_rows.extend(detection["corners"])
        corner_tags.extend([detection["tagId"]] * 4)
        detected.append(detection["tagId"])
    if len(set(detected)) < args.min_tags:
        return {"status": "rejected", "failure": f"requires at least {args.min_tags} ready mapped tags", "detectedTagIds": sorted(set(detected))}
    object_points = np.asarray(object_rows, np.float64)
    image_points = np.asarray(image_rows, np.float64)
    ok, rvec, tvec, inliers = cv2.solvePnPRansac(
        object_points, image_points, matrix, distortion, iterationsCount=1000,
        reprojectionError=args.ransac_px, confidence=0.999, flags=cv2.SOLVEPNP_SQPNP,
    )
    if not ok or inliers is None:
        return {"status": "rejected", "failure": "robust PnP failed", "detectedTagIds": sorted(set(detected))}
    indices = inliers.reshape(-1)
    inlier_tags = sorted(set(corner_tags[index] for index in indices))
    if len(indices) < args.min_inlier_corners or len(inlier_tags) < args.min_tags:
        return {"status": "rejected", "failure": "insufficient multi-tag RANSAC support", "detectedTagIds": sorted(set(detected)), "inlierTagIds": inlier_tags, "inlierCornerCount": len(indices)}
    rvec, tvec = cv2.solvePnPRefineLM(object_points[indices], image_points[indices], matrix, distortion, rvec, tvec)
    projected, _ = cv2.projectPoints(object_points[indices], rvec, tvec, matrix, distortion)
    errors = np.linalg.norm(projected.reshape(-1, 2) - image_points[indices], axis=1)
    rms = float(np.sqrt(np.mean(errors ** 2)))
    ratio = len(indices) / len(object_points)
    transform = np.eye(4, dtype=np.float64)
    transform[:3, :3] = cv2.Rodrigues(rvec)[0]
    transform[:3, 3] = tvec.reshape(3)
    previous_transform = np.asarray(previous["matrix4x4"], np.float64)
    delta = transform @ np.linalg.inv(previous_transform)
    result = {
        "status": "ready" if rms <= args.max_rms_px and ratio >= args.min_inlier_ratio else "rejected",
        "detectedTagIds": sorted(set(detected)), "usedTagIds": inlier_tags,
        "totalCornerCount": len(object_points), "inlierCornerCount": len(indices), "inlierRatio": ratio,
        "rmsReprojectionErrorPx": rms, "maximumReprojectionErrorPx": float(np.max(errors)),
        "positionDeltaM": float(np.linalg.norm(transform[:3, 3] - previous_transform[:3, 3])),
        "rotationDeltaDeg": float(np.degrees(Rotation.from_matrix(delta[:3, :3]).magnitude())),
        **pose_json(transform),
    }
    if result["status"] != "ready":
        result["failure"] = "pose did not pass RMS/inlier policy"
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--calibration", type=Path, required=True)
    parser.add_argument("--image-set", type=Path, required=True)
    parser.add_argument("--camera-id", action="append", required=True, dest="camera_ids")
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--session-id", required=True)
    parser.add_argument("--min-tags", type=int, default=2)
    parser.add_argument("--min-inlier-corners", type=int, default=8)
    parser.add_argument("--min-inlier-ratio", type=float, default=0.65)
    parser.add_argument("--ransac-px", type=float, default=3.0)
    parser.add_argument("--max-rms-px", type=float, default=2.0)
    parser.add_argument("--stationary-pass-rms-px", type=float, default=2.0)
    args = parser.parse_args()

    created_at = datetime.now(timezone.utc).isoformat()
    summary_path = args.calibration.resolve()
    summary = load_json(summary_path)
    intrinsics_path = Path(summary["outputs"]["intrinsics"]).resolve()
    extrinsics_path = Path(summary["outputs"]["extrinsics"]).resolve()
    tag_map_path = Path(summary["outputs"]["aprilTagMap"]).resolve()
    intrinsics_document = load_json(intrinsics_path)
    extrinsics = load_json(extrinsics_path)
    tag_map = load_json(tag_map_path)
    manifest = load_json(args.image_set.resolve())
    images = {str(item["cameraId"]): Path(item["imagePath"]).resolve() for item in manifest.get("images", [])}
    selected = list(dict.fromkeys(map(str, args.camera_ids)))
    unknown = sorted(set(selected) - set(extrinsics.get("cameras", {})))
    if unknown:
        raise ValueError(f"Unknown calibrated cameras: {', '.join(unknown)}")
    missing = sorted(set(extrinsics.get("cameras", {})) - set(images))
    if missing:
        raise ValueError(f"Fresh array capture is missing cameras: {', '.join(missing)}")
    _dictionary_name, detector = make_apriltag_detector(tag_map["family"])
    default_size_m = float(tag_map["tagSizeM"])

    camera_results, stationary = {}, {}
    for camera_id, previous in extrinsics["cameras"].items():
        calibration = intrinsics_document["cameras"].get(camera_id, {})
        if camera_id in selected:
            camera_results[camera_id] = solve_camera(images[camera_id], calibration, previous, tag_map["tags"], detector, default_size_m, args)
        else:
            stationary[camera_id] = validate_saved_camera(images[camera_id], calibration, previous, tag_map["tags"], detector, default_size_m, args.stationary_pass_rms_px)
            camera_results[camera_id] = {"status": "retained", "poseSource": "base-profile", **pose_json(np.asarray(previous["matrix4x4"], np.float64))}

    stationary_passes = sum(row["status"] == "pass" for row in stationary.values())
    stationary_required = max(1, int(np.ceil(len(stationary) * 0.5))) if stationary else 0
    selected_ready = all(camera_results[camera_id]["status"] == "ready" for camera_id in selected)
    status = "ready" if selected_ready and stationary_passes >= stationary_required else "rejected"
    output_dir = args.output_dir.resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    result_path = output_dir / "recalibration-result.json"
    result = {
        "schemaVersion": 2, "type": "selected-camera-recalibration", "createdAt": created_at,
        "status": status, "baseSessionId": summary["sessionId"], "sessionId": args.session_id,
        "selectedCameraIds": selected, "retainedCameraIds": sorted(set(camera_results) - set(selected)),
        "stationaryValidation": {"requiredPassCount": stationary_required, "passCount": stationary_passes, "cameras": stationary},
        "cameras": camera_results, "imageSetPath": str(args.image_set.resolve()),
    }
    write_json(result_path, result)
    if status != "ready":
        print(f"Wrote rejected result: {result_path}")
        return 2

    derived_intrinsics = output_dir / "intrinsics.json"
    derived_tags = output_dir / "apriltag-map.json"
    derived_extrinsics = output_dir / "extrinsics.json"
    derived_summary = output_dir / "calibration-summary.json"
    shutil.copy2(intrinsics_path, derived_intrinsics)
    shutil.copy2(tag_map_path, derived_tags)
    updated_extrinsics = {**extrinsics, "sessionId": args.session_id, "updatedAt": created_at, "derivedFrom": {"type": "selected-camera-recalibration", "baseSessionId": summary["sessionId"], "selectedCameraIds": selected, "result": str(result_path)}}
    updated_extrinsics["cameras"] = {**extrinsics["cameras"]}
    for camera_id in selected:
        solved = camera_results[camera_id]
        updated_extrinsics["cameras"][camera_id] = {**extrinsics["cameras"][camera_id], "solved": True, "status": "ready", "poseSource": "selected-camera-recalibration", "matrix4x4": solved["matrix4x4"], "rotation3x3": solved["rotation3x3"], "translationM": solved["translationM"], "recalibration": {"createdAt": created_at, "baseSessionId": summary["sessionId"], "rmsReprojectionErrorPx": solved["rmsReprojectionErrorPx"], "usedTagIds": solved["usedTagIds"]}}
    write_json(derived_extrinsics, updated_extrinsics)
    outputs = {"intrinsics": str(derived_intrinsics), "extrinsics": str(derived_extrinsics), "aprilTagMap": str(derived_tags), "summary": str(derived_summary)}
    write_json(derived_summary, {**summary, "sessionId": args.session_id, "createdAt": created_at, "updatedAt": created_at, "status": "ready", "derivedFrom": updated_extrinsics["derivedFrom"], "outputs": outputs})
    print(f"Wrote derived calibration: {derived_summary}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
