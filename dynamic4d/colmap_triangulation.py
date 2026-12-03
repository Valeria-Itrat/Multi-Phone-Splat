from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

import numpy as np
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation


# The official Gaussian rasterizer rejects view-space z <= 0.2, even when
# the camera's projection matrix uses a smaller near plane.
RASTERIZER_NEAR_PLANE = 0.2


def _percentile(values: list[float], percentile: float) -> float | None:
    return float(np.percentile(values, percentile)) if values else None


def _robust_upper(values: np.ndarray, deviations: float) -> float:
    median = float(np.median(values))
    mad = float(np.median(np.abs(values - median)))
    return median + deviations * max(1.4826 * mad, 1e-9)


def _filter_point_ids(
    reconstruction: Any,
    point_ids: list[int],
    minimum_track_length: int = 3,
    maximum_point_error_px: float = 4.0,
) -> tuple[list[int], dict[str, Any]]:
    """Keep only strongly observed points in the robust spatial scene core."""
    track_ids = []
    rejected_track = rejected_error = 0
    for point_id in point_ids:
        point = reconstruction.point3D(point_id)
        if len(point.track.elements) < minimum_track_length:
            rejected_track += 1
            continue
        if not np.isfinite(point.error) or float(point.error) > maximum_point_error_px:
            rejected_error += 1
            continue
        track_ids.append(point_id)

    rejected_spatial = 0
    radial_cutoff = neighbor_cutoff = None
    kept = track_ids
    if len(track_ids) >= 10:
        xyz = np.asarray([reconstruction.point3D(point_id).xyz for point_id in track_ids], np.float64)
        center = np.median(xyz, axis=0)
        radial = np.linalg.norm(xyz - center, axis=1)
        radial_cutoff = _robust_upper(radial, 6.0)
        neighbors = min(8, len(xyz) - 1)
        distances, _indices = cKDTree(xyz).query(xyz, k=neighbors + 1)
        local_distance = np.median(distances[:, 1:], axis=1)
        neighbor_cutoff = _robust_upper(local_distance, 4.0)
        mask = (radial <= radial_cutoff) & (local_distance <= neighbor_cutoff)
        kept = [point_id for point_id, accepted in zip(track_ids, mask) if accepted]
        rejected_spatial = int(np.count_nonzero(~mask))

    return kept, {
        "rawPointCount": len(point_ids),
        "filteredPointCount": len(kept),
        "retentionRatio": len(kept) / len(point_ids) if point_ids else 0.0,
        "minimumTrackLength": minimum_track_length,
        "maximumPointErrorPx": maximum_point_error_px,
        "rejectedShortTrackCount": rejected_track,
        "rejectedHighErrorCount": rejected_error,
        "rejectedSpatialOutlierCount": rejected_spatial,
        "radialDistanceCutoffM": radial_cutoff,
        "neighborDistanceCutoffM": neighbor_cutoff,
    }


def _write_filtered_ply(path: Path, reconstruction: Any, point_ids: list[int]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = ["ply", "format ascii 1.0", f"element vertex {len(point_ids)}", "property float x", "property float y", "property float z", "property uchar red", "property uchar green", "property uchar blue", "end_header"]
    for point_id in point_ids:
        point = reconstruction.point3D(point_id)
        xyz = np.asarray(point.xyz, np.float64)
        rgb = np.asarray(point.color, np.uint8)
        lines.append(f"{xyz[0]:.12g} {xyz[1]:.12g} {xyz[2]:.12g} {int(rgb[0])} {int(rgb[1])} {int(rgb[2])}")
    path.write_text("\n".join(lines) + "\n", encoding="ascii")


def _quality_assessment(
    metrics: dict[str, Any], minimum_points: int, *, fixed_calibration: bool = False,
) -> dict[str, Any]:
    minimum_camera_points = max(20, minimum_points // max(1, len(metrics.get("perCamera", [])) * 2))
    weakest_camera = min((camera["pointCount"] for camera in metrics.get("perCamera", [])), default=0)
    # Fixed calibrated poses already share a world frame. Disconnected groups
    # of scene features do not introduce the independent gauges that they do
    # when estimating/refining camera poses. Each camera still needs strong
    # multi-view support and must pass all the point/reprojection checks.
    graph_supported = fixed_calibration or metrics["cameraGraphConnected"]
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
        {"id": "camera-connectivity", "label": "Strong support per calibrated camera" if fixed_calibration else "Strong camera graph",
         "value": metrics["minimumStrongPairDegree"], "threshold": 2,
         "status": "pass" if graph_supported and metrics["minimumStrongPairDegree"] >= 2 else
                   "warn" if graph_supported and metrics["minimumStrongPairDegree"] >= 1 else "fail", "unit": "links",
         "graphConnected": metrics["cameraGraphConnected"], "connectedGraphRequired": not fixed_calibration},
        {"id": "camera-coverage", "label": "Points in weakest camera", "value": weakest_camera, "threshold": minimum_camera_points,
         "status": "pass" if weakest_camera >= minimum_camera_points else "fail", "unit": "points"},
    ]
    if "rasterizerNearPlane" in metrics:
        renderable = min((camera["renderablePointCount"] for camera in metrics["perCamera"]), default=0)
        checks.append({
            "id": "renderable-camera-coverage", "label": "Points beyond the rasterizer near plane in weakest camera",
            "value": renderable, "threshold": minimum_camera_points,
            "status": "pass" if renderable >= minimum_camera_points else "fail", "unit": "points",
            "nearPlane": metrics["rasterizerNearPlane"],
        })
    status = "rejected" if any(check["status"] == "fail" for check in checks) else "warning" if any(check["status"] == "warn" for check in checks) else "ready"
    return {
        "status": status,
        "trainingRecommended": status == "ready",
        "fixedCalibration": fixed_calibration,
        "notes": ["Scene-feature groups use the common calibrated frame; camera poses remain fixed."]
                 if fixed_calibration and not metrics["cameraGraphConnected"] else [],
        "checks": checks,
        "summary": "Geometry is suitable for a quality training run." if status == "ready" else
                   "Review warnings before spending time on training." if status == "warning" else
                   "Do not start a quality training run until failed checks are fixed.",
    }


def _reconstruction_metrics(
    reconstruction: Any, point_ids: list[int], minimum_points: int, *, fixed_calibration: bool = False,
) -> dict[str, Any]:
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
            "depths": [], "renderablePointCount": 0,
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
            # Respect the source model, including SIMPLE_RADIAL before rectification.
            projected = np.asarray(camera.img_from_cam(camera_xyz), np.float64)
            observed = np.asarray(image.points2D[int(element.point2D_idx)].xy, np.float64)
            error = float(np.linalg.norm(projected - observed))
            errors.append(error)
            row["errors"].append(error)
            row["pointCount"] += 1
            row["depths"].append(float(camera_xyz[2]))
            if camera_xyz[2] > RASTERIZER_NEAR_PLANE:
                row["renderablePointCount"] += 1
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
        depths = row.pop("depths")
        camera_observations = len(values) + row["behind"]
        cameras.append({**row, "reprojectionErrorPx": error_summary(values),
                        "medianDepth": _percentile(depths, 50),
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
        "rasterizerNearPlane": RASTERIZER_NEAR_PLANE,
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
    metrics["quality"] = _quality_assessment(metrics, minimum_points, fixed_calibration=fixed_calibration)
    return metrics


def reuse_colmap_initialization(
    model_path: Path, colmap_root: Path, dataset_root: Path, frame_index: int,
    minimum_points: int, cameras: dict[str, Any],
    *, rectified_cameras: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Keep the full-resolution SfM cloud in the same world frame as exported poses."""
    import pycolmap

    reconstruction = pycolmap.Reconstruction(model_path)
    source_images = {Path(reconstruction.images[image_id].name).stem.removeprefix(f"f{frame_index:06d}_"): reconstruction.images[image_id]
                     for image_id in reconstruction.reg_image_ids()}
    if set(source_images) != set(cameras):
        raise ValueError("COLMAP initialization cameras do not match the training rig")
    for camera_id, image in source_images.items():
        if not np.allclose(image.cam_from_world().matrix(), cameras[camera_id].world_to_camera[:3], atol=1e-8, rtol=0):
            raise ValueError(f"COLMAP initialization pose does not match {camera_id}")

    source_model = model_path
    remapping = {}
    if rectified_cameras is not None:
        if set(rectified_cameras) != set(cameras):
            raise ValueError("Rectified initialization cameras do not match the training rig")
        if len({image.camera_id for image in source_images.values()}) != len(source_images):
            raise ValueError("Rectified initialization requires one intrinsic model per camera")
        for camera_id, image in source_images.items():
            source_camera = reconstruction.cameras[image.camera_id]
            target = rectified_cameras[camera_id]
            if source_camera.model_name != "PINHOLE" or np.any(target.distortion):
                raise ValueError("Initialization pixel remapping requires rectified PINHOLE cameras")
            if not np.allclose(target.world_to_camera, cameras[camera_id].world_to_camera, atol=1e-8, rtol=0):
                raise ValueError(f"Rectified initialization pose does not match {camera_id}")
            old_params = source_camera.params.copy()
            old_size = [source_camera.width, source_camera.height]
            new_params = np.array([target.matrix[0, 0], target.matrix[1, 1],
                                   target.matrix[0, 2], target.matrix[1, 2]])
            # Both images are rectified. Preserve each observation's camera ray,
            # including principal-point shifts introduced by OpenCV at each size.
            for point in image.points2D:
                point.xy = (point.xy - old_params[2:]) / old_params[:2] * new_params[:2] + new_params[2:]
            source_camera.width, source_camera.height = target.image_size
            source_camera.params = new_params
            remapping[camera_id] = {"sourceImageSize": old_size, "trainingImageSize": list(target.image_size),
                                    "sourceParams": old_params.tolist(), "trainingParams": new_params.tolist()}
        reconstruction.update_point_3d_errors()
        model_path = dataset_root / "scaled-initialization-model"
        model_path.mkdir(parents=True, exist_ok=True)
        reconstruction.write(model_path)

    raw_ids = sorted(reconstruction.point3D_ids())
    point_ids, filtering = _filter_point_ids(reconstruction, raw_ids)
    metrics = _reconstruction_metrics(reconstruction, point_ids, minimum_points,
                                     fixed_calibration=rectified_cameras is not None)
    sparse = colmap_root / "sparse" / "0"
    _write_filtered_ply(sparse / "points3D.ply", reconstruction, point_ids)
    # Exported rectified images have no 2D observations. Do not attach tracks
    # from the original distorted images to their new image IDs and pixels.
    lines = ["# POINT3D_ID, X, Y, Z, R, G, B, ERROR (initial cloud; no image tracks)"]
    for point_id in point_ids:
        point = reconstruction.point3D(point_id)
        lines.append(f"{point_id} {' '.join(f'{v:.12g}' for v in point.xyz)} "
                     f"{' '.join(str(int(v)) for v in point.color)} {point.error:.12g}")
    (sparse / "points3D.txt").write_text("\n".join(lines) + "\n", encoding="ascii")
    if metrics["quality"]["trainingRecommended"]:
        xyz = np.asarray([reconstruction.point3D(point_id).xyz for point_id in point_ids], np.float32)
        rgb = np.asarray([reconstruction.point3D(point_id).color for point_id in point_ids], np.float32) / 255.0
        np.savez_compressed(dataset_root / "init_pt_cld.npz", data=np.concatenate([xyz, rgb], axis=1))
    return {**metrics, "backend": ("pycolmap/reused-full-resolution-fixed-calibration" if remapping else
                                   "pycolmap/reused-sfm-reconstruction"), "frameIndex": frame_index,
            "imageCount": len(source_images), "rawPointCount": len(raw_ids), "filtering": filtering,
            "model": str(model_path.resolve()), "poseMode": "fixed", "maximumPoseDrift": 0.0,
            "refinedImagePoses": {}, "reprojectionImageScale": "training" if remapping else "source",
            "sourceModel": str(source_model.resolve()), "pixelRemapping": remapping}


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
    pose_mode: str = "fixed",
    maximum_position_delta_m: float = 0.10,
    maximum_rotation_delta_deg: float = 5.0,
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

    refine_poses = pose_mode == "refine"
    if pose_mode not in {"fixed", "refine"}:
        raise ValueError(f"Unsupported COLMAP pose mode: {pose_mode}")
    workspace = colmap_root / ("refined-pose-triangulation" if refine_poses else "fixed-pose-triangulation")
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
    # Bound concurrent full-resolution image work on high-core-count lab PCs.
    extraction.num_threads = 4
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
    matching.num_threads = 4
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
    pipeline.fix_existing_frames = not refine_poses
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
    pose_changes = []
    refined_poses = {}
    matrix_drift = 0.0
    for image_id, image in triangulated.images.items():
        original = np.asarray(original_poses[image_id], np.float64)
        refined = np.asarray(image.cam_from_world().matrix(), np.float64)
        matrix_drift = max(matrix_drift, float(np.max(np.abs(original - refined))))
        original_center = -(original[:3, :3].T @ original[:3, 3])
        refined_center = -(refined[:3, :3].T @ refined[:3, 3])
        position_delta = float(np.linalg.norm(refined_center - original_center))
        rotation_delta = float(np.degrees(Rotation.from_matrix(refined[:3, :3] @ original[:3, :3].T).magnitude()))
        pose_changes.append({"imageName": image.name, "positionDeltaM": position_delta, "rotationDeltaDeg": rotation_delta})
        refined_poses[image.name] = refined.tolist()
    if not refine_poses and matrix_drift > 1e-8:
        raise RuntimeError(f"Fixed COLMAP camera poses changed during triangulation ({matrix_drift:.3g})")
    maximum_position_delta = max((row["positionDeltaM"] for row in pose_changes), default=0.0)
    maximum_rotation_delta = max((row["rotationDeltaDeg"] for row in pose_changes), default=0.0)
    refinement_accepted = (
        not refine_poses or
        (maximum_position_delta <= maximum_position_delta_m and maximum_rotation_delta <= maximum_rotation_delta_deg)
    )

    raw_point_ids = sorted(triangulated.point3D_ids())
    point_ids, filtering = _filter_point_ids(triangulated, raw_point_ids)
    xyz = np.asarray([triangulated.point3D(point_id).xyz for point_id in point_ids], np.float32)
    rgb = np.asarray([triangulated.point3D(point_id).color for point_id in point_ids], np.float32) / 255.0
    _write_filtered_ply(source_sparse / "points3D.ply", triangulated, point_ids)
    text_model = workspace / "model-text"
    text_model.mkdir(parents=True, exist_ok=True)
    triangulated.write_text(text_model)
    shutil.copy2(text_model / "points3D.txt", source_sparse / "points3D.txt")
    metrics = _reconstruction_metrics(triangulated, point_ids, minimum_points, fixed_calibration=not refine_poses)
    if not refinement_accepted:
        metrics["quality"]["checks"].append({
            "id": "pose-refinement-drift", "label": "Maximum calibrated-pose refinement",
            "value": max(maximum_position_delta / maximum_position_delta_m, maximum_rotation_delta / maximum_rotation_delta_deg),
            "threshold": 1.0, "status": "fail", "unit": "limit ratio",
        })
        metrics["quality"].update({
            "status": "rejected", "trainingRecommended": False,
            "summary": "COLMAP moved at least one calibrated camera beyond the allowed pose limits.",
        })
    if metrics["quality"]["trainingRecommended"]:
        np.savez_compressed(dataset_root / "init_pt_cld.npz", data=np.concatenate([xyz, rgb], axis=1))
    return {
        "backend": "pycolmap/refined-pose-triangulation" if refine_poses else "pycolmap/fixed-pose-triangulation",
        "frameIndex": frame_index,
        "imageCount": len(image_names),
        "pointCount": len(point_ids),
        "rawPointCount": len(raw_point_ids),
        "filtering": filtering,
        "meanReprojectionErrorPx": float(triangulated.compute_mean_reprojection_error()),
        "meanTrackLength": float(triangulated.compute_mean_track_length()),
        **metrics,
        "poseMode": pose_mode,
        "poseRefinement": {
            "accepted": refinement_accepted,
            "maximumPositionDeltaM": maximum_position_delta,
            "maximumRotationDeltaDeg": maximum_rotation_delta,
            "positionLimitM": maximum_position_delta_m,
            "rotationLimitDeg": maximum_rotation_delta_deg,
            "cameras": pose_changes,
        },
        "refinedImagePoses": refined_poses if refine_poses else {},
        "maximumPoseDrift": matrix_drift,
        "database": str(database_path.resolve()),
        "model": str((workspace / "model").resolve()),
    }
