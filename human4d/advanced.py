from __future__ import annotations

import shlex
import subprocess
from pathlib import Path

from .workspace import Workspace
from .body import fit_anny_body


STAGE_OUTPUTS = {
    "body": "body/sequence.npz",
    "gaussians": "gaussians/canonical.ply",
}


def run_external_stage(workspace: Workspace, stage: str, config: dict) -> dict:
    """Run an advanced provider without coupling it to the orchestration layer.

    A provider receives the workspace path and must write the stage's stable output
    contract. This is the extension point for Anny/SMPL fitting and gsplat training.
    """
    stage_config = config[stage]
    if stage == "body" and stage_config.get("provider") == "anny":
        if not stage_config.get("enabled"):
            reason = "body is disabled in the Human4D configuration"
            expected = workspace.path(*STAGE_OUTPUTS[stage].split("/"))
            workspace.update_stage(stage, "blocked", reason=reason, expectedOutput=str(expected))
            return {"status": "blocked", "reason": reason, "expectedOutput": str(expected)}
        return fit_anny_body(workspace, config=config)
    stage_config = config[stage]
    expected = workspace.path(*STAGE_OUTPUTS[stage].split("/"))
    command = str(stage_config.get("command", "")).strip()
    if not stage_config.get("enabled"):
        reason = f"{stage} is disabled in the Human4D configuration"
        workspace.update_stage(stage, "blocked", reason=reason, expectedOutput=str(expected))
        return {"status": "blocked", "reason": reason, "expectedOutput": str(expected)}
    if not command:
        reason = f"No command is configured for the {stage_config.get('provider', stage)} provider"
        workspace.update_stage(stage, "blocked", reason=reason, expectedOutput=str(expected))
        return {"status": "blocked", "reason": reason, "expectedOutput": str(expected)}
    workspace.update_stage(stage, "running", provider=stage_config.get("provider"), expectedOutput=str(expected))
    arguments = [part.format(workspace=str(workspace.root)) for part in shlex.split(command, posix=False)]
    completed = subprocess.run(arguments, cwd=workspace.root, check=False)
    if completed.returncode != 0:
        raise RuntimeError(f"{stage} provider exited with code {completed.returncode}")
    if not expected.exists():
        raise RuntimeError(f"{stage} provider did not produce {expected}")
    workspace.update_stage(stage, "complete", provider=stage_config.get("provider"), output=str(expected))
    return {"status": "complete", "output": str(expected)}
