#!/usr/bin/env python3
"""Build a COLMAP sparse cloud while keeping calibrated camera poses fixed."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

import cv2
import numpy as np

from common import load_json

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
if str(REPOSITORY_ROOT) not in sys.path:
    sys.path.insert(0, str(REPOSITORY_ROOT))


def qvec(rotation: np.ndarray) -> np.ndarray:
    trace = np.trace(rotation)
    if trace > 0:
        s = np.sqrt(trace + 1.0) * 2
        values = [0.25 * s, (rotation[2, 1] - rotation[1, 2]) / s,
                  (rotation[0, 2] - rotation[2, 0]) / s, (rotation[1, 0] - rotation[0, 1]) / s]
    else:
        i = int(np.argmax(np.diag(rotation)))
        j, k = (i + 1) % 3, (i + 2) % 3
        s = np.sqrt(1.0 + rotation[i, i] - rotation[j, j] - rotation[k, k]) * 2
        xyz = np.zeros(3)
        xyz[i] = 0.25 * s
        xyz[j] = (rotation[j, i] + rotation[i, j]) / s
        xyz[k] = (rotation[k, i] + rotation[i, k]) / s
        values = [(rotation[k, j] - rotation[j, k]) / s, *xyz]
    values = np.asarray(values, np.float64)
    return values / np.linalg.norm(values)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--frame-dir", type=Path, required=True)
    parser.add_argument("--intrinsics", type=Path, required=True)
    parser.add_argument("--extrinsics", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--downscale", type=int, default=2)
    parser.add_argument("--minimum-points", type=int, default=100)
    args = parser.parse_args()

    from dynamic4d.colmap_triangulation import triangulate_fixed_poses

    source = args.frame_dir.resolve()
    paths = sorted(source.glob("*.jpg")) or sorted(source.glob("frame-*/*.jpg"))
    if not paths:
        raise ValueError(f"No JPG images found in {source}")
    intrinsics = load_json(args.intrinsics.resolve())["cameras"]
    extrinsics = load_json(args.extrinsics.resolve())
    output = args.output_dir.resolve()
    if output.exists():
        raise FileExistsError(f"Output already exists; choose a new directory: {output}")
    colmap = output / "colmap"
    images = colmap / "images"
    sparse = colmap / "sparse" / "0"
    images.mkdir(parents=True)
    sparse.mkdir(parents=True)

    camera_lines = ["# CAMERA_ID, MODEL, WIDTH, HEIGHT, PARAMS[]"]
    image_lines = ["# IMAGE_ID, QW, QX, QY, QZ, TX, TY, TZ, CAMERA_ID, NAME", "# POINTS2D[]"]
    exported = []
    for path in paths:
        match = re.match(r"(cam-\d+)-", path.name)
        if not match:
            continue
        camera_id = match.group(1)
        intrinsic = intrinsics.get(camera_id, {})
        pose = extrinsics.get("cameras", {}).get(camera_id, {})
        if not intrinsic.get("solved") or not pose.get("solved"):
            continue
        image = cv2.imread(str(path), cv2.IMREAD_COLOR)
        if image is None:
            continue
        source_h, source_w = image.shape[:2]
        width, height = source_w // args.downscale, source_h // args.downscale
        image = cv2.resize(image, (width, height), interpolation=cv2.INTER_AREA)
        calibrated_w, calibrated_h = map(int, intrinsic["imageSize"])
        matrix = np.asarray(intrinsic["cameraMatrix"], np.float64).copy()
        matrix[0] *= width / calibrated_w
        matrix[1] *= height / calibrated_h
        distortion = np.asarray(intrinsic["distortionCoefficients"], np.float64)
        rectified, _ = cv2.getOptimalNewCameraMatrix(matrix, distortion, (width, height), 0, (width, height))
        image = cv2.undistort(image, matrix, distortion, None, rectified)
        number = len(exported) + 1
        name = f"f000000_{camera_id}.jpg"
        cv2.imwrite(str(images / name), image, [cv2.IMWRITE_JPEG_QUALITY, 95])
        fx, fy, cx, cy = rectified[0, 0], rectified[1, 1], rectified[0, 2], rectified[1, 2]
        camera_lines.append(f"{number} PINHOLE {width} {height} {fx:.12g} {fy:.12g} {cx:.12g} {cy:.12g}")
        transform = np.asarray(pose["matrix4x4"], np.float64)
        quaternion = qvec(transform[:3, :3])
        translation = transform[:3, 3]
        image_lines.append(f"{number} {' '.join(map(str, quaternion))} {' '.join(map(str, translation))} {number} {name}")
        image_lines.append("")
        exported.append(camera_id)

    (sparse / "cameras.txt").write_text("\n".join(camera_lines) + "\n", encoding="ascii")
    (sparse / "images.txt").write_text("\n".join(image_lines) + "\n", encoding="ascii")
    (sparse / "points3D.txt").write_text("# Empty fixed-pose seed model\n", encoding="ascii")
    result = triangulate_fixed_poses(colmap, output, 0, args.minimum_points, "fixed")
    report = {
        "frameDirectory": str(source), "intrinsics": str(args.intrinsics.resolve()),
        "extrinsics": str(args.extrinsics.resolve()), "cameraIds": exported,
        "downscale": args.downscale, "triangulation": result,
        "pointCloud": str((sparse / "points3D.ply").resolve()),
    }
    (output / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({
        "pointCloud": report["pointCloud"], "imageCount": result["imageCount"],
        "rawPointCount": result["rawPointCount"], "pointCount": result["pointCount"],
        "meanReprojectionErrorPx": result["meanReprojectionErrorPx"],
        "meanTrackLength": result["meanTrackLength"], "quality": result["quality"],
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
