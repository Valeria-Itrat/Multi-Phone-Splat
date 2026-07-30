import argparse
import json
import re
import sys
import tempfile
from pathlib import Path


IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp"}
CAMERA_ID_PATTERN = re.compile(r"(?<![A-Za-z0-9])(cam-\d+)(?!\d)", re.IGNORECASE)


def load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def camera_id_from_path(path: Path) -> str:
    match = CAMERA_ID_PATTERN.search(path.stem)
    if not match:
        raise ValueError(f"Cannot identify camera from image name: {path.name}")
    return match.group(1).lower()


def load_photometric_profile(profile_path: Path | None):
    if not profile_path:
        return None
    profile = load_json(profile_path)
    if profile.get("profileType") != "mcc24-srgb-channel-affine":
        raise ValueError("Unsupported photometric profile type")
    return profile


def apply_photometric_profile(image, camera_id: str, profile: dict | None):
    if not profile:
        return image
    camera = profile.get("cameras", {}).get(camera_id)
    if not camera or camera.get("status") != "ready":
        raise ValueError(f"Photometric profile has no ready correction for {camera_id}")
    import cv2
    import numpy as np

    scale = np.asarray(camera["rgbScale"], dtype=np.float32).reshape(1, 1, 3)
    offset = np.asarray(camera["rgbOffset"], dtype=np.float32).reshape(1, 1, 3)
    rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    corrected = np.clip(rgb * scale + offset, 0.0, 1.0)
    return cv2.cvtColor(np.round(corrected * 255.0).astype(np.uint8), cv2.COLOR_RGB2BGR)


def prepare_photometric_inputs(image_dir: Path, profile_path: Path, output_dir: Path):
    import cv2

    profile = load_photometric_profile(profile_path)
    image_paths = sorted(
        path for path in image_dir.iterdir()
        if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES
    )
    if len(image_paths) < 2:
        raise ValueError(f"At least two camera images are required in {image_dir}")
    output_dir.mkdir(parents=True, exist_ok=True)
    prepared = []
    for image_path in image_paths:
        identifier = camera_id_from_path(image_path)
        image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError(f"Could not read image: {image_path}")
        corrected = apply_photometric_profile(image, identifier, profile)
        target = output_dir / f"{identifier}.jpg"
        if not cv2.imwrite(str(target), corrected, [cv2.IMWRITE_JPEG_QUALITY, 95]):
            raise ValueError(f"Could not write corrected image: {target}")
        prepared.append(str(target))
    return prepared


def prepare_calibrated_inputs(image_dir: Path, summary_path: Path, output_dir: Path, photometric_profile_path: Path | None = None):
    import cv2
    import numpy as np

    summary = load_json(summary_path)
    photometric_profile = load_photometric_profile(photometric_profile_path)
    intrinsics_path = Path(summary["outputs"]["intrinsics"])
    extrinsics_path = Path(summary["outputs"]["extrinsics"])
    intrinsics = load_json(intrinsics_path)["cameras"]
    extrinsics_document = load_json(extrinsics_path)
    if extrinsics_document.get("poseConvention") != "cameraFromReferenceTag":
        raise ValueError("Calibration extrinsics must use cameraFromReferenceTag")
    if extrinsics_document.get("coordinateFrame") != "apriltag:0":
        raise ValueError("Calibration must be rebased to the AprilTag 0 coordinate frame")
    extrinsics = extrinsics_document["cameras"]

    image_paths = sorted(
        path for path in image_dir.iterdir()
        if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES
    )
    if len(image_paths) < 2:
        raise ValueError(f"At least two calibrated camera images are required in {image_dir}")

    output_dir.mkdir(parents=True, exist_ok=True)
    prepared_paths = []
    camera_matrices = []
    camera_extrinsics = []
    camera_ids = []
    for image_path in image_paths:
        camera_id = camera_id_from_path(image_path)
        if camera_id in camera_ids:
            raise ValueError(f"More than one image was found for {camera_id} in {image_dir}")
        intrinsic = intrinsics.get(camera_id)
        extrinsic = extrinsics.get(camera_id)
        if not intrinsic or not intrinsic.get("solved"):
            raise ValueError(f"No solved intrinsics are available for {camera_id}")
        if not extrinsic or not extrinsic.get("solved"):
            raise ValueError(f"No solved extrinsics are available for {camera_id}")

        image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError(f"Could not read image: {image_path}")
        height, width = image.shape[:2]
        calibration_width, calibration_height = intrinsic["imageSize"]
        aspect_delta = abs(
            (width / height) / (calibration_width / calibration_height) - 1.0
        )
        if aspect_delta > 0.01:
            raise ValueError(
                f"{camera_id} image aspect ratio {width}x{height} does not match "
                f"its calibration {calibration_width}x{calibration_height}"
            )
        camera_matrix = np.asarray(intrinsic["cameraMatrix"], dtype=np.float64)
        camera_matrix[0, :] *= width / calibration_width
        camera_matrix[1, :] *= height / calibration_height
        distortion = np.asarray(intrinsic["distortionCoefficients"], dtype=np.float64)
        undistorted = cv2.undistort(image, camera_matrix, distortion, None, camera_matrix)
        undistorted = apply_photometric_profile(undistorted, camera_id, photometric_profile)
        prepared_path = output_dir / f"{camera_id}.jpg"
        if not cv2.imwrite(str(prepared_path), undistorted, [cv2.IMWRITE_JPEG_QUALITY, 95]):
            raise ValueError(f"Could not write undistorted image: {prepared_path}")

        prepared_paths.append(str(prepared_path))
        camera_matrices.append(camera_matrix)
        camera_extrinsics.append(np.asarray(extrinsic["matrix4x4"], dtype=np.float64))
        camera_ids.append(camera_id)

    metadata = {
        "schemaVersion": 1,
        "calibrationSummary": str(summary_path.resolve()),
        "coordinateFrame": "apriltag:0",
        "poseConvention": "worldToCamera",
        "cameraIds": camera_ids,
        "sourceImages": [str(path.resolve()) for path in image_paths],
        "undistortedImages": prepared_paths,
        "photometricProfile": str(photometric_profile_path.resolve()) if photometric_profile_path else None,
    }
    (output_dir / "calibrated-inputs.json").write_text(
        json.dumps(metadata, indent=2), encoding="utf-8"
    )
    return prepared_paths, np.stack(camera_extrinsics), np.stack(camera_matrices), metadata


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Run Depth-Anything-3 image inference with preprocessing forced to sequential mode."
    )
    parser.add_argument("--da3-root", default=r"C:\Users\EXP_Research\repo\Depth-Anything-3")
    parser.add_argument("--image-dir", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--model-dir", default="depth-anything/DA3-GIANT-1.1")
    parser.add_argument("--process-res", type=int, default=504)
    parser.add_argument("--process-res-method", default="upper_bound_resize")
    parser.add_argument("--gs-video-quality", default="high")
    parser.add_argument("--ref-view-strategy", default="saddle_balanced")
    parser.add_argument("--device", default="cuda")
    parser.add_argument(
        "--calibration-summary",
        help="Calibration summary whose intrinsics and tag0-relative extrinsics condition DA3",
    )
    parser.add_argument(
        "--photometric-profile",
        help="MCC24 profile applied per camera before DA3 inference",
    )
    parser.add_argument(
        "--validate-calibration-only",
        action="store_true",
        help="Prepare and validate calibrated DA3 inputs without loading the model",
    )
    args = parser.parse_args()

    da3_root = Path(args.da3_root)
    sys.path.insert(0, str(da3_root / "src"))

    import depth_anything_3.utils.parallel_utils as parallel_utils

    original_parallel_execution = parallel_utils.parallel_execution

    def sequential_parallel_execution(*pargs, **kwargs):
        kwargs["sequential"] = True
        kwargs["num_processes"] = 1
        return original_parallel_execution(*pargs, **kwargs)

    parallel_utils.parallel_execution = sequential_parallel_execution

    import depth_anything_3.utils.io.input_processor as input_processor

    input_processor.parallel_execution = sequential_parallel_execution

    if args.calibration_summary:
        with tempfile.TemporaryDirectory(prefix="da3-calibrated-") as temporary_dir:
            image_paths, extrinsics, intrinsics, metadata = prepare_calibrated_inputs(
                Path(args.image_dir).resolve(),
                Path(args.calibration_summary).resolve(),
                Path(temporary_dir),
                Path(args.photometric_profile).resolve() if args.photometric_profile else None,
            )
            print(
                f"Calibrated DA3 input: {len(image_paths)} cameras in "
                f"{metadata['coordinateFrame']} ({', '.join(metadata['cameraIds'])})"
            )
            if args.validate_calibration_only:
                return 0
            from depth_anything_3.services.inference_service import run_inference

            run_inference(
                image_paths=image_paths,
                extrinsics=extrinsics,
                intrinsics=intrinsics,
                align_to_input_ext_scale=True,
                export_dir=args.output_dir,
                model_dir=args.model_dir,
                export_format="glb-gs_ply-gs_video",
                device=args.device,
                process_res=args.process_res,
                process_res_method=args.process_res_method,
                use_ray_pose=False,
                ref_view_strategy=args.ref_view_strategy,
                conf_thresh_percentile=40.0,
                num_max_points=1_000_000,
                show_cameras=True,
                feat_vis_fps=15,
                infer_gs=True,
                gs_video_quality=args.gs_video_quality,
            )
            persistent_metadata = {
                key: value for key, value in metadata.items()
                if key != "undistortedImages"
            }
            Path(args.output_dir).mkdir(parents=True, exist_ok=True)
            (Path(args.output_dir) / "calibrated-inputs.json").write_text(
                json.dumps(persistent_metadata, indent=2), encoding="utf-8"
            )
    elif args.photometric_profile:
        if args.validate_calibration_only:
            parser.error("--validate-calibration-only requires --calibration-summary")
        with tempfile.TemporaryDirectory(prefix="da3-photometric-") as temporary_dir:
            prepare_photometric_inputs(
                Path(args.image_dir).resolve(),
                Path(args.photometric_profile).resolve(),
                Path(temporary_dir),
            )
            print(f"Photometric DA3 input: {args.photometric_profile}")
            from depth_anything_3.cli import images

            images(
                images_dir=temporary_dir,
                image_extensions="png,jpg,jpeg,webp",
                model_dir=args.model_dir,
                export_dir=args.output_dir,
                export_format="glb-gs_ply-gs_video",
                device=args.device,
                use_backend=False,
                backend_url="http://localhost:8008",
                process_res=args.process_res,
                process_res_method=args.process_res_method,
                export_feat="",
                auto_cleanup=True,
                use_ray_pose=False,
                ref_view_strategy=args.ref_view_strategy,
                conf_thresh_percentile=40.0,
                num_max_points=1_000_000,
                show_cameras=True,
                feat_vis_fps=15,
                infer_gs=True,
                gs_video_quality=args.gs_video_quality,
            )
    else:
        if args.validate_calibration_only:
            parser.error("--validate-calibration-only requires --calibration-summary")
        from depth_anything_3.cli import images

        images(
            images_dir=args.image_dir,
            image_extensions="png,jpg,jpeg,webp",
            model_dir=args.model_dir,
            export_dir=args.output_dir,
            export_format="glb-gs_ply-gs_video",
            device=args.device,
            use_backend=False,
            backend_url="http://localhost:8008",
            process_res=args.process_res,
            process_res_method=args.process_res_method,
            export_feat="",
            auto_cleanup=True,
            use_ray_pose=False,
            ref_view_strategy=args.ref_view_strategy,
            conf_thresh_percentile=40.0,
            num_max_points=1_000_000,
            show_cameras=True,
            feat_vis_fps=15,
            infer_gs=True,
            gs_video_quality=args.gs_video_quality,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
