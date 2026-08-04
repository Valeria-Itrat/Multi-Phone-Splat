from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from .io import write_json


class _SemanticInstances:
    def __init__(self, options: dict[str, Any]):
        import torch
        from torchvision.models.detection import MaskRCNN_ResNet50_FPN_V2_Weights, maskrcnn_resnet50_fpn_v2

        self.torch = torch
        self.device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self.model = maskrcnn_resnet50_fpn_v2(weights=MaskRCNN_ResNet50_FPN_V2_Weights.DEFAULT)
        self.model.to(self.device).eval()
        self.score_threshold = float(options.get("semanticScoreThreshold", 0.70))
        self.overlap_threshold = float(options.get("semanticMotionOverlap", 0.04))

    def fuse(self, image: np.ndarray, motion_mask: np.ndarray) -> tuple[np.ndarray, int]:
        rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
        tensor = self.torch.from_numpy(rgb).permute(2, 0, 1).float().div_(255).to(self.device)
        with self.torch.inference_mode():
            prediction = self.model([tensor])[0]
        semantic = np.zeros_like(motion_mask)
        accepted = 0
        motion = motion_mask > 0
        dilation = cv2.dilate(motion_mask, np.ones((15, 15), np.uint8)) > 0
        for score, instance in zip(prediction["scores"].tolist(), prediction["masks"][:, 0]):
            if score < self.score_threshold:
                break
            candidate = instance.detach().cpu().numpy() >= 0.5
            area = int(np.count_nonzero(candidate))
            if not area:
                continue
            overlap = np.count_nonzero(candidate & dilation) / area
            if overlap >= self.overlap_threshold or np.count_nonzero(candidate & motion) >= 64:
                semantic[candidate] = 255
                accepted += 1
        return cv2.bitwise_or(motion_mask, semantic), accepted


def _clean_mask(mask: np.ndarray, minimum_area: int, close_radius: int) -> np.ndarray:
    mask = np.asarray(mask > 0, np.uint8) * 255
    radius = max(1, int(close_radius))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (radius * 2 + 1, radius * 2 + 1))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, kernel)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
    cleaned = np.zeros_like(mask)
    for label in range(1, count):
        if int(stats[label, cv2.CC_STAT_AREA]) >= minimum_area:
            cleaned[labels == label] = 255
    return cleaned


def _motion_masks(images: list[np.ndarray], options: dict[str, Any]) -> tuple[list[np.ndarray], list[float]]:
    if len(images) < 3:
        raise ValueError("Dynamic segmentation needs at least three timestamps per camera")
    source_height, source_width = images[0].shape[:2]
    maximum_dimension = max(160, int(options.get("analysisMaxDimension", 640)))
    scale = min(1.0, maximum_dimension / max(source_width, source_height))
    analysis_images = images if scale == 1.0 else [
        cv2.resize(image, (round(source_width * scale), round(source_height * scale)), interpolation=cv2.INTER_AREA)
        for image in images
    ]
    grays = [cv2.cvtColor(image, cv2.COLOR_BGR2GRAY) for image in analysis_images]
    background = np.median(np.stack(grays), axis=0).astype(np.uint8)
    threshold = float(options.get("differenceThreshold", 18.0))
    flow_threshold = float(options.get("flowThreshold", 0.75))
    minimum_area = max(4, round(int(options.get("minimumComponentArea", 256)) * scale * scale))
    close_radius = max(1, int(options.get("morphologyRadius", 3)))
    masks: list[np.ndarray] = []
    confidences: list[float] = []
    for index, gray in enumerate(grays):
        difference = cv2.absdiff(gray, background).astype(np.float32)
        previous = grays[max(0, index - 1)]
        following = grays[min(len(grays) - 1, index + 1)]
        flow_a = cv2.calcOpticalFlowFarneback(previous, gray, None, .5, 3, 15, 3, 5, 1.2, 0)
        flow_b = cv2.calcOpticalFlowFarneback(gray, following, None, .5, 3, 15, 3, 5, 1.2, 0)
        motion = np.maximum(np.linalg.norm(flow_a, axis=2), np.linalg.norm(flow_b, axis=2))
        # Appearance change supplies recall; optical flow rejects most exposure noise.
        raw = (difference >= threshold) & ((motion >= flow_threshold) | (difference >= threshold * 2.0))
        mask = _clean_mask(raw, minimum_area, close_radius)
        active = mask > 0
        confidence = 0.0
        if np.any(active):
            diff_score = np.clip(np.mean(difference[active]) / max(threshold * 3.0, 1.0), 0, 1)
            flow_score = np.clip(np.mean(motion[active]) / max(flow_threshold * 3.0, .01), 0, 1)
            confidence = float(.55 * diff_score + .45 * flow_score)
        if scale != 1.0:
            mask = cv2.resize(mask, (source_width, source_height), interpolation=cv2.INTER_NEAREST)
        masks.append(mask)
        confidences.append(confidence)
    return masks, confidences


def segment_dynamic_regions(dataset_path: Path, output_dir: Path, options: dict[str, Any]) -> dict[str, Any]:
    dataset = json.loads(dataset_path.read_text(encoding="utf-8"))
    signature = hashlib.sha256(json.dumps({
        "input": dataset.get("inputSignature"), "options": options,
    }, sort_keys=True).encode("utf-8")).hexdigest()
    cached = dataset.get("dynamicSegmentation") or {}
    cached_report = output_dir / "dynamic-segmentation-report.json"
    if cached.get("signature") == signature and cached_report.is_file():
        mask_paths = [view.get("dynamicMask") for frame in dataset.get("frames", []) for view in frame.get("views", [])]
        if mask_paths and all(path and Path(path).is_file() for path in mask_paths):
            return {**cached, "cacheHit": True}
    frames = dataset.get("frames", [])
    camera_ids = dataset.get("cameraIds", [])
    output_dir.mkdir(parents=True, exist_ok=True)
    per_camera: dict[str, Any] = {}
    mask_by_view: dict[tuple[int, str], tuple[Path, float]] = {}
    semantic = _SemanticInstances(options) if options.get("useSemanticInstances", False) else None
    semantic_instance_count = 0
    for camera_id in camera_ids:
        samples = []
        images = []
        for frame in frames:
            view = next((item for item in frame.get("views", []) if item["cameraId"] == camera_id), None)
            if view is None:
                continue
            image = cv2.imread(str(view["image"]), cv2.IMREAD_COLOR)
            if image is None:
                raise ValueError(f"Could not read prepared image: {view['image']}")
            samples.append((int(frame["frameIndex"]), view))
            images.append(image)
        masks, confidences = _motion_masks(images, options)
        if semantic is not None:
            fused = []
            for image, mask in zip(images, masks):
                combined, accepted = semantic.fuse(image, mask)
                fused.append(combined)
                semantic_instance_count += accepted
            masks = fused
        coverages = []
        for (frame_index, _), mask, confidence in zip(samples, masks, confidences):
            path = output_dir / "masks" / f"{frame_index:06d}" / f"{camera_id}.png"
            path.parent.mkdir(parents=True, exist_ok=True)
            if not cv2.imwrite(str(path), mask):
                raise OSError(f"Could not write dynamic mask: {path}")
            mask_by_view[(frame_index, camera_id)] = (path, confidence)
            coverages.append(float(np.count_nonzero(mask) / mask.size))
        per_camera[camera_id] = {
            "viewCount": len(samples),
            "meanCoverage": float(np.mean(coverages)) if coverages else 0.0,
            "medianCoverage": float(np.median(coverages)) if coverages else 0.0,
            "meanConfidence": float(np.mean(confidences)) if confidences else 0.0,
        }
    all_coverages = []
    for frame in frames:
        frame_index = int(frame["frameIndex"])
        for view in frame.get("views", []):
            result = mask_by_view.get((frame_index, view["cameraId"]))
            if result:
                path, confidence = result
                view["dynamicMask"] = str(path.resolve())
                view["dynamicMaskConfidence"] = confidence
                mask = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
                all_coverages.append(float(np.count_nonzero(mask) / mask.size))
    coverage = float(np.mean(all_coverages)) if all_coverages else 0.0
    maximum_coverage = float(options.get("maximumMeanCoverage", 0.65))
    result = {
        "schemaVersion": 1,
        "signature": signature,
        "cacheHit": False,
        "status": "complete" if coverage <= maximum_coverage else "review-required",
        "mode": "generic-dynamic-segmentation",
        "method": "temporal-median+optical-flow+motion-gated-instances" if semantic else "temporal-median+optical-flow",
        "semanticInstanceCount": semantic_instance_count,
        "frameCount": len(frames),
        "cameraCount": len(camera_ids),
        "meanCoverage": coverage,
        "maximumMeanCoverage": maximum_coverage,
        "perCamera": per_camera,
        "dataset": str(dataset_path.resolve()),
    }
    dataset["dynamicSegmentation"] = result
    write_json(dataset_path, dataset)
    write_json(output_dir / "dynamic-segmentation-report.json", result)
    return result
