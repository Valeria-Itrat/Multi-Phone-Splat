"""Prepare raw captures using the application's shared calibration exporter."""
import argparse
from pathlib import Path
from common import APP,read,write
import sys
sys.path.insert(0,str(APP))
from dynamic4d.io import CaptureSession,load_calibration
from dynamic4d.colmap_export import export_official_4dgs_dataset

def export(session,calibration,run,downscale):
    if calibration.is_dir():
        candidates=list(calibration.rglob('calibration-summary.json'))
        if len(candidates)!=1: raise ValueError('Specify the exact calibration-summary.json file.')
        calibration=candidates[0]
    output=(run/'calibrated').resolve()
    if not output.is_relative_to(run.resolve()): raise ValueError('Calibration output must stay inside the run folder.')
    provenance=run/'calibration-provenance.json'
    if output.exists() and not provenance.exists(): raise ValueError('The calibrated folder is not owned by this exporter. Create a new run.')
    if provenance.exists():
        old=read(provenance)
        if Path(old['session']).resolve()!=session or Path(old['calibration']).resolve()!=calibration:
            raise ValueError('The export belongs to another capture or calibration. Create a new run.')
    # The COLMAP helper rebuilds only its own scratch triangulation directory.
    for name in ('fixed-pose-triangulation','refined-pose-triangulation'):
        scratch=(output/'dataset/colmap'/name).resolve()
        if not scratch.is_relative_to(output): raise ValueError('COLMAP scratch directory is outside the run folder.')
    capture=CaptureSession.load(session); cameras=load_calibration(calibration)
    missing=set(capture.camera_ids)-set(cameras)
    if missing: raise ValueError(f'Calibration is missing cameras: {sorted(missing)}')
    # Exporter rectifies once, after resizing. Feed raw images here.
    records=[dict(frameIndex=frame.index,views=[dict(cameraId=c,image=str(p)) for c,p in frame.images.items()]) for frame in capture.frames]
    inputs=run/'calibrated-input.json'
    write(inputs,dict(cameraIds=list(capture.camera_ids),coordinateFrame=read(calibration).get('coordinateFrame'),frames=records))
    write(run/'calibration-provenance.json',dict(calibration=str(calibration),session=str(session),downscale=downscale))
    result=export_official_4dgs_dataset(inputs,cameras,run/'calibrated',dict(downscale=downscale,frameIndex=capture.frames[0].index,colmapPoseMode='fixed',minimumTriangulatedPoints=500))
    write(run/'calibrated-report.json',result)

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--session',required=True);p.add_argument('--calibration',required=True);p.add_argument('--run',required=True);p.add_argument('--downscale',type=int,default=3);a=p.parse_args();export(Path(a.session).resolve(),Path(a.calibration).resolve(),Path(a.run).resolve(),a.downscale)
