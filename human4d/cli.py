from __future__ import annotations

import argparse
import json
import traceback
from datetime import datetime, timezone
from pathlib import Path

from .advanced import run_external_stage
from .config import load_config
from .stages import prepare_dataset, run_perception, triangulate_skeletons
from .workspace import Workspace, read_json


def _run_id(session_id: str) -> str:
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    return f"human4d-{session_id}-{timestamp}"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Calibrated multi-view articulated Gaussian baseline")
    parser.add_argument("--capture-manifest", type=Path)
    parser.add_argument("--calibration-summary", type=Path)
    parser.add_argument("--output-root", type=Path)
    parser.add_argument("--config", type=Path, default=Path("config/human4d-baseline.json"))
    parser.add_argument("--photometric-profile", type=Path)
    parser.add_argument("--run-id")
    parser.add_argument("--workspace", type=Path, help="Resume an existing Human4D workspace")
    parser.add_argument("--stage", action="append", choices=["prepare", "perception", "triangulate", "body", "gaussians"])
    parser.add_argument("--frame-start", type=int)
    parser.add_argument("--frame-count", type=int)
    parser.add_argument("--frame-stride", type=int)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    config = load_config(args.config.resolve() if args.config else None)
    for key, value in (("start", args.frame_start), ("count", args.frame_count), ("stride", args.frame_stride)):
        if value is not None:
            config["frames"][key] = value
    stages = args.stage or config["stages"]
    existing_manifest = read_json(args.workspace.resolve() / "run.json") if args.workspace and (args.workspace.resolve() / "run.json").exists() else None
    capture_manifest = args.capture_manifest.resolve() if args.capture_manifest else None
    if existing_manifest:
        calibration_summary = args.calibration_summary.resolve() if args.calibration_summary else Path(existing_manifest["calibrationSummary"])
        session_id = existing_manifest["sessionId"]
        run_id = existing_manifest["runId"]
    else:
        if not capture_manifest or not args.calibration_summary or not args.output_root:
            raise ValueError("A new workspace requires capture manifest, calibration summary, and output root")
        calibration_summary = args.calibration_summary.resolve()
        session_id = capture_manifest.parent.name
        run_id = args.run_id or _run_id(session_id)
    workspace = Workspace(args.workspace if args.workspace else args.output_root.resolve() / run_id)
    workspace.initialize(run_id=run_id, session_id=session_id, calibration_summary=calibration_summary, config=config)
    try:
        for stage in stages:
            print(json.dumps({"event": "stageStarted", "stage": stage, "workspace": str(workspace.root)}), flush=True)
            if stage == "prepare":
                if not capture_manifest:
                    raise ValueError("The prepare stage requires --capture-manifest")
                result = prepare_dataset(
                    workspace,
                    capture_manifest_path=capture_manifest,
                    calibration_summary_path=calibration_summary,
                    photometric_profile_path=args.photometric_profile.resolve() if args.photometric_profile else None,
                    config=config,
                )
                summary = {"frameCount": len(result["frames"]), "cameraCount": len(result["cameras"])}
            elif stage == "perception":
                summary = run_perception(workspace, config=config)
            elif stage == "triangulate":
                summary = triangulate_skeletons(workspace, config=config)["metrics"]
            else:
                summary = run_external_stage(workspace, stage, config)
            print(json.dumps({"event": "stageCompleted", "stage": stage, **summary}), flush=True)
        print(json.dumps({"event": "pipelineCompleted", "workspace": str(workspace.root)}), flush=True)
        return 0
    except Exception as error:
        active_stage = stage if "stage" in locals() else "pipeline"
        if workspace.manifest_path.exists():
            workspace.update_stage(active_stage, "failed", error=str(error))
        print(json.dumps({"event": "pipelineFailed", "stage": active_stage, "error": str(error)}), flush=True)
        traceback.print_exc()
        return 1
