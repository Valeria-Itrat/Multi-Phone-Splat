"""Prune a DA3 Gaussian PLY without modifying the source file."""

import argparse
import json
import re
from pathlib import Path

import cv2
import numpy as np


def read_header(path: Path):
    lines = []
    with path.open("rb") as stream:
        while True:
            line = stream.readline()
            if not line:
                raise ValueError("PLY header is incomplete")
            lines.append(line)
            if line.strip() == b"end_header":
                break
        offset = stream.tell()
    text = b"".join(lines).decode("ascii")
    if "format binary_little_endian 1.0" not in text:
        raise ValueError("Only binary_little_endian PLY files are supported")
    count_match = re.search(r"^element vertex (\d+)$", text, re.MULTILINE)
    properties = re.findall(r"^property float (\S+)$", text, re.MULTILINE)
    if not count_match or not properties:
        raise ValueError("Expected a float-only Gaussian vertex element")
    return lines, offset, int(count_match.group(1)), properties


def calibrated_cameras(metadata_path: Path):
    metadata = json.loads(metadata_path.read_text(encoding="utf-8-sig"))
    summary_path = Path(metadata["calibrationSummary"])
    summary = json.loads(summary_path.read_text(encoding="utf-8-sig"))
    intrinsics_doc = json.loads(Path(summary["outputs"]["intrinsics"]).read_text(encoding="utf-8-sig"))
    extrinsics_doc = json.loads(Path(summary["outputs"]["extrinsics"]).read_text(encoding="utf-8-sig"))
    source_by_camera = {}
    for image_path in metadata["sourceImages"]:
        match = re.search(r"(?<![A-Za-z0-9])(cam-\d+)(?!\d)", Path(image_path).stem, re.I)
        if match:
            source_by_camera[match.group(1).lower()] = Path(image_path)
    cameras = []
    for camera_id in metadata["cameraIds"]:
        intrinsic = intrinsics_doc["cameras"][camera_id]
        extrinsic = extrinsics_doc["cameras"][camera_id]
        image = cv2.imread(str(source_by_camera[camera_id]), cv2.IMREAD_GRAYSCALE)
        if image is None:
            raise ValueError(f"Cannot read source image for {camera_id}")
        height, width = image.shape
        calibrated_width, calibrated_height = intrinsic["imageSize"]
        matrix = np.asarray(intrinsic["cameraMatrix"], dtype=np.float64).copy()
        matrix[0] *= width / calibrated_width
        matrix[1] *= height / calibrated_height
        cameras.append((np.asarray(extrinsic["matrix4x4"], dtype=np.float64), matrix, width, height))
    return cameras


def main():
    parser = argparse.ArgumentParser(description="Remove low-value and out-of-scene DA3 Gaussians")
    parser.add_argument("input_ply")
    parser.add_argument("--output-ply")
    parser.add_argument("--metadata", help="calibrated-inputs.json beside the frame output")
    parser.add_argument("--min-opacity", type=float, default=0.01)
    parser.add_argument("--min-views", type=int, default=2)
    parser.add_argument("--frustum-margin", type=float, default=0.10)
    parser.add_argument("--max-radius", type=float, default=3.5, help="Meters from AprilTag 0; 0 disables")
    parser.add_argument("--center", default="0,0,0", help="Radius center as x,y,z")
    args = parser.parse_args()

    source = Path(args.input_ply).resolve()
    output = Path(args.output_ply).resolve() if args.output_ply else source.with_name(f"{source.stem}.pruned.ply")
    metadata = Path(args.metadata).resolve() if args.metadata else source.parent.parent / "calibrated-inputs.json"
    center = np.asarray([float(value) for value in args.center.split(",")], dtype=np.float64)
    if center.shape != (3,):
        raise ValueError("--center must contain exactly x,y,z")
    if output == source:
        raise ValueError("Output must differ from input so the original remains recoverable")
    lines, offset, count, properties = read_header(source)
    required = {"x", "y", "z", "opacity"}
    if not required.issubset(properties):
        raise ValueError(f"Missing Gaussian properties: {sorted(required - set(properties))}")
    if source.stat().st_size != offset + count * len(properties) * 4:
        raise ValueError("PLY size does not match its float vertex declaration")

    vertices = np.memmap(source, dtype="<f4", mode="r", offset=offset, shape=(count, len(properties)))
    xyz = np.asarray(vertices[:, [properties.index(axis) for axis in ("x", "y", "z")]], dtype=np.float64)
    opacity = 1.0 / (1.0 + np.exp(-np.asarray(vertices[:, properties.index("opacity")], dtype=np.float64)))
    keep = np.isfinite(xyz).all(axis=1) & np.isfinite(opacity) & (opacity >= args.min_opacity)
    if args.max_radius > 0:
        keep &= np.linalg.norm(xyz - center, axis=1) <= args.max_radius

    if args.min_views > 0:
        cameras = calibrated_cameras(metadata)
        visible_views = np.zeros(count, dtype=np.uint8)
        for world_to_camera, intrinsic, width, height in cameras:
            camera_xyz = xyz @ world_to_camera[:3, :3].T + world_to_camera[:3, 3]
            depth = camera_xyz[:, 2]
            u = intrinsic[0, 0] * camera_xyz[:, 0] / np.maximum(depth, 1e-8) + intrinsic[0, 2]
            v = intrinsic[1, 1] * camera_xyz[:, 1] / np.maximum(depth, 1e-8) + intrinsic[1, 2]
            margin_x, margin_y = width * args.frustum_margin, height * args.frustum_margin
            visible_views += ((depth > 0) & (u >= -margin_x) & (u < width + margin_x) &
                              (v >= -margin_y) & (v < height + margin_y)).astype(np.uint8)
        keep &= visible_views >= args.min_views

    kept = int(keep.sum())
    if not kept:
        raise ValueError("Pruning removed every Gaussian; relax the thresholds")
    output.parent.mkdir(parents=True, exist_ok=True)
    rewritten = [re.sub(rb"^element vertex \d+$", f"element vertex {kept}".encode(), line.rstrip(b"\r\n")) + b"\n"
                 if line.startswith(b"element vertex ") else line for line in lines]
    with output.open("wb") as stream:
        stream.writelines(rewritten)
        np.asarray(vertices[keep], dtype="<f4").tofile(stream)
    report = {
        "input": str(source), "output": str(output), "inputGaussians": count,
        "keptGaussians": kept, "removedGaussians": count - kept,
        "reductionPercent": round(100 * (count - kept) / count, 2),
        "minOpacity": args.min_opacity, "minViews": args.min_views,
        "frustumMargin": args.frustum_margin, "maxRadiusMeters": args.max_radius,
        "radiusCenter": center.tolist(),
    }
    output.with_suffix(".json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
