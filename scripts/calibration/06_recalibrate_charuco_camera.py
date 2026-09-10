#!/usr/bin/env python3
"""Re-estimate selected camera extrinsics from a fresh ChArUco session.

All intrinsics and all non-selected camera poses are held fixed.  A board pose
is fitted per capture using only the stationary cameras, then the selected
camera pose is robustly fitted against all its detected ChArUco corners.
"""
from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.spatial.transform import Rotation

from common import load_json, matrix_from_pose, pose_json, selected_charuco_observations, write_json


def encode(t):
    return np.r_[Rotation.from_matrix(t[:3, :3]).as_rotvec(), t[:3, 3]]


def decode(x):
    t = np.eye(4)
    t[:3, :3] = Rotation.from_rotvec(x[:3]).as_matrix()
    t[:3, 3] = x[3:6]
    return t


def project(obj, camera_from_board, k, d):
    p, _ = cv2.projectPoints(obj, cv2.Rodrigues(camera_from_board[:3, :3])[0],
                             camera_from_board[:3, 3], k, d)
    return p.reshape(-1, 2)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--session", type=Path, required=True)
    ap.add_argument("--intrinsics", type=Path, required=True)
    ap.add_argument("--extrinsics", type=Path, required=True)
    ap.add_argument("--camera-id", required=True)
    ap.add_argument("--output", type=Path, required=True)
    ap.add_argument("--min-corners", type=int, default=8)
    args = ap.parse_args()

    session, board, rows = selected_charuco_observations(args.session.resolve(), args.min_corners)
    chess = np.asarray(board.getChessboardCorners(), np.float64)
    intr = load_json(args.intrinsics.resolve())["cameras"]
    base = load_json(args.extrinsics.resolve())
    fixed = {cid: np.asarray(v["matrix4x4"], np.float64) for cid, v in base["cameras"].items()
             if cid != args.camera_id and v.get("solved")}
    by_pose = {}
    for r in rows:
        c = intr[r["cameraId"]]
        rr = {**r, "object": chess[np.asarray(r["charucoIds"], np.int32)],
              "image": np.asarray(r["charucoCorners"], np.float64),
              "k": np.asarray(c["cameraMatrix"], np.float64),
              "d": np.asarray(c["distortionCoefficients"], np.float64)}
        by_pose.setdefault(int(r["poseIndex"]), []).append(rr)

    board_poses, pose_reports = {}, []
    for pose, obs in sorted(by_pose.items()):
        stationary = [o for o in obs if o["cameraId"] in fixed]
        seeds = []
        for o in stationary:
            ok, rv, tv = cv2.solvePnP(o["object"], o["image"], o["k"], o["d"], flags=cv2.SOLVEPNP_SQPNP)
            if ok:
                seeds.append(np.linalg.inv(fixed[o["cameraId"]]) @ matrix_from_pose(rv, tv))
        if not seeds:
            continue
        seed = seeds[0]
        def board_res(x):
            b = decode(x); out = []
            for o in stationary:
                out.extend((project(o["object"], fixed[o["cameraId"]] @ b, o["k"], o["d"]) - o["image"]).ravel())
            return np.asarray(out)
        fit = least_squares(board_res, encode(seed), loss="soft_l1", f_scale=1.5, max_nfev=150)
        board_poses[pose] = decode(fit.x)
        e = board_res(fit.x).reshape(-1, 2)
        pose_reports.append({"poseIndex": pose, "stationaryCameraCount": len(stationary),
                             "cornerCount": len(e), "rmsPx": float(np.sqrt(np.mean(np.sum(e*e, axis=1))))})

    target = []
    for pose, obs in by_pose.items():
        if pose not in board_poses:
            continue
        target += [(pose, o) for o in obs if o["cameraId"] == args.camera_id]
    if len(target) < 3:
        raise RuntimeError(f"Only {len(target)} usable target-camera poses")
    old = np.asarray(base["cameras"][args.camera_id]["matrix4x4"], np.float64)
    def camera_res(x, split=False):
        cam = decode(x); parts = []
        for pose, o in target:
            parts.append((project(o["object"], cam @ board_poses[pose], o["k"], o["d"]) - o["image"]).reshape(-1))
        return parts if split else np.concatenate(parts)
    before = camera_res(encode(old)).reshape(-1, 2)
    fit = least_squares(camera_res, encode(old), loss="soft_l1", f_scale=1.5, max_nfev=300)
    new = decode(fit.x); after = camera_res(fit.x).reshape(-1, 2)
    delta = new @ np.linalg.inv(old)
    per_pose = []
    for (pose, _), vals in zip(target, camera_res(fit.x, True)):
        e = vals.reshape(-1, 2)
        per_pose.append({"poseIndex": pose, "cornerCount": len(e),
                         "rmsPx": float(np.sqrt(np.mean(np.sum(e*e, axis=1))))})

    derived = {**base, "sessionId": session["id"], "derivedFrom": str(args.extrinsics.resolve())}
    derived["cameras"] = {**base["cameras"]}
    derived["cameras"][args.camera_id] = {**base["cameras"][args.camera_id], **pose_json(new),
        "poseSource": "selective-charuco-recalibration"}
    report = {"cameraId": args.camera_id, "sessionId": session["id"],
              "usablePoseCount": len(target), "stationaryBoardPoseCount": len(board_poses),
              "beforeRmsPx": float(np.sqrt(np.mean(np.sum(before*before, axis=1)))),
              "afterRmsPx": float(np.sqrt(np.mean(np.sum(after*after, axis=1)))),
              "translationDeltaM": float(np.linalg.norm(new[:3, 3] - old[:3, 3])),
              "rotationDeltaDeg": float(np.degrees(Rotation.from_matrix(delta[:3, :3]).magnitude())),
              "perPose": per_pose, "boardPoseFits": pose_reports}
    derived["selectiveRecalibration"] = report
    write_json(args.output.resolve(), derived)
    write_json(args.output.resolve().with_name(args.output.stem + "-report.json"), report)
    print(f"cam={args.camera_id} poses={len(target)} before={report['beforeRmsPx']:.3f}px after={report['afterRmsPx']:.3f}px")
    print(f"delta={report['translationDeltaM']*1000:.2f}mm {report['rotationDeltaDeg']:.3f}deg")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
