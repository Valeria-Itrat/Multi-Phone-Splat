"""SAM 2.1 per-camera video tracking with persistent foreground prompts."""
import argparse
import gc
import hashlib
import sys
import time
from pathlib import Path
from common import SAM, read, write
sys.path[:0]=[str(SAM/'python-packages'),str(SAM/'sam2')]
import numpy as np
from PIL import Image, ImageDraw
import torch
from sam2.build_sam import build_sam2_video_predictor

def upright(path, turns):
    im=Image.open(path).convert('RGB')
    return im.rotate(-90*turns,expand=True)

def generate(run,preview=False,cameras=None):
    manifest=read(run/'manifest.json')
    prompts=read(run/'prompts.json')
    turns=prompts['turns']; torch.manual_seed(0)
    torch.backends.cuda.matmul.allow_tf32=True; torch.backends.cudnn.allow_tf32=True
    model=build_sam2_video_predictor('configs/sam2.1/sam2.1_hiera_l.yaml',str(SAM/'sam2.1_hiera_large.pt'),hydra_overrides_extra=['++model.fill_hole_area=0','++model.sam_mask_decoder_extra_args.dynamic_multimask_via_stability=true','++model.sam_mask_decoder_extra_args.dynamic_multimask_stability_delta=0.05','++model.sam_mask_decoder_extra_args.dynamic_multimask_stability_thresh=0.98','++model.binarize_mask_from_pts_for_mem_enc=true'],apply_postprocessing=False)
    records=[]; started=time.time()
    with torch.inference_mode(),torch.autocast('cuda',dtype=torch.bfloat16):
        for camera in cameras or manifest['cameras']:
            frames=[r['frame'] for r in manifest['frames'] if any(v['camera']==camera for v in r['views'])]
            if preview: frames=frames[:1]
            inputs=run/('sam-preview-inputs' if preview else 'sam-inputs')/camera; inputs.mkdir(parents=True,exist_ok=True)
            for idx,frame in enumerate(frames):
                target=inputs/f'{idx:05d}.jpg'
                upright(run/'dataset'/f'frame_{frame}'/'images'/f'{camera}.jpg',turns).save(target,quality=100,subsampling=0)
            write(inputs/'source-frames.json',frames)
            state=model.init_state(str(inputs),offload_video_to_cpu=True)
            primary=prompts['cameras'][camera]
            # Track requested scene components separately, then supervise their
            # union. A single box can otherwise collapse to just one object.
            objects=primary.get('objects') or [primary]
            for object_id,component in enumerate(objects,1):
                for prompt in [component]+component.get('corrections',[]):
                    if prompt.get('frame',frames[0]) not in frames: continue
                    pos,neg=prompt.get('positive',[]),prompt.get('negative',[])
                    model.add_new_points_or_box(state,frames.index(prompt.get('frame',frames[0])),object_id,points=np.array(pos+neg,np.float32) if pos+neg else None,labels=np.array([1]*len(pos)+[0]*len(neg),np.int32) if pos+neg else None,box=prompt.get('box'))
            previous=None
            for idx,ids,logits in model.propagate_in_video(state):
                frame=frames[idx]; component_masks=logits[:,0].float().cpu().numpy()>0; mask=component_masks.any(axis=0)
                if not mask.any(): raise RuntimeError(f'Empty mask: {camera}, frame {frame}')
                output=run/('mask-preview' if preview else 'dataset')/f'frame_{frame}'/'masks'; output.mkdir(parents=True,exist_ok=True)
                Image.fromarray(mask.astype('uint8')*255).rotate(90*turns,expand=True).save(output/f'{camera}.png')
                rgb=np.asarray(upright(run/'dataset'/f'frame_{frame}'/'images'/f'{camera}.jpg',turns)).copy()
                tint=rgb.copy(); tint[mask]=(rgb[mask]*.55+np.array([40,210,160])*.45).astype('uint8')
                cut=rgb.copy(); cut[~mask]=25
                panel=Image.new('RGB',(rgb.shape[1]*3,rgb.shape[0]+25),(25,25,25)); panel.paste(Image.fromarray(rgb),(0,25)); panel.paste(Image.fromarray(tint),(rgb.shape[1],25)); panel.paste(Image.fromarray(cut),(rgb.shape[1]*2,25)); ImageDraw.Draw(panel).text((8,5),f'{camera} | frame {frame} | original / SAM / cutout',fill='white')
                review=run/('mask-preview' if preview else 'mask-review'); review.mkdir(exist_ok=True); panel.save(review/f'{camera}-f{frame:03d}.jpg',quality=88)
                overlap=None if previous is None else float((mask&previous).sum()/max(1,(mask|previous).sum()))
                component_pixels={objects[int(object_id)-1].get('name',str(object_id)):int(component.sum()) for object_id,component in zip(ids,component_masks)}
                records.append(dict(camera=camera,frame=frame,pixels=int(mask.sum()),fraction=float(mask.mean()),previous_iou=overlap,objects=component_pixels)); previous=mask
            model.reset_state(state); del state; gc.collect(); torch.cuda.empty_cache()
            print(f'SAM {camera}: {len(frames)} masks, {time.time()-started:.1f}s elapsed',flush=True)
    write(run/('mask-preview-report.json' if preview else 'mask-report.json'),dict(model='SAM 2.1 Hiera Large',seconds=time.time()-started,prompts_sha256=hashlib.sha256((run/'prompts.json').read_bytes()).hexdigest(),records=records))

if __name__=='__main__':
    p=argparse.ArgumentParser(); p.add_argument('--run',required=True); p.add_argument('--preview',action='store_true'); p.add_argument('--cameras',nargs='+'); a=p.parse_args(); generate(Path(a.run).resolve(),a.preview,a.cameras)
