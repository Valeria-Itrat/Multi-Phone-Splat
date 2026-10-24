"""Native surface rasterization and camera controls, shared by the app viewer."""
from pathlib import Path
import argparse
import copy
import io
import json
import math
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from common import RUNTIME as ROOT
sys.path.insert(0, str(ROOT / 'AT-GS'))
os.chdir(ROOT / 'AT-GS')
import numpy as np
import torch
from PIL import Image
from scipy.spatial.transform import Rotation
from arguments import ModelParams, PipelineParams
from scene import Scene, GaussianModel
from gaussian_renderer import render
from utils.graphics_utils import getWorld2View2, getProjectionMatrix


class NativeViewer:
    def parameters(self, query):
        def number(key, default, lo, hi):
            value = float(query.get(key, [default])[0])
            if not math.isfinite(value) or not lo <= value <= hi:
                raise ValueError(f'Invalid {key}')
            return value
        frame = number('frame', 0, 0, len(self.models)-1)
        if not frame.is_integer():
            raise ValueError('Frame must be an integer')
        camera = query.get('camera', ['cam-5'])[0]
        if camera not in self.cameras:
            raise ValueError('Unknown camera')
        scale = number('quality', 1, 1, 2)
        if scale not in (1, 2):
            raise ValueError('Invalid quality')
        return {
            'frame': int(frame), 'camera': camera,
            'yaw': number('yaw', 0, -360, 360), 'pitch': number('pitch', 0, -89, 89),
            'zoom': number('zoom', 1, .1, 8),
            'panx': number('panx', 0, -20, 20), 'pany': number('pany', 0, -20, 20),
            'crop': bool(number('crop', 0, 0, 1)), 'quality': scale,
        }

    def camera_for(self, p):
        source = self.cameras[p['camera']]
        camera = copy.copy(source)
        r = np.asarray(source.R, dtype=np.float64)
        center = -r @ np.asarray(source.T, dtype=np.float64)
        yaw = Rotation.from_rotvec(r[:, 1] * math.radians(p['yaw'])).as_matrix()
        pitch = Rotation.from_rotvec(r[:, 0] * math.radians(p['pitch'])).as_matrix()
        delta = yaw @ pitch
        shifted_target = self.target + r[:, 0] * p['panx'] + r[:, 1] * p['pany']
        center = shifted_target + delta @ (center-self.target) * p['zoom']
        camera.R = delta @ r
        camera.T = -camera.R.T @ center
        camera.image_width = int(source.image_width * p['quality'])
        camera.image_height = int(source.image_height * p['quality'])
        camera.world_view_transform = torch.tensor(getWorld2View2(camera.R, camera.T)).T.cuda()
        camera.projection_matrix = getProjectionMatrix(camera.znear, camera.zfar, camera.FoVx,
            camera.FoVy, camera.image_width, camera.image_height, camera.prcppoint).T.cuda()
        camera.full_proj_transform = camera.world_view_transform @ camera.projection_matrix
        camera.camera_center = camera.world_view_transform.inverse()[3, :3]
        return camera

    @torch.no_grad()
    def pixels(self, p):
        camera = self.camera_for(p)
        model = (self.cropped if p['crop'] else self.models)[p['frame']]
        result = render(camera, model, self.pipe, self.background)['render']
        if not torch.isfinite(result).all():
            raise RuntimeError('Native render returned nonfinite pixels')
        pixels = (result.clamp(0, 1).permute(1, 2, 0).cpu().numpy()*255).round().astype(np.uint8)
        return pixels

    def image(self, p, lossless=False):
        with self.lock:
            start = time.perf_counter()
            pixels = self.pixels(p)
            out = io.BytesIO()
            Image.fromarray(pixels).save(out, format='PNG' if lossless else 'JPEG', quality=90)
            return out.getvalue(), (time.perf_counter()-start)*1000

