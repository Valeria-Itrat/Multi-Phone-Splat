(function(){
  const vertexSource=`
    attribute vec3 aPosition;
    attribute vec4 aColor;
    uniform vec3 uCenter;
    uniform float uScale;
    uniform float uYaw;
    uniform float uPitch;
    uniform float uZoom;
    uniform float uAspect;
    varying vec4 vColor;
    void main(){
      vec3 p=(aPosition-uCenter)*uScale;
      float cp=cos(uPitch),sp=sin(uPitch),cy=cos(uYaw),sy=sin(uYaw);
      p=vec3(p.x,p.y*cp-p.z*sp,p.y*sp+p.z*cp);
      p=vec3(p.x*cy+p.z*sy,p.y,-p.x*sy+p.z*cy);
      p.z-=uZoom;
      float near=0.1,far=100.0,f=1.9;
      gl_Position=vec4(p.x*f/uAspect,p.y*f,((far+near)/(near-far))*p.z+(2.0*far*near)/(near-far),-p.z);
      gl_PointSize=clamp(7.0/max(0.35,-p.z),1.25,4.5);
      vColor=aColor;
    }`;
  const fragmentSource=`
    precision mediump float;
    varying vec4 vColor;
    void main(){
      vec2 d=gl_PointCoord-vec2(0.5);
      float r=dot(d,d);
      if(r>0.25)discard;
      float edge=1.0-smoothstep(0.16,0.25,r);
      gl_FragColor=vec4(vColor.rgb,max(0.35,edge)*vColor.a);
    }`;

  function compile(gl,type,source){
    const shader=gl.createShader(type);gl.shaderSource(shader,source);gl.compileShader(shader);
    if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(shader)||'WebGL shader compilation failed');
    return shader;
  }
  function program(gl){
    const result=gl.createProgram();gl.attachShader(result,compile(gl,gl.VERTEX_SHADER,vertexSource));gl.attachShader(result,compile(gl,gl.FRAGMENT_SHADER,fragmentSource));gl.linkProgram(result);
    if(!gl.getProgramParameter(result,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(result)||'WebGL program link failed');
    return result;
  }
  function parseGlb(buffer){
    const view=new DataView(buffer);
    if(view.getUint32(0,true)!==0x46546c67)throw new Error('Invalid GLB scene');
    let offset=12,json=null,binOffset=0;
    while(offset<buffer.byteLength){
      const length=view.getUint32(offset,true),type=view.getUint32(offset+4,true);offset+=8;
      if(type===0x4e4f534a)json=JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,offset,length)).replace(/\u0000+$/,''));
      if(type===0x004e4942)binOffset=offset;
      offset+=length;
    }
    if(!json||!binOffset)throw new Error('GLB geometry is incomplete');
    const primitive=json.meshes?.[0]?.primitives?.find(p=>p.attributes?.POSITION!=null);
    if(!primitive)throw new Error('GLB contains no point geometry');
    const positionAccessor=json.accessors[primitive.attributes.POSITION],colorAccessor=json.accessors[primitive.attributes.COLOR_0];
    const positionView=json.bufferViews[positionAccessor.bufferView],colorView=json.bufferViews[colorAccessor.bufferView];
    const positionOffset=binOffset+(positionView.byteOffset||0)+(positionAccessor.byteOffset||0);
    const colorOffset=binOffset+(colorView.byteOffset||0)+(colorAccessor.byteOffset||0);
    if(positionAccessor.componentType!==5126||positionAccessor.type!=='VEC3')throw new Error('Unsupported GLB position format');
    if(colorAccessor.componentType!==5121||colorAccessor.type!=='VEC4')throw new Error('Unsupported GLB color format');
    return {
      positions:new Float32Array(buffer,positionOffset,positionAccessor.count*3),
      colors:new Uint8Array(buffer,colorOffset,colorAccessor.count*4),
      count:positionAccessor.count,
      min:positionAccessor.min,
      max:positionAccessor.max
    };
  }

  class SplatViewer{
    constructor(canvas){
      this.canvas=canvas;this.gl=canvas.getContext('webgl',{antialias:false,alpha:false,preserveDrawingBuffer:true});
      if(!this.gl)throw new Error('WebGL is unavailable');
      this.program=program(this.gl);this.positionBuffer=this.gl.createBuffer();this.colorBuffer=this.gl.createBuffer();this.count=0;this.serial=0;this.cache=new Map();this.reset();this.bindControls();this.resize();
    }
    reset(){this.yaw=0;this.pitch=-0.08;this.zoom=3;this.draw()}
    bindControls(){
      let dragging=false,lastX=0,lastY=0;
      this.canvas.addEventListener('pointerdown',e=>{dragging=true;lastX=e.clientX;lastY=e.clientY;this.canvas.setPointerCapture(e.pointerId)});
      this.canvas.addEventListener('pointermove',e=>{if(!dragging)return;this.yaw+=(e.clientX-lastX)*0.008;this.pitch=Math.max(-1.45,Math.min(1.45,this.pitch+(e.clientY-lastY)*0.008));lastX=e.clientX;lastY=e.clientY;this.draw()});
      this.canvas.addEventListener('pointerup',()=>{dragging=false});
      this.canvas.addEventListener('wheel',e=>{e.preventDefault();this.zoom=Math.max(1.25,Math.min(8,this.zoom*Math.exp(e.deltaY*0.001)));this.draw()},{passive:false});
    }
    resize(){
      const d=Math.min(2,window.devicePixelRatio||1),w=Math.max(1,Math.round(this.canvas.clientWidth*d)),h=Math.max(1,Math.round(this.canvas.clientHeight*d));
      if(this.canvas.width!==w||this.canvas.height!==h){this.canvas.width=w;this.canvas.height=h}this.draw();
    }
    async fetchScene(url){
      if(this.cache.has(url))return this.cache.get(url);
      const response=await fetch(url);if(!response.ok)throw new Error(`Splat scene request failed (${response.status})`);
      const parsed=parseGlb(await response.arrayBuffer());this.cache.set(url,parsed);
      while(this.cache.size>3)this.cache.delete(this.cache.keys().next().value);
      return parsed;
    }
    prefetch(url){if(url&&!this.cache.has(url))this.fetchScene(url).catch(()=>{})}
    async load(url){
      const serial=++this.serial,scene=await this.fetchScene(url);if(serial!==this.serial)return false;
      const gl=this.gl;gl.bindBuffer(gl.ARRAY_BUFFER,this.positionBuffer);gl.bufferData(gl.ARRAY_BUFFER,scene.positions,gl.STATIC_DRAW);gl.bindBuffer(gl.ARRAY_BUFFER,this.colorBuffer);gl.bufferData(gl.ARRAY_BUFFER,scene.colors,gl.STATIC_DRAW);
      this.count=scene.count;this.center=scene.min.map((v,i)=>(v+scene.max[i])/2);this.scale=2/Math.max(...scene.max.map((v,i)=>v-scene.min[i]));this.draw();return true;
    }
    draw(){
      const gl=this.gl;if(!gl)return;gl.viewport(0,0,this.canvas.width,this.canvas.height);gl.clearColor(0.018,0.055,0.09,1);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);if(!this.count)return;
      gl.useProgram(this.program);gl.enable(gl.DEPTH_TEST);gl.disable(gl.BLEND);
      const position=gl.getAttribLocation(this.program,'aPosition'),color=gl.getAttribLocation(this.program,'aColor');
      gl.bindBuffer(gl.ARRAY_BUFFER,this.positionBuffer);gl.enableVertexAttribArray(position);gl.vertexAttribPointer(position,3,gl.FLOAT,false,0,0);
      gl.bindBuffer(gl.ARRAY_BUFFER,this.colorBuffer);gl.enableVertexAttribArray(color);gl.vertexAttribPointer(color,4,gl.UNSIGNED_BYTE,true,0,0);
      gl.uniform3fv(gl.getUniformLocation(this.program,'uCenter'),this.center);gl.uniform1f(gl.getUniformLocation(this.program,'uScale'),this.scale);gl.uniform1f(gl.getUniformLocation(this.program,'uYaw'),this.yaw);gl.uniform1f(gl.getUniformLocation(this.program,'uPitch'),this.pitch);gl.uniform1f(gl.getUniformLocation(this.program,'uZoom'),this.zoom);gl.uniform1f(gl.getUniformLocation(this.program,'uAspect'),this.canvas.width/this.canvas.height);
      gl.drawArrays(gl.POINTS,0,this.count);
    }
  }
  window.SplatViewer=SplatViewer;
})();
