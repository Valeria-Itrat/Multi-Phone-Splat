import argparse
import sys
from pathlib import Path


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
