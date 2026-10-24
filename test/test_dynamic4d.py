import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np

from dynamic4d.geometry import OPENCV_TO_OPENGL, audit_geometry
from dynamic4d.colmap_export import _write_point_cloud_ply, export_official_4dgs_dataset
from dynamic4d.colmap_triangulation import _filter_point_ids, _quality_assessment
from dynamic4d.full_scene import _write_sampled_ply, prepare_full_scene_dataset, read_gaussian_ply
from dynamic4d.io import Camera, CaptureSession, FrameGroup
from dynamic4d.official_4dgs import _checkpoint_iterations, _latest_checkpoint


class Dynamic4dTests(unittest.TestCase):
    def test_periodic_checkpoints_include_final_iteration(self):
        self.assertEqual(_checkpoint_iterations(3500, 1000), [1000, 2000, 3000, 3500])

    def test_latest_checkpoint_prefers_fine_stage(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("chkpnt_coarse_3000.pth", "chkpnt_fine_1000.pth", "unrelated.pth"):
                (root / name).touch()
            self.assertEqual(_latest_checkpoint(root).name, "chkpnt_fine_1000.pth")

    def test_colmap_quality_gate_rejects_bad_geometry(self):
        metrics = {
            "pointCount": 500,
            "reprojectionErrorPx": {"median": 2.5, "p95": 7.0, "within4PxRatio": 0.7},
            "meanTrackLength": 2.0,
            "cheiralityFailureRatio": 0.01,
            "triangulationAngleDeg": {"median": 0.5},
            "connectedPairRatio": 0.5,
            "cameraGraphConnected": False,
            "minimumStrongPairDegree": 0,
            "perCamera": [{"pointCount": 10}],
        }
        quality = _quality_assessment(metrics, 100)
        self.assertEqual(quality["status"], "rejected")
        self.assertFalse(quality["trainingRecommended"])

    def test_colmap_quality_gate_accepts_stable_geometry(self):
        metrics = {
            "pointCount": 500,
            "reprojectionErrorPx": {"median": 0.4, "p95": 1.8, "within4PxRatio": 0.99},
            "meanTrackLength": 2.8,
            "cheiralityFailureRatio": 0.0,
            "triangulationAngleDeg": {"median": 8.0},
            "connectedPairRatio": 1.0,
            "cameraGraphConnected": True,
            "minimumStrongPairDegree": 3,
            "perCamera": [{"pointCount": 200}, {"pointCount": 180}, {"pointCount": 190}],
        }
        quality = _quality_assessment(metrics, 100)
        self.assertEqual(quality["status"], "ready")
        self.assertTrue(quality["trainingRecommended"])

    def test_disconnected_feature_groups_are_valid_only_with_fixed_calibration(self):
        metrics = {
            "pointCount": 658,
            "reprojectionErrorPx": {"median": 0.49, "p95": 2.59, "within4PxRatio": 1.0},
            "meanTrackLength": 3.77, "cheiralityFailureRatio": 0.0,
            "triangulationAngleDeg": {"median": 13.85},
            "cameraGraphConnected": False, "minimumStrongPairDegree": 4,
            "perCamera": [{"pointCount": 90} for _ in range(11)],
        }
        estimated = _quality_assessment(metrics, 500)
        self.assertEqual(estimated["status"], "rejected")
        calibrated = _quality_assessment(metrics, 500, fixed_calibration=True)
        self.assertTrue(calibrated["trainingRecommended"])
        connectivity = next(check for check in calibrated["checks"] if check["id"] == "camera-connectivity")
        self.assertFalse(connectivity["graphConnected"])
        self.assertFalse(connectivity["connectedGraphRequired"])
        self.assertTrue(calibrated["notes"])

        # Calibration does not excuse weak support, poor geometry or missing cameras.
        for key, value in (
            ("minimumStrongPairDegree", 0),
            ("pointCount", 100),
            ("reprojectionErrorPx", {"median": 3.0, "p95": 8.0, "within4PxRatio": 0.7}),
            ("perCamera", [{"pointCount": 0}] + metrics["perCamera"][1:]),
        ):
            with self.subTest(metric=key):
                quality = _quality_assessment({**metrics, key: value}, 500, fixed_calibration=True)
                self.assertFalse(quality["trainingRecommended"])

    def test_colmap_filter_removes_short_tracks_high_error_and_spatial_outliers(self):
        class Track:
            def __init__(self, length): self.elements = [object()] * length
        class Point:
            def __init__(self, xyz, track=3, error=0.5):
                self.xyz, self.track, self.error = np.asarray(xyz), Track(track), error
                self.color = np.asarray([127, 127, 127])
        class Reconstruction:
            def __init__(self, points): self.points = points
            def point3D(self, point_id): return self.points[point_id]
        points = {index: Point([index * 0.01, 0.0, 1.0]) for index in range(20)}
        points[20] = Point([0.1, 0.0, 1.0], track=2)
        points[21] = Point([0.1, 0.0, 1.0], error=8.0)
        points[22] = Point([100.0, 100.0, 100.0])
        kept, report = _filter_point_ids(Reconstruction(points), sorted(points))
        self.assertNotIn(20, kept)
        self.assertNotIn(21, kept)
        self.assertNotIn(22, kept)
        self.assertEqual(report["rejectedShortTrackCount"], 1)
        self.assertEqual(report["rejectedHighErrorCount"], 1)
        self.assertGreaterEqual(report["rejectedSpatialOutlierCount"], 1)

    def test_session_loader_accepts_camera_missing_from_one_frame(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            groups = []
            for index, camera_ids in enumerate((("cam-1", "cam-2"), ("cam-1",))):
                folder = root / f"frame-{index:06d}"
                folder.mkdir()
                files = []
                for camera_id in camera_ids:
                    name = f"{camera_id}-{index:06d}.jpg"
                    cv2.imwrite(str(folder / name), np.zeros((8, 8, 3), np.uint8))
                    files.append({"cameraId": camera_id, "file": name})
                groups.append({"sequenceIndex": index, "groupedLeaderNs": index + 1, "folder": folder.name, "files": files})
            (root / "frame-manifest.json").write_text(json.dumps({"frames": groups}), encoding="utf-8")
            session = CaptureSession.load(root)
            self.assertEqual(session.camera_ids, ("cam-1", "cam-2"))
            self.assertEqual(set(session.frames[1].images), {"cam-1"})
            report = session.synchronization_report(2.0)
            self.assertEqual(report["partialFrameIndices"], [1])
            self.assertEqual(report["perCamera"]["cam-2"]["missingFrameCount"], 1)

    def test_session_reports_frame_spread_violation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            folder = root / "frame-000000"
            folder.mkdir()
            files = []
            for camera_id in ("cam-1", "cam-2"):
                name = f"{camera_id}-000000.jpg"
                cv2.imwrite(str(folder / name), np.zeros((8, 8, 3), np.uint8))
                files.append({"cameraId": camera_id, "file": name})
            group = {
                "sequenceIndex": 0,
                "groupedLeaderNs": 1,
                "spreadNs": 33_000_000,
                "folder": folder.name,
                "files": files,
            }
            (root / "frame-manifest.json").write_text(json.dumps({"groups": [group]}), encoding="utf-8")
            session = CaptureSession.load(root)
            with self.assertRaisesRegex(ValueError, "synchronization limit"):
                session.require_synchronized(2.0)

    def test_excluding_out_of_sync_camera_recomputes_frame_spread(self):
        frame = FrameGroup(
            0,
            100,
            10_100_000,
            {"cam-1": Path("one.jpg"), "cam-2": Path("two.jpg"), "cam-3": Path("three.jpg")},
            {"cam-1": 10_000_000, "cam-2": 100_000, "cam-3": -100_000},
        )
        session = CaptureSession(Path("dynamic"), (frame,), ("cam-1", "cam-2", "cam-3"))
        filtered = session.excluding_cameras({"cam-1"})
        self.assertEqual(filtered.camera_ids, ("cam-2", "cam-3"))
        self.assertEqual(filtered.frames[0].spread_ns, 200_000)
        self.assertEqual(filtered.synchronization_report(2.0)["violationCount"], 0)

    def test_camera_exclusion_keeps_at_least_two_views(self):
        session = CaptureSession(Path("dynamic"), (), ("cam-1", "cam-2"))
        with self.assertRaisesRegex(ValueError, "at least two"):
            session.excluding_cameras({"cam-1"})

    def test_geometry_audit_preserves_opencv_convention(self):
        camera = Camera("cam-1", (640, 480), np.eye(3), np.zeros(5), np.eye(4))
        with tempfile.TemporaryDirectory() as directory:
            report = audit_geometry({"cam-1": camera}, Path(directory))
            self.assertEqual(report["storedPoseConvention"], "worldToCamera/OpenCV")
            self.assertTrue(np.array_equal(OPENCV_TO_OPENGL, np.diag([1.0, -1.0, -1.0, 1.0])))
            self.assertTrue((Path(directory) / "camera-centers.ply").is_file())

    def test_full_scene_dataset_contains_rgb_views_without_alpha(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "cam-1.jpg"
            cv2.imwrite(str(source), np.full((12, 16, 3), 127, np.uint8))
            frame = FrameGroup(0, 10, 0, {"cam-1": source}, {"cam-1": 0})
            session = CaptureSession(root, (frame,), ("cam-1",))
            calibration = root / "calibration-summary.json"
            calibration.write_text("{}", encoding="utf-8")
            camera = Camera("cam-1", (16, 12), np.eye(3), np.zeros(5), np.eye(4))
            report = prepare_full_scene_dataset(session, {"cam-1": camera}, calibration, root / "prepared")
            view = report["frames"][0]["views"][0]
            self.assertTrue(Path(view["image"]).is_file())
            self.assertEqual(Path(view["image"]).suffix, ".jpg")
            self.assertNotIn("alpha", view)

    def test_gaussian_ply_round_trip_preserves_canonical_parameters(self):
        gaussians = {
            "means": np.asarray([[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]], np.float32),
            "scales": np.zeros((2, 3), np.float32),
            "quats": np.asarray([[1.0, 0.0, 0.0, 0.0]] * 2, np.float32),
            "opacities": np.asarray([0.1, 0.9], np.float32),
            "sh0": np.zeros((2, 1, 3), np.float32),
        }
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "canonical.ply"
            _write_sampled_ply(target, gaussians)
            loaded = read_gaussian_ply(target)
            np.testing.assert_allclose(loaded["means"], gaussians["means"])
            np.testing.assert_allclose(loaded["opacities"], gaussians["opacities"])

    @patch("dynamic4d.colmap_export.triangulate_fixed_poses")
    def test_official_export_writes_colmap_and_shared_timestamps(self, triangulate):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            camera_ids = ("cam-1", "cam-2", "cam-3")
            cameras = {}
            matrix = np.asarray([[12.0, 0.0, 8.0], [0.0, 12.0, 6.0], [0.0, 0.0, 1.0]])
            for index, camera_id in enumerate(camera_ids):
                pose = np.eye(4)
                pose[0, 3] = index * 0.1
                distortion = np.asarray([0.08, -0.03, 0.001, -0.002, 0.01]) if camera_id == "cam-1" else np.zeros(5)
                cameras[camera_id] = Camera(camera_id, (16, 12), matrix, distortion, pose)
            frames = []
            for frame_index in range(2):
                views = []
                for camera_id in camera_ids:
                    image_path = root / f"{frame_index}-{camera_id}.jpg"
                    cv2.imwrite(str(image_path), np.full((12, 16, 3), 40 + frame_index, np.uint8))
                    views.append({"cameraId": camera_id, "image": str(image_path)})
                frames.append({"frameIndex": frame_index, "timestampNs": frame_index * 10, "views": views})
            dataset_path = root / "dataset.json"
            dataset_path.write_text(json.dumps({"cameraIds": camera_ids, "frames": frames}), encoding="utf-8")
            def fake_triangulation(colmap_root, dataset_root, frame_index, minimum_points, *args):
                xyz = np.asarray([[0.0, 0.0, 2.0]] * 100, np.float32)
                rgb = np.full((100, 3), 127, np.uint8)
                _write_point_cloud_ply(colmap_root / "sparse" / "0" / "points3D.ply", xyz, rgb)
                np.savez_compressed(dataset_root / "init_pt_cld.npz", data=np.concatenate([xyz, rgb / 255.0], axis=1))
                return {
                    "backend": "pycolmap/fixed-pose-triangulation", "frameIndex": frame_index,
                    "imageCount": 3, "pointCount": 100, "meanReprojectionErrorPx": 0.5,
                    "meanTrackLength": 3.0, "maximumPoseDrift": 0.0,
                    "quality": {"status": "ready", "trainingRecommended": True},
                }
            triangulate.side_effect = fake_triangulation
            report = export_official_4dgs_dataset(
                dataset_path, cameras, root / "official",
                {"validationCameraId": "cam-3", "downscale": 1, "minimumTriangulatedPoints": 100},
            )
            official_root = Path(report["datasetRoot"])
            self.assertTrue((official_root / "colmap" / "sparse" / "0" / "cameras.txt").is_file())
            self.assertTrue((official_root / "colmap" / "sparse" / "0" / "images.txt").is_file())
            train_meta = json.loads((official_root / "train_meta.json").read_text())
            test_meta = json.loads((official_root / "test_meta.json").read_text())
            self.assertEqual([len(group) for group in train_meta["fn"]], [3, 3])
            self.assertEqual([len(group) for group in test_meta["fn"]], [1, 1])
            self.assertEqual(report["poseConvention"], "worldToCamera/COLMAP")
            self.assertEqual(report["initializationBackend"], "pycolmap/fixed-pose-triangulation")
            self.assertTrue(report["rectification"]["applied"])
            self.assertEqual(report["rectification"]["outputCameraModel"], "PINHOLE")
            self.assertEqual(
                report["rectification"]["cameras"]["cam-1"]["inputDistortionCoefficients"],
                [0.08, -0.03, 0.001, -0.002, 0.01],
            )
            self.assertNotEqual(
                report["rectification"]["cameras"]["cam-1"]["inputMatrix"],
                report["rectification"]["cameras"]["cam-1"]["outputMatrix"],
            )
            self.assertNotIn("sourcePly", report)


if __name__ == "__main__":
    unittest.main()
