from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np


CAMERA_ID = re.compile(r"(?<![A-Za-z0-9])(cam-\d+)(?!\d)", re.IGNORECASE)


def read_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2), encoding="utf-8")


def _resolve(document_path: Path, value: str) -> Path:
    path = Path(value)
    return path if path.is_absolute() else (document_path.parent / path).resolve()


@dataclass(frozen=True)
class FrameGroup:
    index: int
    timestamp_ns: int
    spread_ns: int
    images: dict[str, Path]
    target_errors_ns: dict[str, int]


@dataclass(frozen=True)
class CaptureSession:
    root: Path
    frames: tuple[FrameGroup, ...]
    camera_ids: tuple[str, ...]

    @classmethod
    def load(cls, root: Path) -> "CaptureSession":
        root = root.resolve()
        manifest_path = root / "frame-manifest.json"
        if not manifest_path.is_file():
            raise ValueError(f"Capture session has no frame-manifest.json: {root}")
        manifest = read_json(manifest_path)
        unity = manifest.get("unity") or {}
        original_take = None
        if unity.get("layout") == "camera-folders":
            source = Path(unity["source"])
            workspace = root.parent.parent
            original_take = (workspace / source).resolve()
            if source.is_absolute() or len(source.parts) != 2 or not original_take.is_relative_to(workspace) or ".." in source.parts:
                raise ValueError("Invalid Unity take path")
        groups: list[FrameGroup] = []
        session_cameras: set[str] = set()
        seen_indices: set[int] = set()
        seen_timestamps: set[int] = set()
        raw_groups = manifest.get("frames", manifest.get("groups", []))
        for raw_group in raw_groups:
            index = int(raw_group.get("sequenceIndex", raw_group.get("frameIndex")))
            timestamp = int(raw_group.get("groupedLeaderNs", raw_group.get("targetLeaderNs", 0)))
            if index in seen_indices:
                raise ValueError(f"Duplicate frame index {index} in {manifest_path}")
            if timestamp and timestamp in seen_timestamps:
                raise ValueError(f"Duplicate timestamp {timestamp} in {manifest_path}")
            images: dict[str, Path] = {}
            target_errors: dict[str, int] = {}
            folder = root / str(raw_group["folder"])
            for item in raw_group.get("files", []):
                if item.get("dropped") or item.get("transferFailed") or not item.get("file"):
                    continue
                camera_id = str(item.get("cameraId") or item.get("device") or "").lower()
                if not camera_id:
                    match = CAMERA_ID.search(str(item["file"]))
                    camera_id = match.group(1).lower() if match else ""
                if not camera_id or camera_id in images:
                    raise ValueError(f"Missing or duplicate camera ID in frame {index}")
                if original_take is None:
                    image_path = folder / str(item["file"])
                else:
                    image = str(item.get("image", ""))
                    if not re.fullmatch(r"Cam_\d+/frame_\d{6,}\.png", image, re.IGNORECASE):
                        raise ValueError("Invalid Unity image path")
                    image_path = (original_take / image).resolve()
                    if not image_path.is_relative_to(original_take):
                        raise ValueError("Unity image is outside the capture")
                if not image_path.is_file():
                    raise ValueError(f"Transferred image is missing: {image_path}")
                images[camera_id] = image_path
                target_errors[camera_id] = int(item.get("targetLeaderErrorNs") or 0)
            session_cameras.update(images)
            seen_indices.add(index)
            if timestamp:
                seen_timestamps.add(timestamp)
            groups.append(FrameGroup(index, timestamp, int(raw_group.get("spreadNs", 0)), images, target_errors))
        if not groups:
            raise ValueError(f"Capture session contains no complete frame groups: {root}")
        groups.sort(key=lambda frame: frame.index)
        expected_indices = list(range(groups[0].index, groups[-1].index + 1))
        if [frame.index for frame in groups] != expected_indices:
            raise ValueError("Frame indices are not contiguous")
        return cls(root, tuple(groups), tuple(sorted(session_cameras)))

    def synchronization_report(self, maximum_spread_ms: float) -> dict[str, Any]:
        maximum_spread_ns = int(maximum_spread_ms * 1_000_000)
        per_camera = {}
        for camera_id in self.camera_ids:
            errors = [abs(frame.target_errors_ns[camera_id]) for frame in self.frames if camera_id in frame.target_errors_ns]
            per_camera[camera_id] = {
                "medianTargetErrorMs": float(np.median(errors) / 1_000_000) if errors else None,
                "maximumTargetErrorMs": max(errors) / 1_000_000 if errors else None,
                "violationCount": sum(error > maximum_spread_ns for error in errors),
                "availableFrameCount": len(errors),
                "missingFrameCount": len(self.frames) - len(errors),
            }
        violations = [
            {"frameIndex": frame.index, "spreadNs": frame.spread_ns, "spreadMs": frame.spread_ns / 1_000_000}
            for frame in self.frames
            if frame.spread_ns > maximum_spread_ns
        ]
        return {
            "maximumAllowedSpreadMs": maximum_spread_ms,
            "maximumObservedSpreadMs": max(frame.spread_ns for frame in self.frames) / 1_000_000,
            "violationCount": len(violations),
            "violations": violations,
            "perCamera": per_camera,
            "partialFrameIndices": [frame.index for frame in self.frames if set(frame.images) != set(self.camera_ids)],
        }

    def excluding_cameras(self, excluded_camera_ids: set[str]) -> "CaptureSession":
        excluded = {camera_id.lower() for camera_id in excluded_camera_ids}
        if not excluded:
            return self
        included = tuple(camera_id for camera_id in self.camera_ids if camera_id not in excluded)
        if len(included) < 2:
            raise ValueError("Dynamic reconstruction requires at least two included cameras")
        frames = []
        for frame in self.frames:
            images = {camera_id: frame.images[camera_id] for camera_id in included if camera_id in frame.images}
            errors = {camera_id: frame.target_errors_ns.get(camera_id, 0) for camera_id in images}
            error_values = list(errors.values())
            spread_ns = max(error_values) - min(error_values) if error_values else 0
            frames.append(FrameGroup(frame.index, frame.timestamp_ns, spread_ns, images, errors))
        return CaptureSession(self.root, tuple(frames), included)

    def require_synchronized(self, maximum_spread_ms: float) -> None:
        report = self.synchronization_report(maximum_spread_ms)
        if report["violationCount"]:
            raise ValueError(
                f"{report['violationCount']} frame groups exceed the {maximum_spread_ms:.3f} ms "
                f"synchronization limit (maximum {report['maximumObservedSpreadMs']:.3f} ms)"
            )


@dataclass(frozen=True)
class Camera:
    camera_id: str
    image_size: tuple[int, int]
    matrix: np.ndarray
    distortion: np.ndarray
    world_to_camera: np.ndarray

    @property
    def center_world(self) -> np.ndarray:
        rotation = self.world_to_camera[:3, :3]
        return -rotation.T @ self.world_to_camera[:3, 3]

    def for_image(self, width: int, height: int) -> "Camera":
        source_width, source_height = self.image_size
        if abs((width / height) / (source_width / source_height) - 1.0) > 0.01:
            raise ValueError(
                f"{self.camera_id}: image {width}x{height} does not match calibration "
                f"aspect ratio {source_width}x{source_height}"
            )
        matrix = self.matrix.copy()
        matrix[0, :] *= width / source_width
        matrix[1, :] *= height / source_height
        return Camera(self.camera_id, (width, height), matrix, self.distortion.copy(), self.world_to_camera.copy())

    def undistort(self, image: np.ndarray) -> tuple[np.ndarray, "Camera"]:
        height, width = image.shape[:2]
        scaled = self.for_image(width, height)
        result = cv2.undistort(image, scaled.matrix, scaled.distortion, None, scaled.matrix)
        return result, Camera(
            scaled.camera_id,
            scaled.image_size,
            scaled.matrix,
            np.zeros_like(scaled.distortion),
            scaled.world_to_camera,
        )


def load_calibration(summary_path: Path) -> dict[str, Camera]:
    summary_path = summary_path.resolve()
    summary = read_json(summary_path)
    coordinate_frame = str(summary.get("coordinateFrame", ""))
    april_tag_frame = coordinate_frame.startswith("apriltag:") and summary.get("referenceTagMapped")
    camera_frame = coordinate_frame.startswith("camera:")
    if not april_tag_frame and not camera_frame:
        raise ValueError("Calibration must be anchored to a mapped AprilTag or reference camera")
    intrinsics = read_json(_resolve(summary_path, summary["outputs"]["intrinsics"]))["cameras"]
    extrinsics = read_json(_resolve(summary_path, summary["outputs"]["extrinsics"]))
    expected_convention = "cameraFromReferenceTag" if april_tag_frame else "cameraFromReferenceCamera"
    if extrinsics.get("poseConvention") != expected_convention:
        raise ValueError(f"Expected {expected_convention} OpenCV extrinsics")
    cameras: dict[str, Camera] = {}
    for camera_id, intrinsic in intrinsics.items():
        pose = extrinsics.get("cameras", {}).get(camera_id)
        if not intrinsic.get("solved") or not pose or not pose.get("solved"):
            continue
        cameras[camera_id] = Camera(
            camera_id,
            tuple(map(int, intrinsic["imageSize"])),
            np.asarray(intrinsic["cameraMatrix"], dtype=np.float64),
            np.asarray(intrinsic["distortionCoefficients"], dtype=np.float64),
            np.asarray(pose["matrix4x4"], dtype=np.float64),
        )
    if len(cameras) < 2:
        raise ValueError("At least two solved calibrated cameras are required")
    return cameras
