import json
import sys
from pathlib import Path

import numpy as np
from plyfile import PlyData


camera_path = Path(sys.argv[1])
ply_path = Path(sys.argv[2])
cameras = json.loads(camera_path.read_text(encoding="utf-8"))

a = np.zeros((3, 3))
b = np.zeros(3)
centers = []
for camera in cameras:
    position = np.asarray(camera["position"], dtype=float)
    direction = np.asarray(camera["rotation"], dtype=float)[:, 2]
    direction /= np.linalg.norm(direction)
    projection = np.eye(3) - np.outer(direction, direction)
    a += projection
    b += projection @ position
    centers.append(position)

intersection = np.linalg.solve(a, b)
vertices = PlyData.read(ply_path)["vertex"].data
xyz = np.column_stack((vertices["x"], vertices["y"], vertices["z"]))
distances = np.linalg.norm(xyz - intersection, axis=1)

print("axis_intersection", intersection.tolist())
print("camera_center_median", np.median(centers, axis=0).tolist())
print("xyz_percentiles")
print(np.percentile(xyz, [0, 1, 5, 25, 50, 75, 95, 99, 100], axis=0))
print("distance_percentiles")
print(np.percentile(distances, [1, 5, 10, 25, 50, 75, 90, 95, 99]))
print("radius_counts", [(radius, int((distances < radius).sum())) for radius in (0.25, 0.5, 0.75, 1, 1.5, 2)])

for vertical_fraction in (0.35, 0.4, 0.45, 0.5, 0.55):
    ray_a = np.zeros((3, 3))
    ray_b = np.zeros(3)
    for camera in cameras:
        local_ray = np.array([
            0.0,
            (vertical_fraction * camera["height"] - camera["height"] / 2) / camera["fy"],
            1.0,
        ])
        direction = np.asarray(camera["rotation"], dtype=float) @ local_ray
        direction /= np.linalg.norm(direction)
        position = np.asarray(camera["position"], dtype=float)
        projection = np.eye(3) - np.outer(direction, direction)
        ray_a += projection
        ray_b += projection @ position
    print("ray_intersection", vertical_fraction, np.linalg.solve(ray_a, ray_b).tolist())
