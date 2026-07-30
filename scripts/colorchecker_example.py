r"""Minimal end-to-end ColorChecker calibration example.

Requires the repository calibration environment, which includes OpenCV contrib:
    .venv-calibration\Scripts\python.exe scripts\colorchecker_example.py \
        --reference checker.jpg --output-dir colorchecker-output

Use --apply-to to calibrate from one image and correct a second image captured
by the same camera under the same locked illumination and camera settings.
"""

import argparse
import json
from pathlib import Path

import cv2
import numpy as np


# Encoded-sRGB reference values for the ColorChecker Classic 24 patches.
MCC24_SRGB = np.asarray([
    [115, 82, 68], [194, 150, 130], [98, 122, 157], [87, 108, 67],
    [133, 128, 177], [103, 189, 170], [214, 126, 44], [80, 91, 166],
    [193, 90, 99], [94, 60, 108], [157, 188, 64], [224, 163, 46],
    [56, 61, 150], [70, 148, 73], [175, 54, 60], [231, 199, 31],
    [187, 86, 149], [8, 133, 161], [243, 243, 242], [200, 200, 200],
    [160, 160, 160], [122, 122, 121], [85, 85, 85], [52, 52, 52],
], dtype=np.float64)


def checker_match_score(patches: np.ndarray):
    """Reject monochrome grids and score plausible ColorChecker candidates."""
    if patches.shape != (24, 3) or not np.isfinite(patches).all():
        return None

    chroma = patches.max(axis=1) - patches.min(axis=1)
    if int(np.sum(chroma > 25.0)) < 16:
        return None

    channel_correlations = [
        float(np.corrcoef(patches[:, channel], MCC24_SRGB[:, channel])[0, 1])
        for channel in range(3)
    ]
    luminance_correlation = float(
        np.corrcoef(patches.mean(axis=1), MCC24_SRGB.mean(axis=1))[0, 1]
    )
    mean_correlation = float(np.mean(channel_correlations))
    if luminance_correlation < 0.55 or mean_correlation < 0.60:
        return None
    return luminance_correlation + mean_correlation


def detect_colorchecker(image: np.ndarray):
    detector = cv2.mcc.CCheckerDetector_create()
    if not detector.process(image, cv2.mcc.MCC24, 5):
        raise RuntimeError("No ColorChecker candidate was detected")

    candidates = []
    for checker in detector.getListColorChecker():
        chart = np.asarray(checker.getChartsRGB(), dtype=np.float64)
        if chart.ndim != 2 or chart.shape[0] < 72 or chart.shape[1] < 2:
            continue
        patches = chart[:72, 1].reshape(24, 3)
        score = checker_match_score(patches)
        if score is not None:
            candidates.append((score, checker, patches))

    if not candidates:
        raise RuntimeError("Candidates were found, but none matched ColorChecker colors")

    _, checker, patches = max(candidates, key=lambda item: item[0])
    annotated = image.copy()
    cv2.mcc.CCheckerDraw_create(checker).draw(annotated)
    return patches, annotated


def fit_rgb_affine(measured: np.ndarray):
    """Fit target = measured * scale + offset independently per channel."""
    valid = (
        (measured.min(axis=1) > 3)
        & (measured.max(axis=1) < 250)
        & (MCC24_SRGB.min(axis=1) > 3)
        & (MCC24_SRGB.max(axis=1) < 250)
    )
    if int(valid.sum()) < 18:
        raise RuntimeError(f"Only {int(valid.sum())} unsaturated patches are usable")

    scales = []
    offsets = []
    for channel in range(3):
        source = measured[valid, channel] / 255.0
        target = MCC24_SRGB[valid, channel] / 255.0
        design = np.column_stack((source, np.ones_like(source)))
        scale, offset = np.linalg.lstsq(design, target, rcond=None)[0]
        scales.append(float(np.clip(scale, 0.5, 2.0)))
        offsets.append(float(np.clip(offset, -0.12, 0.12)))

    scale = np.asarray(scales, dtype=np.float32)
    offset = np.asarray(offsets, dtype=np.float32)
    corrected_patches = np.clip(measured / 255.0 * scale + offset, 0.0, 1.0) * 255.0
    before = float(np.sqrt(np.mean((measured[valid] - MCC24_SRGB[valid]) ** 2)))
    after = float(np.sqrt(np.mean((corrected_patches[valid] - MCC24_SRGB[valid]) ** 2)))
    return scale, offset, before, after, int(valid.sum())


def apply_rgb_affine(image_bgr: np.ndarray, scale: np.ndarray, offset: np.ndarray):
    rgb = cv2.cvtColor(image_bgr, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    corrected_rgb = np.clip(
        rgb * scale.reshape(1, 1, 3) + offset.reshape(1, 1, 3), 0.0, 1.0
    )
    corrected_u8 = np.round(corrected_rgb * 255.0).astype(np.uint8)
    return cv2.cvtColor(corrected_u8, cv2.COLOR_RGB2BGR)


def read_image(path: Path):
    image = cv2.imread(str(path), cv2.IMREAD_COLOR)
    if image is None:
        raise RuntimeError(f"Could not read image: {path}")
    return image


def main():
    parser = argparse.ArgumentParser(description="Detect, solve, and apply a ColorChecker correction")
    parser.add_argument("--reference", required=True, help="Image containing the ColorChecker Classic 24")
    parser.add_argument("--apply-to", help="Optional second image from the same camera and lighting")
    parser.add_argument("--output-dir", default="colorchecker-output")
    args = parser.parse_args()

    reference_path = Path(args.reference).resolve()
    apply_path = Path(args.apply_to).resolve() if args.apply_to else reference_path
    output_dir = Path(args.output_dir).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)

    reference = read_image(reference_path)
    measured, annotated = detect_colorchecker(reference)
    scale, offset, before, after, valid_patches = fit_rgb_affine(measured)
    corrected = apply_rgb_affine(read_image(apply_path), scale, offset)

    annotation_path = output_dir / "detected-colorchecker.jpg"
    corrected_path = output_dir / "corrected.jpg"
    profile_path = output_dir / "profile.json"
    cv2.imwrite(str(annotation_path), annotated, [cv2.IMWRITE_JPEG_QUALITY, 95])
    cv2.imwrite(str(corrected_path), corrected, [cv2.IMWRITE_JPEG_QUALITY, 95])

    profile = {
        "profileType": "mcc24-srgb-channel-affine",
        "referenceImage": str(reference_path),
        "appliedTo": str(apply_path),
        "rgbScale": scale.tolist(),
        "rgbOffset": offset.tolist(),
        "validPatches": valid_patches,
        "rmsBefore": before,
        "rmsAfter": after,
    }
    profile_path.write_text(json.dumps(profile, indent=2), encoding="utf-8")

    print(f"Detected image: {annotation_path}")
    print(f"Corrected image: {corrected_path}")
    print(f"Profile: {profile_path}")
    print(f"RGB RMS error: {before:.2f} before -> {after:.2f} after")
    print(f"Scale: {scale.tolist()}")
    print(f"Offset: {offset.tolist()}")


if __name__ == "__main__":
    main()
