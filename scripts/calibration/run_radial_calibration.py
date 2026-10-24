#!/usr/bin/env python3
"""Run the six filtered calibration stages in a new, exclusive output directory."""

from __future__ import annotations

import argparse
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timezone
import hashlib
from pathlib import Path
import runpy
import shutil
import sys
import time
import traceback

import cv2
import numpy as np
import scipy

import common


def sha256(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def utc_now():
    return datetime.now(timezone.utc).isoformat()


class Tee:
    def __init__(self, *streams):
        self.streams = streams

    def write(self, value):
        for stream in self.streams:
            stream.write(value)
            stream.flush()
        return len(value)

    def flush(self):
        for stream in self.streams:
            stream.flush()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--model", choices=("pinhole_k1", "pinhole_k1_k2"), default="pinhole_k1_k2")
    args = parser.parse_args()
    session_path = args.session.resolve()
    output = args.output_dir.resolve()
    session = common.load_json(session_path)
    # Existing outputs are never reused or overwritten by this entry point.
    output.mkdir(parents=True, exist_ok=False)
    scripts = Path(__file__).resolve().parent
    source_dir = output / "source"
    source_dir.mkdir()
    filenames = [
        "common.py", "00_audit_observation_geometry.py", "01_diagnose_k1_model.py",
        "01_filter_k1_observations.py", "02_export_k1_selection.py",
        "01_calibrate_intrinsics.py", "02_calibrate_extrinsics.py",
        "run_radial_calibration.py",
    ]
    for name in filenames:
        shutil.copy2(scripts / name, source_dir / name)
    protected = {str(session_path): sha256(session_path)}
    for path in sorted((session_path.parent / "analysis").rglob("*.json")):
        if not path.is_relative_to(output):
            protected[str(path.resolve())] = sha256(path)
    inputs = []
    for pose in session["poses"]:
        manifest_path = Path(pose["manifestPath"])
        manifest = common.load_json(manifest_path)
        protected[str(manifest_path.resolve())] = sha256(manifest_path)
        for frame in manifest.get("frames", []):
            for item in frame.get("files", []):
                if item.get("dropped") or item.get("transferFailed"):
                    continue
                path = (Path(pose["frameDirectory"]) / frame["folder"] / item["file"]).resolve()
                stat = path.stat()
                inputs.append({
                    "poseIndex": pose["index"], "cameraId": item.get("cameraId") or item.get("device"),
                    "path": str(path), "bytes": stat.st_size, "mtimeNs": stat.st_mtime_ns,
                })
    common.write_json(output / "input-images.json", {"images": inputs})
    provenance = {
        "sessionId": session["id"], "model": args.model, "startedAt": utc_now(),
        "state": "running", "python": sys.version, "executable": sys.executable,
        "versions": {"opencv": cv2.__version__, "numpy": np.__version__, "scipy": scipy.__version__},
        "sourceSha256": {name: sha256(source_dir / name) for name in filenames},
        "protectedFileSha256": protected, "imageCount": len(inputs),
        "minCorners": 9, "stabilitySeed": 20260903,
        "filterStabilitySeed": 20260814, "filterStabilitySamples": 30,
        "reviewPolicy": "Review observations are excluded from final intrinsics and extrinsics, as in the existing pipeline.",
        "stages": [],
    }
    common.write_json(output / "run-provenance.json", provenance)

    # All stages use the exact same newly detected corners; no old selection is reused.
    original_selector = common.selected_charuco_observations
    cache = {}

    def observations_once(path, min_corners=8):
        key = (str(path.resolve()), min_corners)
        if key not in cache:
            print(f"Detecting ChArUco in {len(inputs)} source images...", flush=True)
            cache[key] = original_selector(path, min_corners)
            detected_session, _board, rows = cache[key]
            common.write_json(output / "selected-observations.json", {
                "sessionId": detected_session["id"], "minCorners": min_corners,
                "observations": rows,
            })
            print(f"Selected {len(rows)} observations: {dict(Counter(r['cameraId'] for r in rows))}", flush=True)
        return cache[key]

    common.selected_charuco_observations = observations_once
    model_label = "k1-k2" if args.model == "pinhole_k1_k2" else "k1"
    paths = {
        "audit": output / "observation-geometry-audit.json",
        "diagnostic": output / f"intrinsic-{model_label}-diagnostic.json",
        "filteredDiagnostic": output / f"intrinsic-{model_label}-filtered-diagnostic.json",
        "selection": output / f"intrinsic-{model_label}-observation-selection.json",
        "intrinsics": output / "intrinsics.json",
        "extrinsics": output / "extrinsics-camera-frame.json",
        "summary": output / "calibration-summary.json",
    }
    base = ["--session", str(session_path), "--min-corners", "9"]
    model = ["--model", args.model]
    selection = ["--selection", str(paths["selection"])]
    stages = [
        ("audit", "00_audit_observation_geometry.py", base + model),
        ("diagnostic", "01_diagnose_k1_model.py", base + model + [
            "--splits", "40", "--train-fraction", "0.70", "--seed", "20260903"]),
        ("filteredDiagnostic", "01_filter_k1_observations.py", base + model + [
            "--absolute-threshold-px", "1.2", "--sigma", "3.0",
            "--max-reject-fraction", "0.15", "--iterations", "3"]),
        ("selection", "02_export_k1_selection.py", ["--diagnostic", str(paths["filteredDiagnostic"])]),
        ("intrinsics", "01_calibrate_intrinsics.py", base + model + selection),
        ("extrinsics", "02_calibrate_extrinsics.py", base + selection + [
            "--intrinsics", str(paths["intrinsics"]), "--reference-camera", "cam-1",
            "--max-pnp-rms-px", "2.0", "--max-pair-translation-m", "0.05",
            "--max-pair-rotation-deg", "5.0"]),
    ]
    original_argv = sys.argv[:]
    try:
        for index, (key, filename, arguments) in enumerate(stages, 1):
            record = {
                "stage": key, "startedAt": utc_now(), "state": "running",
                "arguments": arguments + ["--output", str(paths[key])],
            }
            provenance["stages"].append(record)
            common.write_json(output / "run-provenance.json", provenance)
            print(f"\nSTAGE {index}/6: {key}", flush=True)
            start = time.monotonic()
            with (output / f"{index:02d}-{key}.log").open("w", encoding="utf-8") as log:
                sys.argv = [str(source_dir / filename), *record["arguments"]]
                with redirect_stdout(Tee(sys.stdout, log)), redirect_stderr(Tee(sys.stderr, log)):
                    try:
                        runpy.run_path(str(source_dir / filename), run_name="__main__")
                    except SystemExit as exc:
                        if exc.code not in (None, 0):
                            raise
            record.update(state="complete", completedAt=utc_now(), seconds=time.monotonic() - start,
                          outputSha256=sha256(paths[key]))
            common.write_json(output / "run-provenance.json", provenance)
        intrinsics = common.load_json(paths["intrinsics"])
        extrinsics = common.load_json(paths["extrinsics"])
        selected = common.load_json(paths["selection"])
        camera_ids = [camera["id"] for camera in session["cameras"]]
        all_solved = all(intrinsics["cameras"][cid]["solved"] and extrinsics["cameras"][cid]["solved"] for cid in camera_ids)
        optimized = extrinsics["optimization"]["success"] and extrinsics["bundleAdjustment"]["success"]
        quality = {}
        for cid in camera_ids:
            intrinsic = intrinsics["cameras"][cid]
            decisions = selected["cameras"][cid]
            quality[cid] = {
                "validViews": intrinsic.get("validViews", 0),
                "reviewViews": len(decisions["review"]),
                "rejectedIntrinsicViews": len(decisions["rejected"]),
                "rmsReprojectionErrorPx": intrinsic.get("rmsReprojectionErrorPx"),
                "bundleAdjustmentRmsPx": extrinsics["cameras"][cid].get("bundleAdjustmentRmsPx"),
                "intrinsicsStatus": intrinsic["status"],
                "extrinsicsStatus": extrinsics["cameras"][cid]["status"],
            }
        summary = {
            "schemaVersion": 2, "sessionId": session["id"], "createdAt": utc_now(),
            "model": args.model, "status": "ready" if all_solved and extrinsics["connected"] and optimized else "provisional",
            "coordinateFrame": "camera:cam-1", "referenceCameraId": "cam-1",
            "poseConvention": "cameraFromReferenceCamera",
            "intrinsicsSolved": sum(intrinsics["cameras"][cid]["solved"] for cid in camera_ids),
            "extrinsicsSolved": sum(extrinsics["cameras"][cid]["solved"] for cid in camera_ids),
            "cameraQuality": quality, "bundleAdjustment": extrinsics["bundleAdjustment"],
            "outputs": {key: str(value) for key, value in paths.items()},
        }
        common.write_json(paths["summary"], summary)
        changed = [path for path, digest in protected.items() if sha256(path) != digest]
        provenance["protectedFilesUnchanged"] = not changed
        provenance["changedProtectedFiles"] = changed
        if changed:
            raise RuntimeError(f"Protected files changed during run: {changed}")
        provenance.update(state="complete", completedAt=utc_now())
        common.write_json(output / "run-provenance.json", provenance)
        print(f"\nCompleted: {paths['summary']}", flush=True)
        return 0
    except BaseException:
        provenance.update(state="failed", failure=traceback.format_exc())
        common.write_json(output / "run-provenance.json", provenance)
        raise
    finally:
        sys.argv = original_argv
        common.selected_charuco_observations = original_selector


if __name__ == "__main__":
    raise SystemExit(main())
