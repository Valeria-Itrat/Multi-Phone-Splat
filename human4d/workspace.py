from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def read_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=2), encoding="utf-8")
    os.replace(temporary, path)


class Workspace:
    def __init__(self, root: Path):
        self.root = root.resolve()
        self.manifest_path = self.root / "run.json"
        self.root.mkdir(parents=True, exist_ok=True)

    def initialize(self, *, run_id: str, session_id: str, calibration_summary: Path, config: dict[str, Any]) -> None:
        if self.manifest_path.exists():
            return
        write_json(
            self.manifest_path,
            {
                "schemaVersion": 1,
                "pipeline": "human4d-articulated-gaussians",
                "runId": run_id,
                "sessionId": session_id,
                "calibrationSummary": str(calibration_summary.resolve()),
                "coordinateFrame": "apriltag:0",
                "createdAt": utc_now(),
                "updatedAt": utc_now(),
                "config": config,
                "stages": {},
            },
        )

    def update_stage(self, name: str, status: str, **details: Any) -> None:
        manifest = read_json(self.manifest_path)
        previous = manifest["stages"].get(name, {})
        stage = {**previous, **details, "status": status, "updatedAt": utc_now()}
        if status == "running" and "startedAt" not in stage:
            stage["startedAt"] = utc_now()
        if status in {"complete", "failed", "blocked"}:
            stage["completedAt"] = utc_now()
        manifest["stages"][name] = stage
        manifest["updatedAt"] = utc_now()
        write_json(self.manifest_path, manifest)

    def path(self, *parts: str) -> Path:
        return self.root.joinpath(*parts)
