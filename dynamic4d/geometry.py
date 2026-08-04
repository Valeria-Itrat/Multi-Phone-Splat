from __future__ import annotations

from pathlib import Path

import numpy as np

from .io import Camera, write_json


OPENCV_TO_OPENGL = np.diag([1.0, -1.0, -1.0, 1.0])


def audit_geometry(cameras: dict[str, Camera], output_dir: Path) -> dict:
    output_dir.mkdir(parents=True, exist_ok=True)
    rows = []
    for camera_id, camera in sorted(cameras.items()):
        rotation = camera.world_to_camera[:3, :3]
        determinant = float(np.linalg.det(rotation))
        orthogonality_error = float(np.linalg.norm(rotation.T @ rotation - np.eye(3)))
        center = camera.center_world
        center_in_camera = camera.world_to_camera @ np.r_[center, 1.0]
        center_roundtrip_error = float(np.linalg.norm(center_in_camera[:3]))
        if abs(determinant - 1.0) > 1e-3 or orthogonality_error > 1e-3 or center_roundtrip_error > 1e-6:
            raise ValueError(f"Invalid rigid world-to-camera transform for {camera_id}")
        rows.append({
            "cameraId": camera_id,
            "imageSize": list(camera.image_size),
            "cameraCenterWorldM": center.tolist(),
            "rotationDeterminant": determinant,
            "orthogonalityError": orthogonality_error,
            "centerRoundtripErrorM": center_roundtrip_error,
        })
    report = {
        "schemaVersion": 1,
        "coordinateFrame": "apriltag:0",
        "storedPoseConvention": "worldToCamera/OpenCV",
        "opencvAxes": {"x": "right", "y": "down", "z": "forward"},
        "openGlCameraFromOpenCvCamera": OPENCV_TO_OPENGL.tolist(),
        "cameraCount": len(rows),
        "cameras": rows,
    }
    write_json(output_dir / "geometry-audit.json", report)
    _write_camera_centers(output_dir / "camera-centers.ply", rows)
    return report


def _write_camera_centers(path: Path, cameras: list[dict]) -> None:
    lines = [
        "ply", "format ascii 1.0", f"element vertex {len(cameras)}",
        "property float x", "property float y", "property float z",
        "property uchar red", "property uchar green", "property uchar blue", "end_header",
    ]
    for camera in cameras:
        x, y, z = camera["cameraCenterWorldM"]
        lines.append(f"{x:.9f} {y:.9f} {z:.9f} 35 197 153")
    path.write_text("\n".join(lines) + "\n", encoding="ascii")
