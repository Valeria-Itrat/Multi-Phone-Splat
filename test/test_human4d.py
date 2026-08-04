import tempfile
import unittest
from pathlib import Path

import numpy as np

from human4d.config import load_config
from human4d.cameras import Camera
from human4d.association import associate_people
from human4d.geometry import project, smooth_trajectory, triangulate_ransac


class Human4DGeometryTests(unittest.TestCase):
    def test_ransac_rejects_one_bad_camera(self):
        intrinsic = np.array([[1000.0, 0.0, 960.0], [0.0, 1000.0, 540.0], [0.0, 0.0, 1.0]])
        point = np.array([0.2, -0.1, 4.0])
        observations = []
        for index, center_x in enumerate([0.0, 1.0, -1.0, 0.5]):
            world_to_camera = np.eye(4)
            world_to_camera[0, 3] = -center_x
            projection = intrinsic @ world_to_camera[:3]
            pixel = project(point, projection)
            if index == 3:
                pixel = pixel + np.array([180.0, -130.0])
            observations.append({
                "cameraId": f"cam-{index + 1}",
                "point": pixel.tolist(),
                "confidence": 0.9,
                "projection": projection.tolist(),
            })
        result = triangulate_ransac(observations, threshold_px=3.0, minimum_inliers=3)
        self.assertIsNotNone(result)
        np.testing.assert_allclose(result["point"], point, atol=1e-5)
        self.assertEqual(result["inlierCount"], 3)
        self.assertNotIn("cam-4", result["inliers"])

    def test_temporal_smoothing_preserves_sequence_length(self):
        points = [[0.0, 0.0, 0.0], [1.0, 2.0, 0.0], [2.0, 0.0, 0.0], [3.0, 0.0, 0.0]]
        smoothed = smooth_trajectory(points, [3.0] * 4, 2.0)
        self.assertEqual(len(smoothed), 4)
        self.assertLess(smoothed[1][1], 2.0)

    def test_default_body_provider_is_anny(self):
        config = load_config(None)
        self.assertEqual(config["body"]["provider"], "anny")
        self.assertEqual(config["body"]["rig"], "soma")
        self.assertEqual(config["body"]["topology"], "default")
        self.assertTrue(config["body"]["enabled"])

    def test_camera_rotation_preserves_projected_pixels(self):
        camera = Camera(
            "cam-1",
            (1920, 1080),
            np.array([[1000.0, 0.0, 960.0], [0.0, 1000.0, 540.0], [0.0, 0.0, 1.0]]),
            np.zeros(5),
            np.eye(4),
        )
        point = np.array([0.2, -0.1, 4.0])
        original = project(point, camera.projection)
        rotated = camera.rotated(180)
        transformed = project(point, rotated.projection)
        np.testing.assert_allclose(transformed, [1919.0 - original[0], 1079.0 - original[1]])
        self.assertEqual(rotated.image_size, camera.image_size)

    def test_camera_pose_selects_rotation_from_world_up(self):
        upright = Camera("cam-2", (1920, 1080), np.eye(3), np.zeros(5), np.eye(4))
        upside_down_pose = np.eye(4)
        upside_down_pose[1, 1] = -1.0
        inverted = Camera("cam-1", (1920, 1080), np.eye(3), np.zeros(5), upside_down_pose)
        world_up = np.array([0.0, -1.0, 0.0])
        self.assertEqual(upright.upright_rotation(world_up), 0)
        self.assertEqual(inverted.upright_rotation(world_up), 180)

    def test_multiview_association_rejects_a_background_person(self):
        intrinsic = np.array([[1000.0, 0.0, 960.0], [0.0, 1000.0, 540.0], [0.0, 0.0, 1.0]])
        cameras = {}
        world_points = {
            "left_shoulder": np.array([-0.2, 0.3, 4.0]),
            "right_shoulder": np.array([0.2, 0.3, 4.0]),
            "left_hip": np.array([-0.15, -0.3, 4.0]),
            "right_hip": np.array([0.15, -0.3, 4.0]),
        }
        people = {}
        for index, center in enumerate([-1.0, 0.0, 1.0]):
            world_to_camera = np.eye(4)
            world_to_camera[0, 3] = -center
            projection = intrinsic @ world_to_camera[:3]
            camera_id = f"cam-{index + 1}"
            cameras[camera_id] = projection.tolist()
            target = {
                "keypoints": [
                    {"name": name, "x": float(pixel[0]), "y": float(pixel[1]), "confidence": 0.9, "valid": True}
                    for name, point in world_points.items()
                    for pixel in [project(point, projection)]
                ]
            }
            background = {
                "keypoints": [
                    {"name": name, "x": float(pixel[0] + 250), "y": float(pixel[1] - 100), "confidence": 0.95, "valid": True}
                    for name, point in world_points.items()
                    for pixel in [project(point, projection)]
                ]
            }
            people[camera_id] = [background, target] if index == 1 else [target]
        result = associate_people(people, cameras, threshold_px=5.0)
        self.assertEqual(result["selected"]["cam-2"], 1)
        self.assertEqual(result["supportingCameras"], 3)


if __name__ == "__main__":
    unittest.main()
