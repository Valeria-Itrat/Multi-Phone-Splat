"""Validate masks, resume completed stages, and keep machine-readable status."""
import argparse
from datetime import datetime
import hashlib
import os
from pathlib import Path
import subprocess
import time
import traceback
import numpy as np
from PIL import Image
from common import HERE, REPO, PYTHON, read, write

def fingerprint(run):
    digest=hashlib.sha256()
    for path in [run/'config.json',run/'manifest.json',run/'prompts.json']:
        digest.update(path.read_bytes())
    manifest=read(run/'manifest.json')
    report=read(run/'mask-report.json')
    prompt_hash=hashlib.sha256((run/'prompts.json').read_bytes()).hexdigest()
    if report.get('prompts_sha256',prompt_hash)!=prompt_hash:
        raise ValueError('SAM prompts changed. Regenerate the masks before training.')
    checked=0
    for frame in manifest['frames']:
        folder=run/'dataset'/f'frame_{frame["frame"]}'
        for view in frame['views']:
            mask=folder/'masks'/f'{view["camera"]}.png'
            a=np.asarray(Image.open(mask))
            if a.shape!=(manifest['image_size'][1],manifest['image_size'][0]) or not np.isin(a,[0,255]).all() or not a.any():
                raise ValueError('Invalid mask: '+str(mask))
            digest.update(mask.read_bytes()); checked+=1
            digest.update((folder/'images'/f'{view["camera"]}.jpg').read_bytes())
        for path in sorted((folder/'sparse/0').glob('*')):
            digest.update(path.read_bytes())
    return {'sha256':digest.hexdigest(),'verified_masks':checked}

def train(run):
    config=read(run/'config.json'); manifest=read(run/'manifest.json')
    if Path(config['output_path']).resolve()!=run/'output' or Path(config['ntc_path']).resolve()!=run/'ntc.pth':
        raise ValueError('Output and NTC paths must belong to this run.')
    signature=fingerprint(run)
    signature_path=run/'training-inputs.json'
    if signature_path.exists() and read(signature_path)!=signature:
        raise ValueError('Training inputs changed. Create a new run to keep results separate.')
    write(signature_path,signature)
    previous_status=read(run/'training-status.json') if (run/'training-status.json').exists() else {}
    expected=[run/'output'/f'frame_{i}'/'point_cloud'/f'iteration_{config["iterations"] if i==0 else config["iter_s1"]+config["iter_s2"]}'/'point_cloud.ply' for i in range(config['frame_end'])]
    if previous_status.get('status')=='trained' and all(path.is_file() for path in expected) and (run/'ntc.pth').exists():
        print(f'This run is already trained ({config["frame_end"]} frames). Open AT-GS Review to view it. Original timing is preserved.',flush=True)
        return
    # Runtime diagnostics do not change training inputs or checkpoint identity.
    runtime_options=read(run/'training-runtime-options.json') if (run/'training-runtime-options.json').exists() else {}
    if set(runtime_options)-{'cudaDiagnostics'} or not isinstance(runtime_options.get('cudaDiagnostics',False),bool):
        raise ValueError('Invalid training runtime options')
    training_env=os.environ.copy()
    if runtime_options.get('cudaDiagnostics'):
        training_env.update(CUDA_LAUNCH_BLOCKING='1',ATGS_CUDA_DIAGNOSTICS='1')
        print('CUDA diagnostic recovery mode enabled (slower synchronized rendering).',flush=True)
    logs=run/'logs'; logs.mkdir(exist_ok=True)
    started=time.time(); completed=[]
    status={'status':'running','pid':os.getpid(),'startedAt':datetime.now().astimezone().isoformat(),'completedStages':completed}
    status_path=run/'training-status.json'
    stages=[('static',HERE/'train_static.py',run/'config.json'),('warmup',HERE/'train_warmup.py',run/'warmup-config.json'),('dynamic',HERE/'train_dynamic.py',run/'config.json')]
    warmup=config.copy(); warmup['output_path']=str(run/'output/frame_0'); write(run/'warmup-config.json',warmup)
    try:
        for stage,script,cfg in stages:
            status.update(stage=stage,updatedAt=datetime.now().astimezone().isoformat()); write(status_path,status)
            marker=run/f'{stage}-complete.json'
            if stage=='static':
                done=(run/'output/frame_0/point_cloud'/f'iteration_{config["iterations"]}'/'point_cloud.ply').is_file()
            elif stage=='warmup':
                done=marker.exists() and (run/'ntc.pth').exists()
            else:
                done=all((run/'output'/f'frame_{i}'/'point_cloud'/f'iteration_{config["iter_s1"]+config["iter_s2"]}'/'point_cloud.ply').is_file() for i in range(1,config['frame_end']))
            tick=time.time()
            if not done:
                print(f'AT-GS: {stage}',flush=True)
                with (logs/f'{stage}-{int(tick)}.log').open('w',encoding='utf-8') as log:
                    status['logFile']=Path(log.name).name; write(status_path,status)
                    process=subprocess.Popen([str(PYTHON),'-u',str(script),'--config_path',str(cfg)],cwd=REPO,stdout=log,stderr=subprocess.STDOUT,env=training_env)
                    previous=-1
                    try:
                        while process.poll() is None:
                            time.sleep(1)
                            if stage=='dynamic':
                                count=len(list((run/'output').glob('frame_*/point_cloud/iteration_*/point_cloud.ply')))
                                if count!=previous:
                                    print(f'Completed frames: {count}/{config["frame_end"]}',flush=True)
                                    status.update(completedFrames=count,updatedAt=datetime.now().astimezone().isoformat());write(status_path,status);previous=count
                    except BaseException:
                        process.terminate();process.wait();raise
                if process.returncode:
                    raise RuntimeError(f'{stage} failed (exit code {process.returncode}). See {log.name}')
            result={'stage':stage,'seconds':time.time()-tick,'skipped':done}
            completed.append(result); write(marker,result)
        if not all(path.is_file() for path in expected) or not (run/'ntc.pth').is_file():
            raise RuntimeError('Training exited without all expected checkpoints. Review the stage logs before resuming.')
        status.update(status='trained',finishedAt=datetime.now().astimezone().isoformat(),seconds=time.time()-started,frameCount=manifest['frame_count']); write(status_path,status)
        print(f'Training complete: {manifest["frame_count"]} frames, {time.time()-started:.1f}s',flush=True)
    except BaseException as error:
        status.update(status='failed',error=str(error),updatedAt=datetime.now().astimezone().isoformat()); write(status_path,status)
        raise

if __name__=='__main__':
    p=argparse.ArgumentParser(); p.add_argument('--run',required=True); a=p.parse_args(); train(Path(a.run).resolve())
