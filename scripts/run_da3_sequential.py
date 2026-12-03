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


def prepare_calibrated_inputs(image_dir: Path, summary_path: Path, output_dir: Path, selected_camera_ids=None):
    import cv2
    import numpy as np

    summary = load_json(summary_path)
    intrinsics_path = summary_path.parent / summary["outputs"]["intrinsics"]
    extrinsics_path = summary_path.parent / summary["outputs"]["extrinsics"]
    intrinsics = load_json(intrinsics_path)["cameras"]
    extrinsics_document = load_json(extrinsics_path)
    coordinate_frame = str(extrinsics_document.get("coordinateFrame") or summary.get("coordinateFrame", ""))
    if summary.get("coordinateFrame") and coordinate_frame != summary["coordinateFrame"]:
        raise ValueError("Calibration summary and extrinsics use different coordinate frames")
    expected_convention = (
        "cameraFromReferenceTag"
        if coordinate_frame.startswith("apriltag:")
        else "cameraFromReferenceCamera"
    )
    if not (coordinate_frame.startswith("apriltag:") or coordinate_frame.startswith("camera:")):
        raise ValueError("Calibration must use an AprilTag or reference-camera coordinate frame")
    if extrinsics_document.get("poseConvention") != expected_convention:
        raise ValueError(f"Calibration extrinsics must use {expected_convention}")
    extrinsics = extrinsics_document["cameras"]

    image_paths = sorted(
        path for path in image_dir.iterdir()
        if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES
    )
    if selected_camera_ids:
        selected = set(selected_camera_ids)
        image_paths = [path for path in image_paths if camera_id_from_path(path) in selected]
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
        "coordinateFrame": coordinate_frame,
        "poseConvention": "worldToCamera",
        "cameraIds": camera_ids,
        "sourceImages": [str(path.resolve()) for path in image_paths],
        "undistortedImages": prepared_paths,
    }
    (output_dir / "calibrated-inputs.json").write_text(
        json.dumps(metadata, indent=2), encoding="utf-8"
    )
    return prepared_paths, np.stack(camera_extrinsics), np.stack(camera_matrices), metadata


def select_images(image_dir: Path, selected_camera_ids):
    image_paths = sorted(
        path for path in image_dir.iterdir()
        if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES
    )
    if selected_camera_ids:
        selected = set(selected_camera_ids)
        image_paths = [path for path in image_paths if camera_id_from_path(path) in selected]
        missing = selected - {camera_id_from_path(path) for path in image_paths}
        if missing:
            print(f"Warning: selected cameras absent from {image_dir.name}: {', '.join(sorted(missing))}")
    if len(image_paths) < 2:
        raise ValueError("DA3 Gaussian inference requires at least two selected cameras")
    return image_paths


def homogeneous_extrinsics(values):
    import numpy as np

    matrices = np.asarray(values, dtype=np.float64)
    if matrices.ndim != 3 or matrices.shape[1:] not in ((3, 4), (4, 4)):
        raise ValueError(f"DA3 extrinsics must have shape N×3×4 or N×4×4, found {matrices.shape}")
    if matrices.shape[1:] == (4, 4):
        return matrices
    bottom = np.zeros((matrices.shape[0], 1, 4), dtype=matrices.dtype)
    bottom[:, 0, 3] = 1.0
    return np.concatenate([matrices, bottom], axis=1)


def intrinsics_for_original_images(image_paths, intrinsics, processed_height: int, processed_width: int):
    from PIL import Image
    import numpy as np

    matrices = np.asarray(intrinsics, dtype=np.float64).copy()
    if matrices.shape != (len(image_paths), 3, 3):
        raise ValueError(f"DA3 intrinsics must have shape N×3×3, found {matrices.shape}")
    image_sizes = []
    for index, image_path in enumerate(image_paths):
        with Image.open(image_path) as image:
            width, height = image.size
        matrices[index, 0, :] *= width / float(processed_width)
        matrices[index, 1, :] *= height / float(processed_height)
        image_sizes.append([width, height])
    return matrices, image_sizes


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Run Depth-Anything-3 image inference with preprocessing forced to sequential mode."
    )
    parser.add_argument("--da3-root", default=r"C:\Users\EXP_Research\repo\Depth-Anything-3")
    parser.add_argument("--image-dir")
    parser.add_argument("--output-dir")
    parser.add_argument("--image-root", help="Parent containing frame-* image directories")
    parser.add_argument("--output-root", help="Parent for frame-* PLY outputs")
    parser.add_argument("--frame-folder", help="Process only this frame folder in batch mode")
    parser.add_argument("--overwrite-existing", action="store_true")
    parser.add_argument(
        "--preview-video",
        action="store_true",
        help="Render a fixed-camera MP4 alongside the per-frame PLY sequence",
    )
    parser.add_argument("--preview-fps", type=float, default=30.0)
    parser.add_argument("--preview-rotate", type=int, choices=(0, 90, 180, 270), default=90,
                        help="Clockwise rotation for portrait phone preview frames")
    parser.add_argument(
        "--preview-only",
        action="store_true",
        help="Build/rebuild the preview MP4 without overwriting existing PLY files",
    )
    parser.add_argument("--model-dir", default="depth-anything/DA3-GIANT-1.1")
    parser.add_argument("--process-res", type=int, default=504)
    parser.add_argument("--process-res-method", default="upper_bound_resize")
    parser.add_argument("--ref-view-strategy", default="saddle_balanced")
    parser.add_argument("--device", default="cuda")
    parser.add_argument(
        "--calibration-summary",
        help="Calibration summary whose intrinsics and reference-frame extrinsics condition DA3",
    )
    parser.add_argument("--camera-ids", help="Comma-separated camera IDs to include")
    parser.add_argument(
        "--estimate-poses-per-frame",
        action="store_true",
        help="Deprecated compatibility flag; independent DA3 poses are now the safe default",
    )
    parser.add_argument(
        "--reuse-estimated-poses",
        action="store_true",
        help="Experimental: condition later frames with first-frame DA3 poses (may reduce quality)",
    )
    parser.add_argument(
        "--validate-calibration-only",
        action="store_true",
        help="Prepare and validate calibrated DA3 inputs without loading the model",
    )
    args = parser.parse_args()
    single_mode = bool(args.image_dir or args.output_dir)
    batch_mode = bool(args.image_root or args.output_root)
    if single_mode == batch_mode or (single_mode and not (args.image_dir and args.output_dir)) or (batch_mode and not (args.image_root and args.output_root)):
        parser.error("provide either --image-dir/--output-dir or --image-root/--output-root")
    selected_camera_ids = [item.strip().lower() for item in (args.camera_ids or "").split(",") if item.strip()]
    if args.preview_only:
        args.preview_video = True
    if args.preview_video and not batch_mode:
        parser.error("--preview-video requires --image-root/--output-root batch mode")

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

    if single_mode:
        frames = [(Path(args.image_dir).resolve(), Path(args.output_dir).resolve())]
    else:
        image_root, output_root = Path(args.image_root).resolve(), Path(args.output_root).resolve()
        frame_dirs = sorted(path for path in image_root.iterdir() if path.name.startswith(("frame-", "frame_")) and path.is_dir())
        if args.frame_folder:
            frame_dirs = [path for path in frame_dirs if path.name == args.frame_folder]
        if not frame_dirs:
            raise ValueError(f"No matching frame directories found under {image_root}")
        frames = [(path, output_root / path.name) for path in frame_dirs]

    from depth_anything_3.services.inference_service import InferenceService
    from depth_anything_3.utils.export.gs import export_to_gs_ply
    import numpy as np
    preview_writer = None
    preview_path = Path(args.output_root).resolve() / "da3-preview.mp4" if args.preview_video else None
    preview_partial = preview_path.with_name("da3-preview.partial.mp4") if preview_path else None
    preview_frames = []
    service = None if args.validate_calibration_only else InferenceService(args.model_dir, args.device)
    reference_extrinsics = reference_intrinsics = None
    reference_camera_ids = None
    pose_cache = Path(args.output_root).resolve() / "da3-reference-camera-poses.json" if batch_mode else None
    if pose_cache and pose_cache.is_file() and not args.calibration_summary and args.reuse_estimated_poses:
        cached = load_json(pose_cache)
        if cached.get("intrinsicsSpace") != "original-image-pixels":
            raise ValueError(
                f"Legacy DA3 pose cache has processed-resolution intrinsics and cannot be reused safely: {pose_cache}. "
                "Move it aside so the reference frame can be estimated once again."
            )
        reference_extrinsics = homogeneous_extrinsics(cached["extrinsics"])
        reference_intrinsics = np.asarray(cached["intrinsics"], dtype=np.float64)
        reference_camera_ids = cached["cameraIds"]
        print(f"Reusing cached DA3 reference poses from {pose_cache}")
    for frame_index, (image_dir, output_dir) in enumerate(frames, 1):
        print(f"DA3 frame {frame_index}/{len(frames)}: {image_dir.name}")
        output_exists = (output_dir / "gs_ply" / "0000.ply").is_file()
        needs_reference = (
            batch_mode and not args.calibration_summary and args.reuse_estimated_poses
            and reference_extrinsics is None
        )
        if batch_mode and not args.overwrite_existing and output_exists and not needs_reference and not args.preview_video:
            print("Existing Gaussian PLY found; skipping completed frame")
            continue
        with tempfile.TemporaryDirectory(prefix="da3-input-") as temporary_dir:
            selected_paths = select_images(image_dir, selected_camera_ids)
            if args.calibration_summary:
                image_paths, extrinsics, intrinsics, metadata = prepare_calibrated_inputs(
                    image_dir, Path(args.calibration_summary).resolve(), Path(temporary_dir) / "undistorted",
                    selected_camera_ids,
                )
                print(f"Calibrated DA3 input: {len(image_paths)} cameras in {metadata['coordinateFrame']} "
                      f"({', '.join(metadata['cameraIds'])})")
            else:
                image_paths = [str(path) for path in selected_paths]
                camera_ids = [camera_id_from_path(path) for path in selected_paths]
                reuse_reference = reference_extrinsics is not None and args.reuse_estimated_poses
                if reuse_reference:
                    unknown = [camera_id for camera_id in camera_ids if camera_id not in reference_camera_ids]
                    if unknown:
                        raise ValueError(
                            f"Frame {image_dir.name} contains cameras absent from the DA3 pose reference: {unknown}"
                        )
                    reference_indexes = [reference_camera_ids.index(camera_id) for camera_id in camera_ids]
                    extrinsics = reference_extrinsics[reference_indexes]
                    intrinsics = reference_intrinsics[reference_indexes]
                    missing_reference = [camera_id for camera_id in reference_camera_ids if camera_id not in camera_ids]
                    if missing_reference:
                        print(f"Using fixed-pose subset; missing cameras: {', '.join(missing_reference)}")
                else:
                    extrinsics = intrinsics = None
                metadata = {
                    "schemaVersion": 1, "calibrationSummary": None,
                    "coordinateFrame": "da3-reference-frame" if reuse_reference else "da3-estimated",
                    "poseConvention": "worldToCamera" if reuse_reference else "da3-estimated",
                    "poseReferenceFrame": frames[0][0].name if args.reuse_estimated_poses else None,
                    "cameraIds": camera_ids, "sourceImages": [str(path) for path in selected_paths],
                }
                pose_message = "fixed DA3 reference poses" if reuse_reference else "DA3-estimated camera poses"
                print(f"{pose_message}: {len(image_paths)} cameras ({', '.join(camera_ids)})")
            if args.validate_calibration_only:
                continue
            prediction = service.run_local_inference(
                image_paths=image_paths, extrinsics=extrinsics, intrinsics=intrinsics,
                align_to_input_ext_scale=extrinsics is not None, export_dir=None,
                process_res=args.process_res, process_res_method=args.process_res_method,
                use_ray_pose=extrinsics is None,
                ref_view_strategy=args.ref_view_strategy, infer_gs=True,
            )
            if args.preview_video:
                import imageio_ffmpeg
                from PIL import Image, ImageOps
                processed_height, processed_width = prediction.depth.shape[-2:]
                with Image.open(image_paths[0]) as source_image:
                    oriented_image = ImageOps.exif_transpose(source_image)
                    if args.preview_rotate:
                        oriented_image = oriented_image.rotate(-args.preview_rotate, expand=True)
                    preview_scale = 504.0 / max(oriented_image.size)
                    processed_width = max(2, int(oriented_image.width * preview_scale) // 2 * 2)
                    processed_height = max(2, int(oriented_image.height * preview_scale) // 2 * 2)
                    rgb = np.ascontiguousarray(oriented_image.convert("RGB").resize(
                        (processed_width, processed_height), Image.Resampling.LANCZOS
                    ))
                if preview_writer is None:
                    preview_path.parent.mkdir(parents=True, exist_ok=True)
                    preview_partial.unlink(missing_ok=True)
                    preview_writer = imageio_ffmpeg.write_frames(
                        str(preview_partial), (processed_width, processed_height),
                        fps=args.preview_fps, codec="libx264", pix_fmt_in="rgb24",
                        output_params=["-pix_fmt", "yuv420p", "-movflags", "+faststart", "-crf", "18"],
                    )
                    preview_writer.send(None)
                preview_writer.send(rgb)
                preview_frames.append({"index": frame_index - 1, "folder": image_dir.name})
                print(f"Preview video frame ready: {frame_index}/{len(frames)}")
            if (not args.calibration_summary and args.reuse_estimated_poses
                    and reference_extrinsics is None):
                reference_extrinsics = homogeneous_extrinsics(prediction.extrinsics)
                processed_height, processed_width = prediction.depth.shape[-2:]
                reference_intrinsics, reference_image_sizes = intrinsics_for_original_images(
                    image_paths, prediction.intrinsics, processed_height, processed_width
                )
                reference_camera_ids = camera_ids
                metadata.update({
                    "coordinateFrame": "da3-reference-frame",
                    "poseConvention": "worldToCamera",
                    "poseReferenceFrame": image_dir.name,
                })
                pose_cache.parent.mkdir(parents=True, exist_ok=True)
                pose_cache.write_text(json.dumps({
                    "schemaVersion": 1,
                    "coordinateFrame": "da3-reference-frame",
                    "poseConvention": "worldToCamera",
                    "referenceFrame": image_dir.name,
                    "cameraIds": camera_ids,
                    "extrinsics": reference_extrinsics.tolist(),
                    "intrinsics": reference_intrinsics.tolist(),
                    "intrinsicsSpace": "original-image-pixels",
                    "processedImageSize": [int(processed_width), int(processed_height)],
                    "referenceImageSizes": reference_image_sizes,
                }, indent=2), encoding="utf-8")
                print(f"Saved fixed DA3 reference poses: {pose_cache}")
            if output_exists and not args.overwrite_existing:
                print("Reference poses recovered; retaining existing Gaussian PLY")
                continue
            if args.preview_only:
                continue
            output_dir.mkdir(parents=True, exist_ok=True)
            export_to_gs_ply(prediction, str(output_dir))
            if not (output_dir / "gs_ply" / "0000.ply").is_file():
                raise RuntimeError("DA3 completed but did not write gs_ply/0000.ply")
            persistent_metadata = {key: value for key, value in metadata.items() if key != "undistortedImages"}
            (output_dir / "calibrated-inputs.json").write_text(json.dumps(persistent_metadata, indent=2), encoding="utf-8")
            print(f"Gaussian PLY ready: {output_dir / 'gs_ply' / '0000.ply'}")
    if preview_writer is not None:
        preview_writer.close()
        preview_path.unlink(missing_ok=True)
        preview_partial.replace(preview_path)
        (preview_path.parent / "da3-preview.json").write_text(json.dumps({
            "schemaVersion": 1,
            "kind": "da3-fixed-camera-preview",
            "fps": args.preview_fps,
            "viewMode": "fixed-source-camera",
            "cameraId": selected_camera_ids[0] if selected_camera_ids else "first-camera",
            "rotationDegreesClockwise": args.preview_rotate,
            "frameCount": len(preview_frames),
            "frames": preview_frames,
        }, indent=2), encoding="utf-8")
        print(f"DA3 preview video ready: {preview_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
