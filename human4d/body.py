from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np

from .workspace import Workspace, read_json, write_json


COCO17 = [
    "nose", "left_eye", "right_eye", "left_ear", "right_ear",
    "left_shoulder", "right_shoulder", "left_elbow", "right_elbow",
    "left_wrist", "right_wrist", "left_hip", "right_hip",
    "left_knee", "right_knee", "left_ankle", "right_ankle",
]

ACTIVE_BONES = [
    "Root", "Hips", "Spine1", "Spine2", "Chest", "Neck1", "Neck2", "Head",
    "LeftShoulder", "LeftArm", "LeftForeArm", "LeftHand",
    "RightShoulder", "RightArm", "RightForeArm", "RightHand",
    "LeftLeg", "LeftShin", "LeftFoot", "RightLeg", "RightShin", "RightFoot",
]


def _targets(document: dict) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    frames = document["frames"]
    points = np.zeros((len(frames), len(COCO17), 3), dtype=np.float32)
    weights = np.zeros((len(frames), len(COCO17)), dtype=np.float32)
    for frame_index, frame in enumerate(frames):
        for joint_index, name in enumerate(COCO17):
            joint = frame.get("joints", {}).get(name)
            if not joint or len(joint.get("point", [])) != 3:
                continue
            points[frame_index, joint_index] = joint["point"]
            inliers = max(0.0, float(joint.get("inlierCount", 0)))
            error = max(0.0, float(joint.get("reprojectionErrorPx", 0)))
            weights[frame_index, joint_index] = min(1.5, inliers / 2.0) / (1.0 + error / 8.0)
    timestamps = np.asarray([frame.get("timestampNs", 0) for frame in frames], dtype=np.int64)
    return points, weights, timestamps


def _similarity_initialization(source: np.ndarray, targets: np.ndarray, weights: np.ndarray) -> tuple[float, np.ndarray, np.ndarray]:
    best = int(np.argmax((weights > 0).sum(axis=1)))
    valid = weights[best] > 0
    x = source[valid]
    y = targets[best, valid]
    x_center = x.mean(axis=0)
    y_center = y.mean(axis=0)
    x0 = x - x_center
    y0 = y - y_center
    u, singular, vt = np.linalg.svd(x0.T @ y0)
    rotation = vt.T @ u.T
    if np.linalg.det(rotation) < 0:
        vt[-1] *= -1
        rotation = vt.T @ u.T
    scale = float(np.clip(singular.sum() / max(np.square(x0).sum(), 1e-8), 0.6, 1.6))
    translations = np.zeros((len(targets), 3), dtype=np.float32)
    transformed = scale * (source @ rotation.T)
    for index in range(len(targets)):
        frame_valid = weights[index] > 0
        translations[index] = (targets[index, frame_valid] - transformed[frame_valid]).mean(axis=0) if frame_valid.any() else y_center
    return scale, rotation.astype(np.float32), translations


def _rotation_vector(matrix: np.ndarray) -> np.ndarray:
    from scipy.spatial.transform import Rotation

    return Rotation.from_matrix(matrix).as_rotvec().astype(np.float32)


def _pose_matrices(torch, roma, active_rotations, active_indices, bone_count):
    frame_count = active_rotations.shape[0]
    full = torch.zeros((frame_count, bone_count, 3), device=active_rotations.device, dtype=active_rotations.dtype)
    full[:, active_indices] = active_rotations
    rotations = roma.rotvec_to_rotmat(full)
    poses = torch.eye(4, device=active_rotations.device, dtype=active_rotations.dtype).reshape(1, 1, 4, 4).repeat(frame_count, bone_count, 1, 1)
    poses[:, :, :3, :3] = rotations
    return poses, full


def fit_anny_body(workspace: Workspace, *, config: dict) -> dict:
    import anny
    import roma
    import torch

    options = config["body"]
    device = torch.device(options.get("device", "cuda") if torch.cuda.is_available() else "cpu")
    dtype = torch.float32
    workspace.update_stage("body", "running", provider="anny", device=str(device))
    skeletons = read_json(workspace.path("skeletons.json"))
    target_np, weight_np, timestamps = _targets(skeletons)
    if not len(target_np) or not np.any(weight_np > 0):
        raise RuntimeError("No triangulated joints are available for body fitting")

    model = anny.create_fullbody_model(
        rig=str(options.get("rig", "soma")),
        topology=str(options.get("topology", "default")),
        pose_parameterization="local-ref",
    ).to(device=device, dtype=dtype)
    regressor = anny.KeypointsRegressor(model, COCO17, path="coco").to(device=device, dtype=dtype)
    with torch.no_grad():
        rest_keypoints = regressor(model())[0].cpu().numpy()
    scale_init, rotation_init, translation_init = _similarity_initialization(rest_keypoints, target_np, weight_np)

    active_indices = [model.bone_labels.index(name) for name in ACTIVE_BONES]
    phenotype = torch.full((len(target_np), len(model.phenotype_labels)), 0.5, device=device, dtype=dtype)
    active_rotations = torch.zeros((len(target_np), len(active_indices), 3), device=device, dtype=dtype, requires_grad=True)
    active_rotations.data[:, 0] = torch.as_tensor(_rotation_vector(rotation_init), device=device, dtype=dtype)
    translation = torch.tensor(translation_init, device=device, dtype=dtype, requires_grad=True)
    log_scale = torch.tensor(math.log(scale_init), device=device, dtype=dtype, requires_grad=True)
    target = torch.tensor(target_np, device=device, dtype=dtype)
    weights = torch.tensor(weight_np, device=device, dtype=dtype)

    global_steps = int(options.get("globalSteps", 80))
    pose_steps = int(options.get("poseSteps", 160))
    learning_rate = float(options.get("learningRate", 0.035))
    optimizer = torch.optim.Adam([active_rotations, translation, log_scale], lr=learning_rate)
    final_loss = 0.0
    for step in range(global_steps + pose_steps):
        optimizer.zero_grad(set_to_none=True)
        poses, _ = _pose_matrices(torch, roma, active_rotations, active_indices, model.bone_count)
        output = model(pose_parameters=poses, phenotype_kwargs=phenotype)
        scale = log_scale.exp()
        predicted = scale * regressor(output) + translation[:, None, :]
        distance = torch.sqrt(torch.square(predicted - target).sum(dim=-1) + 1e-6)
        data_loss = (weights * torch.nn.functional.smooth_l1_loss(distance, torch.zeros_like(distance), beta=0.04, reduction="none")).sum() / weights.sum().clamp_min(1.0)
        if step < global_steps:
            pose_loss = torch.square(active_rotations[:, 1:]).mean() * 20.0
        else:
            pose_loss = torch.square(active_rotations[:, 1:]).mean() * float(options.get("posePrior", 0.015))
        temporal = torch.square(active_rotations[1:] - active_rotations[:-1]).mean() * float(options.get("temporalPose", 0.08))
        if len(target_np) > 2:
            temporal = temporal + torch.square(translation[2:] - 2 * translation[1:-1] + translation[:-2]).mean() * float(options.get("temporalTranslation", 0.2))
        loss = data_loss + pose_loss + temporal
        loss.backward()
        if step < global_steps:
            active_rotations.grad[:, 1:] = 0
        torch.nn.utils.clip_grad_norm_([active_rotations, translation, log_scale], 5.0)
        optimizer.step()
        log_scale.data.clamp_(math.log(0.45), math.log(2.0))
        final_loss = float(loss.detach().cpu())

    with torch.no_grad():
        poses, full_rotations = _pose_matrices(torch, roma, active_rotations, active_indices, model.bone_count)
        output = model(pose_parameters=poses, phenotype_kwargs=phenotype)
        scale = log_scale.exp()
        vertices = (scale * output["vertices"] + translation[:, None, :]).cpu().numpy().astype(np.float32)
        fitted_keypoints = (scale * regressor(output) + translation[:, None, :]).cpu().numpy().astype(np.float32)
        rotations = full_rotations.cpu().numpy().astype(np.float32)
        translation_np = translation.cpu().numpy().astype(np.float32)
        scale_value = float(scale.cpu())
    faces = model.get_triangular_faces().cpu().numpy().astype(np.uint32)
    valid = weight_np > 0
    frame_errors = []
    for frame_index in range(len(target_np)):
        distances = np.linalg.norm(fitted_keypoints[frame_index] - target_np[frame_index], axis=-1)
        frame_errors.append(float(distances[valid[frame_index]].mean()) if valid[frame_index].any() else None)

    output_dir = workspace.path("body")
    output_dir.mkdir(parents=True, exist_ok=True)
    sequence_path = output_dir / "sequence.npz"
    np.savez_compressed(
        sequence_path,
        vertices=vertices,
        faces=faces,
        keypoints=fitted_keypoints,
        target_keypoints=target_np,
        target_weights=weight_np,
        pose_rotvec=rotations,
        translation=translation_np,
        scale=np.asarray(scale_value, dtype=np.float32),
        timestamps_ns=timestamps,
    )
    faces.tofile(output_dir / "faces.bin")
    frame_entries = []
    for index, (frame, frame_vertices) in enumerate(zip(skeletons["frames"], vertices)):
        filename = f"frame-{index:06d}.bin"
        frame_vertices.tofile(output_dir / filename)
        frame_entries.append({
            "index": index,
            "frameId": frame["frameId"],
            "sourceFrameIndex": frame.get("sourceFrameIndex"),
            "timestampNs": frame.get("timestampNs"),
            "file": filename,
            "meanJointErrorM": frame_errors[index],
        })
    metadata = {
        "schemaVersion": 1,
        "provider": "anny",
        "rig": str(options.get("rig", "soma")),
        "topology": str(options.get("topology", "default")),
        "coordinateFrame": skeletons.get("coordinateFrame", "apriltag:0"),
        "vertexCount": int(vertices.shape[1]),
        "faceCount": int(faces.shape[0]),
        "frameCount": int(vertices.shape[0]),
        "faces": "faces.bin",
        "frames": frame_entries,
        "metrics": {
            "optimizationLoss": final_loss,
            "meanJointErrorM": float(np.nanmean([value for value in frame_errors if value is not None])),
            "scale": scale_value,
        },
    }
    write_json(output_dir / "mesh.json", metadata)
    workspace.update_stage("body", "complete", output=str(sequence_path), metadata=str(output_dir / "mesh.json"), **metadata["metrics"])
    return {"status": "complete", "output": str(sequence_path), **metadata["metrics"], "frameCount": metadata["frameCount"]}
