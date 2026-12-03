import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, MagicMock

import cv2
import numpy as np

from dynamic4d.io import Camera, CaptureSession, FrameGroup, write_json
from dynamic4d.colmap_export import export_official_4dgs_dataset, _write_point_cloud_ply
from dynamic4d.colmap_triangulation import reuse_colmap_initialization
from dynamic4d.full_scene import _write_sampled_ply
from dynamic4d.splat_generation import assess_3dgs_result, estimate_colmap_cameras, generate_splat, load_unity_cameras, select_training_session, train_official_3dgs


class SplatGenerationTests(unittest.TestCase):
    def test_native_unity_session_loads_original_camera_images(self):
        with tempfile.TemporaryDirectory() as folder:
            workspace = Path(folder)
            session = workspace / "frames" / "unity-example"
            image = workspace / "lab" / "take" / "Cam_01" / "frame_000000.png"
            image.parent.mkdir(parents=True)
            self.assertTrue(cv2.imwrite(str(image), np.zeros((12, 16, 3), np.uint8)))
            view = dict(cameraId="cam-1", file="cam-1.png", image="Cam_01/frame_000000.png")
            manifest = dict(unity=dict(source="lab/take", layout="camera-folders"),
                            frames=[dict(sequenceIndex=0, folder="frame-000000", files=[view])])
            write_json(session / "frame-manifest.json", manifest)
            loaded = CaptureSession.load(session)
            self.assertEqual(loaded.frames[0].images["cam-1"], image.resolve())
            self.assertEqual(cv2.imread(str(loaded.frames[0].images["cam-1"])).shape, (12, 16, 3))
            view["image"] = "../Cam_01/frame_000000.png"
            write_json(session / "frame-manifest.json", manifest)
            with self.assertRaisesRegex(ValueError, "Invalid Unity image path"):
                CaptureSession.load(session)

    def test_unity_pose_axes_off_axis_projection_and_moving_frame_selection(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            pose = dict(camera="Cam_03", px=2, py=3, pz=4, qx=0, qy=2**-.5, qz=0, qw=2**-.5,
                        pinhole=True, fx=800, fy=820, cx=497, cy=335)
            meta = dict(width=1000, height=700, frames=[dict(frame=0, poses=[pose]), dict(frame=1, poses=[{**pose, "px": 3}])])
            write_json(root / "unity-frames.json", meta)
            groups = tuple(FrameGroup(i, i*1000000, 0, {}, {}) for i in range(2))
            one = CaptureSession(root, groups[1:], ("cam-3",))
            camera = load_unity_cameras(one)["cam-3"]
            np.testing.assert_allclose(camera.center_world, [3, -3, 4], atol=1e-8)
            # Point in front of the yawed camera, above and to its right.
            optical = (camera.world_to_camera @ [5, -4, 3, 1])[:3]
            np.testing.assert_allclose(camera.matrix @ optical / optical[2], [897, -75, 1], atol=1e-8)
            self.assertEqual(camera.image_size, (1000, 700))
            np.testing.assert_array_equal(camera.distortion, np.zeros(5))
            with self.assertRaisesRegex(ValueError, "moves"):
                load_unity_cameras(CaptureSession(root, groups, ("cam-3",)))

    def session(self, root):
        frames = []
        for index in (7, 8, 9):
            images = {}
            for camera_id in ('cam-1', 'cam-2', 'cam-3'):
                image = root / f'{index}-{camera_id}.jpg'
                cv2.imwrite(str(image), np.full((12, 16, 3), 90, np.uint8))
                images[camera_id] = image
            frames.append(FrameGroup(index, index * 100000000, 9000000, images, {}))
        return CaptureSession(root, tuple(frames), tuple(images))

    def cameras(self):
        matrix = np.array([[12., 0, 8], [0, 12., 6], [0, 0, 1.]])
        return {camera_id: Camera(camera_id, (16, 12), matrix, np.zeros(5), np.eye(4))
                for camera_id in ('cam-1', 'cam-2', 'cam-3')}

    def reconstruction(self, camera_ids):
        reconstruction = MagicMock()
        reconstruction.images = {}
        reconstruction.cameras = {}
        for index, camera_id in enumerate(camera_ids):
            image = MagicMock(camera_id=index)
            image.name = f'{camera_id}.jpg'
            image.cam_from_world.return_value.matrix.return_value = np.eye(4)[:3]
            reconstruction.images[index] = image
            reconstruction.cameras[index] = MagicMock(width=16, height=12, params=[12., 8., 6., 0.])
        reconstruction.reg_image_ids.return_value = list(reconstruction.images)
        return reconstruction

    def test_colmap_retries_incomplete_or_empty_model_without_losing_views(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            session = self.session(root)
            for initial in (None, self.reconstruction(['cam-1', 'cam-2'])):
                with self.subTest(initial=initial), patch('dynamic4d.splat_generation._reconstruct_colmap_frame',
                        side_effect=[initial, self.reconstruction(session.camera_ids)]) as reconstruct:
                    cameras = estimate_colmap_cameras(session, 8, root / 'colmap')
                    self.assertEqual(set(cameras), set(session.camera_ids))
                    self.assertEqual(reconstruct.call_args_list[0].args, (session.frames[1], root / 'colmap', False))
                    self.assertEqual(reconstruct.call_args_list[1].args, (session.frames[1], root / 'colmap/robust', True))
                    report = json.loads((root / 'colmap/registration-report.json').read_text())
                    self.assertEqual(report['status'], 'complete')
                    self.assertEqual(report['attempts'][1]['missingCameraIds'], [])

    def test_colmap_complete_model_needs_no_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            session = self.session(root)
            with patch('dynamic4d.splat_generation._reconstruct_colmap_frame',
                       return_value=self.reconstruction(session.camera_ids)) as reconstruct:
                self.assertEqual(set(estimate_colmap_cameras(session, 7, root / 'colmap')), set(session.camera_ids))
                reconstruct.assert_called_once()

    def test_colmap_does_not_merge_unaligned_models_or_silently_drop_cameras(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            session = self.session(root)
            with patch('dynamic4d.splat_generation._reconstruct_colmap_frame', side_effect=[
                    self.reconstruction(['cam-1', 'cam-2']), self.reconstruction(['cam-2', 'cam-3'])]):
                with self.assertRaisesRegex(ValueError, 'after standard and robust matching'):
                    estimate_colmap_cameras(session, 7, root / 'colmap')
            report = json.loads((root / 'colmap/registration-report.json').read_text())
            self.assertEqual(report['status'], 'incomplete')
            self.assertEqual(report['attempts'][0]['missingCameraIds'], ['cam-3'])
            self.assertEqual(report['attempts'][1]['missingCameraIds'], ['cam-1'])

    def test_frame_scope_preserves_every_4d_frame_despite_sync_spread(self):
        with tempfile.TemporaryDirectory() as directory:
            session = self.session(Path(directory))
            self.assertEqual([frame.index for frame in select_training_session(session, '3dgs', 8).frames], [8])
            self.assertEqual(select_training_session(session, '4dgs', 8).frames, session.frames)
            with self.assertRaisesRegex(ValueError, 'does not belong'):
                select_training_session(session, '3dgs', 0)
            single = CaptureSession(session.root, session.frames[:1], session.camera_ids)
            with self.assertRaisesRegex(ValueError, 'at least two'):
                select_training_session(single, '4dgs', None)

    def test_all_four_model_and_geometry_routes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            session = self.session(root)
            for model in ('3dgs', '4dgs'):
                for source in ('colmap', 'calibration'):
                    with self.subTest(model=model, source=source), \
                         patch('dynamic4d.splat_generation.CaptureSession.load', return_value=session), \
                         patch('dynamic4d.splat_generation.validate_training_runtime'), \
                         patch('dynamic4d.splat_generation.load_calibration', return_value=self.cameras()) as calibrated, \
                         patch('dynamic4d.splat_generation.estimate_colmap_cameras', return_value=self.cameras()) as estimated, \
                         patch('dynamic4d.splat_generation.export_official_4dgs_dataset', return_value={'ready': True}) as export, \
                         patch('dynamic4d.splat_generation.train_official_3dgs') as train3, \
                         patch('dynamic4d.splat_generation.train_official_4dgs') as train4:
                        generate_splat({'trainingModel': model, 'poseSource': source, 'frameIndex': 8, 'downscale': 3,
                                        'dynamicSession': str(root), 'calibrationSummary': str(root / 'profile.json'),
                                        'outputDirectory': str(root / 'out'), 'training': {}})
                        dataset = json.loads(export.call_args.args[0].read_text())
                        self.assertEqual([frame['frameIndex'] for frame in dataset['frames']], [8] if model == '3dgs' else [7, 8, 9])
                        self.assertEqual(dataset['excludedFrameIndices'], [])
                        self.assertEqual(calibrated.called, source == 'calibration')
                        self.assertEqual(estimated.called, source == 'colmap')
                        self.assertEqual(train3.called, model == '3dgs')
                        self.assertEqual(train4.called, model == '4dgs')
                        self.assertEqual(export.call_args.args[3]['colmapPoseMode'], 'fixed')
                        self.assertEqual(export.call_args.args[3]['downscale'], 3)
                        self.assertEqual(bool(export.call_args.args[3]['initialColmapModel']), source == 'colmap')

    def test_camera_exclusion_reaches_geometry_and_training_for_all_four_routes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            original = self.session(root)
            frames = tuple(FrameGroup(frame.index, frame.timestamp_ns, frame.spread_ns,
                           {**frame.images, 'cam-10': frame.images['cam-3']}, {}) for frame in original.frames)
            session = CaptureSession(root, frames, (*original.camera_ids, 'cam-10'))
            included = ['cam-1', 'cam-2', 'cam-10']
            cameras = self.cameras()
            camera = cameras.pop('cam-3')
            cameras['cam-10'] = Camera('cam-10', camera.image_size, camera.matrix, camera.distortion, camera.world_to_camera)
            for model in ('3dgs', '4dgs'):
                for pose_source in ('colmap', 'calibration'):
                    with self.subTest(model=model, source=pose_source), \
                         patch('dynamic4d.splat_generation.CaptureSession.load', return_value=session), \
                         patch('dynamic4d.splat_generation.validate_training_runtime'), \
                         patch('dynamic4d.splat_generation.load_calibration', return_value=cameras), \
                         patch('dynamic4d.splat_generation.estimate_colmap_cameras', return_value=cameras) as estimate, \
                         patch('dynamic4d.splat_generation.export_official_4dgs_dataset', return_value={}) as export, \
                         patch('dynamic4d.splat_generation.train_official_3dgs'), \
                         patch('dynamic4d.splat_generation.train_official_4dgs'):
                        generate_splat({'trainingModel': model, 'poseSource': pose_source, 'frameIndex': 8,
                                        'cameraIds': included, 'dynamicSession': str(root), 'calibrationSummary': str(root / 'profile.json'),
                                        'outputDirectory': str(root / 'out'), 'training': {}})
                        dataset = json.loads(export.call_args.args[0].read_text())
                        self.assertEqual(set(dataset['cameraIds']), set(included))
                        self.assertEqual(dataset['excludedCameraIds'], ['cam-3'])
                        self.assertEqual([frame['frameIndex'] for frame in dataset['frames']], [8] if model == '3dgs' else [7, 8, 9])
                        self.assertTrue(all({view['cameraId'] for view in frame['views']} == set(included) for frame in dataset['frames']))
                        self.assertEqual(set(export.call_args.args[1]), set(included))
                        self.assertEqual(export.call_args.args[3]['downscale'], 4)
                        if pose_source == 'colmap':
                            self.assertEqual(set(estimate.call_args.args[0].camera_ids), set(included))
                            self.assertTrue(all('cam-3' not in frame.images for frame in estimate.call_args.args[0].frames))
            for selected in ([], ['cam-1', 'cam-2'], ['cam-1', 'cam-2', 'bad'], 'cam-1'):
                with self.assertRaises(ValueError):
                    select_training_session(session, '4dgs', None, selected)
            partial = CaptureSession(root, (*frames[:2], original.frames[2]), session.camera_ids)
            with self.assertRaisesRegex(ValueError, 'each frame: \\[9\\]'):
                select_training_session(partial, '4dgs', None, included)

    def test_invalid_resolution_stops_before_loading_or_training(self):
        for downscale in (None, 0, 5, -1, 1.5, True, '3'):
            with self.subTest(downscale=downscale), self.assertRaisesRegex(ValueError, 'resolution'):
                generate_splat({'downscale': downscale})

    def test_reused_colmap_cloud_validates_radial_geometry_and_pose_alignment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            model = root / 'model'
            model.mkdir()
            xyz = np.array([[x, y, 4.] for x in np.linspace(-0.6, 0.6, 6) for y in np.linspace(-0.4, 0.4, 6)])
            cameras = self.cameras()
            camera_lines, image_lines, point_lines = [], [], []
            for image_id, camera in enumerate(cameras.values(), 1):
                camera.world_to_camera[0, 3] = (image_id - 2) * 0.5
                camera_lines.append(f'{image_id} SIMPLE_RADIAL 16 12 12 8 6 0.1')
                image_lines.append(f'{image_id} 1 0 0 0 {camera.world_to_camera[0, 3]} 0 0 {image_id} {camera.camera_id}.jpg')
                camera_xyz = xyz + camera.world_to_camera[:3, 3]
                normalized = camera_xyz[:, :2] / camera_xyz[:, 2:3]
                distorted = normalized * (1 + 0.1 * (normalized ** 2).sum(axis=1, keepdims=True))
                pixels = distorted * 12 + [8, 6]
                image_lines.append(' '.join(f'{x:.15g} {y:.15g} {point_id}' for point_id, (x, y) in enumerate(pixels, 1)))
            for point_id, (x, y, z) in enumerate(xyz, 1):
                tracks = ' '.join(f'{image_id} {point_id - 1}' for image_id in range(1, 4))
                point_lines.append(f'{point_id} {x} {y} {z} 100 120 140 0 {tracks}')
            (model / 'cameras.txt').write_text('\n'.join(camera_lines) + '\n')
            (model / 'images.txt').write_text('\n'.join(image_lines) + '\n')
            (model / 'points3D.txt').write_text('\n'.join(point_lines) + '\n')

            report = reuse_colmap_initialization(model, root / 'colmap', root, 7, 20, cameras)
            self.assertTrue(report['quality']['trainingRecommended'])
            self.assertLess(report['reprojectionErrorPx']['maximum'], 1e-10)
            self.assertEqual(report['pointCount'], len(xyz))
            self.assertEqual(np.load(root / 'init_pt_cld.npz')['data'].shape, (36, 6))
            self.assertTrue((root / 'colmap/sparse/0/points3D.ply').is_file())
            points = (root / 'colmap/sparse/0/points3D.txt').read_text().splitlines()[1:]
            self.assertTrue(all(len(line.split()) == 8 for line in points))

            # Identical projections, tracks and angles can still be completely
            # invisible to the official rasterizer when the scene collapses.
            tiny = root / 'tiny'
            tiny.mkdir()
            tiny_images = image_lines.copy()
            for index in range(0, len(tiny_images), 2):
                fields = tiny_images[index].split()
                fields[5:8] = [str(float(value) * 1e-4) for value in fields[5:8]]
                tiny_images[index] = ' '.join(fields)
            tiny_points = []
            for line in point_lines:
                fields = line.split()
                fields[1:4] = [str(float(value) * 1e-4) for value in fields[1:4]]
                tiny_points.append(' '.join(fields))
            for name, lines in [('cameras', camera_lines), ('images', tiny_images), ('points3D', tiny_points)]:
                (tiny / f'{name}.txt').write_text('\n'.join(lines) + '\n')
            tiny_cameras = {}
            for cid, camera in cameras.items():
                pose = camera.world_to_camera.copy()
                pose[:3, 3] *= 1e-4
                tiny_cameras[cid] = Camera(cid, camera.image_size, camera.matrix, camera.distortion, pose)
            rejected = reuse_colmap_initialization(tiny, root / 'tiny-colmap', root / 'tiny-dataset', 7, 20, tiny_cameras)
            self.assertFalse(rejected['quality']['trainingRecommended'])
            self.assertLess(rejected['reprojectionErrorPx']['maximum'], 1e-10)
            failures = [check['id'] for check in rejected['quality']['checks'] if check['status'] != 'pass']
            self.assertEqual(failures, ['renderable-camera-coverage'])
            self.assertFalse((root / 'tiny-dataset/init_pt_cld.npz').exists())
            cameras['cam-1'].world_to_camera[0, 3] += 0.1
            with self.assertRaisesRegex(ValueError, 'pose does not match'):
                reuse_colmap_initialization(model, root / 'other', root, 7, 20, cameras)
            with self.assertRaisesRegex(ValueError, 'cameras do not match'):
                reuse_colmap_initialization(model, root / 'other', root, 7, 20, {'cam-1': cameras['cam-1']})

    @patch('dynamic4d.colmap_export.triangulate_fixed_poses')
    def test_single_frame_exports_upstream_3dgs_colmap_and_ply_normals(self, triangulate):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            frame = self.session(root).frames[1]
            dataset = root / 'dataset.json'
            write_json(dataset, {'cameraIds': list(frame.images), 'frames': [{'frameIndex': 8, 'views': [
                {'cameraId': camera_id, 'image': str(image)} for camera_id, image in frame.images.items()]}]})

            def cloud(colmap, output, *_):
                xyz = np.array([[0, 0, 2]], np.float32)
                rgb = np.array([[125, 100, 90]], np.uint8)
                _write_point_cloud_ply(colmap / 'sparse/0/points3D.ply', xyz, rgb)
                np.savez(output / 'init_pt_cld.npz', data=np.concatenate([xyz, rgb / 255.], axis=1))
                return {'quality': {'trainingRecommended': True}, 'backend': 'pycolmap/fixed-pose-triangulation', 'pointCount': 1}

            triangulate.side_effect = cloud
            report = export_official_4dgs_dataset(dataset, self.cameras(), root / 'out', {'trainingModel': '3dgs', 'frameIndex': 8, 'downscale': 1})
            self.assertEqual(report['frameCount'], 1)
            colmap = Path(report['colmapRoot'])
            self.assertEqual(len(list((colmap / 'images').glob('*.jpg'))), 3)
            self.assertTrue(all(image.name.startswith('f000008_') for image in (colmap / 'images').glob('*.jpg')))
            self.assertIn(b'property float nx', (colmap / 'sparse/0/points3D.ply').read_bytes())
            with self.assertRaises(ValueError):
                export_official_4dgs_dataset(dataset, self.cameras(), root / 'invalid', {})

    @patch('dynamic4d.splat_generation.subprocess.Popen')
    def test_official_3dgs_command_and_output_discovery(self, popen):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            final = root / 'training/model/point_cloud/iteration_30000/point_cloud.ply'
            final.parent.mkdir(parents=True)
            self.gaussian_ply(final)
            process = MagicMock(stdout=iter(['Training progress: 100%\n', '[ITER 30000] Evaluating train: L1 0.02 PSNR 32.1\n']))
            process.wait.return_value = 0
            popen.return_value = process
            result = train_official_3dgs({'colmapRoot': str(root / 'colmap'), 'canonicalFrameIndex': 8}, root / 'training',
                                        {'repositoryPath': str(root / 'official-repo'), 'pythonExecutable': 'official-python'})
            command = popen.call_args.args[0]
            self.assertEqual(command[:2], ['official-python', str((root / 'official-repo/train.py').resolve())])
            self.assertEqual(command[command.index('-s') + 1], str(root / 'colmap'))
            self.assertEqual(result['frameIndex'], 8)
            self.assertEqual(result['canonicalPly'], str(final.resolve()))
            self.assertTrue((root / 'training/3dgs-report.json').is_file())
            self.assertTrue(result['quality']['checksPassed'])

    def gaussian_ply(self, path, *, count=8, opacity=0.7):
        cloud = {'means': np.tile([0., 0., 2.], (count, 1)), 'scales': np.full((count, 3), -3.),
                 'quats': np.tile([1., 0., 0., 0.], (count, 1)), 'sh0': np.zeros((count, 1, 3)),
                 'opacities': np.full(count, np.log(opacity / (1 - opacity)))}
        _write_sampled_ply(path, cloud)

    def test_result_quality_rejects_empty_nonfinite_and_truncated_scenes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ply, log = root / 'scene.ply', root / 'training.log'
            log.write_text('[ITER 30000] Evaluating train: L1 0.02 PSNR 32.1\n')
            for count, opacity in [(0, 0.7), (8, float('nan')), (8, 0.01)]:
                with self.subTest(count=count, opacity=opacity):
                    self.gaussian_ply(ply, count=count, opacity=opacity)
                    self.assertFalse(assess_3dgs_result(ply, log, 30000)['checksPassed'])
            ply.write_bytes(b'ply\nformat binary_little_endian 1.0\n')
            self.assertFalse(assess_3dgs_result(ply, log, 30000)['checksPassed'])
            self.gaussian_ply(ply)
            for evaluation in ['', '[ITER 30000] Evaluating train: L1 nan PSNR nan\n',
                               '[ITER 30000] Evaluating train: L1 0.6 PSNR 3.84\n']:
                log.write_text(evaluation)
                self.assertFalse(assess_3dgs_result(ply, log, 30000)['checksPassed'])

    @patch('dynamic4d.splat_generation.subprocess.Popen')
    def test_successful_process_with_unlearned_scene_is_not_marked_complete(self, popen):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.gaussian_ply(root / 'model/point_cloud/iteration_30000/point_cloud.ply', opacity=0.01)
            process = MagicMock(stdout=iter(['[ITER 30000] Evaluating train: L1 0.61 PSNR 3.84\n']))
            process.wait.return_value = 0
            popen.return_value = process
            with self.assertRaisesRegex(RuntimeError, '3DGS result rejected'):
                train_official_3dgs({'colmapRoot': 'dataset', 'canonicalFrameIndex': 0}, root,
                                   {'repositoryPath': str(root), 'pythonExecutable': 'python'})
            self.assertFalse((root / '3dgs-report.json').exists())
            quality = json.loads((root / 'training-quality.json').read_text())
            self.assertEqual(quality['status'], 'rejected')
            self.assertEqual(quality['metrics']['visibleGaussianCount'], 0)


if __name__ == '__main__':
    unittest.main()
