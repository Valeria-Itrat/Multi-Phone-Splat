"""Solve cameras and an unknown AprilTag layout from one synchronized image set.

Intrinsics stay fixed. Tag side lengths set metric scale; one tag fixes the world
frame. A connected camera/tag observation graph is necessary for a usable rig.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.sparse import lil_matrix
from scipy.spatial.transform import Rotation

from common import make_apriltag_detector, matrix_from_pose, pose_json, robust_average_transforms, tag_object_points


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def write_json(path, data):
    Path(path).write_text(json.dumps(data, indent=2, allow_nan=False), encoding="utf-8")


def project(observation, camera, tag, intrinsics):
    transform = camera @ tag
    points = observation["objectPoints"]
    projected, _ = cv2.projectPoints(points, cv2.Rodrigues(transform[:3, :3])[0],
                                     transform[:3, 3], intrinsics["K"], intrinsics["dist"])
    depths = (points @ transform[:3, :3].T + transform[:3, 3])[:, 2]
    return projected.reshape(4, 2), depths


def square_candidates(points, corners, intrinsic):
    result = cv2.solvePnPGeneric(points, corners, intrinsic["K"], intrinsic["dist"],
                                flags=cv2.SOLVEPNP_IPPE_SQUARE)
    candidates = []
    for rvec, tvec in zip(result[1], result[2]):
        matrix = matrix_from_pose(rvec, tvec)
        if not np.isfinite(matrix).all():
            continue
        projected, depths = project({"objectPoints": points}, matrix, np.eye(4), intrinsic)
        if np.min(depths) <= 0:
            continue
        rms = float(np.sqrt(np.mean(np.sum((projected - corners) ** 2, axis=1))))
        candidates.append((rms, matrix))
    return sorted(candidates, key=lambda candidate: candidate[0])


def initialize(observations, reference, choices=None):
    """Propagate tag->camera transforms; never seed from old camera poses."""
    choices = choices or {}
    cameras, tags, tree = {}, {reference: np.eye(4)}, []
    edges = sorted(observations, key=lambda item: item["candidates"][0][0])
    changed = True
    while changed:
        changed = False
        # Expand an entire graph layer before the next one. In particular, all
        # cameras seeing the anchor initialize from it before any longer path.
        for kind in ["camera", "tag"]:
            proposals = {}
            for obs in edges:
                cid, tid = obs["cameraId"], obs["tagId"]
                matrix = obs["candidates"][choices.get(obs["index"], 0)][1]
                if kind == "camera" and tid in tags and cid not in cameras:
                    proposals.setdefault(cid, []).append((matrix @ np.linalg.inv(tags[tid]), obs))
                elif kind == "tag" and cid in cameras and tid not in tags:
                    proposals.setdefault(tid, []).append((np.linalg.inv(cameras[cid]) @ matrix, obs))
            for key, values in proposals.items():
                center, _, _ = robust_average_transforms([matrix for matrix, _ in values])
                (cameras if kind == "camera" else tags)[key] = center
                tree.extend(obs for _, obs in values)
                changed = True
    return cameras, tags, tree


def optimize(observations, cameras, tags, intrinsics, reference):
    nodes = [("camera", cid) for cid in sorted(cameras)] + [("tag", tid) for tid in sorted(tags) if tid != reference]
    offsets = {node: index * 6 for index, node in enumerate(nodes)}
    initial = []
    for kind, key in nodes:
        matrix = cameras[key] if kind == "camera" else tags[key]
        initial.extend(Rotation.from_matrix(matrix[:3, :3]).as_rotvec())
        initial.extend(matrix[:3, 3])

    def unpack(values):
        cs, ts = {}, {reference: np.eye(4)}
        for (kind, key), offset in offsets.items():
            transform = matrix_from_pose(values[offset:offset + 3], values[offset + 3:offset + 6])
            (cs if kind == "camera" else ts)[key] = transform
        return cs, ts

    def residual(values):
        cs, ts = unpack(values)
        errors = []
        for obs in observations:
            projected, depths = project(obs, cs[obs["cameraId"]], ts[obs["tagId"]], intrinsics[obs["cameraId"]])
            errors.extend((projected - obs["corners"]).ravel())
            # Cheirality constraints prevent fitting a mirrored scene behind a camera.
            errors.extend(np.minimum(depths - 0.001, 0) * 1000)
        return np.asarray(errors)

    sparsity = lil_matrix((len(observations) * 12, len(initial)), dtype=int)
    for index, obs in enumerate(observations):
        for node in [("camera", obs["cameraId"]), ("tag", obs["tagId"])]:
            if node in offsets:
                offset = offsets[node]
                sparsity[index * 12:(index + 1) * 12, offset:offset + 6] = 1
    fit = least_squares(residual, initial, jac_sparsity=sparsity.tocsr(), loss="soft_l1",
                        f_scale=1.0, x_scale="jac", max_nfev=300, ftol=1e-7)
    cs, ts = unpack(fit.x)
    residuals = residual(fit.x).reshape(-1, 12)
    return {"cameras": cs, "tags": ts, "success": bool(fit.success),
            "cost": float(fit.cost), "rms": float(np.sqrt(np.mean(np.sum(residuals[:, :8].reshape(-1, 2) ** 2, axis=1)))),
            "evaluations": int(fit.nfev)}


def multistart(observations, intrinsics, reference):
    cameras, tags, tree = initialize(observations, reference)
    connected = [obs for obs in observations if obs["cameraId"] in cameras and obs["tagId"] in tags]
    if not connected:
        return None, [], []
    seeds = [{}]
    # Test each spanning-tree square's second planar solution, and the all-flipped
    # seed. This is a bounded ambiguity check, not proof of a unique global optimum.
    alternatives = [obs for obs in tree if len(obs["candidates"]) > 1
                    and obs["candidates"][1][0] <= obs["candidates"][0][0] + 1.0]
    seeds.extend({obs["index"]: 1} for obs in alternatives)
    if len(alternatives) > 1:
        seeds.append({obs["index"]: 1 for obs in alternatives})
    fits = []
    for choices in seeds:
        cs, ts, _ = initialize(connected, reference, choices)
        fits.append(optimize(connected, cs, ts, intrinsics, reference))
    converged = [fit for fit in fits if fit["success"]]
    best = min(converged or fits, key=lambda fit: fit["cost"])
    ambiguous = set()
    for fit in converged:
        if fit is best or fit["rms"] > best["rms"] + 0.15:
            continue
        for cid, matrix in best["cameras"].items():
            delta = np.linalg.inv(matrix) @ fit["cameras"][cid]
            if np.linalg.norm(delta[:3, 3]) > 0.02 or np.linalg.norm(Rotation.from_matrix(delta[:3, :3]).as_rotvec()) > np.deg2rad(2):
                ambiguous.add(cid)
    # A weak planar observation on a graph bridge has no independent geometric
    # check. Even if optimization collapses both seeds to one minimum, a second
    # square pose within corner noise still leaves the attached cameras uncertain.
    for obs in connected:
        candidates = obs["candidates"]
        if len(candidates) < 2 or candidates[1][0] - candidates[0][0] > 0.15:
            continue
        delta = np.linalg.inv(candidates[0][1]) @ candidates[1][1]
        if np.linalg.norm(delta[:3, 3]) <= 0.02 and np.linalg.norm(Rotation.from_matrix(delta[:3, :3]).as_rotvec()) <= np.deg2rad(2):
            continue
        remaining, _, _ = initialize([item for item in connected if item["index"] != obs["index"]], reference)
        ambiguous.update(set(cameras) - set(remaining))
    best["seedCount"] = len(seeds)
    return best, connected, sorted(ambiguous)


def solve_observations(observations, intrinsics, camera_ids, reference=None, max_rms=2.0, max_observation_rms=3.0):
    """Numeric core, also exercised with synthetic projections in tests."""
    observations = [dict(obs, index=index) for index, obs in enumerate(observations)]
    rejected = []
    usable = []
    for obs in observations:
        candidates = square_candidates(obs["objectPoints"], obs["corners"], intrinsics[obs["cameraId"]])
        if not candidates or candidates[0][0] > max_observation_rms:
            rejected.append({"cameraId": obs["cameraId"], "tagId": obs["tagId"], "reason": "poor_square_fit"})
        else:
            obs["candidates"] = candidates
            usable.append(obs)
    counts = Counter(obs["tagId"] for obs in usable)
    if reference is None and counts:
        reference = min(counts, key=lambda tid: (-counts[tid], tid))
    best, connected, ambiguous = None, [], []
    # Whole-observation rejection protects against a misdetected ID or corner set.
    # Rebuild connectivity after every removal; never retain a stale bridge pose.
    for _ in range(len(usable) + 1):
        best, connected, ambiguous = multistart(usable, intrinsics, reference)
        if best is None:
            break
        bad = []
        for obs in connected:
            projected, depths = project(obs, best["cameras"][obs["cameraId"]], best["tags"][obs["tagId"]], intrinsics[obs["cameraId"]])
            rms = float(np.sqrt(np.mean(np.sum((projected - obs["corners"]) ** 2, axis=1))))
            obs["rms"] = rms
            if np.min(depths) <= 0 or rms > max_observation_rms:
                bad.append((rms, obs))
        if not bad:
            break
        # Remove only the worst observation, then let the remaining geometry refit.
        _, worst = max(bad, key=lambda item: item[0])
        usable = [obs for obs in usable if obs["index"] != worst["index"]]
        rejected.append({"cameraId": worst["cameraId"], "tagId": worst["tagId"], "reason": "reprojection_outlier", "rmsPx": worst["rms"]})
    shared_counts = Counter(obs["tagId"] for obs in connected)
    cameras = {}
    excessive_rejections = len(rejected) > len(observations) * 0.25
    for cid in camera_ids:
        accepted = [obs for obs in connected if obs["cameraId"] == cid]
        rms = float(np.sqrt(np.mean([obs["rms"] ** 2 for obs in accepted]))) if accepted else None
        shared_tags = [obs["tagId"] for obs in accepted if shared_counts[obs["tagId"]] > 1]
        status = "no_tags" if not any(obs["cameraId"] == cid for obs in observations) else "disconnected"
        if accepted:
            status = "ready"
            if not best["success"]:
                status = "optimizer_failed"
            elif rms > max_rms:
                status = "high_reprojection_error"
            elif cid in ambiguous:
                status = "ambiguous_pose"
            elif not shared_tags:
                status = "no_shared_tags"
            elif excessive_rejections:
                status = "excessive_outliers"
        cameras[cid] = {"solved": status == "ready", "status": status,
                        "detectedTagIds": sorted({obs["tagId"] for obs in observations if obs["cameraId"] == cid}),
                        "acceptedTagIds": sorted(obs["tagId"] for obs in accepted),
                        "sharedTagIds": sorted(shared_tags), "rmsReprojectionErrorPx": rms,
                        "rejectedObservations": [item for item in rejected if item["cameraId"] == cid]}
        if accepted:
            cameras[cid].update(pose_json(best["cameras"][cid]))
    tags = {}
    if best:
        for tid, matrix in best["tags"].items():
            seen_by = sorted(obs["cameraId"] for obs in connected if obs["tagId"] == tid)
            tags[str(tid)] = {"id": tid, "seenBy": seen_by, "observations": len(seen_by),
                              "status": "ready" if len(seen_by) >= 2 else "provisional", **pose_json(matrix)}
    return {"cameras": cameras, "tags": tags, "referenceTagId": reference,
            "connected": len(camera_ids) >= 2 and all(cid in (best or {}).get("cameras", {}) for cid in camera_ids),
            "ambiguousCameraIds": ambiguous, "rejectedObservations": rejected,
            "optimization": {key: best[key] for key in ["success", "rms", "evaluations", "seedCount"]} if best else None}


def run(input_path, output_dir):
    request = read_json(input_path)
    output = Path(output_dir)
    output.mkdir(parents=True, exist_ok=True)
    source = read_json(request["intrinsicsPath"])
    options = request["options"]
    family, detector = make_apriltag_detector(options["family"])
    camera_ids = [item["cameraId"] for item in request["images"]]
    intrinsics, observations, image_errors, detections = {}, [], {}, {}
    for image_info in request["images"]:
        cid = image_info["cameraId"]
        intrinsic = source["cameras"][cid]
        intrinsics[cid] = {"K": np.asarray(intrinsic["cameraMatrix"], dtype=np.float64),
                           "dist": np.asarray(intrinsic["distortionCoefficients"], dtype=np.float64)}
        image = cv2.imread(image_info["imagePath"], cv2.IMREAD_GRAYSCALE)
        if image is None:
            image_errors[cid] = "image_unreadable"
            continue
        if list(image.shape[::-1]) != intrinsic["imageSize"]:
            image_errors[cid] = "resolution_mismatch"
            continue
        corners, ids, _ = detector.detectMarkers(image)
        ids = [] if ids is None else [int(tid) for tid in ids.ravel()]
        detections[cid] = [{"tagId": tid, "corners": points.reshape(4, 2).tolist()} for tid, points in zip(ids, corners)]
        if len(ids) != len(set(ids)):
            image_errors[cid] = "duplicate_tag_ids"
            continue
        for tid, points in zip(ids, corners):
            size = options.get("tagSizeOverridesM", {}).get(str(tid), options["tagSizeM"])
            observations.append({"cameraId": cid, "tagId": tid, "corners": np.asarray(points, dtype=np.float64).reshape(4, 2),
                                 "objectPoints": tag_object_points(size)})
    result = solve_observations(observations, intrinsics, camera_ids, options.get("referenceTagId"))
    for cid, reason in image_errors.items():
        result["cameras"][cid].update(solved=False, status=reason)
    for index, image_info in enumerate(request["images"]):
        cid = image_info["cameraId"]
        quality = result["cameras"][cid]
        image = cv2.imread(image_info["imagePath"])
        if image is None:
            continue
        scale = min(1.0, 960 / image.shape[1])
        image = cv2.resize(image, None, fx=scale, fy=scale)
        for detection in detections.get(cid, []):
            corners = np.round(np.asarray(detection["corners"]) * scale).astype(np.int32)
            accepted = detection["tagId"] in quality["acceptedTagIds"]
            color = (90, 220, 80) if accepted and quality["solved"] else (0, 190, 255) if accepted else (50, 70, 255)
            cv2.polylines(image, [corners], True, color, 2)
            cv2.putText(image, str(detection["tagId"]), tuple(corners[0]), cv2.FONT_HERSHEY_SIMPLEX, .6, color, 2)
        cv2.rectangle(image, (0, 0), (image.shape[1], 34), (25, 25, 25), -1)
        cv2.putText(image, f"{cid} / {quality['status']}", (10, 23), cv2.FONT_HERSHEY_SIMPLEX, .55, (255, 255, 255), 1)
        filename = f"camera-{index + 1:03d}.jpg"
        if not cv2.imwrite(str(output / filename), image, [cv2.IMWRITE_JPEG_QUALITY, 85]):
            raise ValueError(f"Could not save camera preview: {filename}")
        quality["previewFile"] = filename
    for tid, tag in result["tags"].items():
        tag["sizeM"] = options.get("tagSizeOverridesM", {}).get(tid, options["tagSizeM"])
    ready = result["connected"] and all(camera["solved"] for camera in result["cameras"].values())
    reference = result["referenceTagId"]
    frame = f"apriltag:{reference}" if reference is not None else None
    extrinsics = {"schemaVersion": 2, "sessionId": request["sessionId"], "coordinateFrame": frame,
                  "referenceTagId": reference, "poseConvention": "cameraFromReferenceTag",
                  "connected": result["connected"], "cameras": result["cameras"]}
    tag_map = {"schemaVersion": 2, "sessionId": request["sessionId"], "family": family,
               "tagSizeM": options["tagSizeM"], "tagSizeOverridesM": options.get("tagSizeOverridesM", {}),
               "referenceTagId": reference, "coordinateFrame": frame, "poseConvention": "referenceTagFromTag",
               "tagCount": len(result["tags"]), "tags": result["tags"]}
    summary = {"schemaVersion": 2, "sessionId": request["sessionId"], "type": "apriltag-pose-calibration",
               "status": "ready" if ready else "needs_review", "intrinsicsFixed": True,
               "sourceIntrinsicProfileId": request["sourceIntrinsicProfileId"],
               "coordinateFrame": frame, "poseConvention": "cameraFromReferenceTag", "referenceTagId": reference,
               "referenceTagMapped": ready, "intrinsicsSolved": len(camera_ids),
               "extrinsicsSolved": sum(camera["solved"] for camera in result["cameras"].values()),
               "cameraQuality": result["cameras"], "tagCount": len(result["tags"]),
               "connected": result["connected"], "optimization": result["optimization"],
               "ambiguousCameraIds": result["ambiguousCameraIds"], "rejectedObservations": result["rejectedObservations"],
               "outputs": {"intrinsics": "intrinsics.json", "extrinsics": "extrinsics.json", "aprilTagMap": "apriltag-map.json",
                           "detections": "detections.json", "summary": "calibration-summary.json"}}
    write_json(output / "detections.json", detections)
    write_json(output / "extrinsics.json", extrinsics)
    write_json(output / "apriltag-map.json", tag_map)
    write_json(output / "calibration-summary.json", summary)
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()
    summary = run(args.input, args.output_dir)
    print(json.dumps({"status": summary["status"], "extrinsicsSolved": summary["extrinsicsSolved"]}))
