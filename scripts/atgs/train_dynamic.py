"""Execute upstream AT-GS with missing-view-safe temporal normal supervision.

Only the in-memory training source is adapted; the upstream checkout stays
unchanged. A camera reappearing after a missing observation gets
RGB/mask/surface losses, without an invented temporal correspondence.
"""
import os
import sys
from common import REPO

def replace_once(source, old, new):
    if source.count(old)!=1:
        raise RuntimeError('AT-GS source changed; review the missing-view adapter.')
    return source.replace(old,new,1)

source=(REPO/'train.py').read_text()
source=replace_once(source, '        print(f"Error encountered: {e}.")', '        import traceback; traceback.print_exc()')
source=replace_once(source,"            grouped_views = defaultdict(list)","            args.warped_normals = {}\n            args.flow_bwd = {}\n            grouped_views = defaultdict(list)")
source=replace_once(source,"            for view in views:\n                image_shape", "            for view in views:\n                if view.image_name not in args.rgb_chw or view.image_name not in args.normals:\n                    print(f'Skipping temporal loss for reappearing view {view.image_name}', flush=True)\n                    continue\n                image_shape")
source=replace_once(source,"            if args.normals_rendered:\n                curv_rendered", "            if args.normals_rendered and viewpoint_cam.image_name in args.warped_normals:\n                curv_rendered")
source=replace_once(source,"                loss_n_coher = F.mse_loss(curv_rendered[mask_n>0], curv_warped[mask_n>0]) * args.l_coh", "                valid_normal = mask_n > 0\n                loss_n_coher = (F.mse_loss(curv_rendered[valid_normal], curv_warped[valid_normal]) * args.l_coh) if valid_normal.any() else normal.sum()*0")
source=replace_once(source,"            # loop through all training cams", "            args.rgb_chw = {}\n            args.normals = {}\n            # loop through all training cams")
if os.environ.get('ATGS_CUDA_DIAGNOSTICS') == '1':
    source=replace_once(source, '        render_pkg = render(viewpoint_cam, gaussians, pipe, background)', "        pipe.debug = True\n        for name, value in [('xyz', gaussians.get_xyz), ('scaling', gaussians.get_scaling), ('rotation', gaussians.get_rotation), ('opacity', gaussians.get_opacity)]:\n            if not torch.isfinite(value).all():\n                raise RuntimeError(f'Nonfinite {name} at iteration {iteration}, camera {viewpoint_cam.image_name}')\n        render_pkg = render(viewpoint_cam, gaussians, pipe, background)")
os.chdir(REPO); sys.path.insert(0,str(REPO))
from atomic_outputs import install
from scene import GaussianModel
# NTC emits half-precision quaternions. Normalize in float32 so the
# normalization epsilon remains representable for near-zero rotations.
import scene.gaussian_model as gaussian_model
_original_quaternion_multiply = gaussian_model.quaternion_multiply
def stable_quaternion_multiply(a, b):
    return _original_quaternion_multiply(a.float(), b.float())
gaussian_model.quaternion_multiply = stable_quaternion_multiply
install(GaussianModel)
exec(compile(source,str(REPO/'train.py'),'exec'),{'__name__':'__main__','__file__':str(REPO/'train.py')})
