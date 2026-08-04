import json
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from dynamic4d.dynamic_segmentation import segment_dynamic_regions


class DynamicSegmentationTests(unittest.TestCase):
    def test_detects_unknown_moving_object_without_semantic_class(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            frames = []
            for frame_index in range(5):
                views = []
                for camera_index in range(2):
                    image = np.full((96, 128, 3), 40, np.uint8)
                    x = 12 + frame_index * 15 + camera_index * 2
                    cv2.rectangle(image, (x, 30), (x + 24, 60), (220, 180, 90), -1)
                    path = root / f"f{frame_index}-{camera_index}.png"
                    cv2.imwrite(str(path), image)
                    views.append({"cameraId": f"cam-{camera_index + 1}", "image": str(path)})
                frames.append({"frameIndex": frame_index, "views": views})
            dataset_path = root / "dataset.json"
            dataset_path.write_text(json.dumps({
                "cameraIds": ["cam-1", "cam-2"], "frames": frames,
            }), encoding="utf-8")
            report = segment_dynamic_regions(dataset_path, root / "segmentation", {
                "differenceThreshold": 10,
                "flowThreshold": .2,
                "minimumComponentArea": 20,
                "morphologyRadius": 1,
            })
            self.assertGreater(report["meanCoverage"], 0.01)
            self.assertLess(report["meanCoverage"], 0.5)
            updated = json.loads(dataset_path.read_text(encoding="utf-8"))
            masks = [view.get("dynamicMask") for frame in updated["frames"] for view in frame["views"]]
            self.assertTrue(all(masks))
            self.assertTrue(all(Path(mask).is_file() for mask in masks))
            cached = segment_dynamic_regions(dataset_path, root / "segmentation", {
                "differenceThreshold": 10,
                "flowThreshold": .2,
                "minimumComponentArea": 20,
                "morphologyRadius": 1,
            })
            self.assertTrue(cached["cacheHit"])

    def test_flags_implausibly_large_dynamic_region(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            frames = []
            for frame_index, value in enumerate((0, 255, 0, 255)):
                path = root / f"{frame_index}.png"
                cv2.imwrite(str(path), np.full((32, 32, 3), value, np.uint8))
                frames.append({"frameIndex": frame_index, "views": [{"cameraId": "cam-1", "image": str(path)}]})
            dataset_path = root / "dataset.json"
            dataset_path.write_text(json.dumps({"cameraIds": ["cam-1"], "frames": frames}), encoding="utf-8")
            report = segment_dynamic_regions(dataset_path, root / "segmentation", {
                "differenceThreshold": 5, "flowThreshold": 0,
                "minimumComponentArea": 1, "maximumMeanCoverage": .2,
            })
            self.assertEqual(report["status"], "review-required")


if __name__ == "__main__":
    unittest.main()
