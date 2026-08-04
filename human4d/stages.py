from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from .cameras import Camera, load_cameras
from .association import associate_people
from .geometry import smooth_trajectory, triangulate_ransac
from .providers import create_perception_provider
from .workspace import Workspace, read_json, write_json


def _selected_frames(frames: list[dict], config: dict) -> list[dict]:
    selection = config["frames"]
    start = int(selection["start"])
    stride = int(selection["stride"])
    selected = frames[start::stride]
    if selection["count"] is not None:
        selected = selected[: int(selection["count"])]
    if not selected:
        raise ValueError("The frame selection is empty")
    return selected


def _load_photometric_profile(path: Path | None) -> dict | None:
    if not path:
        return None
    profile = read_json(path)
    if profile.get("profileType") != "mcc24-srgb-channel-affine":
        raise ValueError("Unsupported photometric profile")
    return profile


def _apply_photometric(image: np.ndarray, camera_id: str, profile: dict | None) -> np.ndarray:
    if not profile:
        return image
    correction = profile.get("cameras", {}).get(camera_id)
    if not correction or correction.get("status") != "ready":
        raise ValueError(f"Photometric profile is not ready for {camera_id}")
    scale = np.asarray(correction["rgbScale"], dtype=np.float32).reshape(1, 1, 3)
    offset = np.asarray(correction["rgbOffset"], dtype=np.float32).reshape(1, 1, 3)
    rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    corrected = np.clip(rgb * scale + offset, 0.0, 1.0)
    return cv2.cvtColor(np.round(corrected * 255.0).astype(np.uint8), cv2.COLOR_RGB2BGR)


def _rotate_image(image: np.ndarray, degrees: int) -> np.ndarray:
    rotations = {
        0: lambda value: value,
        90: lambda value: cv2.rotate(value, cv2.ROTATE_90_CLOCKWISE),
        180: lambda value: cv2.rotate(value, cv2.ROTATE_180),
        270: lambda value: cv2.rotate(value, cv2.ROTATE_90_COUNTERCLOCKWISE),
    }
    return rotations[int(degrees) % 360](image)


def _axis_vector(name: str) -> np.ndarray:
    sign = -1.0 if name.startswith("-") else 1.0
    axis = name[-1]
    vector = np.zeros(3, dtype=np.float64)
    vector[{"x": 0, "y": 1, "z": 2}[axis]] = sign
    return vector


def prepare_dataset(
    workspace: Workspace,
    *,
    capture_manifest_path: Path,
    calibration_summary_path: Path,
    config: dict,
    photometric_profile_path: Path | None = None,
) -> dict:
    workspace.update_stage("prepare", "running")
    manifest = read_json(capture_manifest_path)
    session_root = capture_manifest_path.parent
    cameras = load_cameras(calibration_summary_path)
    photometric = _load_photometric_profile(photometric_profile_path) if config["prepare"].get("applyPhotometricProfile") else None
    frames = []
    scaled_cameras: dict[str, Camera] = {}
    quality = int(config["prepare"].get("jpegQuality", 95))
    camera_rotations = config["prepare"].get("cameraRotations", "fromCalibration")
    world_up = _axis_vector(str(config["prepare"].get("worldUpAxis", "-y")))
    for output_index, frame in enumerate(_selected_frames(manifest.get("frames", []), config)):
        frame_id = f"frame-{output_index:06d}"
        views = []
        for file in frame.get("files", []):
            camera_id = str(file.get("cameraId") or file.get("device") or "").lower()
            if file.get("dropped") or file.get("transferFailed") or camera_id not in cameras:
                continue
            source = session_root / str(frame["folder"]) / str(file["file"])
            if not source.exists():
                continue
            image = cv2.imread(str(source), cv2.IMREAD_COLOR)
            if image is None:
                continue
            height, width = image.shape[:2]
            camera = cameras[camera_id].scaled(width, height)
            rotation = (
                camera.upright_rotation(world_up)
                if camera_rotations == "fromCalibration"
                else int(camera_rotations.get(camera_id, 0)) % 360
            )
            undistorted = cv2.undistort(image, camera.matrix, camera.distortion, None, camera.matrix)
            oriented = _rotate_image(undistorted, rotation)
            camera = camera.rotated(rotation)
            scaled_cameras[camera_id] = camera
            corrected = _apply_photometric(oriented, camera_id, photometric)
            relative_image = Path("inputs") / frame_id / f"{camera_id}.jpg"
            target = workspace.root / relative_image
            target.parent.mkdir(parents=True, exist_ok=True)
            if not cv2.imwrite(str(target), corrected, [cv2.IMWRITE_JPEG_QUALITY, quality]):
                raise OSError(f"Could not write {target}")
            views.append({
                "cameraId": camera_id,
                "image": relative_image.as_posix(),
                "sourceImage": str(source.resolve()),
                "actualLeaderNs": file.get("actualLeaderNs"),
                "rotationDegrees": rotation,
            })
        if len(views) < 2:
            shutil.rmtree(workspace.path("inputs", frame_id), ignore_errors=True)
            continue
        frames.append({
            "frameId": frame_id,
            "sourceFrameIndex": frame.get("frameIndex", frame.get("sequenceIndex", output_index)),
            "timestampNs": frame.get("groupedLeaderNs"),
            "views": sorted(views, key=lambda view: view["cameraId"]),
        })
    if not frames:
        raise ValueError("No calibrated multi-view frames could be prepared")
    dataset = {
        "schemaVersion": 1,
        "sessionId": manifest.get("session", session_root.name),
        "coordinateFrame": "apriltag:0",
        "poseConvention": "worldToCamera",
        "jointSchema": "coco17",
        "photometricProfile": str(photometric_profile_path.resolve()) if photometric_profile_path else None,
        "cameras": {camera_id: camera.to_json() for camera_id, camera in sorted(scaled_cameras.items())},
        "frames": frames,
    }
    output = workspace.path("dataset.json")
    write_json(output, dataset)
    workspace.update_stage("prepare", "complete", output=str(output), frameCount=len(frames), cameraCount=len(scaled_cameras))
    return dataset


def run_perception(workspace: Workspace, *, config: dict) -> dict:
    workspace.update_stage("perception", "running", provider=config["perception"]["provider"])
    dataset = read_json(workspace.path("dataset.json"))
    provider = create_perception_provider(config["perception"])
    detections = 0
    for frame in dataset["frames"]:
        for view in frame["views"]:
            image_path = workspace.root / view["image"]
            bgr = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
            if bgr is None:
                raise OSError(f"Could not read prepared image {image_path}")
            result = provider.infer(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB))
            output_dir = workspace.path("perception", frame["frameId"])
            output_dir.mkdir(parents=True, exist_ok=True)
            person_mask_path = output_dir / f"{view['cameraId']}-person.png"
            object_mask_path = output_dir / f"{view['cameraId']}-object.png"
            cv2.imwrite(str(person_mask_path), result.pop("personMask"))
            cv2.imwrite(str(object_mask_path), result.pop("objectMask"))
            result.update({
                "cameraId": view["cameraId"],
                "frameId": frame["frameId"],
                "personMask": str(person_mask_path.relative_to(workspace.root).as_posix()),
                "objectMask": str(object_mask_path.relative_to(workspace.root).as_posix()),
            })
            write_json(output_dir / f"{view['cameraId']}.json", result)
            detections += int(bool(result.get("keypoints")))
    output = workspace.path("perception")
    workspace.update_stage("perception", "complete", output=str(output), viewDetections=detections, provider=provider.name)
    return {"output": str(output), "viewDetections": detections, "provider": provider.name}


def triangulate_skeletons(workspace: Workspace, *, config: dict) -> dict:
    workspace.update_stage("triangulate", "running")
    dataset = read_json(workspace.path("dataset.json"))
    cameras = dataset["cameras"]
    options = config["triangulation"]
    frame_results = []
    joint_names: set[str] = set()
    for frame in dataset["frames"]:
        observations_by_joint: dict[str, list[dict[str, Any]]] = {}
        view_observations = {}
        for view in frame["views"]:
            observation_path = workspace.path("perception", frame["frameId"], f"{view['cameraId']}.json")
            if not observation_path.exists():
                continue
            observation = read_json(observation_path)
            view_observations[view["cameraId"]] = observation
        people_by_camera = {
            camera_id: observation.get("people") or [{
                "personScore": observation.get("personScore", 0.0),
                "keypoints": observation.get("keypoints", []),
            }]
            for camera_id, observation in view_observations.items()
            if observation.get("keypoints") or observation.get("people")
        }
        association = associate_people(
            people_by_camera,
            {camera_id: camera["projectionMatrix"] for camera_id, camera in cameras.items()},
            threshold_px=float(options.get("associationThresholdPx", 60.0)),
        )
        for view in frame["views"]:
            observation = view_observations.get(view["cameraId"])
            if not observation:
                continue
            projection = cameras[view["cameraId"]]["projectionMatrix"]
            people = people_by_camera.get(view["cameraId"], [])
            selected_index = association["selected"].get(view["cameraId"], 0)
            selected = people[selected_index] if people and selected_index < len(people) else {"keypoints": []}
            for keypoint in selected.get("keypoints", []):
                if not keypoint.get("valid"):
                    continue
                name = keypoint["name"]
                joint_names.add(name)
                observations_by_joint.setdefault(name, []).append({
                    "cameraId": view["cameraId"],
                    "point": [keypoint["x"], keypoint["y"]],
                    "confidence": keypoint["confidence"],
                    "projection": projection,
                })
        joints = {}
        for name, observations in observations_by_joint.items():
            if len(observations) < int(options["minimumViews"]):
                continue
            result = triangulate_ransac(
                observations,
                threshold_px=float(options["ransacReprojectionThresholdPx"]),
                minimum_inliers=int(options["minimumInliers"]),
                refine_loss=str(options["refineLoss"]),
            )
            if result:
                joints[name] = result
        frame_results.append({
            "frameId": frame["frameId"],
            "sourceFrameIndex": frame["sourceFrameIndex"],
            "timestampNs": frame["timestampNs"],
            "association": association,
            "joints": joints,
        })

    smoothness = float(options.get("temporalSmoothness", 0.0))
    for name in joint_names:
        points = [frame["joints"].get(name, {}).get("point") for frame in frame_results]
        weights = [float(frame["joints"].get(name, {}).get("inlierCount", 0)) for frame in frame_results]
        smoothed = smooth_trajectory(points, weights, smoothness)
        for frame, point in zip(frame_results, smoothed):
            if name in frame["joints"] and point is not None:
                frame["joints"][name]["pointRaw"] = frame["joints"][name]["point"]
                frame["joints"][name]["point"] = point

    solved = sum(len(frame["joints"]) for frame in frame_results)
    document = {
        "schemaVersion": 1,
        "coordinateFrame": "apriltag:0",
        "jointSchema": dataset["jointSchema"],
        "frames": frame_results,
        "metrics": {
            "frameCount": len(frame_results),
            "solvedJointCount": solved,
            "averageJointsPerFrame": solved / max(len(frame_results), 1),
        },
    }
    output = workspace.path("skeletons.json")
    write_json(output, document)
    workspace.update_stage("triangulate", "complete", output=str(output), **document["metrics"])
    return document
