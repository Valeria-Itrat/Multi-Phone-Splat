import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

import cv2
import numpy as np
from scipy.spatial.transform import Rotation

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "calibration"))
spec = importlib.util.spec_from_file_location("tag_poses", ROOT / "scripts" / "calibration" / "04_calibrate_tag_poses.py")
solver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(solver)


def camera_at(center, target=(0, 0, 0)):
    center = np.asarray(center, dtype=float)
    forward = np.asarray(target) - center
    forward /= np.linalg.norm(forward)
    right = np.cross(forward, [0, 1, 0])
    right /= np.linalg.norm(right)
    matrix = np.eye(4)
    matrix[:3, :3] = np.asarray([right, np.cross(forward, right), forward])
    matrix[:3, 3] = -matrix[:3, :3] @ center
    return matrix


def scene(visibility=None):
    cameras = {"cam-1": camera_at([-.8, .3, 1.8]), "cam-2": camera_at([.7, .5, 1.9]), "cam-3": camera_at([1.0, -.4, 1.6])}
    tags = {0: np.eye(4)}
    for tid, translation, rotation in [(1, [-.5, .2, .05], [.1, .2, 0]), (2, [.5, -.25, -.1], [.15, -.3, 0]), (3, [.8, .4, .1], [-.2, .1, 0])]:
        tags[tid] = np.eye(4)
        tags[tid][:3, :3] = Rotation.from_rotvec(rotation).as_matrix()
        tags[tid][:3, 3] = translation
    intrinsic = {"K": np.array([[1300., 0, 960], [0, 1295., 540], [0, 0, 1.]]), "dist": np.array([.03, 0, 0, 0, 0])}
    intrinsics = {cid: intrinsic for cid in cameras}
    visibility = visibility or {cid: [0, 1, 2, 3] for cid in cameras}
    observations = []
    for cid, tids in visibility.items():
        for tid in tids:
            obs = {"cameraId": cid, "tagId": tid, "objectPoints": solver.tag_object_points(.32)}
            corners, _ = solver.project(obs, cameras[cid], tags[tid], intrinsic)
            observations.append({**obs, "corners": corners})
    return cameras, tags, intrinsics, observations


class TagPoseTests(unittest.TestCase):
    def test_recovers_metric_camera_and_unknown_tag_poses_without_changing_intrinsics(self):
        cameras, tags, intrinsics, observations = scene()
        before = intrinsics['cam-1']['K'].copy()
        result = solver.solve_observations(observations, intrinsics, list(cameras), reference=0)
        self.assertTrue(result['connected'])
        self.assertTrue(all(item['solved'] for item in result['cameras'].values()), result)
        for cid, matrix in cameras.items():
            np.testing.assert_allclose(result['cameras'][cid]['matrix4x4'], matrix, atol=1e-5)
        for tid, matrix in tags.items():
            np.testing.assert_allclose(result['tags'][str(tid)]['matrix4x4'], matrix, atol=1e-5)
        np.testing.assert_array_equal(intrinsics['cam-1']['K'], before)

    def test_chain_overlap_does_not_require_every_camera_to_see_reference(self):
        cameras, _, intrinsics, observations = scene({'cam-1': [0, 1], 'cam-2': [1, 2], 'cam-3': [2, 3]})
        result = solver.solve_observations(observations, intrinsics, list(cameras), reference=0)
        self.assertTrue(result['connected'])
        for cid, matrix in cameras.items():
            self.assertTrue(result['cameras'][cid]['solved'], result['cameras'][cid])
            np.testing.assert_allclose(result['cameras'][cid]['matrix4x4'], matrix, atol=1e-5)

    def test_disconnected_camera_and_missing_reference_never_produce_ready_rig(self):
        cameras, _, intrinsics, observations = scene({'cam-1': [0, 1], 'cam-2': [0, 1], 'cam-3': [3]})
        result = solver.solve_observations(observations, intrinsics, list(cameras), reference=0)
        self.assertFalse(result['connected'])
        self.assertFalse(result['cameras']['cam-3']['solved'])
        self.assertNotIn('matrix4x4', result['cameras']['cam-3'])
        missing = solver.solve_observations(observations, intrinsics, list(cameras), reference=999)
        self.assertFalse(missing['connected'])
        self.assertTrue(all(not item['solved'] for item in missing['cameras'].values()))

    def test_bad_corners_are_rejected_without_losing_other_observations(self):
        cameras, _, intrinsics, observations = scene()
        observations[0]['corners'][0] += [50, -40]
        result = solver.solve_observations(observations, intrinsics, list(cameras), reference=0)
        self.assertTrue(any(item['cameraId'] == 'cam-1' and item['tagId'] == 0 for item in result['rejectedObservations']))
        self.assertTrue(all(item['solved'] for item in result['cameras'].values()))
        np.testing.assert_allclose(result['cameras']['cam-1']['matrix4x4'], cameras['cam-1'], atol=1e-5)

    def test_tiny_nearly_frontal_square_flags_planar_ambiguity(self):
        intr = {'K': np.array([[1300., 0, 960], [0, 1300., 540], [0, 0, 1.]]), 'dist': np.zeros(5)}
        cameras = {'cam-1': camera_at([.1, .05, 6]), 'cam-2': camera_at([-.15, .05, 6])}
        observations = []
        for cid, matrix in cameras.items():
            obs = {'cameraId': cid, 'tagId': 0, 'objectPoints': solver.tag_object_points(.16)}
            corners, _ = solver.project(obs, matrix, np.eye(4), intr)
            observations.append({**obs, 'corners': corners})
        result = solver.solve_observations(observations, {cid: intr for cid in cameras}, list(cameras), reference=0)
        self.assertTrue(result['ambiguousCameraIds'], result)
        self.assertFalse(all(camera['solved'] for camera in result['cameras'].values()))

    def test_corner_noise_keeps_metric_pose_error_small(self):
        cameras, _, intrinsics, observations = scene()
        rng = np.random.default_rng(42)
        for obs in observations:
            obs['corners'] += rng.normal(0, .2, obs['corners'].shape)
        result = solver.solve_observations(observations, intrinsics, list(cameras), reference=0)
        self.assertTrue(all(item['solved'] for item in result['cameras'].values()), result)
        for cid, matrix in cameras.items():
            estimated = np.asarray(result['cameras'][cid]['matrix4x4'])
            position_error = np.linalg.norm(np.linalg.inv(estimated)[:3, 3] - np.linalg.inv(matrix)[:3, 3])
            self.assertLess(position_error, .02)

    def test_wrong_id_observation_is_rejected_by_joint_fit(self):
        cameras, _, intrinsics, observations = scene()
        observations[3]['corners'] = observations[2]['corners'].copy()
        result = solver.solve_observations(observations, intrinsics, list(cameras), reference=0)
        self.assertTrue(all(item['solved'] for item in result['cameras'].values()), result)
        self.assertTrue(any(item['cameraId'] == 'cam-1' and item['tagId'] == 3 for item in result['rejectedObservations']), result)
        np.testing.assert_allclose(result['cameras']['cam-1']['matrix4x4'], cameras['cam-1'], atol=1e-4)

    def test_real_detector_and_image_size_validation(self):
        with tempfile.TemporaryDirectory(dir=ROOT / 'test') as temporary:
            directory = Path(temporary)
            image = np.full((480, 640), 255, np.uint8)
            dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_APRILTAG_36h11)
            image[140:340, 220:420] = cv2.aruco.generateImageMarker(dictionary, 7, 200)
            image_path = directory / 'tag.png'
            cv2.imwrite(str(image_path), image)
            intrinsic = {'solved': True, 'imageSize': [640, 480], 'cameraMatrix': [[600, 0, 320], [0, 600, 240], [0, 0, 1]], 'distortionCoefficients': [0] * 5}
            intrinsic_path = directory / 'intrinsics.json'
            intrinsic_path.write_text(json.dumps({'cameras': {'cam-1': intrinsic, 'cam-2': {**intrinsic, 'imageSize': [1920, 1080]}}}))
            request_path = directory / 'input.json'
            request_path.write_text(json.dumps({'sessionId': 'test', 'sourceIntrinsicProfileId': 'saved', 'intrinsicsPath': str(intrinsic_path),
                'options': {'family': '36H11', 'tagSizeM': .16},
                'images': [{'cameraId': cid, 'imagePath': str(image_path)} for cid in ['cam-1', 'cam-2']]}))
            result = solver.run(request_path, directory)
            self.assertEqual(result['status'], 'needs_review')
            self.assertEqual(result['cameraQuality']['cam-2']['status'], 'resolution_mismatch')
            self.assertEqual(result['cameraQuality']['cam-1']['detectedTagIds'], [7])
            self.assertTrue(result['intrinsicsFixed'])
            self.assertTrue((directory / result['cameraQuality']['cam-1']['previewFile']).is_file())
            self.assertEqual(json.loads((directory / 'detections.json').read_text())['cam-1'][0]['tagId'], 7)


if __name__ == '__main__':
    unittest.main()
