#!/usr/bin/env python3
"""Export one synchronized frame to COLMAP using fixed calibrated rig poses."""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

import cv2
import numpy as np
from scipy.spatial.transform import Rotation

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dynamic4d.colmap_triangulation import triangulate_fixed_poses


def qvec(rotation):
    x, y, z, w = Rotation.from_matrix(rotation).as_quat()
    q = np.asarray([w, x, y, z])
    return q if q[0] >= 0 else -q


def camera_key(camera_id):
    return int(camera_id.split("-")[-1])


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--frame-dir", type=Path, required=True)
    ap.add_argument("--intrinsics", type=Path, required=True)
    ap.add_argument("--extrinsics", type=Path, required=True)
    ap.add_argument("--output-dir", type=Path, required=True)
    ap.add_argument("--minimum-points", type=int, default=500)
    args = ap.parse_args()

    intr = json.loads(args.intrinsics.read_text(encoding="utf-8"))["cameras"]
    extr = json.loads(args.extrinsics.read_text(encoding="utf-8"))
    if extr.get("poseConvention") != "cameraFromReferenceCamera":
        raise ValueError("Expected cameraFromReferenceCamera extrinsics")
    root = args.output_dir.resolve(); images = root / "images"; sparse = root / "sparse" / "0"
    if root.exists(): shutil.rmtree(root)
    images.mkdir(parents=True); sparse.mkdir(parents=True)
    source = {}
    for path in args.frame_dir.resolve().glob("cam-*-000000.jpg"):
        camera_id = path.name.rsplit("-", 1)[0]
        source[camera_id] = path
    ids = sorted(set(source) & set(intr) & set(extr["cameras"]), key=camera_key)
    if len(ids) < 2: raise ValueError("Fewer than two complete calibrated views")
    camera_lines = ["# CAMERA_ID, MODEL, WIDTH, HEIGHT, PARAMS[]"]
    image_lines = ["# IMAGE_ID, QW, QX, QY, QZ, TX, TY, TZ, CAMERA_ID, NAME", "# POINTS2D[]"]
    rectification = {}
    for number, cid in enumerate(ids, 1):
        image = cv2.imread(str(source[cid])); h, w = image.shape[:2]
        cal = intr[cid]; sw, sh = map(int, cal["imageSize"])
        k = np.asarray(cal["cameraMatrix"], float); k[0] *= w/sw; k[1] *= h/sh
        d = np.asarray(cal["distortionCoefficients"], float)
        new_k, roi = cv2.getOptimalNewCameraMatrix(k, d, (w, h), 0.0, (w, h))
        undistorted = cv2.undistort(image, k, d, None, new_k)
        name = f"f000000_{cid}.jpg"
        cv2.imwrite(str(images/name), undistorted, [cv2.IMWRITE_JPEG_QUALITY, 95])
        fx, fy, cx, cy = new_k[0,0], new_k[1,1], new_k[0,2], new_k[1,2]
        camera_lines.append(f"{number} PINHOLE {w} {h} {fx:.12g} {fy:.12g} {cx:.12g} {cy:.12g}")
        pose = np.asarray(extr["cameras"][cid]["matrix4x4"], float)
        q = qvec(pose[:3,:3]); t = pose[:3,3]
        image_lines += [f"{number} {' '.join(map(str,q))} {' '.join(map(str,t))} {number} {name}", ""]
        rectification[cid] = {"roi": list(map(int, roi)), "matrix": new_k.tolist()}
    (sparse/"cameras.txt").write_text("\n".join(camera_lines)+"\n", encoding="ascii")
    (sparse/"images.txt").write_text("\n".join(image_lines)+"\n", encoding="ascii")
    (sparse/"points3D.txt").write_text("# Empty fixed-pose seed model\n", encoding="ascii")
    result = triangulate_fixed_poses(root, root, 0, args.minimum_points, "fixed")
    report = {"frameDirectory": str(args.frame_dir.resolve()), "cameraIds": ids,
              "intrinsics": str(args.intrinsics.resolve()), "extrinsics": str(args.extrinsics.resolve()),
              "coordinateFrame": extr.get("coordinateFrame"), "rectification": rectification,
              "triangulation": result}
    (root/"fixed-calibration-report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"cameras={len(ids)} points={result['pointCount']} quality={result['quality']['status']}")
    return 0 if result["quality"]["trainingRecommended"] else 2


if __name__ == "__main__": raise SystemExit(main())
