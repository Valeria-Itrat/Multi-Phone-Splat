from __future__ import annotations

import argparse
import json
from pathlib import Path

from .geometry import audit_geometry
from .io import CaptureSession, load_calibration, read_json, write_json
from .colmap_export import export_official_4dgs_dataset
from .full_scene import prepare_full_scene_dataset
from .official_4dgs import export_official_4dgs_timeline, train_official_4dgs
from .dynamic_segmentation import segment_dynamic_regions


def main() -> int:
    parser = argparse.ArgumentParser(description="Generic calibrated multi-view 4D preprocessing")
    parser.add_argument("command", choices=["audit", "prepare", "segment", "static", "dynamic", "export"])
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args()
    config_path = args.config.resolve()
    config = read_json(config_path)
    calibration = Path(config["calibrationSummary"]).resolve()
    output = Path(config["outputDirectory"]).resolve()
    cameras = load_calibration(calibration)
    geometry_report = audit_geometry(cameras, output / "geometry")
    source_dynamic = CaptureSession.load(Path(config["dynamicSession"]))
    excluded_camera_ids = {
        str(camera_id).lower() for camera_id in config.get("excludedCameraIds", [])
    }
    unknown = excluded_camera_ids - set(source_dynamic.camera_ids)
    if unknown:
        raise ValueError(f"Excluded cameras are not present in the dynamic session: {sorted(unknown)}")
    dynamic = source_dynamic.excluding_cameras(excluded_camera_ids)
    maximum_spread_ms = float(config.get("maximumFrameSpreadMs", 2.0))
    session_audit = {
        "excludedCameraIds": sorted(excluded_camera_ids),
        "dynamic": {
            "path": str(dynamic.root),
            "frameCount": len(dynamic.frames),
            "cameraIds": list(dynamic.camera_ids),
            "synchronization": dynamic.synchronization_report(maximum_spread_ms),
        },
    }
    dynamic_sync = session_audit["dynamic"]["synchronization"]
    maximum_spread_ns = int(maximum_spread_ms * 1_000_000)
    valid_dynamic_frames = tuple(
        frame for frame in dynamic.frames
        if frame.spread_ns <= maximum_spread_ns and len(frame.images) >= 2
    )
    excluded_dynamic_indices = [
        frame.index for frame in dynamic.frames
        if frame.spread_ns > maximum_spread_ns or len(frame.images) < 2
    ]
    dynamic_sync["usableFrameCount"] = len(valid_dynamic_frames)
    dynamic_sync["excludedFrameIndices"] = excluded_dynamic_indices
    write_json(output / "session-audit.json", session_audit)
    report = {"geometry": geometry_report, "sessions": session_audit}
    if args.command == "prepare":
        if not valid_dynamic_frames:
            raise ValueError(
                f"No dynamic frame groups satisfy the {maximum_spread_ms:.3f} ms synchronization limit"
            )
        usable_session = CaptureSession(dynamic.root, valid_dynamic_frames, dynamic.camera_ids)
        report = prepare_full_scene_dataset(
            usable_session, cameras, calibration, output / "preprocessed"
        )
        report["sourceFrameCount"] = len(source_dynamic.frames)
        report["excludedCameraIds"] = sorted(excluded_camera_ids)
        report["excludedFrameIndices"] = excluded_dynamic_indices
        report["sessionAudit"] = session_audit
        write_json(output / "preprocessed" / "full-scene-dataset.json", report)
    elif args.command in {"segment", "static", "dynamic", "export"}:
        dataset_path = output / "preprocessed" / "full-scene-dataset.json"
        if not dataset_path.is_file():
            raise ValueError("Prepare the calibrated full-scene dataset before training")
        if args.command == "segment":
            report = segment_dynamic_regions(
                dataset_path,
                output / "segmentation",
                config.get("dynamicSegmentation", {}),
            )
        elif args.command == "static":
            report = export_official_4dgs_dataset(
                dataset_path,
                cameras,
                output / "official-4dgs",
                config.get("staticBaseline", {}),
            )
        elif args.command == "dynamic":
            report = train_official_4dgs(
                output / "official-4dgs" / "official-dataset-report.json",
                output / "official-4dgs" / "training",
                config.get("dynamicBaseline", {}),
            )
        else:
            report = export_official_4dgs_timeline(
                output / "official-4dgs" / "official-dataset-report.json",
                output / "official-4dgs" / "training",
                config.get("dynamicBaseline", {}),
            )
    printable_report = report
    if args.command == "prepare":
        printable_report = {
            "status": report.get("status"),
            "mode": report.get("mode"),
            "frameCount": report.get("frameCount"),
            "cameraIds": report.get("cameraIds"),
            "dataset": str((output / "preprocessed" / "full-scene-dataset.json").resolve()),
            "cacheHit": report.get("cacheHit", False),
        }
    print(json.dumps(printable_report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
