"""One-command official 3DGS / 4DGS generation for the dashboard."""
from __future__ import annotations

import re
import subprocess
import time
from pathlib import Path
from typing import Any

import numpy as np
from scipy.spatial.transform import Rotation

from .colmap_export import _link_or_copy, export_official_4dgs_dataset
from .io import Camera, CaptureSession, FrameGroup, load_calibration, read_json, write_json
from .official_4dgs import train_official_4dgs
from .full_scene import read_gaussian_ply


def select_training_session(session: CaptureSession, model: str, frame_index: int | None,
                            camera_ids: list[str] | None = None) -> CaptureSession:
    if model not in {"3dgs", "4dgs"}:
        raise ValueError("Choose official 3DGS or official 4DGS")
    frames = session.frames if model == "4dgs" else tuple(frame for frame in session.frames if frame.index == frame_index)
    if not frames:
        raise ValueError(f"Selected frame {frame_index} does not belong to the dataset")
    if model == "4dgs" and len(frames) < 2:
        raise ValueError("Official 4DGS requires at least two frames; use 3DGS for a single frame")
    if camera_ids is not None:
        if not isinstance(camera_ids, list) or any(not isinstance(camera_id, str) or camera_id not in session.camera_ids
                                                  for camera_id in camera_ids):
            raise ValueError("Select cameras that belong to the dataset")
        included = set(camera_ids)
        if len(included) < 3:
            raise ValueError("Select at least three cameras")
        frames = tuple(FrameGroup(frame.index, frame.timestamp_ns, frame.spread_ns,
                                  {key: value for key, value in frame.images.items() if key in included},
                                  {key: value for key, value in frame.target_errors_ns.items() if key in included})
                       for frame in frames)
    # Never silently discard timestamps because of timing spread or missing views.
    invalid = [frame.index for frame in frames if len(frame.images) < 3]
    if invalid:
        raise ValueError(f"At least three selected camera views are required in each frame: {invalid}. Include more cameras.")
    camera_ids = tuple(sorted({camera_id for frame in frames for camera_id in frame.images}))
    return CaptureSession(session.root, frames, camera_ids)


def load_unity_cameras(session: CaptureSession) -> dict[str, Camera]:
    meta = read_json(session.root / "unity-frames.json")
    selected = {group.index for group in session.frames}
    flip = np.diag([1., -1., 1.])
    cameras = {}
    for frame in meta["frames"]:
        if frame["frame"] not in selected:
            continue
        for pose in frame["poses"]:
            camera_id = f"cam-{int(pose['camera'].split('_')[1])}"
            if camera_id not in session.camera_ids:
                continue
            if not pose.get("pinhole"):
                raise ValueError("This Unity take has no recorded pinhole projection")
            # Unity camera-to-world (+Y up) to OpenCV world-to-camera (+Y down).
            rotation = Rotation.from_quat([pose[k] for k in ("qx", "qy", "qz", "qw")]).as_matrix()
            center = flip @ [pose[k] for k in ("px", "py", "pz")]
            view = np.eye(4)
            view[:3, :3] = flip @ rotation.T @ flip
            view[:3, 3] = -view[:3, :3] @ center
            matrix = np.array([[pose["fx"], 0., pose["cx"]], [0., pose["fy"], pose["cy"]], [0., 0., 1.]])
            if camera_id in cameras:
                previous = cameras[camera_id]
                if not (np.allclose(view, previous.world_to_camera, atol=1e-5, rtol=0)
                        and np.allclose(matrix, previous.matrix, atol=1e-3, rtol=0)):
                    raise ValueError(f"{camera_id} moves or changes projection. Use one 3DGS frame or a fixed rig for 4DGS.")
            else:
                cameras[camera_id] = Camera(camera_id, (meta["width"], meta["height"]), matrix, np.zeros(5), view)
    return cameras


def _reconstruct_colmap_frame(frame: FrameGroup, output: Path, robust: bool) -> Any:
    """Keep retry features separate: COLMAP otherwise reuses cached matches."""
    import pycolmap

    images = output / "images"
    images.mkdir(parents=True, exist_ok=True)
    for camera_id, source in frame.images.items():
        _link_or_copy(source, images / f"{camera_id}{source.suffix.lower()}")
    database = output / "database.db"
    extraction = pycolmap.FeatureExtractionOptions()
    extraction.sift.max_num_features = 32_768 if robust else 16_384
    extraction.sift.peak_threshold = 0.004
    extraction.sift.estimate_affine_shape = robust
    extraction.sift.domain_size_pooling = robust
    pycolmap.extract_features(
        database, images, camera_mode=pycolmap.CameraMode.PER_IMAGE,
        reader_options=pycolmap.ImageReaderOptions(camera_model="SIMPLE_RADIAL"),
        extraction_options=extraction, device=pycolmap.Device.cpu,
    )
    matching = pycolmap.FeatureMatchingOptions(guided_matching=robust)
    pycolmap.match_exhaustive(database, matching_options=matching, device=pycolmap.Device.cpu)
    mapping = pycolmap.IncrementalPipelineOptions(random_seed=0)
    if robust:
        # Two-view tracks help cameras with little overlap join the same model.
        # Registration and reprojection-error thresholds remain unchanged.
        mapping.triangulation.ignore_two_view_tracks = False
    models = pycolmap.incremental_mapping(database, images, output / "sparse", options=mapping)
    return max(models.values(), key=lambda model: model.num_reg_images(), default=None)


def estimate_colmap_cameras(session: CaptureSession, frame_index: int, output: Path) -> dict[str, Camera]:
    """Estimate one stationary rig, retrying difficult views without dropping cameras."""
    frame = next(frame for frame in session.frames if frame.index == frame_index)
    expected = set(session.camera_ids)
    attempts = []
    for robust in (False, True):
        attempt_output = output / "robust" if robust else output
        reconstruction = _reconstruct_colmap_frame(frame, attempt_output, robust)
        registered = ({Path(reconstruction.images[image_id].name).stem
                       for image_id in reconstruction.reg_image_ids()} if reconstruction is not None else set())
        missing = expected - registered
        attempts.append({"mode": "robust" if robust else "standard", "frameIndex": frame_index,
                         "registeredCameraIds": sorted(registered), "missingCameraIds": sorted(missing),
                         "modelDirectory": str((attempt_output / "sparse").resolve())})
        write_json(output / "registration-report.json", {
            "status": "complete" if not missing else "incomplete", "attempts": attempts,
        })
        print(f"COLMAP {attempts[-1]['mode']}: registered {len(registered)}/{len(expected)} cameras", flush=True)
        if not missing:
            selected_model = output / "registered-model"
            selected_model.mkdir(parents=True, exist_ok=True)
            reconstruction.write(selected_model)
            break
        if not robust:
            print(f"COLMAP retry: missing {sorted(missing)}; using affine DSP-SIFT and guided matching", flush=True)
    else:
        best = min(attempts, key=lambda attempt: len(attempt["missingCameraIds"]))
        raise ValueError(f"COLMAP did not register every dataset camera after standard and robust matching: "
                         f"{best['missingCameraIds']}. Use a calibration profile for this rig or improve camera overlap. "
                         f"See {output / 'registration-report.json'}")

    cameras = {}
    for image_id in reconstruction.reg_image_ids():
        image = reconstruction.images[image_id]
        camera_id = Path(image.name).stem
        camera = reconstruction.cameras[image.camera_id]
        # The reconstruction above explicitly uses SIMPLE_RADIAL: f, cx, cy, k.
        focal, cx, cy, radial = np.asarray(camera.params, np.float64)
        matrix = np.array([[focal, 0, cx], [0, focal, cy], [0, 0, 1]], np.float64)
        pose = np.eye(4)
        pose[:3, :4] = image.cam_from_world().matrix()
        cameras[camera_id] = Camera(camera_id, (camera.width, camera.height), matrix,
                                    np.array([radial, 0, 0, 0, 0]), pose)
    return cameras


def validate_training_runtime(model: str, options: dict[str, Any]) -> None:
    repository = Path(options["repositoryPath"]).resolve()
    if not (repository / "train.py").is_file():
        raise ValueError(f"Official {model.upper()} repository is unavailable: {repository}. Configure its path in SYSTEM CONFIG.")
    modules = "import torch; import simple_knn._C; import diff_gaussian_rasterization"
    modules += "; assert torch.cuda.is_available(), 'CUDA is unavailable'"
    if model == "3dgs":
        modules += ("; import utils.graphics_utils as graphics"
                    "; from scene.dataset_readers import CameraInfo"
                    "; assert getattr(graphics, 'PRINCIPAL_POINT_SUPPORT', 0) == 1 and {'cx', 'cy'}.issubset(CameraInfo._fields), "
                    "'Apply patches/gaussian-splatting/principal-point.patch before training'")
    result = subprocess.run([str(options["pythonExecutable"]), "-c", modules], cwd=repository,
                            capture_output=True, text=True, encoding="utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(f"Official {model.upper()} runtime is not ready: {(result.stderr or result.stdout).strip()}")


def assess_3dgs_result(ply: Path, log_path: Path, iterations: int) -> dict[str, Any]:
    """A successful process exit alone does not mean a usable scene was learned."""
    problems = []
    metrics: dict[str, Any] = {}
    try:
        gaussians = read_gaussian_ply(ply)
        metrics["gaussianCount"] = len(gaussians["means"])
        finite = all(np.isfinite(values).all() for values in gaussians.values())
        metrics["allFinite"] = bool(finite)
        if not metrics["gaussianCount"]:
            problems.append("The trained scene contains no Gaussians")
        elif not finite:
            problems.append("The trained scene contains non-finite Gaussian values")
        else:
            opacity = 1.0 / (1.0 + np.exp(-np.clip(gaussians["opacities"], -80, 80)))
            metrics["maximumOpacity"] = float(opacity.max())
            metrics["visibleGaussianCount"] = int(np.count_nonzero(opacity > 0.05))
            if not metrics["visibleGaussianCount"]:
                problems.append("All trained Gaussians are nearly transparent (opacity <= 5%)")
    except (OSError, ValueError) as error:
        problems.append(f"The trained PLY is invalid: {error}")
    log = log_path.read_text(encoding="utf-8", errors="replace")
    evaluation = re.findall(rf"\[ITER {iterations}\] Evaluating train: L1 (\S+) PSNR (\S+)", log)
    if not evaluation:
        problems.append("Final training image evaluation is missing")
    else:
        l1, psnr = map(float, evaluation[-1])
        metrics.update(trainingL1=l1 if np.isfinite(l1) else None, trainingPsnrDb=psnr if np.isfinite(psnr) else None)
        if not np.isfinite(l1) or not np.isfinite(psnr):
            problems.append("Final training image evaluation is non-finite")
        elif psnr < 10:
            problems.append(f"Training did not reproduce the input images (PSNR {psnr:.2f} dB; minimum 10 dB)")
    return {"status": "rejected" if problems else "ready", "checksPassed": not problems,
            "metrics": metrics, "problems": problems}


def train_official_3dgs(report: dict[str, Any], output: Path, options: dict[str, Any]) -> dict[str, Any]:
    repository = Path(options["repositoryPath"]).resolve()
    output.mkdir(parents=True, exist_ok=True)
    model_dir = output / "model"
    iterations = int(options.get("iterations", 30_000))
    log_path = output / "training.log"
    command = [str(options["pythonExecutable"]), str(repository / "train.py"),
               "-s", report["colmapRoot"], "-m", str(model_dir), "-r", "1",
               "--iterations", str(iterations), "--save_iterations", str(iterations),
               "--test_iterations", str(iterations), "--disable_viewer"]
    started = time.perf_counter()
    with log_path.open("w", encoding="utf-8") as log:
        process = subprocess.Popen(command, cwd=repository, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   text=True, encoding="utf-8", errors="replace", bufsize=1)
        assert process.stdout is not None
        for line in process.stdout:
            print(line, end="", flush=True)
            log.write(line)
        code = process.wait()
    if code:
        raise RuntimeError(f"Official 3DGS training exited with code {code}; see {log_path}")
    ply = model_dir / "point_cloud" / f"iteration_{iterations}" / "point_cloud.ply"
    if not ply.is_file():
        raise RuntimeError(f"Official 3DGS did not produce its final PLY: {ply}")
    quality = assess_3dgs_result(ply, log_path, iterations)
    write_json(output / "training-quality.json", quality)
    if not quality["checksPassed"]:
        raise RuntimeError("3DGS result rejected: " + "; ".join(quality["problems"])
                           + ". Check camera geometry or use the matching saved calibration. See training-quality.json.")
    result = {"status": "complete", "backend": "graphdeco-inria/gaussian-splatting", "mode": "official-3dgs",
              "cameraProjection": "colmap-principal-point-v1",
              "frameCount": 1, "frameIndex": report["canonicalFrameIndex"], "iterations": iterations,
              "canonicalPly": str(ply.resolve()), "modelDirectory": str(model_dir.resolve()),
              "datasetRoot": report["colmapRoot"], "trainingLog": str(log_path.resolve()),
              "elapsedSeconds": time.perf_counter() - started, "quality": quality}
    write_json(output / "3dgs-report.json", result)
    return result


def generate_splat(config: dict[str, Any]) -> dict[str, Any]:
    downscale = config.get("downscale", 4)
    if isinstance(downscale, bool) or not isinstance(downscale, int) or downscale not in (1, 2, 3, 4):
        raise ValueError("Choose an image resolution: original, 1/2, 1/3 or 1/4")
    model = config["trainingModel"]
    options = config["training"]
    source = CaptureSession.load(Path(config["dynamicSession"]))
    session = select_training_session(source, model, config.get("frameIndex"), config.get("cameraIds"))
    validate_training_runtime(model, options)
    output = Path(config["outputDirectory"])
    pose_source = config["poseSource"]
    if pose_source not in {"colmap", "calibration", "unity"}:
        raise ValueError("Unknown camera geometry source")
    canonical = next((frame for frame in session.frames if set(frame.images) == set(session.camera_ids)), None)
    if canonical is None:
        raise ValueError("COLMAP initialization needs one frame containing all dataset cameras")
    print('SPLAT_STAGE:geometry', flush=True)
    if pose_source == "unity":
        cameras = load_unity_cameras(session)
    elif pose_source == "calibration":
        cameras = load_calibration(Path(config["calibrationSummary"]))
    else:
        cameras = estimate_colmap_cameras(session, canonical.index, output / "colmap-reconstruction")
    missing = set(session.camera_ids) - cameras.keys()
    if missing:
        raise ValueError(f"Calibration is missing dataset cameras: {sorted(missing)}")
    cameras = {camera_id: cameras[camera_id] for camera_id in session.camera_ids}
    # Export reads raw images and undistorts them once while writing COLMAP.
    dataset = {"status": "complete", "cameraIds": list(session.camera_ids), "frameCount": len(session.frames),
               "coordinateFrame": "unity-world-y-down" if pose_source == "unity" else pose_source,
               "sourceFrameCount": len(source.frames), "excludedFrameIndices": [],
               "excludedCameraIds": sorted(set(source.camera_ids) - set(session.camera_ids)),
               "frames": [{"frameIndex": frame.index, "timestampNs": frame.timestamp_ns,
                           "views": [{"cameraId": camera_id, "image": str(source_path)}
                                     for camera_id, source_path in frame.images.items()]}
                          for frame in session.frames]}
    dataset_path = output / "preprocessed" / "full-scene-dataset.json"
    write_json(dataset_path, dataset)
    write_json(output / "session-audit.json", {"dynamic": {"frameCount": len(session.frames),
               "cameraIds": list(session.camera_ids), "excludedCameraIds": dataset["excludedCameraIds"],
               "synchronization": session.synchronization_report(2.0)}})
    print('SPLAT_STAGE:dataset', flush=True)
    report = export_official_4dgs_dataset(dataset_path, cameras, output / "official-4dgs", {
        "trainingModel": model, "frameIndex": canonical.index, "colmapPoseMode": "fixed",
        "holdOutValidationCamera": False, "downscale": downscale, "minimumTriangulatedPoints": 500,
        "initialColmapModel": str(output / "colmap-reconstruction" / "registered-model") if pose_source == "colmap" else None,
    })
    print('SPLAT_STAGE:training', flush=True)
    if model == "3dgs":
        return train_official_3dgs(report, output / "official-3dgs" / "training", options)
    return train_official_4dgs(output / "official-4dgs" / "official-dataset-report.json",
                               output / "official-4dgs" / "training", options)
