import json
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from scripts.run_da3_sequential import prepare_calibrated_inputs


class Da3CalibrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.images = self.root / "images"
        self.images.mkdir()
        self.profile = self.root / "saved"
        self.profile.mkdir()
        self.summary_path = self.profile / "calibration-summary.json"
        self.intrinsics = {"cameras": {}}
        self.extrinsics = {"cameras": {}}
        for index, cid in enumerate(["cam-2", "cam-3"]):
            self.assertTrue(cv2.imwrite(str(self.images / f"{cid}.png"), np.full((40, 50, 3), 100, np.uint8)))
            self.intrinsics["cameras"][cid] = dict(solved=True, imageSize=[100, 80],
                cameraMatrix=[[60, 0, 50], [0, 60, 40], [0, 0, 1]], distortionCoefficients=[0, 0, 0, 0, 0])
            matrix = np.eye(4)
            matrix[0, 3] = index + 5
            self.extrinsics["cameras"][cid] = dict(solved=True, matrix4x4=matrix.tolist())

    def write(self, frame, convention, absolute=False):
        self.extrinsics.update(coordinateFrame=frame, poseConvention=convention)
        outputs = {}
        for kind, data in [("intrinsics", self.intrinsics), ("extrinsics", self.extrinsics)]:
            file = self.profile / f"{kind}.json"
            file.write_text(json.dumps(data))
            outputs[kind] = str(file) if absolute else file.name
        self.summary_path.write_text(json.dumps(dict(status="ready", coordinateFrame=frame, outputs=outputs)))

    def test_camera_and_tag_frames_use_selected_poses_and_scaled_intrinsics(self):
        for frame, convention in [("camera:cam-2", "cameraFromReferenceCamera"), ("apriltag:4", "cameraFromReferenceTag")]:
            for absolute in [False, True]:
                with self.subTest(frame=frame, absolute=absolute):
                    self.write(frame, convention, absolute)
                    images, poses, matrices, metadata = prepare_calibrated_inputs(self.images, self.summary_path, self.root / "prepared")
                    self.assertEqual(len(images), 2)
                    self.assertEqual(metadata["coordinateFrame"], frame)
                    self.assertEqual(metadata["cameraIds"], ["cam-2", "cam-3"])
                    self.assertEqual(metadata["poseConvention"], "worldToCamera")
                    np.testing.assert_allclose(poses[:, 0, 3], [5, 6])
                    np.testing.assert_allclose(matrices[0], [[30, 0, 25], [0, 30, 20], [0, 0, 1]])
                    self.assertEqual(json.loads((self.profile / "intrinsics.json").read_text()), self.intrinsics)

    def test_mismatched_frame_convention_and_unsolved_camera_fail(self):
        self.write("apriltag:4", "cameraFromReferenceCamera")
        with self.assertRaisesRegex(ValueError, "cameraFromReferenceTag"):
            prepare_calibrated_inputs(self.images, self.summary_path, self.root / "prepared")
        self.write("apriltag:4", "cameraFromReferenceTag")
        self.extrinsics["coordinateFrame"] = "apriltag:0"
        (self.profile / "extrinsics.json").write_text(json.dumps(self.extrinsics))
        with self.assertRaisesRegex(ValueError, "different coordinate frames"):
            prepare_calibrated_inputs(self.images, self.summary_path, self.root / "prepared")
        self.extrinsics["cameras"]["cam-3"]["solved"] = False
        self.write("camera:cam-2", "cameraFromReferenceCamera")
        with self.assertRaisesRegex(ValueError, "No solved extrinsics.*cam-3"):
            prepare_calibrated_inputs(self.images, self.summary_path, self.root / "prepared")


if __name__ == "__main__":
    unittest.main()
