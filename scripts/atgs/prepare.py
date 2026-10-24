"""Copy calibrated images/poses into an isolated, resumable AT-GS dataset."""
import argparse
from pathlib import Path
import shutil
import numpy as np
from PIL import Image
from plyfile import PlyData, PlyElement
from scipy.spatial.transform import Rotation
from common import read, write, register, run_for, HERE

def capture_indices(session):
    capture=read(session/'frame-manifest.json')
    return [int(f.get('sequenceIndex',f.get('frameIndex'))) for f in capture.get('frames',capture.get('groups',[]))]

def covers_capture(dataset,session):
    meta=read(dataset/'train_meta.json'); indices=capture_indices(session)
    return len(meta['fn'])==len(indices) and all(row and all(int(Path(name).name.split('_',1)[0][1:])==index for name in row) for index,row in zip(indices,meta['fn']))

def find_prepared(session, explicit=None):
    if explicit:
        candidate = Path(explicit).resolve()
        if not (candidate/'train_meta.json').exists():
            raise ValueError('The prepared dataset must contain train_meta.json.')
        if not covers_capture(candidate,session):
            raise ValueError('The prepared dataset does not cover all capture timestamps in order.')
        return candidate
    search = session.parent.parent/'dynamic4d'
    candidates = []
    for config in search.glob('*/config.json'):
        cfg = read(config)
        origin = cfg.get('dynamicSession', '')
        if origin and Path(origin).resolve() == session:
            dataset = config.parent/'official-4dgs/dataset'
            if (dataset/'train_meta.json').exists() and covers_capture(dataset,session):
                candidates.append(dataset)
    if not candidates:
        raise ValueError('No matching prepared dataset found. Select a calibration profile or provide a prepared dataset path.')
    # Prefer all available frames/views, then the most recently prepared dataset.
    return max(candidates, key=lambda p: (sum(map(len, read(p/'train_meta.json')['fn'])), p.stat().st_mtime))

def prepare(session, run, dataset):
    marker = run/'manifest.json'
    if marker.exists():
        manifest = read(marker)
        if Path(manifest['source_capture']).resolve() != session:
            raise ValueError('The output folder belongs to another session.')
        print('Dataset already prepared: ' + str(run), flush=True)
        return
    meta = read(dataset/'train_meta.json')
    capture = read(session/'frame-manifest.json')
    source_indices=capture_indices(session)
    if len(source_indices)<2 or len(meta['fn'])!=len(source_indices):
        raise ValueError('AT-GS needs at least two complete timestamps from this capture.')
    if any(len(meta.get(key,[]))!=len(source_indices) for key in ('k','w2c')):
        raise ValueError('Prepared camera geometry does not cover every timestamp.')
    if not np.isfinite(float(capture.get('intervalNs',0))) or float(capture.get('intervalNs',0))<=0:
        raise ValueError('The capture manifest must contain a positive intervalNs.')
    for frame,names_at_time in enumerate(meta['fn']):
        if len(names_at_time)<3 or len(set(names_at_time))!=len(names_at_time) or len(meta['k'][frame])!=len(names_at_time) or len(meta['w2c'][frame])!=len(names_at_time):
            raise ValueError(f'Frame {frame} needs at least three distinct views with matching camera geometry.')
    names = sorted({Path(n.split('_',1)[1]).stem for row in meta['fn'] for n in row}, key=lambda x:int(x.split('-')[-1]))
    all_ids = {name:i+1 for i,name in enumerate(names)}
    initial = PlyData.read(dataset/'colmap/sparse/0/points3D.ply')['vertex'].data
    if not len(initial):
        raise ValueError('The initial point cloud is empty.')
    vertices = np.zeros(len(initial), dtype=[(k,'<f4') for k in ('x','y','z','nx','ny','nz')]+[(k,'u1') for k in ('red','green','blue')])
    for k in vertices.dtype.names:
        if k in initial.dtype.names:
            vertices[k] = initial[k]
    records = []
    for frame, filenames in enumerate(meta['fn']):
        frame_dir = run/'dataset'/f'frame_{frame}'
        for folder in ('images','masks','sparse/0'):
            (frame_dir/folder).mkdir(parents=True, exist_ok=True)
        camera_rows, image_rows, views = [], [], []
        for original,k,w2c in zip(filenames,meta['k'][frame],meta['w2c'][frame]):
            name = original.split('_',1)[1]
            camera = Path(name).stem
            uid = all_ids[camera]
            source = dataset/'ims'/original
            with Image.open(source) as im:
                if im.size != (meta['w'],meta['h']):
                    raise ValueError('Image dimensions do not match: '+str(source))
            shutil.copy2(source,frame_dir/'images'/name)
            k,w2c = np.array(k),np.array(w2c)
            if k.shape!=(3,3) or w2c.shape!=(4,4) or not np.isfinite(k).all() or not np.isfinite(w2c).all() or k[0,0]<=0 or k[1,1]<=0:
                raise ValueError('Invalid camera intrinsics or extrinsics')
            if not np.allclose(w2c[:3,:3].T@w2c[:3,:3],np.eye(3),atol=1e-5):
                raise ValueError('Invalid camera rotation')
            q = Rotation.from_matrix(w2c[:3,:3]).as_quat()[[3,0,1,2]]
            camera_rows.append(f'{uid} PINHOLE {meta["w"]} {meta["h"]} '+' '.join(format(x,'.17g') for x in [k[0,0],k[1,1],k[0,2],k[1,2]]))
            image_rows.append(f'{uid} '+' '.join(format(x,'.17g') for x in [*q,*w2c[:3,3]])+f' {uid} {name}\n')
            views.append({'camera':camera,'source_image':original})
        (frame_dir/'sparse/0/cameras.txt').write_text('# CAMERA_ID MODEL WIDTH HEIGHT PARAMS\n'+'\n'.join(camera_rows)+'\n')
        (frame_dir/'sparse/0/images.txt').write_text('# IMAGE_ID QW QX QY QZ TX TY TZ CAMERA_ID NAME\n'+'\n'.join(image_rows)+'\n')
        PlyData([PlyElement.describe(vertices,'vertex')],text=False,byte_order='<').write(frame_dir/'sparse/0/points3D.ply')
        records.append({'frame':frame,'source_frame':source_indices[frame],'views':views,'missing_cameras':sorted(set(names)-{v['camera'] for v in views})})
    config = read(HERE/'default-config.json')
    config.update(source_path=str(run/'dataset'),output_path=str(run/'output'),output_global_path=str(run/'metrics'),ntc_path=str(run/'ntc.pth'),frame_end=len(records))
    manifest = dict(source_capture=str(session),source_dataset=str(dataset),source_frame_start=source_indices[0],frame_count=len(records),fps=1e9/float(capture['intervalNs']),image_size=[meta['w'],meta['h']],camera_count=len(names),cameras=names,initial_points=len(vertices),mask_policy='SAM 2.1 athlete foreground',upright_quarter_turns=1,frames=records)
    write(run/'config.json',config)
    write(marker,manifest)
    register(session,run)
    print(f'Prepared {len(records)} frames, {sum(len(r["views"]) for r in records)} images, {len(vertices)} initial points.',flush=True)

if __name__ == '__main__':
    p=argparse.ArgumentParser(); p.add_argument('--session',required=True); p.add_argument('--run'); p.add_argument('--dataset')
    a=p.parse_args(); s=Path(a.session).resolve(); r=Path(a.run).resolve() if a.run else run_for(s)
    prepare(s,r,find_prepared(s,a.dataset))
