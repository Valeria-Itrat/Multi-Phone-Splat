import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
import pycolmap

from dynamic4d.colmap_export import InitializationQualityError, export_official_4dgs_dataset, _write_point_cloud_ply
from dynamic4d.colmap_triangulation import reuse_colmap_initialization
from dynamic4d.io import Camera, write_json


class InitializationResolutionTests(unittest.TestCase):
    def test_rectified_tracks_preserve_rays_points_poses_and_principal_point(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source'
            source.mkdir()
            xyz = np.array([[x, y, 4.] for x in np.linspace(-.6, .6, 6) for y in np.linspace(-.4, .4, 6)])
            cameras, targets = {}, {}
            camera_lines, image_lines, point_lines = [], [], []
            for number, cid in enumerate(('cam-1', 'cam-2', 'cam-10'), 1):
                pose = np.eye(4)
                pose[0, 3] = (number - 2) * .5
                matrix = np.array([[120., 0, 83.], [0, 124., 57.], [0, 0, 1.]])
                target = np.array([[59., 0, 38.], [0, 61., 32.], [0, 0, 1.]])
                cameras[cid] = Camera(cid, (160, 120), matrix, np.zeros(5), pose)
                targets[cid] = Camera(cid, (80, 60), target, np.zeros(5), pose)
                camera_lines.append(f'{number} PINHOLE 160 120 120 124 83 57')
                image_lines.append(f'{number} 1 0 0 0 {pose[0, 3]} 0 0 {number} f000007_{cid}.jpg')
                local = xyz + pose[:3, 3]
                pixels = local[:, :2] / local[:, 2:] * [120, 124] + [83, 57]
                image_lines.append(' '.join(f'{x:.15g} {y:.15g} {i}' for i, (x, y) in enumerate(pixels, 1)))
            for i, (x, y, z) in enumerate(xyz, 1):
                tracks = ' '.join(f'{number} {i - 1}' for number in range(1, 4))
                point_lines.append(f'{i} {x} {y} {z} 100 120 140 0 {tracks}')
            for name, lines in [('cameras', camera_lines), ('images', image_lines), ('points3D', point_lines)]:
                (source / f'{name}.txt').write_text('\n'.join(lines) + '\n')

            report = reuse_colmap_initialization(source, root / 'colmap', root, 7, 20,
                                                 cameras, rectified_cameras=targets)
            self.assertTrue(report['quality']['trainingRecommended'])
            self.assertTrue(report['quality']['fixedCalibration'])
            self.assertEqual(report['reprojectionImageScale'], 'training')
            self.assertLess(report['reprojectionErrorPx']['maximum'], 1e-10)
            converted = pycolmap.Reconstruction(report['model'])
            original = pycolmap.Reconstruction(source)
            for pid in original.point3D_ids():
                np.testing.assert_array_equal(converted.point3D(pid).xyz, original.point3D(pid).xyz)
            for iid, image in converted.images.items():
                np.testing.assert_array_equal(image.cam_from_world().matrix(), original.images[iid].cam_from_world().matrix())
                np.testing.assert_array_equal(converted.cameras[image.camera_id].params, [59, 61, 38, 32])
            np.testing.assert_array_equal(original.cameras[1].params, [120, 124, 83, 57])
            with self.assertRaisesRegex(ValueError, 'cameras do not match'):
                reuse_colmap_initialization(source, root / 'bad', root, 7, 20,
                                            {'cam-1': cameras['cam-1']}, rectified_cameras=targets)

    def test_retry_retains_selected_cameras_and_enforces_training_size_quality(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cameras, views = {}, []
            for cid in ('cam-1', 'cam-2', 'cam-10'):
                image = root / f'{cid}.png'
                cv2.imwrite(str(image), np.full((120, 160, 3), 90, np.uint8))
                views.append({'cameraId': cid, 'image': str(image)})
                cameras[cid] = Camera(cid, (160, 120), np.array([[120., 0, 83.], [0, 124., 57.], [0, 0, 1.]]),
                                      np.zeros(5), np.eye(4))
            dataset = root / 'input.json'
            write_json(dataset, {'cameraIds': list(cameras), 'frames': [{'frameIndex': 7, 'views': views}]})
            # A calibration profile may contain cameras excluded from this dataset.
            profile = {**cameras, 'cam-4': cameras['cam-1']}
            options = {'trainingModel': '3dgs', 'frameIndex': 7, 'downscale': 2, 'minimumTriangulatedPoints': 500}
            rejected = {'backend': 'pycolmap/fixed-pose-triangulation', 'pointCount': 404,
                        'model': str(root / 'unused'), 'quality': {'trainingRecommended': False, 'status': 'rejected'}}
            source_report = {**rejected, 'pointCount': 721, 'model': str(root / 'full-model')}
            for cause, accepted in (("points", True), ("points", False),
                                    ("coverage", True), ("coverage", False),
                                    ("connectivity", True), ("connectivity", False)):
                output = root / f'{cause}-{accepted}'
                training_report = {**rejected, 'quality': dict(rejected['quality'])}
                if cause != 'points':
                    training_report['pointCount'] = 1641
                    training_report['quality']['checks'] = [
                        {'id': f'camera-{cause}', 'status': 'fail' if cause == 'coverage' else 'warn'}]

                def remap(model, colmap, destination, frame, minimum, rig, *, rectified_cameras):
                    self.assertEqual(set(rig), set(cameras))
                    self.assertEqual(set(rectified_cameras), set(cameras))
                    self.assertEqual(minimum, 500)
                    self.assertEqual(frame, 7)
                    self.assertTrue(all(camera.image_size == (80, 60) for camera in rectified_cameras.values()))
                    if accepted:
                        _write_point_cloud_ply(colmap / 'sparse/0/points3D.ply', np.zeros((1, 3)), np.zeros((1, 3), np.uint8))
                        np.savez(destination / 'init_pt_cld.npz', data=np.zeros((1, 6)))
                    return {'backend': 'pycolmap/reused-full-resolution-fixed-calibration', 'pointCount': 721,
                            'quality': {'trainingRecommended': accepted, 'status': 'ready' if accepted else 'rejected'}}

                with patch('dynamic4d.colmap_export.triangulate_fixed_poses', side_effect=[training_report, source_report]) as tri, \
                     patch('dynamic4d.colmap_export.reuse_colmap_initialization', side_effect=remap):
                    if accepted:
                        report = export_official_4dgs_dataset(dataset, profile, output, options)
                        self.assertEqual(report['trainingCameraIds'], ['cam-1', 'cam-2', 'cam-10'])
                        self.assertEqual(report['triangulation']['resolutionRetry']['originalPointCount'], training_report['pointCount'])
                        self.assertEqual(report['triangulation']['resolutionRetry']['reason'],
                                         'insufficient-points-at-training-resolution' if cause == 'points' else
                                         'insufficient-camera-support-at-training-resolution')
                    else:
                        with self.assertRaises(InitializationQualityError):
                            export_official_4dgs_dataset(dataset, profile, output, options)
                        self.assertFalse((output / 'dataset/initial-points.ply').exists())
                    self.assertEqual(tri.call_count, 2)
                    for call in tri.call_args_list:
                        seed = (call.args[0] / 'sparse/0/images.txt').read_text().splitlines()
                        self.assertEqual({line.split()[9] for line in seed if line and not line.startswith('#')},
                                         {f'f000007_{cid}.jpg' for cid in cameras})
                source_dataset = json.loads((output / 'initialization-full-resolution/source-dataset.json').read_text())
                self.assertEqual(source_dataset['cameraIds'], list(cameras))


if __name__ == '__main__':
    unittest.main()
