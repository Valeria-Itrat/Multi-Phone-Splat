from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from .base import PerceptionProvider
from .torchvision_provider import COCO17_JOINTS


class RTMPosePerceptionProvider(PerceptionProvider):
    """RTMPose multi-person joints with Torchvision masks for later rendering."""

    name = "rtmpose"

    def __init__(self, config: dict[str, Any]):
        import torch

        if os.name == "nt":
            self._torch_dlls = os.add_dll_directory(str(Path(torch.__file__).parent / "lib"))
        from rtmlib import Body
        from torchvision.models.detection import (
            MaskRCNN_ResNet50_FPN_V2_Weights,
            maskrcnn_resnet50_fpn_v2,
        )

        requested_device = str(config.get("device", "cuda"))
        self.device = torch.device(requested_device if requested_device != "cuda" or torch.cuda.is_available() else "cpu")
        self.torch = torch
        self.keypoint_threshold = float(config.get("keypointScoreThreshold", 0.3))
        self.person_threshold = float(config.get("personScoreThreshold", 0.5))
        self.object_threshold = float(config.get("objectScoreThreshold", 0.55))
        self.pose_model = Body(
            mode=str(config.get("rtmposeMode", "balanced")),
            backend="onnxruntime",
            device="cuda" if self.device.type == "cuda" else "cpu",
        )
        self.mask_model = maskrcnn_resnet50_fpn_v2(
            weights=MaskRCNN_ResNet50_FPN_V2_Weights.DEFAULT
        ).to(self.device).eval()

    @staticmethod
    def _center(keypoints: np.ndarray, scores: np.ndarray) -> np.ndarray:
        valid = keypoints[scores >= 0.2]
        return valid.mean(axis=0) if len(valid) else keypoints.mean(axis=0)

    def _person(self, points: np.ndarray, scores: np.ndarray) -> dict:
        return {
            "personScore": float(scores.mean()),
            "keypoints": [
                {
                    "name": name,
                    "x": float(point[0]),
                    "y": float(point[1]),
                    "confidence": float(score),
                    "valid": float(score) >= self.keypoint_threshold,
                }
                for name, point, score in zip(COCO17_JOINTS, points, scores)
            ],
        }

    def infer(self, rgb_image: np.ndarray) -> dict:
        bgr = cv2.cvtColor(rgb_image, cv2.COLOR_RGB2BGR)
        points, scores = self.pose_model(bgr)
        people = [
            self._person(person_points, person_scores)
            for person_points, person_scores in zip(points, scores)
            if float(person_scores.mean()) >= self.person_threshold
        ]

        height, width = rgb_image.shape[:2]
        selected_index = None
        selected_center = None
        if people:
            centers = [
                self._center(
                    np.asarray([[item["x"], item["y"]] for item in person["keypoints"]]),
                    np.asarray([item["confidence"] for item in person["keypoints"]]),
                )
                for person in people
            ]
            image_center = np.asarray([width * 0.5, height * 0.5])
            selected_index = min(range(len(people)), key=lambda index: np.linalg.norm(centers[index] - image_center))
            selected_center = centers[selected_index]

        tensor = self.torch.from_numpy(np.ascontiguousarray(rgb_image)).permute(2, 0, 1).float().div_(255.0).to(self.device)
        with self.torch.inference_mode():
            masks = self.mask_model([tensor])[0]
        empty_mask = np.zeros((height, width), dtype=np.uint8)
        person_mask = empty_mask.copy()
        person_box = None
        person_candidates = [
            index for index, (label, score) in enumerate(zip(masks["labels"].tolist(), masks["scores"].tolist()))
            if label == 1 and score >= self.person_threshold
        ]
        if person_candidates:
            boxes = masks["boxes"].detach().cpu().numpy()
            mask_index = min(
                person_candidates,
                key=lambda index: np.linalg.norm(
                    np.asarray([(boxes[index, 0] + boxes[index, 2]) * 0.5, (boxes[index, 1] + boxes[index, 3]) * 0.5])
                    - (selected_center if selected_center is not None else np.asarray([width * 0.5, height * 0.5]))
                ),
            )
            person_box = boxes[mask_index]
            person_mask = (masks["masks"][mask_index, 0].detach().cpu().numpy() >= 0.5).astype(np.uint8) * 255

        object_mask = empty_mask.copy()
        object_label = None
        object_score = 0.0
        if person_box is not None:
            x1, y1, x2, y2 = person_box
            expanded = np.asarray([x1 - (x2 - x1) * 0.35, y1 - (y2 - y1) * 0.25, x2 + (x2 - x1) * 0.35, y2 + (y2 - y1) * 0.25])
            boxes = masks["boxes"].detach().cpu().numpy()
            for index, (label, score, box) in enumerate(zip(masks["labels"].tolist(), masks["scores"].tolist(), boxes)):
                center = np.asarray([(box[0] + box[2]) * 0.5, (box[1] + box[3]) * 0.5])
                if label == 1 or score < self.object_threshold or not (
                    expanded[0] <= center[0] <= expanded[2] and expanded[1] <= center[1] <= expanded[3]
                ):
                    continue
                if score > object_score:
                    object_mask = (masks["masks"][index, 0].detach().cpu().numpy() >= 0.5).astype(np.uint8) * 255
                    object_label, object_score = int(label), float(score)

        selected = people[selected_index] if selected_index is not None else {"personScore": 0.0, "keypoints": []}
        return {
            "provider": self.name,
            "jointSchema": self.joint_schema,
            "personScore": selected["personScore"],
            "selectedPersonIndex": selected_index,
            "people": people,
            "keypoints": selected["keypoints"],
            "objectLabel": object_label,
            "objectScore": object_score,
            "personMask": person_mask,
            "objectMask": object_mask,
        }
