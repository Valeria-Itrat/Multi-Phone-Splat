import argparse
import math

import numpy as np
import pycolmap


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("model")
    args = parser.parse_args()

    reconstruction = pycolmap.Reconstruction(args.model)
    rows = []
    for image in reconstruction.images.values():
        camera = reconstruction.cameras[image.camera_id]
        errors = []
        for point2d in image.points2D:
            if not point2d.has_point3D():
                continue
            point3d = reconstruction.points3D[point2d.point3D_id]
            point_cam = image.cam_from_world() * point3d.xyz
            projected = camera.img_from_cam(point_cam)
            if projected is None:
                continue
            errors.append(float(np.linalg.norm(np.asarray(projected) - point2d.xy)))
        rows.append((image.name, len(errors), float(np.mean(errors)), float(np.median(errors)), float(np.sqrt(np.mean(np.square(errors))))))

    print("image\tobservations\tmean_px\tmedian_px\trmse_px")
    for name, count, mean, median, rmse in sorted(rows):
        print(f"{name}\t{count}\t{mean:.6f}\t{median:.6f}\t{rmse:.6f}")


if __name__ == "__main__":
    main()
