import argparse
import json
import re
from pathlib import Path

import numpy as np
import pycolmap


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--intrinsics", type=Path, required=True)
    args = parser.parse_args()

    profile = json.loads(args.intrinsics.read_text(encoding="utf-8"))
    database = pycolmap.Database.open(args.database)
    images = database.read_all_images()
    cameras = {camera.camera_id: camera for camera in database.read_all_cameras()}

    updated = []
    for image in images:
        match = re.fullmatch(r"(cam-\d+)-\d+\.jpg", image.name)
        if not match:
            raise ValueError(f"Cannot map image name to camera id: {image.name}")
        camera_id = match.group(1)
        calibration = profile["cameras"][camera_id]
        if not calibration.get("solved"):
            raise ValueError(f"Calibration is not solved for {camera_id}")

        matrix = np.asarray(calibration["cameraMatrix"], dtype=np.float64)
        distortion = np.asarray(calibration["distortionCoefficients"], dtype=np.float64)
        if distortion.size != 5:
            raise ValueError(f"Expected 5 OpenCV distortion coefficients for {camera_id}")

        camera = cameras[image.camera_id]
        camera.model = pycolmap.CameraModelId.FULL_OPENCV
        # FULL_OPENCV: fx, fy, cx, cy, k1, k2, p1, p2, k3, k4, k5, k6.
        camera.params = np.array(
            [
                matrix[0, 0], matrix[1, 1], matrix[0, 2], matrix[1, 2],
                distortion[0], distortion[1], distortion[2], distortion[3],
                distortion[4], 0.0, 0.0, 0.0,
            ],
            dtype=np.float64,
        )
        camera.has_prior_focal_length = True
        database.update_camera(camera)
        updated.append((camera_id, camera.camera_id, camera.params.tolist()))

    database.close()
    for camera_id, colmap_id, params in sorted(updated):
        print(camera_id, colmap_id, " ".join(f"{value:.9g}" for value in params))


if __name__ == "__main__":
    main()
