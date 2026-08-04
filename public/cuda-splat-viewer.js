(function(){
  const clamp=(value,min,max)=>Math.max(min,Math.min(max,value));
  const normalize=value=>{const length=Math.hypot(...value)||1;return value.map(item=>item/length)};
  const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];

  class CudaSplatViewer{
    constructor(rootElement){
      this.rootElement=rootElement;
      this.image=document.createElement('img');
      this.image.className='cuda-render-frame';
      this.image.alt='Official 4DGaussians CUDA render';
      this.rootElement.appendChild(this.image);
      this.visible=false;
      this.count=0;
      this.center=[0,0,0];
      this.distance=3;
      this.initialDistance=3;
      this.yaw=0;
      this.pitch=0;
      this.fovY=55;
      this.requestSerial=0;
      this.objectUrl=null;
      this.bindControls();
    }

    bindControls(){
      let drag=null;
      this.image.onpointerdown=event=>{
        drag={x:event.clientX,y:event.clientY,yaw:this.yaw,pitch:this.pitch};
        this.image.setPointerCapture(event.pointerId);
      };
      this.image.onpointermove=event=>{
        if(!drag)return;
        this.yaw=drag.yaw-(event.clientX-drag.x)*0.006;
        this.pitch=clamp(drag.pitch+(event.clientY-drag.y)*0.006,-1.45,1.45);
        this.scheduleRender();
      };
      this.image.onpointerup=this.image.onpointercancel=()=>{drag=null};
      this.image.onwheel=event=>{
        event.preventDefault();
        this.distance=clamp(this.distance*Math.exp(event.deltaY*0.001),this.initialDistance*0.12,this.initialDistance*8);
        this.scheduleRender();
      };
    }

    cameraToWorld(){
      const cp=Math.cos(this.pitch);
      const position=[
        this.center[0]+this.distance*cp*Math.sin(this.yaw),
        this.center[1]+this.distance*Math.sin(this.pitch),
        this.center[2]+this.distance*cp*Math.cos(this.yaw)
      ];
      const forward=normalize(this.center.map((value,index)=>value-position[index]));
      let right=normalize(cross(forward,[0,-1,0]));
      if(Math.hypot(...right)<0.1)right=[1,0,0];
      const down=normalize(cross(forward,right));
      return [
        right[0],down[0],forward[0],position[0],
        right[1],down[1],forward[1],position[1],
        right[2],down[2],forward[2],position[2],
        0,0,0,1
      ];
    }

    async load(_url,options={}){
      const changed=this.run!==options.run||this.iterations!==options.iterations;
      this.run=options.run;
      this.iterations=options.iterations;
      this.time=options.time||0;
      if(changed){
        const response=await fetch(`/api/dynamic4d/cuda-info?run=${encodeURIComponent(this.run)}&iterations=${encodeURIComponent(this.iterations)}`);
        const info=await response.json();
        if(!response.ok)throw new Error(info.error||`CUDA renderer startup failed (${response.status})`);
        this.center=info.center;
        this.count=info.pointCount;
        const pose=info.defaultCameraToWorld;
        const offset=[pose[3]-this.center[0],pose[7]-this.center[1],pose[11]-this.center[2]];
        this.distance=this.initialDistance=Math.max(.25,info.defaultDistance||info.radius*2.2);
        this.yaw=Math.atan2(offset[0],offset[2]);
        this.pitch=Math.asin(clamp(offset[1]/this.distance,-1,1));
        this.initialYaw=this.yaw;
        this.initialPitch=this.pitch;
      }
      return await this.render();
    }

    scheduleRender(){
      clearTimeout(this.renderTimer);
      this.renderTimer=setTimeout(()=>this.render().catch(()=>{}),35);
    }

    async render(){
      const serial=++this.requestSerial;
      const rect=this.rootElement.getBoundingClientRect();
      const scale=Math.min(window.devicePixelRatio||1,1.5);
      const width=Math.max(320,Math.min(1600,Math.round(rect.width*scale)));
      const height=Math.max(180,Math.min(1000,Math.round(rect.height*scale)));
      const response=await fetch('/api/dynamic4d/cuda-render',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({run:this.run,iterations:this.iterations,time:this.time,
          cameraToWorld:this.cameraToWorld(),width,height,fovY:this.fovY,quality:92})
      });
      if(!response.ok){const error=await response.json().catch(()=>({}));throw new Error(error.error||`CUDA render failed (${response.status})`)}
      const blob=await response.blob();
      if(serial!==this.requestSerial)return false;
      const nextUrl=URL.createObjectURL(blob);
      this.image.src=nextUrl;
      if(this.objectUrl)URL.revokeObjectURL(this.objectUrl);
      this.objectUrl=nextUrl;
      return true;
    }

    reset(){this.distance=this.initialDistance;this.yaw=this.initialYaw||0;this.pitch=this.initialPitch||0;this.scheduleRender()}
    resize(){if(this.visible)this.scheduleRender()}
    setUpAxis(){}
    setVisible(visible){this.visible=visible;this.image.style.display=visible?'block':'none'}
  }
  window.CudaSplatViewer=CudaSplatViewer;
})();
