from __future__ import annotations

import json
import re
import subprocess
import time
from pathlib import Path
from typing import Any

from .io import write_json


PSNR_PATTERN = re.compile(r"Evaluating\s+(test|train):.*?PSNR\s+([0-9.eE+-]+)")
TIMELINE_EXPORTER = Path(__file__).resolve().parents[1] / "scripts" / "export_official_4dgs_timeline.py"
MASKED_TRAINER = Path(__file__).resolve().parents[1] / "scripts" / "train_official_4dgs_masked.py"


def _checkpoint_iterations(iterations: int, interval: int) -> list[int]:
    interval = max(100, interval)
    return [*range(interval, iterations, interval), iterations]


def _latest_checkpoint(model_dir: Path) -> Path | None:
    candidates: list[tuple[int, int, Path]] = []
    pattern = re.compile(r"chkpnt_(coarse|fine)_(\d+)\.pth$")
    for path in model_dir.glob("chkpnt_*_*.pth"):
        match = pattern.fullmatch(path.name)
        if match:
            candidates.append((1 if match.group(1) == "fine" else 0, int(match.group(2)), path))
    return max(candidates, default=(0, 0, None), key=lambda item: (item[0], item[1]))[2]


def _validate_runtime(python: str, repository: Path) -> None:
    check = subprocess.run(
        [python, "-c", "import torch; import simple_knn._C; import diff_gaussian_rasterization"],
        cwd=repository,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if check.returncode != 0:
        detail = (check.stderr or check.stdout).strip().splitlines()
        reason = detail[-1] if detail else "compiled CUDA modules are unavailable"
        raise RuntimeError(
            "Official 4DGaussians CUDA extensions are not installed in the configured "
            f"Python environment ({reason}). See docs/dynamic4d-pipeline.md."
        )


def _write_config(path: Path, frame_count: int, iterations: int) -> None:
    # Match the upstream multiple-view / Neu3D quality preset.  In particular,
    # keep the full temporal grid and allow opacity and spherical-harmonic
    # deformation; disabling those heads produces visible body fragments when
    # appearance and occlusion change during articulated motion.
    temporal_resolution = 150
    coarse_iterations = min(3000, max(1, iterations // 5))
    densify_until = min(10_000, max(coarse_iterations + 1, round(iterations * 0.75)))
    path.write_text(
        "ModelHiddenParams = dict(\n"
        "    kplanes_config=dict(grid_dimensions=2, input_coordinate_dim=4, "
        f"output_coordinate_dim=16, resolution=[64, 64, 64, {temporal_resolution}]),\n"
        "    multires=[1, 2], defor_depth=0, net_width=128,\n"
        "    plane_tv_weight=0.0002, time_smoothness_weight=0.001, l1_time_planes=0.0001,\n"
        "    no_dx=False, no_grid=False, no_ds=False, no_dr=False, no_do=False, no_dshs=False,\n"
        "    empty_voxel=False, grid_pe=0, static_mlp=False, apply_rotation=False, render_process=False,\n"
        ")\n"
        "OptimizationParams = dict(\n"
        # Upstream's multiprocessing DataLoader sends CUDA camera tensors
        # between workers and is unsupported on Windows.  The in-process path
        # uses the same random camera batches and loss, without IPC failures.
        f"    dataloader=False, iterations={iterations}, coarse_iterations={coarse_iterations}, batch_size=4,\n"
        f"    densify_until_iter={densify_until}, opacity_threshold_coarse=0.005,\n"
        "    opacity_threshold_fine_init=0.005, opacity_threshold_fine_after=0.005,\n"
        ")\n",
        encoding="ascii",
    )


def _export_temporal_plys(
    python: str,
    repository: Path,
    dataset_root: Path,
    model_dir: Path,
    config_path: Path,
    iterations: int,
    expected_count: int,
    log_path: Path,
) -> list[Path]:
    legacy_temporal_dir = model_dir / "gaussian_pertimestamp"
    temporal_dir = model_dir / f"gaussian_pertimestamp_iteration_{iterations}"
    existing = sorted(temporal_dir.glob("time_*.ply")) if temporal_dir.is_dir() else []
    if len(existing) == expected_count:
        return existing
    if legacy_temporal_dir.exists():
        raise RuntimeError(
            f"Unversioned temporal export must be migrated before exporting iteration {iterations}: "
            f"{legacy_temporal_dir}"
        )
    export_command = [
        python, str(TIMELINE_EXPORTER), "--repository", str(repository),
        "-s", str(dataset_root), "--model_path", str(model_dir),
        "--configs", str(config_path), "--iteration", str(iterations), "--quiet",
    ]
    with log_path.open("a", encoding="utf-8") as log:
        log.write("\nExporting temporally deformed Gaussian PLY frames.\n")
        export = subprocess.run(
            export_command, cwd=repository, stdout=log, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace",
        )
    if export.returncode != 0:
        raise RuntimeError(f"Official temporal PLY export exited with code {export.returncode}; see {log_path}")
    temporal_files = sorted(legacy_temporal_dir.glob("time_*.ply"))
    if len(temporal_files) != expected_count:
        raise RuntimeError(
            f"Official temporal export produced {len(temporal_files)} of {expected_count} PLY frames"
        )
    legacy_temporal_dir.replace(temporal_dir)
    return sorted(temporal_dir.glob("time_*.ply"))


def _migrate_legacy_temporal_export(output_dir: Path, model_dir: Path) -> None:
    report_path = output_dir / "dynamic-report.json"
    legacy_dir = model_dir / "gaussian_pertimestamp"
    if not report_path.is_file() or not legacy_dir.is_dir():
        return
    previous = json.loads(report_path.read_text(encoding="utf-8"))
    previous_iterations = max(1, int(previous.get("iterations", 0)))
    versioned_dir = model_dir / f"gaussian_pertimestamp_iteration_{previous_iterations}"
    if versioned_dir.exists():
        raise RuntimeError(f"Cannot migrate temporal export because the target exists: {versioned_dir}")
    legacy_dir.replace(versioned_dir)
    previous["temporalPlyDirectory"] = str(versioned_dir.resolve())
    write_json(report_path, previous)
    write_json(output_dir / f"dynamic-report-{previous_iterations}.json", previous)


def train_official_4dgs(
    dataset_report_path: Path,
    output_dir: Path,
    options: dict[str, Any],
) -> dict[str, Any]:
    report = json.loads(dataset_report_path.read_text(encoding="utf-8"))
    repository = Path(options["repositoryPath"]).resolve()
    train_script = repository / "train.py"
    if not train_script.is_file():
        raise ValueError(f"Official hustvl/4DGaussians checkout is unavailable: {repository}")
    python = str(options.get("pythonExecutable") or "python")
    _validate_runtime(python, repository)
    dataset_root = Path(report["datasetRoot"]).resolve()
    iterations = max(1, int(options.get("iterations", 15_000)))
    output_dir.mkdir(parents=True, exist_ok=True)
    model_dir = output_dir / "model"
    config_path = output_dir / "exp-config.py"
    log_path = output_dir / "training.log"
    _write_config(config_path, int(report["frameCount"]), iterations)
    masks = report.get("dynamicMasks", {})
    use_masks = bool(options.get("useDynamicMasks", True) and masks.get("available"))
    if options.get("requireDynamicMasks", False) and not use_masks:
        raise RuntimeError("Dynamic masks are required by this preset but are unavailable in the official dataset")
    trainer = MASKED_TRAINER if use_masks else train_script
    checkpoint_interval = max(100, int(options.get("checkpointInterval", 1000)))
    checkpoint_iterations = _checkpoint_iterations(iterations, checkpoint_interval)
    resume_checkpoint = _latest_checkpoint(model_dir) if options.get("resumeFromCheckpoint", True) else None
    command = [python, str(trainer)]
    if use_masks:
        command.extend([
            "--repository", str(repository),
            "--dynamic-mask-weight", str(float(options.get("dynamicMaskWeight", 3.0))),
        ])
    command.extend([
        "-s", str(dataset_root), "--model_path", str(model_dir),
        "--expname", output_dir.parent.name, "--configs", str(config_path),
        "--test_iterations", str(iterations), "--save_iterations", str(iterations),
        "--checkpoint_iterations", *[str(value) for value in checkpoint_iterations], "--quiet",
    ])
    if resume_checkpoint:
        command.extend(["--start_checkpoint", str(resume_checkpoint)])
    started = time.perf_counter()
    psnr: dict[str, float] = {}
    with log_path.open("a" if resume_checkpoint else "w", encoding="utf-8") as log:
        if resume_checkpoint:
            log.write(f"\nResuming official training from {resume_checkpoint}.\n")
        process = subprocess.Popen(
            command,
            cwd=repository,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        assert process.stdout is not None
        for line in process.stdout:
            print(line, end="", flush=True)
            log.write(line)
            match = PSNR_PATTERN.search(line)
            if match:
                psnr[match.group(1)] = float(match.group(2))
        code = process.wait()
    if code != 0:
        raise RuntimeError(f"Official 4DGaussians training exited with code {code}; see {log_path}")
    final_ply = model_dir / "point_cloud" / f"iteration_{iterations}" / "point_cloud.ply"
    checkpoint = model_dir / f"chkpnt_fine_{iterations}.pth"
    if not final_ply.is_file():
        raise RuntimeError(f"Official 4DGaussians did not produce its final PLY: {final_ply}")
    temporal_files = _export_temporal_plys(
        python, repository, dataset_root, model_dir, config_path, iterations,
        int(report["frameCount"]), log_path,
    )
    temporal_dir = model_dir / f"gaussian_pertimestamp_iteration_{iterations}"
    result = {
        "schemaVersion": 1,
        "status": "complete",
        "backend": "hustvl/4DGaussians",
        "mode": "official-hexplane-4dgs",
        "trainingPreset": "official-multipleview-quality",
        "dynamicMaskSupervision": {
            "enabled": use_masks,
            "weight": float(options.get("dynamicMaskWeight", 3.0)) if use_masks else 0.0,
            "maskedViewCount": masks.get("maskedViewCount", 0),
            "meanPixelCoverage": masks.get("meanPixelCoverage", 0.0),
            "adapter": str(MASKED_TRAINER.resolve()) if use_masks else None,
        },
        "checkpointInterval": checkpoint_interval,
        "resumedFromCheckpoint": str(resume_checkpoint.resolve()) if resume_checkpoint else None,
        "batchSize": 4,
        "temporalResolution": 150,
        "repository": "https://github.com/hustvl/4DGaussians",
        "repositoryPath": str(repository),
        "datasetRoot": str(dataset_root),
        "iterations": iterations,
        "canonicalFrameIndex": report.get("canonicalFrameIndex", 0),
        "frameCount": report["frameCount"],
        "trainingCameraIds": report["trainingCameraIds"],
        "validationCameraIds": report["validationCameraIds"],
        "validationCameraHeldOut": report.get("validationCameraHeldOut", True),
        "validation": psnr,
        "elapsedSeconds": time.perf_counter() - started,
        "modelDirectory": str(model_dir.resolve()),
        "checkpoint": str(checkpoint.resolve()) if checkpoint.is_file() else None,
        "canonicalPly": str(final_ply.resolve()),
        "temporalPlyDirectory": str(temporal_dir.resolve()),
        "temporalFrameCount": len(temporal_files),
        "trainingLog": str(log_path.resolve()),
        "previewFrameIndices": [],
    }
    write_json(output_dir / "dynamic-report.json", result)
    write_json(output_dir / f"dynamic-report-{iterations}.json", result)
    return result


def export_official_4dgs_timeline(
    dataset_report_path: Path,
    output_dir: Path,
    options: dict[str, Any],
) -> dict[str, Any]:
    report = json.loads(dataset_report_path.read_text(encoding="utf-8"))
    repository = Path(options["repositoryPath"]).resolve()
    python = str(options.get("pythonExecutable") or "python")
    _validate_runtime(python, repository)
    iterations = max(1, int(options.get("iterations", 15_000)))
    dataset_root = Path(report["datasetRoot"]).resolve()
    model_dir = output_dir / "model"
    config_path = output_dir / "exp-config.py"
    log_path = output_dir / "training.log"
    final_ply = model_dir / "point_cloud" / f"iteration_{iterations}" / "point_cloud.ply"
    checkpoint = model_dir / f"chkpnt_fine_{iterations}.pth"
    if not final_ply.is_file() or not config_path.is_file():
        raise RuntimeError(f"A completed iteration {iterations} official model is required before timeline export")
    _migrate_legacy_temporal_export(output_dir, model_dir)
    started = time.perf_counter()
    temporal_files = _export_temporal_plys(
        python, repository, dataset_root, model_dir, config_path, iterations,
        int(report["frameCount"]), log_path,
    )
    result = {
        "schemaVersion": 1, "status": "complete", "backend": "hustvl/4DGaussians",
        "mode": "official-hexplane-4dgs", "repository": "https://github.com/hustvl/4DGaussians",
        "repositoryPath": str(repository), "datasetRoot": str(dataset_root),
        "iterations": iterations, "canonicalFrameIndex": report.get("canonicalFrameIndex", 0),
        "frameCount": report["frameCount"], "trainingCameraIds": report["trainingCameraIds"],
        "validationCameraIds": report["validationCameraIds"],
        "validationCameraHeldOut": report.get("validationCameraHeldOut", True),
        "validation": {}, "elapsedSeconds": time.perf_counter() - started,
        "modelDirectory": str(model_dir.resolve()),
        "checkpoint": str(checkpoint.resolve()) if checkpoint.is_file() else None,
        "canonicalPly": str(final_ply.resolve()),
        "temporalPlyDirectory": str((model_dir / f"gaussian_pertimestamp_iteration_{iterations}").resolve()),
        "temporalFrameCount": len(temporal_files), "trainingLog": str(log_path.resolve()),
        "previewFrameIndices": list(range(len(temporal_files))),
    }
    write_json(output_dir / f"dynamic-report-{iterations}.json", result)
    return result
