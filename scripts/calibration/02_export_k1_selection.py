#!/usr/bin/env python3
"""Export the auditable per-camera/pose selection from a filtered diagnostic."""

from __future__ import annotations

import argparse
import json
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--diagnostic", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    source = json.loads(args.diagnostic.read_text(encoding="utf-8"))
    cameras = {}
    for camera_id, camera in source["cameras"].items():
        before = camera["before"]["stability"]["parameters"]
        after = camera["after"]["stability"]["parameters"]
        before_span = max(before["fx"]["relativeSpanPercent"], before["fy"]["relativeSpanPercent"])
        after_span = max(after["fx"]["relativeSpanPercent"], after["fy"]["relativeSpanPercent"])
        stability_accepted = after_span <= before_span * 1.10
        final_rejected = camera["rejectedViews"] if stability_accepted else []
        promoted = [] if stability_accepted else [
            {**row, "decision": "review_stability_rollback"} for row in camera["rejectedViews"]
        ]
        rejected_poses = {int(row["poseIndex"]) for row in final_rejected}
        reviews = {}
        for row in camera["reviewViews"]:
            pose = int(row["poseIndex"])
            if pose not in rejected_poses:
                reviews[pose] = row
        for row in promoted:
            reviews[int(row["poseIndex"])] = row
        accepted_by_pose = {int(row["poseIndex"]): row for row in camera["acceptedViews"]}
        for row in promoted:
            accepted_by_pose[int(row["poseIndex"])] = {
                "poseIndex": int(row["poseIndex"]), "cornerCount": int(row["cornerCount"]),
                "path": row["path"], "rmsPx": float(row["rmsPx"]),
            }
        review_poses = set(reviews)
        accepted = [row for pose, row in sorted(accepted_by_pose.items()) if pose not in rejected_poses and pose not in review_poses]
        cameras[camera_id] = {
            "accepted": accepted,
            "review": list(reviews.values()),
            "rejected": final_rejected,
            "stabilityGate": {"accepted": stability_accepted, "beforeFocalSpanPercent": before_span, "afterFocalSpanPercent": after_span, "maximumDegradationFraction": 0.10},
        }
    payload = {
        "schemaVersion": 1,
        "sessionId": source["sessionId"],
        "scope": "per_camera_and_pose",
        "model": source["model"],
        "sourceDiagnostic": str(args.diagnostic.resolve()),
        "cameras": cameras,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Wrote: {args.output.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
