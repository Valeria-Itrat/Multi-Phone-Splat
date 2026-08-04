from __future__ import annotations

from typing import Any

import numpy as np

from .base import PerceptionProvider


COCO17_JOINTS = [
    "nose", "left_eye", "right_eye", "left_ear", "right_ear",
    "left_shoulder", "right_shoulder", "left_elbow", "right_elbow",
    "left_wrist", "right_wrist", "left_hip", "right_hip",
    "left_knee", "right_knee", "left_ankle", "right_ankle",
]


class TorchvisionPerceptionProvider(PerceptionProvider):
    """Portable baseline using official torchvision COCO models.

    It intentionally sits behind the provider interface so SAM 2 and MMPose can
    replace it without changing dataset preparation or triangulation.
    """

    name = "torchvision"

    def __init__(self, config: dict[str, Any]):
        import torch
        from torchvision.models.detection import (
            KeypointRCNN_ResNet50_FPN_Weights,
            MaskRCNN_ResNet50_FPN_V2_Weights,
            keypointrcnn_resnet50_fpn,
            maskrcnn_resnet50_fpn_v2,
        )

        requested_device = str(config.get("device", "cuda"))
        self.device = torch.device(requested_device if requested_device != "cuda" or torch.cuda.is_available() else "cpu")
        self.person_threshold = float(config.get("personScoreThreshold", 0.75))
        self.person_selection = str(config.get("personSelection", "center"))
        self.keypoint_threshold = float(config.get("keypointScoreThreshold", 0.35))
        self.object_threshold = float(config.get("objectScoreThreshold", 0.55))
        self.torch = torch
        self.mask_model = maskrcnn_resnet50_fpn_v2(weights=MaskRCNN_ResNet50_FPN_V2_Weights.DEFAULT).to(self.device).eval()
        self.pose_model = keypointrcnn_resnet50_fpn(weights=KeypointRCNN_ResNet50_FPN_Weights.DEFAULT).to(self.device).eval()

    @staticmethod
    def _best_index(output: dict, *, label: int, threshold: float) -> int | None:
        for index, (candidate_label, score) in enumerate(zip(output["labels"].tolist(), output["scores"].tolist())):
            if candidate_label == label and score >= threshold:
                return index
        return None

    def _person_index(self, output: dict, *, width: int, height: int) -> int | None:
        candidates = []
        boxes = output["boxes"].detach().cpu().numpy()
        for index, (label, score, box) in enumerate(zip(output["labels"].tolist(), output["scores"].tolist(), boxes)):
            if label != 1 or score < self.person_threshold:
                continue
            if self.person_selection == "score":
                return index
            center_x = (box[0] + box[2]) * 0.5 / max(width, 1)
            center_y = (box[1] + box[3]) * 0.5 / max(height, 1)
            distance = (center_x - 0.5) ** 2 + (center_y - 0.5) ** 2
            candidates.append((distance, -score, index))
        return min(candidates)[2] if candidates else None

    def infer(self, rgb_image: np.ndarray) -> dict:
        torch = self.torch
        tensor = torch.from_numpy(np.ascontiguousarray(rgb_image)).permute(2, 0, 1).float().div_(255.0).to(self.device)
        with torch.inference_mode():
            masks_output = self.mask_model([tensor])[0]
            pose_output = self.pose_model([tensor])[0]

        height, width = rgb_image.shape[:2]
        empty_mask = np.zeros((height, width), dtype=np.uint8)
        person_index = self._person_index(masks_output, width=width, height=height)
        person_mask = empty_mask.copy()
        person_box = None
        person_score = 0.0
        if person_index is not None:
            person_mask = (masks_output["masks"][person_index, 0].detach().cpu().numpy() >= 0.5).astype(np.uint8) * 255
            person_box = masks_output["boxes"][person_index].detach().cpu().numpy()
            person_score = float(masks_output["scores"][person_index])

        object_mask = empty_mask.copy()
        object_label = None
        object_score = 0.0
        if person_box is not None:
            x1, y1, x2, y2 = person_box
            margin_x, margin_y = (x2 - x1) * 0.35, (y2 - y1) * 0.25
            expanded = np.array([x1 - margin_x, y1 - margin_y, x2 + margin_x, y2 + margin_y])
            for index, (label, score, box) in enumerate(zip(
                masks_output["labels"].tolist(), masks_output["scores"].tolist(), masks_output["boxes"].detach().cpu().numpy()
            )):
                if label == 1 or score < self.object_threshold:
                    continue
                center = np.array([(box[0] + box[2]) * 0.5, (box[1] + box[3]) * 0.5])
                near_person = expanded[0] <= center[0] <= expanded[2] and expanded[1] <= center[1] <= expanded[3]
                if near_person and score > object_score:
                    object_mask = (masks_output["masks"][index, 0].detach().cpu().numpy() >= 0.5).astype(np.uint8) * 255
                    object_label = int(label)
                    object_score = float(score)

        pose_index = self._person_index(pose_output, width=width, height=height)
        keypoints = []
        if pose_index is not None:
            points = pose_output["keypoints"][pose_index].detach().cpu().numpy()
            scores_tensor = pose_output.get("keypoints_scores")
            scores = scores_tensor[pose_index].detach().cpu().numpy() if scores_tensor is not None else points[:, 2]
            for name, point, score in zip(COCO17_JOINTS, points, scores):
                confidence = float(score)
                keypoints.append({
                    "name": name,
                    "x": float(point[0]),
                    "y": float(point[1]),
                    "confidence": confidence,
                    "valid": confidence >= self.keypoint_threshold,
                })

        return {
            "provider": self.name,
            "jointSchema": self.joint_schema,
            "personScore": person_score,
            "objectLabel": object_label,
            "objectScore": object_score,
            "keypoints": keypoints,
            "personMask": person_mask,
            "objectMask": object_mask,
        }
