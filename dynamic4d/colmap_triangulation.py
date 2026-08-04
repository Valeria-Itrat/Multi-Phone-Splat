from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

import numpy as np


def _percentile(values: list[float], percentile: float) -> float | None:
    return float(np.percentile(values, percentile)) if values else None


def _quality_assessment(metrics: dict[str, Any], minimum_points: int) -> dict[str, Any]:
    checks = [
        {"id": "point-count", "label": "Triangulated point count", "value": metrics["pointCount"], "threshold": minimum_points,
         "status": "pass" if metrics["pointCount"] >= minimum_points else "fail"},
        {"id": "median-reprojection", "label": "Median reprojection error", "value": metrics["reprojectionErrorPx"]["median"], "threshold": 1.0,
         "status": "pass" if metrics["reprojectionErrorPx"]["median"] <= 1.0 else "warn" if metrics["reprojectionErrorPx"]["median"] <= 2.0 else "fail", "unit": "px"},
        {"id": "p95-reprojection", "label": "P95 reprojection error", "value": metrics["reprojectionErrorPx"]["p95"], "threshold": 3.0,
         "status": "pass" if metrics["reprojectionErrorPx"]["p95"] <= 3.0 else "warn" if metrics["reprojectionErrorPx"]["p95"] <= 5.0 else "fail", "unit": "px"},
        {"id": "inlier-ratio", "label": "Observations below 4 px", "value": metrics["reprojectionErrorPx"]["within4PxRatio"], "threshold": 0.95,
         "status": "pass" if metrics["reprojectionErrorPx"]["within4PxRatio"] >= 0.95 else "warn" if metrics["reprojectionErrorPx"]["within4PxRatio"] >= 0.85 else "fail", "unit": "ratio"},
        {"id": "track-length", "label": "Mean track length", "value": metrics["meanTrackLength"], "threshold": 2.2,
         "status": "pass" if metrics["meanTrackLength"] >= 2.2 else "warn" if metrics["meanTrackLength"] >= 2.0 else "fail", "unit": "views"},
        {"id": "cheirality", "label": "Observations behind cameras", "value": metrics["cheiralityFailureRatio"], "threshold": 0.005,
         "status": "pass" if metrics["cheiralityFailureRatio"] == 0 else "warn" if metrics["cheiralityFailureRatio"] < 0.005 else "fail", "unit": "ratio"},
        {"id": "triangulation-angle", "label": "Median triangulation angle", "value": metrics["triangulationAngleDeg"]["median"], "threshold": 2.0,
         "status": "pass" if metrics["triangulationAngleDeg"]["median"] >= 2.0 else "warn" if metrics["triangulationAngleDeg"]["median"] >= 1.0 else "fail", "unit": "deg"},
        {"id": "camera-connectivity", "label": "Strong camera graph", "value": metrics["minimumStrongPairDegree"], "threshold": 2,
         "status": "pass" if metrics["cameraGraphConnected"] and metrics["minimumStrongPairDegree"] >= 2 else
                   "warn" if metrics["cameraGraphConnected"] and metrics["minimumStrongPairDegree"] >= 1 else "fail", "unit": "links"},
    ]
    status = "rejected" if any(check["status"] == "fail" for check in checks) else "warning" if any(check["status"] == "warn" for check in checks) else "ready"
    return {
        "status": status,
        "trainingRecommended": status == "ready",
        "checks": checks,
        "summary": "Geometry is suitable for a quality training run." if status == "ready" else
                   "Review warnings before spending time on training." if status == "warning" else
                   "Do not start a quality training run until failed checks are fixed.",
    }


def _reconstruction_metrics(reconstruction: Any, point_ids: list[int], minimum_points: int) -> dict[str, Any]:
    errors: list[float] = []
    angles: list[float] = []
    per_camera: dict[int, dict[str, Any]] = {}
    per_pair: dict[tuple[int, int], dict[str, Any]] = {}
    behind = 0
    observations = 0
    camera_centers: dict[int, np.ndarray] = {}
    for image_id, image in reconstruction.images.items():
        matrix = np.asarray(image.cam_from_world().matrix(), np.float64)
        camera_centers[image_id] = -(matrix[:3, :3].T @ matrix[:3, 3])
        camera = reconstruction.cameras[image.camera_id]
        per_camera[image_id] = {
            "cameraId": int(image.camera_id), "imageId": int(image_id), "imageName": image.name,
            "width": int(camera.width), "height": int(camera.height), "errors": [], "behind": 0, "cells": set(), "pointCount": 0,
        }
    for point_id in point_ids:
        point = reconstruction.point3D(point_id)
        xyz = np.asarray(point.xyz, np.float64)
        elements = list(point.track.elements)
        valid_images: set[int] = set()
        for element in elements:
            image_id = int(element.image_id)
            image = reconstruction.images[image_id]
            matrix = np.asarray(image.cam_from_world().matrix(), np.float64)
            camera_xyz = matrix[:3, :3] @ xyz + matrix[:3, 3]
            row = per_camera[image_id]
            observations += 1
            if camera_xyz[2] <= 0:
                behind += 1
                row["behind"] += 1
                continue
            camera = reconstruction.cameras[image.camera_id]
            params = np.asarray(camera.params, np.float64)
            fx, fy, cx, cy = params[:4]
            projected = np.asarray([fx * camera_xyz[0] / camera_xyz[2] + cx, fy * camera_xyz[1] / camera_xyz[2] + cy])
            observed = np.asarray(image.points2D[int(element.point2D_idx)].xy, np.float64)
            error = float(np.linalg.norm(projected - observed))
            errors.append(error)
            row["errors"].append(error)
            row["pointCount"] += 1
            col = min(7, max(0, int(observed[0] / max(1, camera.width) * 8)))
            grid_row = min(5, max(0, int(observed[1] / max(1, camera.height) * 6)))
            row["cells"].add((col, grid_row))
            valid_images.add(image_id)
        unique_images = sorted(valid_images)
        for left_index, left in enumerate(unique_images):
            for right in unique_images[left_index + 1:]:
                key = tuple(sorted((left, right)))
                pair = per_pair.setdefault(key, {"sharedPointCount": 0, "angles": []})
                pair["sharedPointCount"] += 1
                a = camera_centers[left] - xyz
                b = camera_centers[right] - xyz
                denominator = float(np.linalg.norm(a) * np.linalg.norm(b))
                if denominator > 1e-12:
                    angle = float(np.degrees(np.arccos(np.clip(np.dot(a, b) / denominator, -1.0, 1.0))))
                    pair["angles"].append(angle)
                    angles.append(angle)
    def error_summary(values: list[float]) -> dict[str, Any]:
        return {
            "mean": float(np.mean(values)) if values else None, "median": _percentile(values, 50),
            "p90": _percentile(values, 90), "p95": _percentile(values, 95), "maximum": max(values) if values else None,
            "within1PxRatio": sum(value <= 1 for value in values) / len(values) if values else 0.0,
            "within2PxRatio": sum(value <= 2 for value in values) / len(values) if values else 0.0,
            "within4PxRatio": sum(value <= 4 for value in values) / len(values) if values else 0.0,
        }
    cameras = []
    for row in per_camera.values():
        values = row.pop("errors")
        cells = row.pop("cells")
        camera_observations = len(values) + row["behind"]
        cameras.append({**row, "reprojectionErrorPx": error_summary(values),
                        "cheiralityFailureRatio": row["behind"] / camera_observations if camera_observations else 0.0,
                        "imageGridCoverageRatio": len(cells) / 48.0})
    pairs = []
    expected_pairs = len(cameras) * (len(cameras) - 1) // 2
    image_ids = sorted(per_camera)
    for left_index, left in enumerate(image_ids):
        for right in image_ids[left_index + 1:]:
            per_pair.setdefault((left, right), {"sharedPointCount": 0, "angles": []})
    for (left, right), pair in per_pair.items():
        pair_angles = pair.pop("angles")
        pairs.append({"leftCamera": per_camera[left]["imageName"].split("_")[-1].rsplit(".", 1)[0],
                      "rightCamera": per_camera[right]["imageName"].split("_")[-1].rsplit(".", 1)[0], **pair,
                      "triangulationAngleDeg": {"median": _percentile(pair_angles, 50), "p10": _percentile(pair_angles, 10)}})
    strong_pairs = [pair for pair in pairs if pair["sharedPointCount"] >= 20]
    adjacency = {row["imageName"].split("_")[-1].rsplit(".", 1)[0]: set() for row in per_camera.values()}
    for pair in strong_pairs:
        adjacency[pair["leftCamera"]].add(pair["rightCamera"])
        adjacency[pair["rightCamera"]].add(pair["leftCamera"])
    visited: set[str] = set()
    pending = [next(iter(adjacency))] if adjacency else []
    while pending:
        camera_id = pending.pop()
        if camera_id in visited:
            continue
        visited.add(camera_id)
        pending.extend(adjacency[camera_id] - visited)
    graph_connected = len(visited) == len(adjacency)
    minimum_degree = min((len(neighbors) for neighbors in adjacency.values()), default=0)
    metrics = {
        "pointCount": len(point_ids), "observationCount": observations,
        "reprojectionErrorPx": error_summary(errors),
        "meanTrackLength": float(np.mean([len(reconstruction.point3D(point_id).track.elements) for point_id in point_ids])) if point_ids else 0.0,
        "cheiralityFailureCount": behind, "cheiralityFailureRatio": behind / observations if observations else 0.0,
        "triangulationAngleDeg": {"median": _percentile(angles, 50) or 0.0, "p10": _percentile(angles, 10) or 0.0},
        "connectedPairRatio": len(strong_pairs) / expected_pairs if expected_pairs else 0.0,
        "cameraGraphConnected": graph_connected,
        "minimumStrongPairDegree": minimum_degree,
        "perCamera": sorted(cameras, key=lambda row: row["imageName"]),
        "perCameraPair": sorted(pairs, key=lambda row: (row["leftCamera"], row["rightCamera"])),
    }
    metrics["quality"] = _quality_assessment(metrics, minimum_points)
    return metrics


def _canonical_image_names(images_path: Path, frame_index: int) -> list[str]:
    prefix = f"f{frame_index:06d}_"
    names = []
    for line in images_path.read_text(encoding="ascii").splitlines():
        if not line or line.startswith("#"):
            continue
        fields = line.split()
        if len(fields) >= 10 and fields[9].startswith(prefix):
            names.append(fields[9])
    return names


def _write_seed_model(source_sparse: Path, target_sparse: Path, image_names: set[str]) -> None:
    target_sparse.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source_sparse / "cameras.txt", target_sparse / "cameras.txt")
    source_lines = (source_sparse / "images.txt").read_text(encoding="ascii").splitlines()
    header = [line for line in source_lines if line.startswith("#")]
    poses = []
    for line in source_lines:
        if not line or line.startswith("#"):
            continue
        fields = line.split()
        if len(fields) >= 10 and fields[9] in image_names:
            poses.extend([line, ""])
    (target_sparse / "images.txt").write_text("\n".join(header + poses) + "\n", encoding="ascii")
    (target_sparse / "points3D.txt").write_text("# Empty fixed-pose seed model\n", encoding="ascii")


def triangulate_fixed_poses(
    colmap_root: Path,
    dataset_root: Path,
    frame_index: int,
    minimum_points: int = 100,
) -> dict[str, Any]:
    try:
        import pycolmap
    except ImportError as error:
        raise RuntimeError(
            "PyCOLMAP is required to triangulate the official 4DGS initialization. "
            "Install requirements-dynamic4d.txt in the calibration environment."
        ) from error

    source_sparse = colmap_root / "sparse" / "0"
    image_root = colmap_root / "images"
    image_names = _canonical_image_names(source_sparse / "images.txt", frame_index)
    if len(image_names) < 2:
        raise ValueError(f"Frame {frame_index} has fewer than two calibrated COLMAP views")

    workspace = colmap_root / "fixed-pose-triangulation"
    if workspace.exists():
        shutil.rmtree(workspace)
    seed_sparse = workspace / "seed"
    _write_seed_model(source_sparse, seed_sparse, set(image_names))
    reconstruction = pycolmap.Reconstruction(seed_sparse)
    original_poses = {
        image_id: image.cam_from_world().matrix().copy()
        for image_id, image in reconstruction.images.items()
    }

    database_path = workspace / "database.db"
    database = pycolmap.Database.open(database_path)
    for camera_id, camera in reconstruction.cameras.items():
        database.write_camera(camera, use_camera_id=True)
    # COLMAP 4.x synthesizes single-camera rigs in filename order when the
    # database has images but no explicit rig metadata.  That is unsafe once
    # names such as cam-10 sort between cam-1 and cam-2: the generated rig IDs
    # no longer refer to the same sensors as the fixed-pose seed model.  Copy
    # the seed rigs and frames verbatim so triangulate_points can merge both
    # reconstructions without changing camera identities or poses.
    for rig_id, rig in reconstruction.rigs.items():
        database.write_rig(rig, use_rig_id=True)
    for image_id, image in reconstruction.images.items():
        database.write_image(
            pycolmap.Image(
                name=image.name,
                camera_id=image.camera_id,
                image_id=image_id,
            ),
            use_image_id=True,
        )
    for frame_id, frame in reconstruction.frames.items():
        database.write_frame(frame, use_frame_id=True)
    database.close()

    extraction = pycolmap.FeatureExtractionOptions()
    extraction.sift.max_num_features = 16_384
    extraction.sift.peak_threshold = 0.004
    pycolmap.extract_features(
        database_path,
        image_root,
        image_names=image_names,
        extraction_options=extraction,
        device=pycolmap.Device.cpu,
    )
    matching = pycolmap.FeatureMatchingOptions()
    matching.guided_matching = True
    matching.sift.max_ratio = 0.9
    verification = pycolmap.TwoViewGeometryOptions()
    verification.min_num_inliers = 8
    pycolmap.match_exhaustive(
        database_path,
        matching_options=matching,
        verification_options=verification,
        device=pycolmap.Device.cpu,
    )

    pipeline = pycolmap.IncrementalPipelineOptions()
    pipeline.fix_existing_frames = True
    pipeline.ba_refine_focal_length = False
    pipeline.ba_refine_principal_point = False
    pipeline.ba_refine_extra_params = False
    triangulated = pycolmap.triangulate_points(
        reconstruction,
        database_path,
        image_root,
        workspace / "model",
        options=pipeline,
        refine_intrinsics=False,
    )
    pose_drift = max(
        float(np.max(np.abs(original_poses[image_id] - image.cam_from_world().matrix())))
        for image_id, image in triangulated.images.items()
    )
    if pose_drift > 1e-8:
        raise RuntimeError(f"Fixed COLMAP camera poses changed during triangulation ({pose_drift:.3g})")

    point_ids = sorted(triangulated.point3D_ids())
    if len(point_ids) < minimum_points:
        raise RuntimeError(
            f"Fixed-pose COLMAP triangulation produced {len(point_ids)} points; "
            f"at least {minimum_points} are required. Try a sharper or higher-resolution initialization frame."
        )
    xyz = np.asarray([triangulated.point3D(point_id).xyz for point_id in point_ids], np.float32)
    rgb = np.asarray([triangulated.point3D(point_id).color for point_id in point_ids], np.float32) / 255.0
    np.savez_compressed(dataset_root / "init_pt_cld.npz", data=np.concatenate([xyz, rgb], axis=1))
    triangulated.export_PLY(source_sparse / "points3D.ply")
    text_model = workspace / "model-text"
    text_model.mkdir(parents=True, exist_ok=True)
    triangulated.write_text(text_model)
    shutil.copy2(text_model / "points3D.txt", source_sparse / "points3D.txt")
    metrics = _reconstruction_metrics(triangulated, point_ids, minimum_points)
    return {
        "backend": "pycolmap/fixed-pose-triangulation",
        "frameIndex": frame_index,
        "imageCount": len(image_names),
        "pointCount": len(point_ids),
        "meanReprojectionErrorPx": float(triangulated.compute_mean_reprojection_error()),
        "meanTrackLength": float(triangulated.compute_mean_track_length()),
        **metrics,
        "maximumPoseDrift": pose_drift,
        "database": str(database_path.resolve()),
        "model": str((workspace / "model").resolve()),
    }
