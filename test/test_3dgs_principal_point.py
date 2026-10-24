"""Integration checks for the installed upstream 3DGS principal-point patch.

Run with the 3DGS environment (CUDA is required for camera/rasterizer checks).
Set GAUSSIAN_SPLATTING_ROOT when upstream is installed outside third_party.
"""
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest

import numpy as np
from PIL import Image


class PrincipalPointTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = Path(os.environ.get("GAUSSIAN_SPLATTING_ROOT",
                    Path(__file__).resolve().parents[1] / "third_party/gaussian-splatting"))
        if not (root / "train.py").is_file() or importlib.util.find_spec("torch") is None:
            raise unittest.SkipTest("Run with the installed 3DGS environment")
        sys.path.insert(0, str(root))
        import torch
        from utils.graphics_utils import getProjectionMatrix, focal2fov
        cls.torch = torch
        cls.projection = staticmethod(getProjectionMatrix)
        cls.fov = staticmethod(focal2fov)

    def test_off_axis_projection_matches_pinhole_at_multiple_depths(self):
        torch = self.torch
        w, h, fx, fy, cx, cy = 160, 100, 110, 120, 61.25, 39.75
        points = torch.tensor([[0., 0., 1., 1.], [.2, -.1, 2., 1.], [-.3, .2, 4., 1.]])
        projection = self.projection(.01, 100., self.fov(fx, w), self.fov(fy, h), (cx/w, cy/h))
        clip = points @ projection.T
        pixels = (clip[:, :2] / clip[:, 3:4] + 1) * torch.tensor([w, h]) / 2
        expected = points[:, :2] / points[:, 2:3] * torch.tensor([fx, fy]) + torch.tensor([cx, cy])
        torch.testing.assert_close(pixels, expected, atol=1e-5, rtol=1e-6)

    def test_centered_and_synthetic_projection_remain_identical(self):
        args = (.01, 100., .9, .7)
        self.torch.testing.assert_close(self.projection(*args), self.projection(*args, (.5, .5)), rtol=0, atol=0)

    def test_loader_preserves_pinhole_and_simple_pinhole_centers_when_resized(self):
        if not self.torch.cuda.is_available():
            self.skipTest("CUDA required by upstream Camera")
        from scene.colmap_loader import Camera, Image as ColmapImage
        from scene.dataset_readers import readColmapCameras
        from utils.camera_utils import loadCam, camera_to_JSON
        with tempfile.TemporaryDirectory() as directory:
            Image.new("RGB", (160, 100)).save(Path(directory) / "view.png")
            extr = ColmapImage(1, np.array([1., 0, 0, 0]), np.array([.1, -.2, .3]), 1,
                               "view.png", np.empty((0, 2)), np.empty(0))
            for model, params in (("PINHOLE", [110., 120., 61.25, 39.75]),
                                  ("SIMPLE_PINHOLE", [110., 61.25, 39.75])):
                info = readColmapCameras({1: extr}, {1: Camera(1, model, 160, 100, np.array(params))},
                                         None, directory, "", [])[0]
                exported = camera_to_JSON(0, info)
                self.assertEqual((exported['cx'], exported['cy']), (61.25, 39.75))
                for factor in (1, 2, 3):
                    with self.subTest(model=model, factor=factor):
                        args = SimpleNamespace(resolution=1, data_device="cuda", train_test_exp=False)
                        camera = loadCam(args, 0, info, factor, False, False)
                        sx, sy = camera.image_width/160, camera.image_height/100
                        self.assertAlmostEqual(camera.cx, 61.25*sx)
                        self.assertAlmostEqual(camera.cy, 39.75*sy)
                        xyz = self.torch.tensor([[.2, -.1, 2., 1.]], device="cuda")
                        clip = xyz @ camera.full_proj_transform
                        pixels = (clip[:, :2]/clip[:, 3:4]+1) * self.torch.tensor(
                            [camera.image_width, camera.image_height], device="cuda")/2
                        xc = xyz[0, :3].cpu().numpy() + extr.tvec
                        fy = params[1] if model == 'PINHOLE' else params[0]
                        expected = (xc[:2]/xc[2]*[110., fy]+[61.25, 39.75])*[sx, sy]
                        np.testing.assert_allclose(pixels.cpu().numpy()[0], expected, atol=1e-5)

    def test_cuda_rasterizer_renders_and_differentiates_off_axis_center(self):
        torch = self.torch
        if not torch.cuda.is_available():
            self.skipTest("CUDA required by rasterizer")
        from diff_gaussian_rasterization import GaussianRasterizationSettings, GaussianRasterizer
        w, h, fx, fy, cx, cy = 160, 100, 110., 120., 61.25, 39.75
        proj = self.projection(.01, 100., self.fov(fx, w), self.fov(fy, h), (cx/w, cy/h)).T.cuda()
        options = dict(image_height=h, image_width=w, tanfovx=w/(2*fx), tanfovy=h/(2*fy),
                       bg=torch.zeros(3, device='cuda'), scale_modifier=1., viewmatrix=torch.eye(4, device='cuda'),
                       projmatrix=proj, sh_degree=0, campos=torch.zeros(3, device='cuda'), prefiltered=False, debug=False)
        if 'antialiasing' in GaussianRasterizationSettings._fields:
            options['antialiasing'] = False
        raster = GaussianRasterizer(raster_settings=GaussianRasterizationSettings(**options))
        xyz = torch.tensor([[0., 0., 2.]], device='cuda', requires_grad=True)
        output = raster(means3D=xyz, means2D=torch.zeros_like(xyz), shs=None,
                        colors_precomp=torch.ones(1, 3, device='cuda'), opacities=torch.ones(1, 1, device='cuda')*.8,
                        scales=torch.ones(1, 3, device='cuda')*.02,
                        rotations=torch.tensor([[1., 0, 0, 0]], device='cuda'), cov3D_precomp=None)[0][0]
        x = torch.arange(w, device='cuda')[None, :]
        y = torch.arange(h, device='cuda')[:, None]
        mx, my = (output*x).sum()/output.sum(), (output*y).sum()/output.sum()
        self.assertAlmostEqual(mx.item()+.5, cx, delta=.03)
        self.assertAlmostEqual(my.item()+.5, cy, delta=.03)
        mx.backward()
        self.assertTrue(torch.isfinite(xyz.grad).all())
        self.assertAlmostEqual(xyz.grad[0, 0].item(), fx/2, delta=2.)


if __name__ == '__main__':
    unittest.main()
