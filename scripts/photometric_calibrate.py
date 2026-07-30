import argparse
import json
import re
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np


CAMERA_PATTERN = re.compile(r"(?<![A-Za-z0-9])(cam-\d+)(?!\d)", re.IGNORECASE)
IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}

# Common sRGB rendering of the 24-patch Classic ColorChecker. The first
# profile is intentionally an encoded-sRGB affine correction: easy to audit,
# serialize, disable, and compare before introducing a more complex model.
MCC24_SRGB = np.asarray([
    [115, 82, 68], [194, 150, 130], [98, 122, 157], [87, 108, 67],
    [133, 128, 177], [103, 189, 170], [214, 126, 44], [80, 91, 166],
    [193, 90, 99], [94, 60, 108], [157, 188, 64], [224, 163, 46],
    [56, 61, 150], [70, 148, 73], [175, 54, 60], [231, 199, 31],
    [187, 86, 149], [8, 133, 161], [243, 243, 242], [200, 200, 200],
    [160, 160, 160], [122, 122, 121], [85, 85, 85], [52, 52, 52],
], dtype=np.float64)


def camera_id(path: Path) -> str | None:
    match = CAMERA_PATTERN.search(path.stem)
    return match.group(1).lower() if match else None


def evenly_spaced(paths: list[Path], limit: int) -> list[Path]:
    if len(paths) <= limit:
        return paths
    indices = np.linspace(0, len(paths) - 1, limit, dtype=int)
    return [paths[index] for index in sorted(set(indices.tolist()))]


def detected_patches(image_path: Path):
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        return None, None
    scale = min(1.0, 1600.0 / max(image.shape[:2]))
    detection_image = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA) if scale < 1 else image.copy()
    detector = cv2.mcc.CCheckerDetector_create()
    if not detector.process(detection_image, cv2.mcc.MCC24, 5):
        return None, None
    plausible = []
    for checker in detector.getListColorChecker():
        chart = np.asarray(checker.getChartsRGB(), dtype=np.float64)
        if chart.ndim != 2 or chart.shape[0] < 72 or chart.shape[1] < 2:
            continue
        patches = chart[:72, 1].reshape(24, 3)
        score = checker_match_score(patches)
        if score is not None:
            plausible.append((score, checker, patches))
    if not plausible:
        return None, None
    _, checker, patches = max(plausible, key=lambda item: item[0])
    draw = cv2.mcc.CCheckerDraw_create(checker)
    draw.draw(detection_image)
    return patches, detection_image


def checker_match_score(patches: np.ndarray):
    if patches.shape != (24, 3) or not np.isfinite(patches).all():
        return None
    chroma = patches.max(axis=1) - patches.min(axis=1)
    if int(np.sum(chroma > 25.0)) < 16:
        return None
    correlations = []
    for channel in range(3):
        correlation = np.corrcoef(patches[:, channel], MCC24_SRGB[:, channel])[0, 1]
        correlations.append(float(correlation))
    luminance_correlation = float(np.corrcoef(patches.mean(axis=1), MCC24_SRGB.mean(axis=1))[0, 1])
    mean_correlation = float(np.mean(correlations))
    if not np.isfinite(mean_correlation) or luminance_correlation < 0.55 or mean_correlation < 0.60:
        return None
    return mean_correlation + luminance_correlation


def fit_channel_affine(measured: np.ndarray, target: np.ndarray, valid: np.ndarray):
    scales = []
    offsets = []
    clipped = False
    for channel in range(3):
        source = measured[valid, channel] / 255.0
        destination = target[valid, channel] / 255.0
        design = np.column_stack((source, np.ones_like(source)))
        scale, offset = np.linalg.lstsq(design, destination, rcond=None)[0]
        clipped = bool(clipped or scale < 0.5 or scale > 2.0 or offset < -0.12 or offset > 0.12)
        scales.append(float(np.clip(scale, 0.5, 2.0)))
        offsets.append(float(np.clip(offset, -0.12, 0.12)))
    return np.asarray(scales), np.asarray(offsets), clipped


def solve_camera(samples: list[np.ndarray]):
    measured = np.median(np.stack(samples), axis=0)
    target = MCC24_SRGB
    valid = (
        (measured.min(axis=1) > 3)
        & (measured.max(axis=1) < 250)
        & (target.min(axis=1) > 3)
        & (target.max(axis=1) < 250)
    )
    valid_count = int(valid.sum())
    if valid_count < 18:
        return {"status": "insufficient", "validPatches": valid_count}
    scale, offset, clipped = fit_channel_affine(measured, target, valid)
    corrected = np.clip(measured / 255.0 * scale + offset, 0.0, 1.0) * 255.0
    before = float(np.sqrt(np.mean((measured[valid] - target[valid]) ** 2)))
    after = float(np.sqrt(np.mean((corrected[valid] - target[valid]) ** 2)))
    improvement = 100.0 * (1.0 - after / before) if before > 0 else 0.0
    status = "ready" if len(samples) >= 2 and after <= 25.0 and improvement >= 20.0 else "review"
    return {
        "status": status,
        "validPatches": valid_count,
        "rgbScale": scale.tolist(),
        "rgbOffset": offset.tolist(),
        "exposureGain": float(np.exp(np.mean(np.log(np.maximum(scale, 1e-6))))),
        "rmsBefore": before,
        "rmsAfter": after,
        "improvementPercent": improvement,
        "parameterLimitReached": clipped,
        "measuredPatchesSrgb": np.round(measured, 3).tolist(),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Build per-camera ColorChecker profiles from a transferred frame session.")
    parser.add_argument("--session", required=True, action="append")
    parser.add_argument("--source-id")
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--max-scans-per-camera", type=int, default=60)
    parser.add_argument("--max-detections-per-camera", type=int, default=12)
    args = parser.parse_args()

    sessions = [Path(value).resolve() for value in args.session]
    output_dir = Path(args.output_dir).resolve()
    missing = [str(session) for session in sessions if not session.is_dir()]
    if missing:
        raise ValueError(f"Transferred frame session not found: {missing[0]}")
    output_dir.mkdir(parents=True, exist_ok=True)
    annotations_dir = output_dir / "detections"
    annotations_dir.mkdir(exist_ok=True)

    grouped: dict[str, list[Path]] = defaultdict(list)
    for session in sessions:
        for path in sorted(session.rglob("*")):
            identifier = camera_id(path) if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES else None
            if identifier:
                grouped[identifier].append(path)
    if not grouped:
        raise ValueError("No camera JPEGs were found in the selected frame session")

    cameras = {}
    for identifier, paths in sorted(grouped.items()):
        candidates = evenly_spaced(paths, max(1, args.max_scans_per_camera))
        samples = []
        detections = []
        for image_path in candidates:
            patches, annotation = detected_patches(image_path)
            if patches is None:
                continue
            samples.append(patches)
            detections.append(str(image_path))
            if len(samples) == 1:
                cv2.imwrite(str(annotations_dir / f"{identifier}.jpg"), annotation, [cv2.IMWRITE_JPEG_QUALITY, 92])
            if len(samples) >= max(1, args.max_detections_per_camera):
                break
        result = solve_camera(samples) if samples else {"status": "not_detected", "validPatches": 0}
        cameras[identifier] = {
            **result,
            "imagesAvailable": len(paths),
            "imagesScanned": len(candidates),
            "detections": len(samples),
            "detectionImages": detections,
            "annotation": str(annotations_dir / f"{identifier}.jpg") if samples else None,
        }

    ready = sum(camera["status"] == "ready" for camera in cameras.values())
    profile = {
        "schemaVersion": 2,
        "detectionValidation": "mcc24-color-order-v1",
        "profileType": "mcc24-srgb-channel-affine",
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "sourceSession": args.source_id or str(sessions[0]),
        "sourceDirectories": [str(session) for session in sessions],
        "chartType": "MCC24",
        "applicationSpace": "encoded-sRGB",
        "readyCameras": ready,
        "totalCameras": len(cameras),
        "status": "ready" if ready == len(cameras) else "partial" if ready else "failed",
        "cameras": cameras,
    }
    profile_path = output_dir / "profile.json"
    profile_path.write_text(json.dumps(profile, indent=2), encoding="utf-8")
    summary = {
        "profilePath": str(profile_path),
        "status": profile["status"],
        "readyCameras": ready,
        "totalCameras": len(cameras),
        "cameras": cameras,
    }
    print(json.dumps(summary))
    return 0 if ready else 2


if __name__ == "__main__":
    raise SystemExit(main())
