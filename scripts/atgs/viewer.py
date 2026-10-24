"""Native AT-GS renderer for arbitrary isolated runs, with a bounded GPU cache."""
import argparse
from collections import OrderedDict
import copy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import threading
from urllib.parse import parse_qs, urlsplit
from common import HERE, RUNTIME, read, write
sys.path.insert(0,str(RUNTIME))
from native_renderer import NativeViewer, ModelParams, PipelineParams, GaussianModel, Scene, torch, np

class Models:
    def __init__(self, viewer, cropped=False): self.viewer,self.cropped=viewer,cropped
    def __len__(self): return len(self.viewer.paths)
    def __getitem__(self,index): return self.viewer.load(index)[int(self.cropped)]

def vertex_count(path):
    with path.open('rb') as file:
        for _ in range(100):
            line=file.readline().decode('ascii').strip()
            if line.startswith('element vertex '): return int(line.split()[-1])
    raise ValueError('Invalid PLY: '+str(path))

class Viewer(NativeViewer):
    def __init__(self,run,limit_frames=None):
        self.run=run; self.lock=threading.Lock(); cfg=read(run/'config.json'); self.manifest=read(run/'manifest.json')
        parser=argparse.ArgumentParser(); lp,pp=ModelParams(parser),PipelineParams(parser); args=parser.parse_args([])
        for k,v in cfg.items(): setattr(args,k,v)
        args.source_path=str(run/'dataset/frame_0'); args.model_path=str(run/'output/frame_0'); args.output_path=args.model_path
        self.base=GaussianModel(lp.extract(args)); scene=Scene(lp.extract(args),self.base,load_iteration=-1,shuffle=False)
        self.extent=scene.cameras_extent; self.cameras={c.image_name:c for c in scene.getTrainCameras()}; self.pipe=pp.extract(args)
        missing=set(self.manifest['cameras'])-set(self.cameras)
        for record in self.manifest['frames'][1:]:
            if not missing: break
            if missing.intersection(v['camera'] for v in record['views']):
                args.source_path=str(run/'dataset'/f'frame_{record["frame"]}')
                extra=Scene(lp.extract(args),GaussianModel(lp.extract(args)),load_iteration=-1,shuffle=False)
                self.cameras.update({c.image_name:c for c in extra.getTrainCameras() if c.image_name in missing})
                missing=set(self.manifest['cameras'])-set(self.cameras)
                del extra
        if missing: raise ValueError('Missing camera poses: '+str(sorted(missing)))
        assert self.base.config[0].item()==1
        self.background=torch.zeros(3,device='cuda'); self.paths=[]; self.cache=OrderedDict(); self.crop_inv=None
        for frame in range(min(cfg['frame_end'],limit_frames or cfg['frame_end'])):
            candidates=list((run/'output'/f'frame_{frame}'/'point_cloud').glob('iteration_*/point_cloud.ply'))
            if not candidates: raise ValueError(f'Missing checkpoint for frame {frame}.')
            self.paths.append(max(candidates,key=lambda p:int(p.parent.name.split('_')[-1])))
        xyz=self.base.get_xyz.detach().cpu().numpy(); opacity=self.base.get_opacity.detach().cpu().numpy().ravel(); visible=xyz[opacity>.1]
        if len(visible)<10: visible=xyz
        low,high=np.quantile(visible,[.02,.98],axis=0); self.target=(low+high)/2; self.scene_scale=max(float((high-low).max()),.1)
        crop_path=run/'crop-box.json'
        if crop_path.exists():
            crop=read(crop_path)
            if crop.get('coordinateSpace')!='ply' or crop.get('version')!=1: raise ValueError('Incompatible crop: expected coordinateSpace=ply and version=1.')
            box=np.array(crop['boxToModel']).reshape(4,4,order='F'); self.target=box[:3,3]; self.scene_scale=float(np.linalg.norm(box[:3,:3],axis=0).max()); self.crop_inv=torch.tensor(np.linalg.inv(box),dtype=torch.float32,device='cuda')
        self.cache[0]=self.crop(self.base); self.models=Models(self); self.cropped=Models(self,True)
        cameras=sorted(self.cameras,key=lambda k:int(k.split('-')[-1])); default='cam-3' if 'cam-3' in cameras else cameras[0]
        self.meta=dict(renderer='AT-GS native surface rasterizer',session=Path(self.manifest['source_capture']).name,frameCount=len(self.paths),sourceStart=self.manifest['source_frame_start'],fps=self.manifest['fps'],cameras=cameras,defaultCamera=default,sceneScale=self.scene_scale,counts=[vertex_count(p) for p in self.paths],croppedCounts=[None]*len(self.paths),hasCrop=self.crop_inv is not None,imageSize=self.manifest['image_size'],turns=self.manifest.get('upright_quarter_turns',1),gpu=torch.cuda.get_device_name(0))
        self.meta['run']=str(run)
        self.meta['sourceFrames']=[f['source_frame'] for f in self.manifest['frames'][:len(self.paths)]]

    def crop(self,model):
        if self.crop_inv is None: return model,model
        local=model.get_xyz@self.crop_inv[:3,:3].T+self.crop_inv[:3,3]; mask=(local.abs()<=.5+1e-8).all(dim=1); cut=copy.copy(model)
        for key in ('_xyz','_features_dc','_features_rest','_opacity','_scaling','_rotation'): setattr(cut,key,getattr(model,key)[mask].contiguous())
        return model,cut

    @torch.no_grad()
    def load(self,index):
        if index in self.cache:
            self.cache.move_to_end(index); return self.cache[index]
        model=copy.copy(self.base); model.load_ply(str(self.paths[index]),self.extent); pair=self.crop(model); self.cache[index]=pair
        while len(self.cache)>3: self.cache.popitem(last=False)
        return pair

    def parameters(self,query):
        query=dict(query); query.setdefault('camera',[self.meta['defaultCamera']]); return super().parameters(query)

def main():
    parser=argparse.ArgumentParser(); parser.add_argument('--run',required=True); parser.add_argument('--port',type=int,default=8772); parser.add_argument('--limit-frames',type=int); parser.add_argument('--launch-id'); parser.add_argument('--status-path',required=True); args=parser.parse_args()
    run=Path(args.run).resolve(); torch.set_num_threads(4); viewer=Viewer(run,args.limit_frames)
    status_path=Path(args.status_path)
    class Handler(BaseHTTPRequestHandler):
        def send(self,data,mime,status=200,extra=None):
            self.send_response(status); self.send_header('Content-Type',mime); self.send_header('Content-Length',str(len(data))); self.send_header('Cache-Control','no-store'); self.send_header('X-Content-Type-Options','nosniff')
            for k,v in (extra or {}).items(): self.send_header(k,str(v))
            self.end_headers(); self.wfile.write(data)
        def do_GET(self):
            if self.headers.get('Host') not in (f'127.0.0.1:{args.port}',f'localhost:{args.port}'): return self.send(b'Invalid host','text/plain',403)
            url=urlsplit(self.path)
            try:
                if url.path=='/': self.send((HERE.parent.parent/'public/atgs-viewer.html').read_bytes(),'text/html; charset=utf-8')
                elif url.path=='/api/meta': self.send(json.dumps(viewer.meta).encode(),'application/json')
                elif url.path=='/api/render':
                    query=parse_qs(url.query); p=viewer.parameters(query); png=query.get('format',[''])[0]=='png'; data,ms=viewer.image(p,png)
                    with viewer.lock: count=len(viewer.load(p['frame'])[int(p['crop'])].get_xyz)
                    self.send(data,'image/png' if png else 'image/jpeg',extra={'X-Render-Ms':f'{ms:.1f}','X-Surfel-Count':count})
                else: self.send(b'Not found','text/plain',404)
            except (BrokenPipeError,ConnectionResetError): pass
            except Exception as error:
                import traceback; traceback.print_exc(); self.send(json.dumps({'error':str(error)}).encode(),'application/json',500)
        def log_message(self,fmt,*values):
            if '/api/render' not in str(values): super().log_message(fmt,*values)
    server=ThreadingHTTPServer(('127.0.0.1',args.port),Handler)
    write(status_path,dict(status='ready',pid=os.getpid(),url=f'http://127.0.0.1:{args.port}/',run=str(run),frames=viewer.meta['frameCount'],launchId=args.launch_id))
    print(f'Viewer ready: http://127.0.0.1:{args.port}/',flush=True)
    try: server.serve_forever()
    finally: server.server_close(); write(status_path,dict(status='stopped',pid=os.getpid()))

if __name__=='__main__': main()
