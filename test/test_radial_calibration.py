import importlib.util
from pathlib import Path
import sys
import unittest

import cv2
import numpy as np

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts" / "calibration"
sys.path.insert(0, str(SCRIPTS))
from common import calibration_model_flags


def load(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class RadialCalibrationTests(unittest.TestCase):
    def test_k2_recovery_in_diagnostic_and_filter(self):
        board = cv2.aruco.CharucoBoard(
            (8, 11), 0.067, 0.05,
            cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50),
        )
        points = board.getChessboardCorners()
        matrix = np.array([[1200., 0., 960.], [0., 1190., 540.], [0., 0., 1.]])
        distortion = np.array([0.09, -0.12, 0., 0., 0.])
        rng = np.random.default_rng(27)
        rows = []
        for i in range(24):
            rotation = rng.uniform(-0.5, 0.5, 3)
            translation = np.array([rng.uniform(-0.6, 0.2), rng.uniform(-0.6, -0.1), rng.uniform(1.0, 1.8)])
            image, _ = cv2.projectPoints(points, rotation, translation, matrix, distortion)
            rows.append({"poseIndex": i, "charucoCorners": image.reshape(-1, 2).tolist(),
                         "charucoIds": list(range(len(points)))})
        for name in ("01_diagnose_k1_model", "01_filter_k1_observations"):
            with self.subTest(stage=name):
                module = load(name)
                rms, fitted, d, _, parameters = module.calibrate(rows, board, (1920, 1080), "pinhole_k1_k2")
                self.assertLess(rms, 0.001)
                np.testing.assert_allclose(fitted, matrix, atol=0.01)
                np.testing.assert_allclose(d, distortion, atol=0.0001)
                self.assertEqual(len(parameters), 6)
                _, _, default_d, _, default_params = module.calibrate(rows, board, (1920, 1080))
                self.assertEqual(len(default_params), 5)
                np.testing.assert_array_equal(default_d[1:], 0)

    def test_model_constraints(self):
        flags = calibration_model_flags("pinhole_k1_k2")
        self.assertFalse(flags & cv2.CALIB_FIX_K1)
        self.assertFalse(flags & cv2.CALIB_FIX_K2)
        self.assertTrue(flags & cv2.CALIB_FIX_K3)
        self.assertTrue(flags & cv2.CALIB_ZERO_TANGENT_DIST)
        self.assertTrue(calibration_model_flags("pinhole_k1") & cv2.CALIB_FIX_K2)
        self.assertEqual(calibration_model_flags("opencv_pinhole"), 0)
        with self.assertRaises(ValueError):
            calibration_model_flags("unknown")


if __name__ == "__main__":
    unittest.main()
