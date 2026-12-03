from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from .io import Camera, CaptureSession, write_json


def _dataset_signature(session: CaptureSession, calibration_path: Path) -> str:
    digest = hashlib.sha256(calibration_path.read_bytes())
    for frame in session.frames:
        for image_path in frame.images.values():
            stat = image_path.stat()
            digest.update(f"{image_path.resolve()}:{stat.st_size}:{stat.st_mtime_ns}".encode("utf-8"))
    return digest.hexdigest()


def prepare_full_scene_dataset(
    session: CaptureSession,
    cameras: dict[str, Camera],
    calibration_path: Path,
    output_dir: Path,
) -> dict[str, Any]:
    missing = set(session.camera_ids) - set(cameras)
    if missing:
        raise ValueError(f"Calibration is missing cameras: {sorted(missing)}")
    signature = _dataset_signature(session, calibration_path)
    manifest_path = output_dir / "full-scene-dataset.json"
    if manifest_path.is_file():
        cached = json.loads(manifest_path.read_text(encoding="utf-8"))
        if cached.get("inputSignature") == signature and cached.get("status") == "complete":
            cached["cacheHit"] = True
            return cached

    records = []
    for frame in session.frames:
        frame_dir = output_dir / "frames" / f"{frame.index:06d}"
        frame_dir.mkdir(parents=True, exist_ok=True)
        views = []
        for camera_id, source_path in frame.images.items():
            image = cv2.imread(str(source_path), cv2.IMREAD_COLOR)
            if image is None:
                raise ValueError(f"Could not read image: {source_path}")
            undistorted, _ = cameras[camera_id].undistort(image)
            target = frame_dir / f"{camera_id}.jpg"
            if not cv2.imwrite(str(target), undistorted, [cv2.IMWRITE_JPEG_QUALITY, 95]):
                raise ValueError(f"Could not write undistorted image: {target}")
            views.append({
                "cameraId": camera_id,
                "image": str(target.resolve()),
                "sourceImage": str(source_path.resolve()),
            })
        present = {view["cameraId"] for view in views}
        records.append({
            "frameIndex": frame.index,
            "timestampNs": frame.timestamp_ns,
            "cameraIds": sorted(present),
            "missingCameraIds": sorted(set(session.camera_ids) - present),
            "views": views,
        })
    calibration_summary = json.loads(calibration_path.read_text(encoding="utf-8-sig"))
    result = {
        "schemaVersion": 1,
        "status": "complete",
        "mode": "calibrated-full-scene",
        "inputSignature": signature,
        "dynamicSession": str(session.root),
        "calibrationSummary": str(calibration_path.resolve()),
        "coordinateFrame": calibration_summary.get("coordinateFrame", "apriltag:0"),
        "poseConvention": "worldToCamera/OpenCV",
        "cameraIds": list(session.camera_ids),
        "frameCount": len(records),
        "frames": records,
        "partialFrameIndices": [record["frameIndex"] for record in records if record["missingCameraIds"]],
        "cacheHit": False,
    }
    write_json(manifest_path, result)
    return result


def read_gaussian_ply(path: Path) -> dict[str, np.ndarray]:
    path = path.resolve()
    with path.open("rb") as stream:
        first = stream.readline().decode("ascii").strip()
        if first != "ply":
            raise ValueError(f"Not a PLY file: {path}")
        properties: list[str] = []
        vertex_count = 0
        vertex_element = False
        while True:
            raw_line = stream.readline()
            if not raw_line:
                raise ValueError(f"Incomplete PLY header: {path}")
            line = raw_line.decode("ascii").strip()
            if line == "format binary_little_endian 1.0":
                continue
            if line.startswith("element "):
                parts = line.split()
                vertex_element = parts[1] == "vertex"
                if vertex_element:
                    vertex_count = int(parts[2])
                continue
            if line.startswith("property ") and vertex_element:
                parts = line.split()
                if parts[1] != "float":
                    raise ValueError(f"Unsupported PLY property type in {path}: {line}")
                properties.append(parts[2])
                continue
            if line == "end_header":
                break
        required = {
            "x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity",
            "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3",
        }
        if not required.issubset(properties):
            raise ValueError(f"Gaussian PLY is missing properties: {sorted(required - set(properties))}")
        dtype = np.dtype([(name, "<f4") for name in properties])
        vertices = np.fromfile(stream, dtype=dtype, count=vertex_count)
    if len(vertices) != vertex_count:
        raise ValueError(f"Gaussian PLY ended early: expected {vertex_count}, found {len(vertices)}")
    return {
        "means": np.column_stack([vertices[name] for name in ("x", "y", "z")]).astype(np.float32),
        "scales": np.column_stack([vertices[name] for name in ("scale_0", "scale_1", "scale_2")]).astype(np.float32),
        "quats": np.column_stack([vertices[name] for name in ("rot_0", "rot_1", "rot_2", "rot_3")]).astype(np.float32),
        "opacities": np.asarray(vertices["opacity"], np.float32),
        "sh0": np.column_stack([vertices[name] for name in ("f_dc_0", "f_dc_1", "f_dc_2")]).astype(np.float32)[:, None, :],
    }


def _sample_indices(opacities: np.ndarray, maximum: int, seed: int) -> np.ndarray:
    count = len(opacities)
    if count <= maximum:
        return np.arange(count)
    rng = np.random.default_rng(seed)
    preferred_count = maximum // 2
    preferred = np.argpartition(opacities, -preferred_count)[-preferred_count:]
    remaining = np.setdiff1d(np.arange(count), preferred, assume_unique=False)
    sampled = rng.choice(remaining, maximum - preferred_count, replace=False)
    indices = np.concatenate([preferred, sampled])
    rng.shuffle(indices)
    return indices


def _write_sampled_ply(path: Path, gaussians: dict[str, np.ndarray]) -> None:
    means = gaussians["means"]
    sh0 = gaussians["sh0"][:, 0, :]
    names = (
        "x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity",
        "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3",
    )
    vertices = np.empty(len(means), dtype=np.dtype([(name, "<f4") for name in names]))
    for index, name in enumerate(("x", "y", "z")):
        vertices[name] = means[:, index]
    for index, name in enumerate(("f_dc_0", "f_dc_1", "f_dc_2")):
        vertices[name] = sh0[:, index]
    vertices["opacity"] = gaussians["opacities"]
    for index, name in enumerate(("scale_0", "scale_1", "scale_2")):
        vertices[name] = gaussians["scales"][:, index]
    for index, name in enumerate(("rot_0", "rot_1", "rot_2", "rot_3")):
        vertices[name] = gaussians["quats"][:, index]
    header = [
        "ply", "format binary_little_endian 1.0", f"element vertex {len(vertices)}",
        *[f"property float {name}" for name in names], "end_header",
    ]
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as stream:
        stream.write(("\n".join(header) + "\n").encode("ascii"))
        stream.write(vertices.tobytes(order="C"))


def initialize_from_da3(
    source_ply: Path,
    output_dir: Path,
    options: dict[str, Any],
) -> dict[str, Any]:
    import torch

    gaussians = read_gaussian_ply(source_ply)
    source_count = len(gaussians["means"])
    maximum = max(1_000, int(options.get("maximumInitialGaussians", 100_000)))
    seed = int(options.get("seed", 42))
    indices = _sample_indices(gaussians["opacities"], maximum, seed)
    sampled = {key: value[indices] for key, value in gaussians.items()}
    norms = np.linalg.norm(sampled["quats"], axis=1, keepdims=True)
    sampled["quats"] /= np.maximum(norms, 1e-8)
    output_dir.mkdir(parents=True, exist_ok=True)
    checkpoint = output_dir / "checkpoint.pt"
    torch.save({
        "step": 0,
        **{key: torch.from_numpy(value) for key, value in sampled.items()},
        "options": {**options, "sourcePly": str(source_ply.resolve())},
    }, checkpoint)
    canonical_ply = output_dir / "canonical-da3.ply"
    _write_sampled_ply(canonical_ply, sampled)
    report = {
        "schemaVersion": 1,
        "status": "complete",
        "backend": "depth-anything-3/imported-gaussians",
        "mode": "full-scene-da3-canonical",
        "frameIndex": int(options.get("frameIndex", 0)),
        "sourcePly": str(source_ply.resolve()),
        "sourceGaussianCount": source_count,
        "gaussianCount": len(indices),
        "checkpoint": str(checkpoint.resolve()),
        "ply": str(canonical_ply.resolve()),
    }
    write_json(output_dir / "static-report.json", report)
    return report
