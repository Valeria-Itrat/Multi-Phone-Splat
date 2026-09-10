from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .workspace import read_json


@dataclass(frozen=True)
class Camera:
    camera_id: str
    image_size: tuple[int, int]
    matrix: np.ndarray
    distortion: np.ndarray
    world_to_camera: np.ndarray

    @property
    def projection(self) -> np.ndarray:
        return self.matrix @ self.world_to_camera[:3, :]

    def scaled(self, width: int, height: int) -> "Camera":
        source_width, source_height = self.image_size
        if abs((width / height) / (source_width / source_height) - 1.0) > 0.01:
            raise ValueError(
                f"{self.camera_id} image {width}x{height} does not match calibration "
                f"aspect ratio {source_width}x{source_height}"
            )
        matrix = self.matrix.copy()
        matrix[0, :] *= width / source_width
        matrix[1, :] *= height / source_height
        return Camera(self.camera_id, (width, height), matrix, self.distortion.copy(), self.world_to_camera.copy())

    def rotated(self, degrees: int) -> "Camera":
        degrees = int(degrees) % 360
        width, height = self.image_size
        transforms = {
            0: (np.eye(3), (width, height)),
            90: (np.array([[0.0, -1.0, height - 1.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]]), (height, width)),
            180: (np.array([[-1.0, 0.0, width - 1.0], [0.0, -1.0, height - 1.0], [0.0, 0.0, 1.0]]), (width, height)),
            270: (np.array([[0.0, 1.0, 0.0], [-1.0, 0.0, width - 1.0], [0.0, 0.0, 1.0]]), (height, width)),
        }
        if degrees not in transforms:
            raise ValueError(f"{self.camera_id} rotation must be 0, 90, 180, or 270 degrees")
        image_transform, image_size = transforms[degrees]
        return Camera(
            self.camera_id,
            image_size,
            image_transform @ self.matrix,
            np.zeros_like(self.distortion),
            self.world_to_camera.copy(),
        )

    def upright_rotation(self, world_up: np.ndarray) -> int:
        image_up = self.world_to_camera[:3, :3] @ np.asarray(world_up, dtype=np.float64)
        horizontal, vertical = float(image_up[0]), float(image_up[1])
        if abs(vertical) >= abs(horizontal):
            return 0 if vertical < 0 else 180
        return 270 if horizontal > 0 else 90

    def to_json(self) -> dict:
        return {
            "cameraId": self.camera_id,
            "imageSize": list(self.image_size),
            "cameraMatrix": self.matrix.tolist(),
            "distortionCoefficients": self.distortion.reshape(-1).tolist(),
            "worldToCamera": self.world_to_camera.tolist(),
            "projectionMatrix": self.projection.tolist(),
        }


def load_cameras(calibration_summary_path: Path) -> dict[str, Camera]:
    summary = read_json(calibration_summary_path)
    if not str(summary.get("coordinateFrame", "")).startswith("apriltag:") or not summary.get("referenceTagMapped"):
        raise ValueError("Calibration must be anchored to a mapped AprilTag")
    intrinsics = read_json(Path(summary["outputs"]["intrinsics"]))["cameras"]
    extrinsics_document = read_json(Path(summary["outputs"]["extrinsics"]))
    if extrinsics_document.get("poseConvention") != "cameraFromReferenceTag":
        raise ValueError("Calibration extrinsics must map the reference-tag world frame into each camera")
    cameras: dict[str, Camera] = {}
    for camera_id, intrinsic in intrinsics.items():
        extrinsic = extrinsics_document["cameras"].get(camera_id)
        if not intrinsic.get("solved") or not extrinsic or not extrinsic.get("solved"):
            continue
        cameras[camera_id] = Camera(
            camera_id=camera_id,
            image_size=tuple(int(value) for value in intrinsic["imageSize"]),
            matrix=np.asarray(intrinsic["cameraMatrix"], dtype=np.float64),
            distortion=np.asarray(intrinsic["distortionCoefficients"], dtype=np.float64),
            world_to_camera=np.asarray(extrinsic["matrix4x4"], dtype=np.float64),
        )
    if len(cameras) < 2:
        raise ValueError("At least two solved cameras are required")
    return cameras
