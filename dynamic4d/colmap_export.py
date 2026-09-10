from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from scipy.spatial.transform import Rotation

from .colmap_triangulation import triangulate_fixed_poses
from .io import Camera, write_json


def _camera_sort_key(camera_id: str) -> tuple[int, str]:
    try:
        return int(camera_id.rsplit("-", 1)[1]), camera_id
    except (IndexError, ValueError):
        return 10**9, camera_id


def _colmap_qvec(rotation: np.ndarray) -> np.ndarray:
    qx, qy, qz, qw = Rotation.from_matrix(rotation).as_quat()
    qvec = np.asarray([qw, qx, qy, qz], np.float64)
    return qvec if qvec[0] >= 0 else -qvec


def _link_or_copy(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        target.unlink()
    try:
        os.link(source, target)
    except OSError:
        shutil.copy2(source, target)


def _write_point_cloud_ply(path: Path, xyz: np.ndarray, rgb: np.ndarray) -> None:
    vertices = np.empty(
        len(xyz),
        dtype=np.dtype([
            ("x", "<f4"), ("y", "<f4"), ("z", "<f4"),
            ("nx", "<f4"), ("ny", "<f4"), ("nz", "<f4"),
            ("red", "u1"), ("green", "u1"), ("blue", "u1"),
        ]),
    )
    for index, name in enumerate(("x", "y", "z")):
        vertices[name] = xyz[:, index]
    for name in ("nx", "ny", "nz"):
        vertices[name] = 0
    for index, name in enumerate(("red", "green", "blue")):
        vertices[name] = rgb[:, index]
    header = [
        "ply", "format binary_little_endian 1.0", f"element vertex {len(vertices)}",
        "property float x", "property float y", "property float z",
        "property float nx", "property float ny", "property float nz",
        "property uchar red", "property uchar green", "property uchar blue", "end_header",
    ]
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as stream:
        stream.write(("\n".join(header) + "\n").encode("ascii"))
        stream.write(vertices.tobytes(order="C"))


def export_official_4dgs_dataset(
    dataset_path: Path,
    cameras: dict[str, Camera],
    output_dir: Path,
    options: dict[str, Any],
) -> dict[str, Any]:
    dataset = json.loads(dataset_path.read_text(encoding="utf-8"))
    frames = dataset.get("frames", [])
    camera_ids = sorted(dataset.get("cameraIds", []), key=_camera_sort_key)
    if len(frames) < 2 or len(camera_ids) < 3:
        raise ValueError("Official 4DGaussians needs at least two timestamps and three calibrated cameras")
    validation_id = str(options.get("validationCameraId", camera_ids[-1]))
    if validation_id not in camera_ids:
        raise ValueError(f"Validation camera is unavailable: {validation_id}")
    hold_out_validation = bool(options.get("holdOutValidationCamera", False))
    training_ids = [camera_id for camera_id in camera_ids if not hold_out_validation or camera_id != validation_id]
    if len(training_ids) < 2:
        raise ValueError("Official 4DGaussians needs at least two training cameras")

    downscale = max(1, int(options.get("downscale", 4)))
    root = output_dir / "dataset"
    image_root = root / "ims"
    mask_root = root / "dynamic_masks"
    colmap_root = root / "colmap"
    colmap_images = colmap_root / "images"
    sparse = colmap_root / "sparse" / "0"
    sparse.mkdir(parents=True, exist_ok=True)
    image_root.mkdir(parents=True, exist_ok=True)
    mask_root.mkdir(parents=True, exist_ok=True)
    colmap_images.mkdir(parents=True, exist_ok=True)

    first_view = frames[0]["views"][0]
    first_image = cv2.imread(str(first_view["image"]), cv2.IMREAD_COLOR)
    if first_image is None:
        raise ValueError(f"Could not read prepared image: {first_view['image']}")
    source_height, source_width = first_image.shape[:2]
    width = max(1, source_width // downscale)
    height = max(1, source_height // downscale)

    scaled_cameras: dict[str, Camera] = {}
    rectification_maps: dict[str, tuple[np.ndarray, np.ndarray]] = {}
    rectification_report: dict[str, Any] = {}
    camera_lines = ["# Camera list with one line of data per camera:", "# CAMERA_ID, MODEL, WIDTH, HEIGHT, PARAMS[]"]
    camera_number = {camera_id: index + 1 for index, camera_id in enumerate(camera_ids)}
    for camera_id in camera_ids:
        source_camera = cameras[camera_id].for_image(width, height)
        rectified_matrix, valid_roi = cv2.getOptimalNewCameraMatrix(
            source_camera.matrix,
            source_camera.distortion,
            (width, height),
            0.0,
            (width, height),
        )
        map_x, map_y = cv2.initUndistortRectifyMap(
            source_camera.matrix,
            source_camera.distortion,
            None,
            rectified_matrix,
            (width, height),
            cv2.CV_32FC1,
        )
        rectification_maps[camera_id] = (map_x, map_y)
        camera = Camera(
            source_camera.camera_id,
            source_camera.image_size,
            rectified_matrix,
            np.zeros_like(source_camera.distortion),
            source_camera.world_to_camera,
        )
        scaled_cameras[camera_id] = camera
        rectification_report[camera_id] = {
            "inputMatrix": source_camera.matrix.tolist(),
            "inputDistortionCoefficients": source_camera.distortion.tolist(),
            "outputMatrix": rectified_matrix.tolist(),
            "validRoi": [int(value) for value in valid_roi],
        }
        fx, fy = camera.matrix[0, 0], camera.matrix[1, 1]
        cx, cy = camera.matrix[0, 2], camera.matrix[1, 2]
        camera_lines.append(f"{camera_number[camera_id]} PINHOLE {width} {height} {fx:.12g} {fy:.12g} {cx:.12g} {cy:.12g}")
    (sparse / "cameras.txt").write_text("\n".join(camera_lines) + "\n", encoding="ascii")

    train_meta: dict[str, Any] = {"w": width, "h": height, "fn": [], "mask_fn": [], "k": [], "w2c": [], "cam_id": []}
    test_meta: dict[str, Any] = {"w": width, "h": height, "fn": [], "mask_fn": [], "k": [], "w2c": [], "cam_id": []}
    image_lines = ["# Image list with two lines of data per image:", "# IMAGE_ID, QW, QX, QY, QZ, TX, TY, TZ, CAMERA_ID, NAME", "# POINTS2D[] as (X, Y, POINT3D_ID)"]
    image_id = 1
    exported_views = 0
    masked_views = 0
    mask_coverages: list[float] = []
    for frame in frames:
        views = {str(view["cameraId"]): view for view in frame.get("views", [])}
        train_group = {"fn": [], "mask_fn": [], "k": [], "w2c": [], "cam_id": []}
        test_group = {"fn": [], "mask_fn": [], "k": [], "w2c": [], "cam_id": []}
        for camera_id in camera_ids:
            view = views.get(camera_id)
            if not view:
                continue
            image = cv2.imread(str(view["image"]), cv2.IMREAD_COLOR)
            if image is None:
                raise ValueError(f"Could not read prepared image: {view['image']}")
            if image.shape[1] != width or image.shape[0] != height:
                image = cv2.resize(image, (width, height), interpolation=cv2.INTER_AREA)
            map_x, map_y = rectification_maps[camera_id]
            image = cv2.remap(
                image,
                map_x,
                map_y,
                interpolation=cv2.INTER_LINEAR,
                borderMode=cv2.BORDER_CONSTANT,
            )
            name = f"f{int(frame['frameIndex']):06d}_{camera_id}.jpg"
            target = image_root / name
            if not cv2.imwrite(str(target), image, [cv2.IMWRITE_JPEG_QUALITY, 95]):
                raise ValueError(f"Could not write official 4DGS image: {target}")
            _link_or_copy(target, colmap_images / name)
            mask_name = ""
            source_mask = view.get("dynamicMask")
            if source_mask:
                mask = cv2.imread(str(source_mask), cv2.IMREAD_GRAYSCALE)
                if mask is None:
                    raise ValueError(f"Could not read dynamic mask: {source_mask}")
                if mask.shape[1] != width or mask.shape[0] != height:
                    mask = cv2.resize(mask, (width, height), interpolation=cv2.INTER_NEAREST)
                mask = cv2.remap(mask, map_x, map_y, interpolation=cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT)
                mask_name = Path(name).with_suffix(".png").name
                if not cv2.imwrite(str(mask_root / mask_name), mask):
                    raise ValueError(f"Could not write official 4DGS mask: {mask_root / mask_name}")
                masked_views += 1
                mask_coverages.append(float(np.count_nonzero(mask) / mask.size))
            camera = scaled_cameras[camera_id]
            if camera_id in training_ids:
                train_group["fn"].append(name)
                train_group["mask_fn"].append(mask_name)
                train_group["k"].append(camera.matrix.tolist())
                train_group["w2c"].append(camera.world_to_camera.tolist())
                train_group["cam_id"].append(camera_number[camera_id])
            if camera_id == validation_id:
                test_group["fn"].append(name)
                test_group["mask_fn"].append(mask_name)
                test_group["k"].append(camera.matrix.tolist())
                test_group["w2c"].append(camera.world_to_camera.tolist())
                test_group["cam_id"].append(camera_number[camera_id])
            qvec = _colmap_qvec(camera.world_to_camera[:3, :3])
            tvec = camera.world_to_camera[:3, 3]
            image_lines.append(
                f"{image_id} {' '.join(f'{value:.12g}' for value in qvec)} "
                f"{' '.join(f'{value:.12g}' for value in tvec)} {camera_number[camera_id]} {name}"
            )
            image_lines.append("")
            image_id += 1
            exported_views += 1
        if not test_group["fn"] and train_group["fn"]:
            # The test stream supplies one camera pose per timestamp to the
            # official per-time exporter. A different available camera is a
            # valid time probe when the preferred reference dropped a frame.
            for key in ("fn", "mask_fn", "k", "w2c", "cam_id"):
                test_group[key].append(train_group[key][0])
        if not train_group["fn"]:
            raise ValueError(f"Frame {frame['frameIndex']} has no training views")
        for key in ("fn", "mask_fn", "k", "w2c", "cam_id"):
            train_meta[key].append(train_group[key])
            test_meta[key].append(test_group[key])
    if not train_meta["fn"] or not any(test_meta["fn"]):
        raise ValueError("The official dataset needs training and held-out validation views")
    if not test_meta["fn"][0]:
        raise ValueError("The held-out camera must be present in the first timestamp for the upstream loader")
    write_json(root / "train_meta.json", train_meta)
    write_json(root / "test_meta.json", test_meta)
    (sparse / "images.txt").write_text("\n".join(image_lines) + "\n", encoding="ascii")

    canonical_frame = int(options.get("frameIndex", 0))
    for stale_initialization in (root / "initial-points.ply", root / "init_pt_cld.npz"):
        if stale_initialization.exists():
            stale_initialization.unlink()
    triangulation = triangulate_fixed_poses(
        colmap_root,
        root,
        canonical_frame,
        max(100, int(options.get("minimumTriangulatedPoints", 500))),
        str(options.get("colmapPoseMode", "fixed")),
        float(options.get("maximumPoseRefinementM", 0.10)),
        float(options.get("maximumPoseRefinementDeg", 5.0)),
    )

    refined_by_camera = {}
    for image_name, matrix in triangulation.get("refinedImagePoses", {}).items():
        camera_id = Path(image_name).stem.split("_", 1)[-1]
        refined_by_camera[camera_id] = np.asarray(matrix, np.float64)
    if refined_by_camera:
        refined_homogeneous = {}
        for camera_id, matrix in refined_by_camera.items():
            homogeneous = np.eye(4, dtype=np.float64)
            homogeneous[:3, :4] = matrix
            refined_homogeneous[camera_id] = homogeneous
        number_to_camera = {number: camera_id for camera_id, number in camera_number.items()}
        for metadata in (train_meta, test_meta):
            for frame_index, camera_numbers in enumerate(metadata["cam_id"]):
                metadata["w2c"][frame_index] = [
                    refined_homogeneous.get(number_to_camera[number], np.asarray(matrix)).tolist()
                    for number, matrix in zip(camera_numbers, metadata["w2c"][frame_index])
                ]
        write_json(root / "train_meta.json", train_meta)
        write_json(root / "test_meta.json", test_meta)
        updated_image_lines = image_lines[:3]
        for line_index in range(3, len(image_lines), 2):
            fields = image_lines[line_index].split()
            name = fields[9]
            camera_id = Path(name).stem.split("_", 1)[-1]
            matrix = refined_by_camera.get(camera_id)
            if matrix is not None:
                qvec = _colmap_qvec(matrix[:3, :3])
                tvec = matrix[:3, 3]
                fields[1:8] = [*(f"{value:.12g}" for value in qvec), *(f"{value:.12g}" for value in tvec)]
            updated_image_lines.extend([" ".join(fields), ""])
        (sparse / "images.txt").write_text("\n".join(updated_image_lines) + "\n", encoding="ascii")

    rotation_errors = {
        camera_id: float(np.linalg.norm(camera.world_to_camera[:3, :3].T @ camera.world_to_camera[:3, :3] - np.eye(3)))
        for camera_id, camera in scaled_cameras.items()
    }
    report = {
        "schemaVersion": 2,
        "status": "ready" if triangulation["quality"]["trainingRecommended"] else "rejected",
        "backend": "hustvl/4DGaussians",
        "mode": "official-4dgs-colmap-export",
        "coordinateFrame": dataset.get("coordinateFrame", "apriltag:unknown"),
        "poseConvention": "worldToCamera/COLMAP",
        "datasetRoot": str(root.resolve()),
        "colmapRoot": str(colmap_root.resolve()),
        "frameCount": len(train_meta["fn"]),
        "exportedViewCount": exported_views,
        "dynamicMasks": {
            "available": masked_views > 0,
            "maskedViewCount": masked_views,
            "coverageRatio": masked_views / max(exported_views, 1),
            "meanPixelCoverage": float(np.mean(mask_coverages)) if mask_coverages else 0.0,
            "directory": str(mask_root.resolve()),
        },
        "trainingCameraIds": training_ids,
        "validationCameraIds": [validation_id],
        "validationCameraHeldOut": hold_out_validation,
        "imageSize": [width, height],
        "downscale": downscale,
        "rectification": {
            "applied": True,
            "method": "opencv/initUndistortRectifyMap",
            "alpha": 0.0,
            "outputCameraModel": "PINHOLE",
            "cameras": rectification_report,
        },
        "canonicalFrameIndex": canonical_frame,
        "initializationBackend": triangulation["backend"],
        "initialPointCount": triangulation["pointCount"],
        "initialPointCloudAccepted": bool(triangulation["quality"]["trainingRecommended"]),
        "triangulation": triangulation,
        "maximumRotationOrthonormalityError": max(rotation_errors.values()),
    }
    write_json(output_dir / "official-dataset-report.json", report)
    if not report["initialPointCloudAccepted"]:
        raise RuntimeError(
            "Filtered COLMAP geometry did not pass every initialization quality check; "
            "initial-points.ply was not accepted. Review official-dataset-report.json."
        )
    shutil.copy2(sparse / "points3D.ply", root / "initial-points.ply")
    return report
