(function(){
  const UP_VECTORS={
    '+X':[1,0,0],'-X':[-1,0,0],'+Y':[0,1,0],
    '-Y':[0,-1,0],'+Z':[0,0,1],'-Z':[0,0,-1]
  };

  class SplatViewer{
    constructor(rootElement,options={}){
      this.rootElement=rootElement;
      this.count=0;
      this.currentUrl=null;
      this.loading=false;
      this.loadingPromise=null;
      this.requestSerial=0;
      this.sceneKey=null;
      this.viewSide=1;
      this.upAxis='-Y';
      this.viewer=null;
      this.THREE=null;
      this.GaussianSplats3D=null;
      this.initializePromise=null;
      this.started=false;
      this.prefetchedUrls=new Map();
      this.prefetchLimit=Math.max(2,Number(options.prefetchLimit)||10);
      this.transitionMs=Math.max(80,Number(options.transitionMs)||120);
      this.opacityBoost=1;
    }

    async initialize(){
      if(this.viewer)return this.viewer;
      if(!this.initializePromise){
        this.initializePromise=Promise.all([
          import('three'),
          import('/vendor/gaussian-splats-3d.module.js')
        ]).then(([THREE,GaussianSplats3D])=>{
          this.THREE=THREE;
          this.GaussianSplats3D=GaussianSplats3D;
          this.viewer=new GaussianSplats3D.Viewer({
            rootElement:this.rootElement,
            cameraUp:UP_VECTORS[this.upAxis],
            initialCameraPosition:[0,0,5],
            initialCameraLookAt:[0,0,0],
            sharedMemoryForWorkers:false,
            gpuAcceleratedSort:false,
            halfPrecisionCovariancesOnGPU:false,
            // Official 4DGaussians exports 45 f_rest coefficients (SH degree 3).
            // This web renderer supports degree 2, so use its highest fidelity
            // mode instead of flattening every Gaussian to its DC color.
            sphericalHarmonicsDegree:2,
            sceneRevealMode:GaussianSplats3D.SceneRevealMode.Instant,
            renderMode:GaussianSplats3D.RenderMode.Always,
            dynamicScene:true,
            enableOptionalEffects:true,
            antialiased:false
          });
          return this.viewer;
        }).catch(error=>{
          this.initializePromise=null;
          throw new Error(`Gaussian viewer initialization failed: ${error.message}`);
        });
      }
      return this.initializePromise;
    }

    async load(url,options={}){
      if(url===this.currentUrl&&this.count)return true;
      const nextSceneKey=options.sceneKey||url;
      const preserveView=this.sceneKey===nextSceneKey;
      this.viewSide=options.viewSide===-1?-1:1;
      const request=++this.requestSerial;
      if(this.loadingPromise){
        try{await this.loadingPromise}catch{}
        if(request!==this.requestSerial)return false;
        if(url===this.currentUrl&&this.count)return true;
      }
      this.loading=true;
      const operation=this.loadScene(url,request,preserveView,nextSceneKey,options);
      this.loadingPromise=operation;
      try{return await operation}
      finally{
        if(this.loadingPromise===operation)this.loadingPromise=null;
        this.loading=false;
      }
    }

    async loadScene(url,request,preserveView,nextSceneKey,options){
      await this.initialize();
      if(request!==this.requestSerial)return false;
      const bufferedUrl=await this.bufferedUrl(url);
      if(request!==this.requestSerial)return false;
      const hadScene=this.viewer.getSceneCount()>0;
      if(hadScene&&!preserveView)await this.viewer.removeSplatScenes([0],false);
      // Keep the previous time sample visible while the next PLY is decoded and
      // uploaded, but only within one timeline. Switching checkpoints releases
      // the previous model first so two large reconstructions never share VRAM.
      await this.viewer.addSplatScene(bufferedUrl,{
        format:this.GaussianSplats3D.SceneFormat.Ply,
        progressiveLoad:false,
        showLoadingUI:false,
        splatAlphaRemovalThreshold:5,
        position:options.transform?.position||[0,0,0],
        rotation:options.transform?.rotation||[0,0,0,1],
        scale:options.transform?.scale||[1,1,1]
      });
      this.ensureOpacityBoostShader();
      this.setDensity(this.density||1);
      this.setOpacityBoost(this.opacityBoost);
      if(request!==this.requestSerial)return false;
      if(hadScene&&preserveView){
        const oldScene=this.viewer.splatMesh.getScene(0);
        const newScene=this.viewer.splatMesh.getScene(1);
        if(oldScene&&newScene){
          newScene.opacity=0;
          const started=performance.now();
          await new Promise(resolve=>{
            const fade=now=>{
              const amount=Math.min(1,(now-started)/this.transitionMs);
              // Equal-power blending keeps the volumetric field dense through
              // the transition instead of making both samples look ghostly.
              oldScene.opacity=Math.sqrt(1-amount);
              newScene.opacity=Math.sqrt(amount);
              if(amount<1)requestAnimationFrame(fade);else resolve();
            };
            requestAnimationFrame(fade);
          });
        }
        await this.viewer.removeSplatScenes([0],false);
      }
      // Removing the previous scene rebuilds the splat material, so custom
      // alpha-density uniforms must be installed again after every temporal swap.
      this.ensureOpacityBoostShader();
      this.setDensity(this.density||1);
      this.setOpacityBoost(this.opacityBoost);
      this.currentUrl=url;
      this.sceneKey=nextSceneKey;
      this.count=this.viewer.splatMesh.getSplatCount();
      if(Array.isArray(options.canonicalCenter)&&Number.isFinite(options.canonicalExtent)){
        this.frameCenter=new this.THREE.Vector3(...options.canonicalCenter);
        this.frameDistance=Math.max(.5,options.canonicalExtent)*1.7;
      }else this.frameScene();
      if(!this.started){
        this.viewer.start();
        this.started=true;
      }
      if(!hadScene||!preserveView)this.reset();
      return true;
    }

    setUpAxis(axis){
      this.upAxis=UP_VECTORS[axis]?axis:'-Y';
      if(!this.viewer)return;
      const up=UP_VECTORS[this.upAxis];
      this.viewer.cameraUp.fromArray(up);
      this.viewer.camera.up.fromArray(up);
      if(this.viewer.controls){
        this.viewer.controls.object.up.fromArray(up);
        this.viewer.controls.update();
      }
      this.reset();
    }

    setDensity(value=1){
      const density=Math.max(.75,Math.min(3,Number(value)||1));
      this.density=density;
      if(this.viewer?.splatMesh)this.viewer.splatMesh.setSplatScale(density);
    }

    setOpacityBoost(value=1){
      this.opacityBoost=Math.max(1,Math.min(4,Number(value)||1));
      const uniform=this.viewer?.splatMesh?.material?.uniforms?.opacityBoost;
      if(uniform)uniform.value=this.opacityBoost;
    }

    ensureOpacityBoostShader(){
      const material=this.viewer?.splatMesh?.material;
      if(!material)return;
      const opacityLine='float opacity = exp(-0.5 * A) * vColor.a;';
      const boostedLine='float opacity = exp(-0.5 * A) * vColor.a * opacityBoost;';
      if(!material.fragmentShader?.includes(boostedLine)){
        if(!material.fragmentShader?.includes(opacityLine))return;
        material.fragmentShader=material.fragmentShader
          .replace('void main () {','uniform float opacityBoost;\nvoid main () {')
          .replace(opacityLine,boostedLine);
        material.needsUpdate=true;
      }
      if(!material.uniforms.opacityBoost)material.uniforms.opacityBoost={value:this.opacityBoost};
    }

    reset(){
      if(!this.viewer)return;
      const center=this.frameCenter||new this.THREE.Vector3(0,0,0);
      const distance=this.frameDistance||5;
      const up=new this.THREE.Vector3(...UP_VECTORS[this.upAxis]);
      const view=Math.abs(up.z)>0.9
        ? new this.THREE.Vector3(0,this.viewSide,0)
        : new this.THREE.Vector3(0,0,this.viewSide);
      this.viewer.camera.position.copy(center).addScaledVector(view,distance);
      this.viewer.camera.up.copy(up);
      if(this.viewer.controls){
        this.viewer.controls.target.copy(center);
        this.viewer.controls.object.up.copy(up);
        this.viewer.controls.update();
      }else{
        this.viewer.camera.lookAt(center);
      }
    }

    frameScene(){
      const mesh=this.viewer.splatMesh;
      const count=mesh.getSplatCount();
      if(!count)return;
      const sampleCount=Math.min(20000,count);
      const step=Math.max(1,Math.floor(count/sampleCount));
      const coordinates=[[],[],[]];
      const center=new this.THREE.Vector3();
      for(let index=0;index<count;index+=step){
        mesh.getSplatCenter(index,center,true);
        coordinates[0].push(center.x);
        coordinates[1].push(center.y);
        coordinates[2].push(center.z);
      }
      for(const values of coordinates)values.sort((left,right)=>left-right);
      const lowIndex=Math.floor(coordinates[0].length*0.01);
      const highIndex=Math.max(lowIndex,Math.ceil(coordinates[0].length*0.99)-1);
      const low=coordinates.map(values=>values[lowIndex]);
      const high=coordinates.map(values=>values[highIndex]);
      this.frameCenter=new this.THREE.Vector3(
        (low[0]+high[0])/2,
        (low[1]+high[1])/2,
        (low[2]+high[2])/2
      );
      const extent=Math.max(high[0]-low[0],high[1]-low[1],high[2]-low[2],0.5);
      this.frameDistance=extent*1.7;
      this.viewer.camera.near=Math.max(0.001,extent/1000);
      this.viewer.camera.far=Math.max(1000,extent*100);
      this.viewer.camera.updateProjectionMatrix();
    }

    resize(){
      if(this.viewer)this.viewer.updateSplatMesh();
    }

    setVisible(visible){
      if(this.viewer?.renderer?.domElement)this.viewer.renderer.domElement.style.display=visible?'block':'none';
    }

    prefetch(url){
      if(!url||this.prefetchedUrls.has(url))return this.prefetchedUrls.get(url)?.promise;
      const entry={objectUrl:null,promise:null,cancelled:false};
      entry.promise=fetch(url,{cache:'force-cache'}).then(response=>{
        if(!response.ok)throw new Error(`PLY prefetch failed (${response.status})`);
        return response.arrayBuffer();
      }).then(buffer=>{
        if(entry.cancelled)return url;
        entry.objectUrl=URL.createObjectURL(new Blob([buffer],{type:'application/octet-stream'}));
        this.trimPrefetch();
        return entry.objectUrl;
      }).catch(()=>{
        this.prefetchedUrls.delete(url);
        return url;
      });
      this.prefetchedUrls.set(url,entry);
      this.trimPrefetch();
      return entry.promise;
    }

    async bufferedUrl(url){
      const entry=this.prefetchedUrls.get(url);
      if(!entry)return url;
      // Refresh insertion order so the frame being displayed is not evicted.
      this.prefetchedUrls.delete(url);
      this.prefetchedUrls.set(url,entry);
      try{return entry.objectUrl||await entry.promise}catch{return url}
    }

    trimPrefetch(){
      while(this.prefetchedUrls.size>this.prefetchLimit){
        const [url,entry]=this.prefetchedUrls.entries().next().value;
        this.prefetchedUrls.delete(url);
        entry.cancelled=true;
        if(entry.objectUrl)URL.revokeObjectURL(entry.objectUrl);
      }
    }

    clearPrefetch(){
      for(const entry of this.prefetchedUrls.values()){
        entry.cancelled=true;
        if(entry.objectUrl)URL.revokeObjectURL(entry.objectUrl);
      }
      this.prefetchedUrls.clear();
    }

    async release(){
      this.clearPrefetch();
      ++this.requestSerial;
      if(this.loadingPromise){try{await this.loadingPromise}catch{}}
      if(this.viewer){
        const sceneCount=this.viewer.getSceneCount();
        if(sceneCount)await this.viewer.removeSplatScenes(Array.from({length:sceneCount},(_,index)=>index),false);
      }
      this.currentUrl=null;
      this.sceneKey=null;
      this.count=0;
    }
  }

  window.SplatViewer=SplatViewer;
})();
