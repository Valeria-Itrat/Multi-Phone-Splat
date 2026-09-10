#!/usr/bin/env python3
"""Estimate rig extrinsics from ChArUco only; AprilTags do not participate."""

from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.sparse import lil_matrix
from scipy.spatial.transform import Rotation

from common import (
    default_output_dir,
    filter_observations_by_selection,
    load_json,
    matrix_from_pose,
    pose_json,
    reprojection_errors,
    robust_average_transforms,
    selected_charuco_observations,
    transform_spread,
    write_json,
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--intrinsics", type=Path)
    parser.add_argument("--reference-camera")
    parser.add_argument("--min-corners", type=int, default=8)
    parser.add_argument("--selection", type=Path)
    parser.add_argument("--max-pnp-rms-px", type=float, default=2.0)
    parser.add_argument("--max-pair-translation-m", type=float, default=0.05)
    parser.add_argument("--max-pair-rotation-deg", type=float, default=5.0)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    session_path = args.session.resolve()
    output_dir = default_output_dir(session_path)
    intrinsics = load_json((args.intrinsics or output_dir / "intrinsics.json").resolve())["cameras"]
    session, board, observations = selected_charuco_observations(
        session_path, max(4, args.min_corners)
    )
    observations, selection = filter_observations_by_selection(observations, args.selection)
    chessboard = np.asarray(board.getChessboardCorners(), dtype=np.float64)

    board_poses: dict[tuple[int, str], np.ndarray] = {}
    accepted_observations = []
    pnp_quality = []
    for row in observations:
        calibration = intrinsics.get(row["cameraId"], {})
        if not calibration.get("solved"):
            continue
        ids = np.asarray(row["charucoIds"], dtype=np.int32).reshape(-1)
        object_points = chessboard[ids]
        image_points = np.asarray(row["charucoCorners"], dtype=np.float64)
        matrix = np.asarray(calibration["cameraMatrix"], dtype=np.float64)
        distortion = np.asarray(calibration["distortionCoefficients"], dtype=np.float64)
        ok, rvec, tvec = cv2.solvePnP(
            object_points, image_points, matrix, distortion, flags=cv2.SOLVEPNP_SQPNP
        )
        if not ok:
            continue
        rvec, tvec = cv2.solvePnPRefineLM(
            object_points, image_points, matrix, distortion, rvec, tvec
        )
        transform = matrix_from_pose(rvec, tvec)  # cameraFromBoard
        errors = reprojection_errors(object_points, image_points, transform, matrix, distortion)
        rms = float(np.sqrt(np.mean(errors ** 2)))
        accepted = rms <= args.max_pnp_rms_px
        pnp_quality.append({
            "cameraId": row["cameraId"],
            "poseIndex": int(row["poseIndex"]),
            "rmsReprojectionErrorPx": rms,
            "accepted": accepted,
        })
        if accepted:
            board_poses[(int(row["poseIndex"]), row["cameraId"])] = transform
            accepted_observations.append({
                "cameraId": row["cameraId"],
                "poseIndex": int(row["poseIndex"]),
                "objectPoints": object_points,
                "imagePoints": image_points,
                "cameraMatrix": matrix,
                "distortion": distortion,
            })

    camera_ids = [camera["id"] for camera in session["cameras"]]
    reference = args.reference_camera or session["board"].get("referenceCameraId") or camera_ids[0]
    edges = {}
    pose_indices = sorted({pose for pose, _camera in board_poses})
    for i, left in enumerate(camera_ids):
        for right in camera_ids[i + 1:]:
            transforms = []
            shared = []
            for pose_index in pose_indices:
                left_pose = board_poses.get((pose_index, left))
                right_pose = board_poses.get((pose_index, right))
                if left_pose is None or right_pose is None:
                    continue
                transforms.append(right_pose @ np.linalg.inv(left_pose))  # rightFromLeft
                shared.append(pose_index)
            if transforms:
                center, inliers, rejected = robust_average_transforms(
                    transforms,
                    max_translation_m=args.max_pair_translation_m,
                    max_rotation_deg=args.max_pair_rotation_deg,
                )
                edges[(left, right)] = {
                    "transform": center,
                    "sharedPoseIndices": [shared[index] for index in inliers],
                    "rejectedPoseIndices": [shared[index] for index in rejected],
                    "rawSharedPoses": len(shared),
                    **transform_spread([transforms[index] for index in inliers], center),
                }

    camera_from_reference = {reference: np.eye(4, dtype=np.float64)}
    tree = []
    while True:
        candidates = []
        for (left, right), edge in edges.items():
            count = len(edge["sharedPoseIndices"])
            if left in camera_from_reference and right not in camera_from_reference:
                candidates.append((count, left, right, edge["transform"]))
            elif right in camera_from_reference and left not in camera_from_reference:
                candidates.append((count, right, left, np.linalg.inv(edge["transform"])))
        if not candidates:
            break
        count, parent, child, child_from_parent = max(candidates, key=lambda value: value[0])
        camera_from_reference[child] = child_from_parent @ camera_from_reference[parent]
        tree.append({"parent": parent, "child": child, "sharedPoses": count})

    # Refine all camera poses jointly from every robust ChArUco edge. AprilTags
    # are deliberately absent: they define the later world frame, not the rig.
    variable_ids = [camera_id for camera_id in camera_ids if camera_id != reference and camera_id in camera_from_reference]
    if variable_ids:
        def pack(poses):
            values = []
            for camera_id in variable_ids:
                pose = poses[camera_id]
                values.extend(Rotation.from_matrix(pose[:3, :3]).as_rotvec())
                values.extend(pose[:3, 3])
            return np.asarray(values)

        def unpack(values):
            poses = {reference: np.eye(4, dtype=np.float64)}
            for offset, camera_id in enumerate(variable_ids):
                start = offset * 6
                pose = np.eye(4, dtype=np.float64)
                pose[:3, :3] = Rotation.from_rotvec(values[start:start + 3]).as_matrix()
                pose[:3, 3] = values[start + 3:start + 6]
                poses[camera_id] = pose
            return poses

        def residuals(values):
            poses = unpack(values)
            result = []
            for (left, right), edge in edges.items():
                if left not in poses or right not in poses:
                    continue
                predicted = poses[right] @ np.linalg.inv(poses[left])
                delta = edge["transform"] @ np.linalg.inv(predicted)
                weight = np.sqrt(max(1, len(edge["sharedPoseIndices"])))
                result.extend((Rotation.from_matrix(delta[:3, :3]).as_rotvec() / np.radians(2.0) * weight).tolist())
                result.extend((delta[:3, 3] / 0.02 * weight).tolist())
            return np.asarray(result)

        optimized = least_squares(residuals, pack(camera_from_reference), loss="huber", f_scale=1.0, max_nfev=300)
        camera_from_reference = unpack(optimized.x)
        optimization_report = {
            "method": "robust-global-charuco-pose-graph",
            "success": bool(optimized.success),
            "cost": float(optimized.cost),
            "evaluations": int(optimized.nfev),
        }
    else:
        optimization_report = {"method": "robust-global-charuco-pose-graph", "success": False, "reason": "no_connected_variables"}

    # Full ChArUco bundle adjustment. The pose graph above is only the robust
    # initializer; this stage minimizes the actual detected corner residuals.
    # Intrinsics/distortion remain fixed and AprilTags never participate.
    usable_observations = [
        row for row in accepted_observations if row["cameraId"] in camera_from_reference
    ]
    ba_pose_ids = sorted({row["poseIndex"] for row in usable_observations})
    initial_board_from_reference = {}
    for pose_id in ba_pose_ids:
        candidates = [
            np.linalg.inv(camera_from_reference[camera_id]) @ camera_from_board
            for (candidate_pose, camera_id), camera_from_board in board_poses.items()
            if candidate_pose == pose_id and camera_id in camera_from_reference
        ]
        center, _inliers, _rejected = robust_average_transforms(
            candidates, max_translation_m=0.08, max_rotation_deg=8.0
        )
        initial_board_from_reference[pose_id] = center

    camera_variable_ids = [
        camera_id for camera_id in camera_ids
        if camera_id != reference and camera_id in camera_from_reference
    ]
    camera_offsets = {camera_id: index * 6 for index, camera_id in enumerate(camera_variable_ids)}
    pose_base = len(camera_variable_ids) * 6
    pose_offsets = {pose_id: pose_base + index * 6 for index, pose_id in enumerate(ba_pose_ids)}

    def encode_pose(transform):
        return np.concatenate([
            Rotation.from_matrix(transform[:3, :3]).as_rotvec(), transform[:3, 3]
        ])

    def decode_pose(values):
        transform = np.eye(4, dtype=np.float64)
        transform[:3, :3] = Rotation.from_rotvec(values[:3]).as_matrix()
        transform[:3, 3] = values[3:6]
        return transform

    initial_values = []
    for camera_id in camera_variable_ids:
        initial_values.extend(encode_pose(camera_from_reference[camera_id]))
    for pose_id in ba_pose_ids:
        initial_values.extend(encode_pose(initial_board_from_reference[pose_id]))
    initial_values = np.asarray(initial_values, dtype=np.float64)

    def unpack_bundle(values):
        cameras_bundle = {reference: np.eye(4, dtype=np.float64)}
        for camera_id, offset in camera_offsets.items():
            cameras_bundle[camera_id] = decode_pose(values[offset:offset + 6])
        boards_bundle = {
            pose_id: decode_pose(values[offset:offset + 6])
            for pose_id, offset in pose_offsets.items()
        }
        return cameras_bundle, boards_bundle

    def bundle_residuals(values, per_observation=False):
        cameras_bundle, boards_bundle = unpack_bundle(values)
        rows = []
        for observation in usable_observations:
            camera_from_board = (
                cameras_bundle[observation["cameraId"]]
                @ boards_bundle[observation["poseIndex"]]
            )
            projected, _ = cv2.projectPoints(
                observation["objectPoints"],
                cv2.Rodrigues(camera_from_board[:3, :3])[0],
                camera_from_board[:3, 3],
                observation["cameraMatrix"],
                observation["distortion"],
            )
            residual = projected.reshape(-1, 2) - observation["imagePoints"]
            rows.append(residual.reshape(-1))
        return rows if per_observation else np.concatenate(rows)

    bundle_report = {"method": "global-charuco-corner-bundle-adjustment", "success": False}
    if len(initial_values) and usable_observations:
        residual_count = sum(len(row["imagePoints"]) * 2 for row in usable_observations)
        sparsity = lil_matrix((residual_count, len(initial_values)), dtype=np.int8)
        residual_offset = 0
        for observation in usable_observations:
            count = len(observation["imagePoints"]) * 2
            camera_offset = camera_offsets.get(observation["cameraId"])
            if camera_offset is not None:
                sparsity[residual_offset:residual_offset + count, camera_offset:camera_offset + 6] = 1
            pose_offset = pose_offsets[observation["poseIndex"]]
            sparsity[residual_offset:residual_offset + count, pose_offset:pose_offset + 6] = 1
            residual_offset += count
        initial_residuals = bundle_residuals(initial_values)
        bundle = least_squares(
            bundle_residuals, initial_values, jac_sparsity=sparsity.tocsr(),
            loss="soft_l1", f_scale=1.5, x_scale="jac", max_nfev=250,
        )
        final_residuals = bundle_residuals(bundle.x)
        camera_from_reference, _optimized_boards = unpack_bundle(bundle.x)
        per_camera_errors = {camera_id: [] for camera_id in camera_from_reference}
        for observation, values in zip(usable_observations, bundle_residuals(bundle.x, per_observation=True)):
            per_camera_errors[observation["cameraId"]].extend(np.asarray(values).reshape(-1, 2).tolist())
        camera_bundle_rms = {
            camera_id: float(np.sqrt(np.mean(np.sum(np.square(np.asarray(values)), axis=1))))
            for camera_id, values in per_camera_errors.items() if values
        }
        bundle_report = {
            "method": "global-charuco-corner-bundle-adjustment",
            "success": bool(bundle.success),
            "message": str(bundle.message),
            "evaluations": int(bundle.nfev),
            "observationCount": len(usable_observations),
            "boardPoseCount": len(ba_pose_ids),
            "cornerCount": int(sum(len(row["imagePoints"]) for row in usable_observations)),
            "initialRmsPx": float(np.sqrt(np.mean(np.sum(initial_residuals.reshape(-1, 2) ** 2, axis=1)))),
            "finalRmsPx": float(np.sqrt(np.mean(np.sum(final_residuals.reshape(-1, 2) ** 2, axis=1)))),
            "cameraRmsPx": camera_bundle_rms,
        }
    else:
        camera_bundle_rms = {}
        bundle_report["reason"] = "insufficient_connected_observations"

    cameras = {}
    for camera_id in camera_ids:
        transform = camera_from_reference.get(camera_id)
        cameras[camera_id] = {
            "solved": transform is not None,
            "status": "ready" if transform is not None else "disconnected",
            **(pose_json(transform) if transform is not None else {}),
            **({"bundleAdjustmentRmsPx": camera_bundle_rms[camera_id]} if camera_id in camera_bundle_rms else {}),
        }

    edge_report = []
    for (left, right), edge in edges.items():
        edge_report.append({
            "cameraA": left,
            "cameraB": right,
            "sharedPoses": len(edge["sharedPoseIndices"]),
            "rawSharedPoses": edge["rawSharedPoses"],
            "poseIndices": edge["sharedPoseIndices"],
            "rejectedPoseIndices": edge["rejectedPoseIndices"],
            "translationRmsM": edge["translationRmsM"],
            "rotationRmsDeg": edge["rotationRmsDeg"],
            "translationMaxM": edge["translationMaxM"],
            "rotationMaxDeg": edge["rotationMaxDeg"],
            "cameraBFromCameraA": pose_json(edge["transform"]),
        })

    output = args.output or output_dir / "extrinsics-camera-frame.json"
    payload = {
        "schemaVersion": 2,
        "sessionId": session["id"],
        "referenceCameraId": reference,
        "coordinateFrame": f"camera:{reference}",
        "poseConvention": "cameraFromReferenceCamera",
        "connected": len(camera_from_reference) == len(camera_ids),
        "cameras": cameras,
        "pairEdges": edge_report,
        "spanningTree": tree,
        "optimization": optimization_report,
        "bundleAdjustment": bundle_report,
        "boardPoseQuality": pnp_quality,
        "selectionPath": str(args.selection.resolve()) if args.selection else None,
        "selectionScope": selection.get("scope") if selection else None,
    }
    write_json(output, payload)
    print(f"Wrote: {output.resolve()}")
    print(f"Connected cameras: {len(camera_from_reference)}/{len(camera_ids)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
