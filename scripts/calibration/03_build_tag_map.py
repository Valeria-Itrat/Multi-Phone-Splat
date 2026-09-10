#!/usr/bin/env python3
"""Build the fixed AprilTag map without refining ChArUco camera extrinsics."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.spatial.transform import Rotation

from common import (
    default_output_dir,
    detect_apriltags,
    load_json,
    make_apriltag_detector,
    matrix_from_pose,
    pose_json,
    robust_average_transforms,
    session_image_observations,
    tag_object_points,
    transform_spread,
    reprojection_errors,
    write_json,
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--intrinsics", type=Path)
    parser.add_argument("--extrinsics", type=Path)
    parser.add_argument(
        "--image-set",
        type=Path,
        help="Optional tag-only JSON manifest with images[{cameraId,imagePath}]",
    )
    parser.add_argument("--april-tag-family", default="36H11")
    parser.add_argument("--april-tag-size-m", type=float, default=0.16)
    parser.add_argument("--tag-size-override", action="append", default=[], metavar="ID:METERS")
    parser.add_argument("--reference-tag", type=int, default=0)
    parser.add_argument("--min-corners", type=int, default=8)
    parser.add_argument("--max-tag-translation-m", type=float, default=0.04)
    parser.add_argument("--max-tag-rotation-deg", type=float, default=4.0)
    parser.add_argument("--ready-tag-reprojection-rms-px", type=float, default=2.0)
    parser.add_argument("--ready-tag-max-observation-rms-px", type=float, default=3.0)
    parser.add_argument("--output-dir", type=Path)
    args = parser.parse_args()

    session_path = args.session.resolve()
    output_dir = (args.output_dir or default_output_dir(session_path)).resolve()
    intrinsics_path = (args.intrinsics or output_dir / "intrinsics.json").resolve()
    extrinsics_path = (args.extrinsics or output_dir / "extrinsics-camera-frame.json").resolve()
    intrinsics = load_json(intrinsics_path)["cameras"]
    extrinsics = load_json(extrinsics_path)
    board_pose_quality = extrinsics.get("boardPoseQuality", [])
    session = load_json(session_path)
    if args.image_set:
        manifest = load_json(args.image_set.resolve())
        observations = [
            {
                "cameraId": str(item["cameraId"]),
                "path": str(Path(item["imagePath"]).resolve()),
                "poseIndex": int(item.get("poseIndex", index)),
            }
            for index, item in enumerate(manifest.get("images", []))
        ]
    else:
        _session, observations = session_image_observations(session_path)
    dictionary_name, detector = make_apriltag_detector(args.april_tag_family)
    tag_sizes = {}
    for value in args.tag_size_override:
        tag_id, separator, size = value.partition(":")
        if not separator or not tag_id.isdigit() or float(size) <= 0:
            raise ValueError(f"Invalid tag size override: {value}; expected ID:METERS")
        tag_sizes[int(tag_id)] = float(size)

    tag_observations: dict[int, list[np.ndarray]] = {}
    tag_sources: dict[int, list[dict]] = {}
    for row in observations:
        camera_id = row["cameraId"]
        calibration = intrinsics.get(camera_id, {})
        camera = extrinsics["cameras"].get(camera_id, {})
        if not calibration.get("solved") or not camera.get("solved"):
            continue
        matrix = np.asarray(calibration["cameraMatrix"], dtype=np.float64)
        distortion = np.asarray(calibration["distortionCoefficients"], dtype=np.float64)
        camera_from_reference = np.asarray(camera["matrix4x4"], dtype=np.float64)
        for detection in detect_apriltags(detector, Path(row["path"])):
            ok, rvec, tvec = cv2.solvePnP(
                tag_object_points(tag_sizes.get(detection["tagId"], args.april_tag_size_m)),
                detection["corners"],
                matrix,
                distortion,
                flags=cv2.SOLVEPNP_IPPE_SQUARE,
            )
            if not ok:
                continue
            camera_from_tag = matrix_from_pose(rvec, tvec)
            reference_from_tag = np.linalg.inv(camera_from_reference) @ camera_from_tag
            tag_id = detection["tagId"]
            tag_observations.setdefault(tag_id, []).append(reference_from_tag)
            tag_sources.setdefault(tag_id, []).append({
                "cameraId": camera_id,
                "poseIndex": int(row["poseIndex"]),
                "cameraFromReference": camera_from_reference,
                "cameraMatrix": matrix,
                "distortion": distortion,
                "corners": np.asarray(detection["corners"], dtype=np.float64),
                "sizeM": tag_sizes.get(tag_id, args.april_tag_size_m),
            })

    if not tag_observations:
        raise ValueError("No AprilTags were observed in the transferred image set")
    tags_in_camera_frame = {}
    for tag_id, transforms in sorted(tag_observations.items()):
        center, _initial_inliers, _initial_rejected = robust_average_transforms(
            transforms,
            max_translation_m=args.max_tag_translation_m,
            max_rotation_deg=args.max_tag_rotation_deg,
        )
        all_sources = tag_sources[tag_id]
        accepted_sources = list(all_sources)
        initial_center = center.copy()

        def encode_pose(transform):
            return np.concatenate([
                Rotation.from_matrix(transform[:3, :3]).as_rotvec(), transform[:3, 3]
            ])

        def decode_pose(values):
            transform = np.eye(4, dtype=np.float64)
            transform[:3, :3] = Rotation.from_rotvec(values[:3]).as_matrix()
            transform[:3, 3] = values[3:6]
            return transform

        def tag_corner_residuals(values):
            reference_from_tag = decode_pose(values)
            residual_rows = []
            for source in accepted_sources:
                camera_from_tag = source["cameraFromReference"] @ reference_from_tag
                projected, _ = cv2.projectPoints(
                    tag_object_points(source["sizeM"]),
                    cv2.Rodrigues(camera_from_tag[:3, :3])[0],
                    camera_from_tag[:3, 3],
                    source["cameraMatrix"], source["distortion"],
                )
                residual_rows.append((projected.reshape(4, 2) - source["corners"]).reshape(-1))
            return np.concatenate(residual_rows)

        initial_pixel_residuals = tag_corner_residuals(encode_pose(initial_center))
        optimization = least_squares(
            tag_corner_residuals, encode_pose(initial_center),
            loss="soft_l1", f_scale=1.5, x_scale="jac", max_nfev=200,
        )
        center = decode_pose(optimization.x)

        def source_reprojection_rows(sources, transform):
            rows = []
            for source in sources:
                camera_from_tag = source["cameraFromReference"] @ transform
                errors = reprojection_errors(
                    tag_object_points(source["sizeM"]), source["corners"], camera_from_tag,
                    source["cameraMatrix"], source["distortion"],
                )
                rows.append({
                    "cameraId": source["cameraId"],
                    "poseIndex": source["poseIndex"],
                    "rmsPx": float(np.sqrt(np.mean(errors ** 2))),
                    "maxPx": float(np.max(errors)),
                })
            return rows

        first_pass_rows = source_reprojection_rows(all_sources, center)
        inliers = [
            index for index, row in enumerate(first_pass_rows)
            if row["rmsPx"] <= args.ready_tag_max_observation_rms_px
        ]
        rejected = [index for index in range(len(all_sources)) if index not in inliers]
        # Refit after pixel-domain rejection. If every observation is poor, keep
        # the robust all-observation result for diagnostics and mark provisional.
        if inliers and len(inliers) < len(all_sources):
            accepted_sources = [all_sources[index] for index in inliers]
            optimization = least_squares(
                tag_corner_residuals, encode_pose(center),
                loss="soft_l1", f_scale=1.5, x_scale="jac", max_nfev=200,
            )
            center = decode_pose(optimization.x)
        elif not inliers:
            inliers = list(range(len(all_sources)))
            rejected = []
        final_pixel_residuals = tag_corner_residuals(optimization.x)
        seen_by = sorted({row["cameraId"] for row in accepted_sources})
        spread = transform_spread([transforms[index] for index in inliers], center)
        reprojection_rows = source_reprojection_rows(accepted_sources, center)
        rejected_rows = [
            {**first_pass_rows[index], "accepted": False}
            for index in rejected
        ]
        reprojection_rows = [{**row, "accepted": True} for row in reprojection_rows]
        all_reprojection = np.asarray([row["rmsPx"] for row in reprojection_rows], dtype=np.float64)
        map_reprojection_rms = float(np.sqrt(np.mean(all_reprojection ** 2)))
        max_observation_reprojection_rms = float(np.max(all_reprojection))
        ready = (
            len(inliers) >= 2
            and len(seen_by) >= 2
            and bool(optimization.success)
            and map_reprojection_rms <= args.ready_tag_reprojection_rms_px
            and max_observation_reprojection_rms <= args.ready_tag_max_observation_rms_px
        )
        tags_in_camera_frame[tag_id] = {
            "transform": center,
            "status": "ready" if ready else "provisional",
            "observations": len(inliers),
            "rawObservations": len(transforms),
            "rejectedObservations": len(rejected),
            "seenBy": seen_by,
            "poseIndices": sorted({row["poseIndex"] for row in accepted_sources}),
            "bundleAdjustment": {
                "method": "fixed-camera-apriltag-corner-bundle-adjustment",
                "success": bool(optimization.success),
                "evaluations": int(optimization.nfev),
                "initialRmsPx": float(np.sqrt(np.mean(np.sum(initial_pixel_residuals.reshape(-1, 2) ** 2, axis=1)))),
                "finalRmsPx": float(np.sqrt(np.mean(np.sum(final_pixel_residuals.reshape(-1, 2) ** 2, axis=1)))),
            },
            "mapReprojectionRmsPx": map_reprojection_rms,
            "maximumObservationReprojectionRmsPx": max_observation_reprojection_rms,
            "observationReprojection": reprojection_rows,
            "rejectedObservationReprojection": rejected_rows,
            **spread,
        }

    requested_reference_tag = args.reference_tag
    ready_ids = [tag_id for tag_id, info in tags_in_camera_frame.items() if info["status"] == "ready"]
    eligible_ids = ready_ids or list(tags_in_camera_frame)
    reference_tag = requested_reference_tag if requested_reference_tag in eligible_ids else max(
        eligible_ids,
        key=lambda tag_id: (
            len(tags_in_camera_frame[tag_id]["seenBy"]),
            tags_in_camera_frame[tag_id]["observations"],
            -tag_id,
        ),
    )

    reference_from_tag0 = tags_in_camera_frame[reference_tag]["transform"]
    tag0_from_reference = np.linalg.inv(reference_from_tag0)

    # This is only a coordinate-frame change. Relative camera poses are untouched.
    cameras = {}
    for camera_id, camera in extrinsics["cameras"].items():
        if not camera.get("solved"):
            cameras[camera_id] = {"solved": False, "status": "disconnected"}
            continue
        camera_from_reference = np.asarray(camera["matrix4x4"], dtype=np.float64)
        camera_from_tag0 = camera_from_reference @ reference_from_tag0
        cameras[camera_id] = {
            "solved": True,
            "status": "ready",
            **pose_json(camera_from_tag0),
        }

    tags = {}
    for tag_id, info in tags_in_camera_frame.items():
        tag0_from_tag = tag0_from_reference @ info["transform"]
        tags[str(tag_id)] = {
            "id": tag_id,
            "sizeM": tag_sizes.get(tag_id, args.april_tag_size_m),
            "status": info["status"],
            "observations": info["observations"],
            "rawObservations": info["rawObservations"],
            "rejectedObservations": info["rejectedObservations"],
            "seenBy": info["seenBy"],
            "poseIndices": info["poseIndices"],
            "translationRmsM": info["translationRmsM"],
            "rotationRmsDeg": info["rotationRmsDeg"],
            "translationMaxM": info["translationMaxM"],
            "rotationMaxDeg": info["rotationMaxDeg"],
            "mapReprojectionRmsPx": info["mapReprojectionRmsPx"],
            "maximumObservationReprojectionRmsPx": info["maximumObservationReprojectionRmsPx"],
            "observationReprojection": info["observationReprojection"],
            "rejectedObservationReprojection": info["rejectedObservationReprojection"],
            "bundleAdjustment": info["bundleAdjustment"],
            **pose_json(tag0_from_tag),
        }

    final_extrinsics_path = output_dir / "extrinsics.json"
    tag_map_path = output_dir / "apriltag-map.json"
    summary_path = output_dir / "calibration-summary.json"
    write_json(final_extrinsics_path, {
        "schemaVersion": 2,
        "sessionId": session["id"],
        "initialReferenceCameraId": extrinsics["referenceCameraId"],
        "referenceTagId": reference_tag,
        "requestedReferenceTagId": requested_reference_tag,
        "referenceTagFallback": reference_tag != requested_reference_tag,
        "coordinateFrame": f"apriltag:{reference_tag}",
        "poseConvention": "cameraFromReferenceTag",
        "connected": extrinsics["connected"],
        "cameras": cameras,
    })
    write_json(tag_map_path, {
        "schemaVersion": 2,
        "sessionId": session["id"],
        "family": dictionary_name,
        "tagSizeM": args.april_tag_size_m,
        "tagSizeOverridesM": {str(tag_id): size for tag_id, size in sorted(tag_sizes.items())},
        "referenceTagId": reference_tag,
        "requestedReferenceTagId": requested_reference_tag,
        "referenceTagFallback": reference_tag != requested_reference_tag,
        "coordinateFrame": f"apriltag:{reference_tag}",
        "poseConvention": "referenceTagFromTag",
        "tagCount": len(tags),
        "tags": tags,
    })
    write_json(summary_path, {
        "schemaVersion": 2,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "sessionId": session["id"],
        "status": "ready" if extrinsics["connected"] and tags[str(reference_tag)]["status"] == "ready" else "provisional",
        "referenceTagMapped": tags[str(reference_tag)]["status"] == "ready",
        "referenceTagId": reference_tag,
        "requestedReferenceTagId": requested_reference_tag,
        "referenceTagFallback": reference_tag != requested_reference_tag,
        "coordinateFrame": f"apriltag:{reference_tag}",
        "intrinsicsSolved": sum(bool(item.get("solved")) for item in intrinsics.values()),
        "extrinsicsSolved": sum(bool(item.get("solved")) for item in cameras.values()),
        "aprilTagsMapped": len(tags),
        "aprilTagsReady": sum(item.get("status") == "ready" for item in tags.values()),
        "cameraQuality": {
            camera_id: {
                "validViews": int(intrinsics.get(camera_id, {}).get("validViews", 0)),
                "rmsReprojectionErrorPx": intrinsics.get(camera_id, {}).get("rmsReprojectionErrorPx"),
                "intrinsicsStatus": intrinsics.get(camera_id, {}).get("status", "unavailable"),
                "extrinsicsStatus": camera.get("status", "unavailable"),
                **({
                    "acceptedBoardPoses": sum(
                        row.get("cameraId") == camera_id and bool(row.get("accepted"))
                        for row in board_pose_quality
                    ),
                    "rejectedBoardPoses": sum(
                        row.get("cameraId") == camera_id and not bool(row.get("accepted"))
                        for row in board_pose_quality
                    ),
                } if board_pose_quality else {}),
            }
            for camera_id, camera in cameras.items()
        },
        "outputs": {
            "intrinsics": str(intrinsics_path),
            "extrinsicsCameraFrame": str(extrinsics_path),
            "extrinsics": str(final_extrinsics_path),
            "aprilTagMap": str(tag_map_path),
            "summary": str(summary_path),
        },
        "tagMapImageSet": str(args.image_set.resolve()) if args.image_set else None,
    })
    print(f"Wrote: {tag_map_path}")
    print(f"Wrote: {final_extrinsics_path}")
    print(f"Mapped tags: {len(tags)}")
    if reference_tag != requested_reference_tag:
        reason = "absent" if requested_reference_tag not in tags_in_camera_frame else "not quality-ready"
        print(f"Reference tag {requested_reference_tag} was {reason}; selected tag {reference_tag} by robust multicamera support")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
