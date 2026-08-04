(function(){
  const UP_VECTORS={
    '+X':[1,0,0],'-X':[-1,0,0],'+Y':[0,1,0],
    '-Y':[0,-1,0],'+Z':[0,0,1],'-Z':[0,0,-1]
  };

  class PointCloudViewer{
    constructor(rootElement){
      this.rootElement=rootElement;
      this.count=0;
      this.cameraCount=0;
      this.metrics=null;
      this.currentUrl=null;
      this.upAxis='-Y';
      this.visible=false;
      this.initializePromise=null;
    }

    async initialize(){
      if(this.renderer)return;
      if(!this.initializePromise){
        this.initializePromise=Promise.all([
          import('three'), import('/vendor/OrbitControls.js'), import('/vendor/PLYLoader.js')
        ]).then(([THREE,controls,loaders])=>{
          this.THREE=THREE;
          this.PLYLoader=loaders.PLYLoader;
          this.scene=new THREE.Scene();
          this.scene.background=new THREE.Color(0x0d1014);
          this.camera=new THREE.PerspectiveCamera(50,1,0.001,1000);
          this.renderer=new THREE.WebGLRenderer({antialias:true});
          this.renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,2));
          this.renderer.domElement.className='colmap-point-canvas';
          this.rootElement.appendChild(this.renderer.domElement);
          this.controls=new controls.OrbitControls(this.camera,this.renderer.domElement);
          this.controls.enableDamping=true;
          this.controls.dampingFactor=0.08;
          this.axes=new THREE.AxesHelper(0.5);
          this.scene.add(this.axes);
          this.resize();
          this.animate();
          this.setVisible(false);
        });
      }
      return this.initializePromise;
    }

    async load(url,options={}){
      await this.initialize();
      this.setVisible(true);
      if(url===this.currentUrl&&this.count)return true;
      const [plyResponse,diagnosticResponse]=await Promise.all([
        fetch(url), fetch(options.diagnosticUrl)
      ]);
      if(!plyResponse.ok)throw new Error(`COLMAP point cloud request failed (${plyResponse.status})`);
      if(!diagnosticResponse.ok)throw new Error(`COLMAP camera diagnostic failed (${diagnosticResponse.status})`);
      const [buffer,diagnostic]=await Promise.all([plyResponse.arrayBuffer(),diagnosticResponse.json()]);
      this.clearModel();
      const geometry=new this.PLYLoader().parse(buffer);
      geometry.computeBoundingBox();
      const frame=this.robustFrame(geometry.getAttribute('position'));
      const extent=frame.extent;
      const material=new this.THREE.PointsMaterial({
        size:Math.max(0.004,extent/550), vertexColors:Boolean(geometry.getAttribute('color')),
        color:geometry.getAttribute('color')?0xffffff:0xb9c6cf, sizeAttenuation:true
      });
      this.points=new this.THREE.Points(geometry,material);
      this.scene.add(this.points);
      this.addCameras(diagnostic.cameras||[],extent);
      this.frameCenter=frame.center;
      this.frameDistance=extent*1.65;
      this.camera.near=Math.max(0.001,extent/2000);
      this.camera.far=Math.max(100,extent*100);
      this.camera.updateProjectionMatrix();
      this.currentUrl=url;
      this.count=geometry.getAttribute('position')?.count||0;
      this.cameraCount=(diagnostic.cameras||[]).length;
      this.metrics=diagnostic.triangulation||null;
      this.reset();
      return true;
    }

    robustFrame(position){
      const axes=[[],[],[]];
      for(let index=0;index<position.count;index++){
        axes[0].push(position.getX(index));
        axes[1].push(position.getY(index));
        axes[2].push(position.getZ(index));
      }
      for(const values of axes)values.sort((left,right)=>left-right);
      const lowIndex=Math.floor(position.count*0.02);
      const highIndex=Math.max(lowIndex,Math.ceil(position.count*0.98)-1);
      const low=axes.map(values=>values[lowIndex]);
      const high=axes.map(values=>values[highIndex]);
      return {
        center:new this.THREE.Vector3((low[0]+high[0])/2,(low[1]+high[1])/2,(low[2]+high[2])/2),
        extent:Math.max(high[0]-low[0],high[1]-low[1],high[2]-low[2],0.5)
      };
    }

    addCameras(cameras,extent){
      const depth=Math.max(0.12,extent*0.055);
      const vertices=[];
      for(const camera of cameras){
        const [qw,qx,qy,qz]=camera.qvec;
        const rotation=[
          [1-2*(qy*qy+qz*qz),2*(qx*qy-qz*qw),2*(qx*qz+qy*qw)],
          [2*(qx*qy+qz*qw),1-2*(qx*qx+qz*qz),2*(qy*qz-qx*qw)],
          [2*(qx*qz-qy*qw),2*(qy*qz+qx*qw),1-2*(qx*qx+qy*qy)]
        ];
        const t=camera.tvec;
        const center=[0,1,2].map(column=>-(rotation[0][column]*t[0]+rotation[1][column]*t[1]+rotation[2][column]*t[2]));
        const toWorld=point=>[0,1,2].map(column=>center[column]+rotation[0][column]*point[0]+rotation[1][column]*point[1]+rotation[2][column]*point[2]);
        const corners=[[0,0],[camera.width,0],[camera.width,camera.height],[0,camera.height]].map(([u,v])=>
          toWorld([(u-camera.cx)/camera.fx*depth,(v-camera.cy)/camera.fy*depth,depth])
        );
        for(const corner of corners)vertices.push(...center,...corner);
        for(let index=0;index<4;index++)vertices.push(...corners[index],...corners[(index+1)%4]);
        this.scene.add(this.cameraLabel(camera.id,toWorld([0,0,-depth*0.35]),depth));
      }
      const geometry=new this.THREE.BufferGeometry();
      geometry.setAttribute('position',new this.THREE.Float32BufferAttribute(vertices,3));
      this.frustums=new this.THREE.LineSegments(geometry,new this.THREE.LineBasicMaterial({color:0x55d6be}));
      this.scene.add(this.frustums);
    }

    cameraLabel(text,position,depth){
      const canvas=document.createElement('canvas');
      canvas.width=192; canvas.height=48;
      const context=canvas.getContext('2d');
      context.fillStyle='rgba(9,18,24,.82)'; context.fillRect(0,0,192,48);
      context.strokeStyle='#55d6be'; context.strokeRect(1,1,190,46);
      context.fillStyle='#e5f8f3'; context.font='bold 24px Consolas'; context.textAlign='center'; context.textBaseline='middle';
      context.fillText(text.toUpperCase(),96,25);
      const sprite=new this.THREE.Sprite(new this.THREE.SpriteMaterial({map:new this.THREE.CanvasTexture(canvas),depthTest:false}));
      sprite.position.fromArray(position); sprite.scale.set(depth*1.5,depth*0.375,1); sprite.userData.colmapLabel=true;
      return sprite;
    }

    clearModel(){
      for(const object of [...this.scene.children]){
        if(object===this.axes)continue;
        this.scene.remove(object);
        object.geometry?.dispose?.();
        if(object.material?.map)object.material.map.dispose();
        object.material?.dispose?.();
      }
      this.points=null; this.frustums=null;
    }

    setUpAxis(axis){
      this.upAxis=UP_VECTORS[axis]?axis:'-Y';
      if(this.camera)this.reset();
    }

    reset(){
      if(!this.camera)return;
      const center=this.frameCenter||new this.THREE.Vector3();
      const distance=this.frameDistance||5;
      const up=new this.THREE.Vector3(...UP_VECTORS[this.upAxis]);
      const view=Math.abs(up.z)>0.9?new this.THREE.Vector3(0,1,0):new this.THREE.Vector3(0,0,1);
      this.camera.position.copy(center).addScaledVector(view,distance);
      this.camera.up.copy(up);
      this.controls.target.copy(center);
      this.controls.update();
    }

    setVisible(visible){
      this.visible=visible;
      if(this.renderer)this.renderer.domElement.style.display=visible?'block':'none';
    }

    resize(){
      if(!this.renderer)return;
      const width=Math.max(1,this.rootElement.clientWidth);
      const height=Math.max(1,this.rootElement.clientHeight);
      this.renderer.setSize(width,height,false);
      this.camera.aspect=width/height;
      this.camera.updateProjectionMatrix();
    }

    animate(){
      requestAnimationFrame(()=>this.animate());
      if(!this.visible)return;
      this.resize();
      this.controls.update();
      this.renderer.render(this.scene,this.camera);
    }
  }

  window.PointCloudViewer=PointCloudViewer;
})();
