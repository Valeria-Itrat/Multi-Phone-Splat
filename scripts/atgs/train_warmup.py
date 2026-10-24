"""Run the upstream NTC warmup with Windows long-path-safe PLY bounds."""
from pathlib import Path
import os
import sys
import numpy as np
from plyfile import PlyData


def point_cloud_bounds(path, buffer_size=1.5):
    # Open3D's Windows file reader rejects paths at MAX_PATH. PlyData already
    # reads the same coordinates for warmup; use it for the AABB as well.
    vertices = PlyData.read(str(path))['vertex']
    xyz = np.column_stack([vertices[name] for name in ('x', 'y', 'z')]).astype(np.float64)
    if not len(xyz) or not np.isfinite(xyz).all():
        raise ValueError('Warmup requires a nonempty, finite canonical point cloud.')
    return [(xyz.min(axis=0) - buffer_size).tolist(), (xyz.max(axis=0) + buffer_size).tolist()]


def main():
    from common import REPO
    original = '''        point_cloud = o3d.io.read_point_cloud(pcd_path)
        aabb = point_cloud.get_axis_aligned_bounding_box()
        buffer_size = 1.5 
        aabb = [(aabb.min_bound - buffer_size).tolist(), (aabb.max_bound + buffer_size).tolist()]'''
    source = (REPO / 'cache_warmup.py').read_text()
    if source.count(original) != 1:
        raise RuntimeError('AT-GS warmup source changed; review the PLY bounds adapter.')
    source = source.replace(original, '        aabb = point_cloud_bounds(pcd_path)', 1)
    os.chdir(REPO)
    sys.path.insert(0, str(REPO))
    exec(compile(source, str(REPO / 'cache_warmup.py'), 'exec'),
         {'__name__': '__main__', '__file__': str(REPO / 'cache_warmup.py'),
          'point_cloud_bounds': point_cloud_bounds})


if __name__ == '__main__':
    main()
