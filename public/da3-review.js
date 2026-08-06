(function(){
  class Da3ReviewController{
    constructor(){
      this.initialized=false;
      this.viewer=null;
      this.sessions=[];
      this.data={frames:[]};
      this.index=0;
      this.playing=false;
      this.playSerial=0;
      this.sourceFps=30;
      this.active=false;
      this.visibilityObserver=null;
      this.video=null;
      this.videoTick=0;
      this.color={temperature:0,saturation:1,brightness:1,black:0,white:1,opacity:1,solidity:2.4};
    }

    async api(url){
      const response=await fetch(url);
      const data=await response.json();
      if(!response.ok)throw new Error(data.error||`Request failed (${response.status})`);
      return data;
    }

    async initialize(){
      if(this.initialized){this.resize();return;}
      this.initialized=true;
      this.viewer=new window.SplatViewer(document.querySelector('#da3ReviewCanvas'),{transitionMs:320,prefetchLimit:10});
      this.video=document.createElement('video');
      Object.assign(this.video,{muted:true,playsInline:true,preload:'auto'});
      Object.assign(this.video.style,{position:'absolute',inset:'0',width:'100%',height:'100%',objectFit:'contain',background:'#050607',display:'none',zIndex:'2'});
      document.querySelector('#da3ReviewCanvas').parentElement.appendChild(this.video);
      this.video.onended=()=>this.pause();
      this.buildColorControls();
      this.viewer.setUpAxis(document.querySelector('#da3ReviewUp').value);
      this.viewer.setDensity(1.8);
      this.viewer.setOpacityBoost(this.color.solidity);
      document.querySelector('#da3ReviewSession').onchange=event=>this.loadSession(event.target.value);
      document.querySelector('#refreshDa3Review').onclick=()=>this.refresh();
      document.querySelector('#da3ReviewPlay').onclick=()=>this.toggle();
      document.querySelector('#da3ReviewPrev').onclick=()=>{this.pause(false);this.show(this.index-1);};
      document.querySelector('#da3ReviewNext').onclick=()=>{this.pause(false);this.show(this.index+1);};
      document.querySelector('#da3ReviewReset').onclick=()=>this.viewer.reset();
      document.querySelector('#da3ReviewTimeline').oninput=event=>{this.pause(false);this.seekVideo(Number(event.target.value));this.show(Number(event.target.value));};
      document.querySelector('#da3ReviewUp').onchange=event=>this.viewer.setUpAxis(event.target.value);
      this.visibilityObserver=new MutationObserver(()=>this.syncVisibility());
      this.visibilityObserver.observe(document.querySelector('#da3Review'),{attributes:true,attributeFilter:['class']});
      this.visibilityObserver.observe(document.querySelector('#splat'),{attributes:true,attributeFilter:['class']});
      document.addEventListener('visibilitychange',()=>this.syncVisibility());
      this.syncVisibility();
      try{this.sourceFps=Math.max(1,Number((await this.api('/api/config')).frameRate)||30);}catch{}
      await this.refresh();
    }

    async refresh(){
      this.pause();
      const response=await this.api('/api/playback-sessions');
      this.sessions=(response.sessions||[]).filter(session=>session.kind==='pseudo4d-da3');
      const select=document.querySelector('#da3ReviewSession');
      const previous=select.value;
      select.innerHTML=this.sessions.length
        ? this.sessions.map(session=>`<option value="${this.escape(session.session)}">${this.escape(session.sourceSession||session.session)} / ${session.available}/${session.total}</option>`).join('')
        : '<option value="">NO DA3 SPLAT SESSIONS</option>';
      select.disabled=!this.sessions.length;
      if(!this.sessions.length){
        document.querySelector('#da3ReviewStatus').textContent='NO DA3 SPLATS';
        return;
      }
      select.value=this.sessions.some(session=>session.session===previous)?previous:this.sessions[0].session;
      await this.loadSession(select.value);
    }

    async loadSession(session){
      this.pause();
      this.viewer.clearPrefetch();
      document.querySelector('#da3ReviewStatus').textContent='LOADING TIMELINE';
      this.data=await this.api(`/api/playback-frames?session=${encodeURIComponent(session)}`);
      this.video.pause();
      this.video.removeAttribute('src');
      if(this.data.previewVideoUrl){this.video.src=this.data.previewVideoUrl;this.video.load();}
      this.index=0;
      const timeline=document.querySelector('#da3ReviewTimeline');
      timeline.max=Math.max(0,this.data.frames.length-1);
      timeline.value=0;
      if(!this.data.frames.length){
        document.querySelector('#da3ReviewEmpty').classList.remove('hidden');
        document.querySelector('#da3ReviewStatus').textContent='NO COMPLETED FRAMES';
        return;
      }
      await this.show(0);
    }

    async show(index){
      if(!this.active)return false;
      const frames=this.data.frames||[];
      if(!frames.length)return false;
      const target=Math.max(0,Math.min(Number(index)||0,frames.length-1));
      const frame=frames[target];
      this.video.style.display='none';
      this.viewer.setVisible(true);
      const status=document.querySelector('#da3ReviewStatus');
      status.textContent=target===this.index?'LOADING FRAME':'BUFFERING + CROSS-FADING NEXT FRAME';
      const applied=await this.viewer.load(frame.url,{
        sceneKey:this.data.session,
        // DA3 frames generated with the capture poses already share the same
        // coordinate system. Bounds-based per-frame stabilization follows the
        // moving subject and makes the whole world appear to move under a
        // stationary free-view camera, so keep the canonical transform fixed.
        transform:{position:[0,0,0],rotation:[0,0,0,1],scale:[1,1,1]},
        canonicalCenter:this.data.canonicalCenter,
        canonicalExtent:this.data.canonicalExtent,
        viewSide:-1
      });
      if(!applied)return false;
      this.applyColorAdjustments();
      this.index=target;
      document.querySelector('#da3ReviewTimeline').value=target;
      document.querySelector('#da3ReviewTime').textContent=this.time(frame.index??target);
      document.querySelector('#da3ReviewFrame').textContent=`${target+1} / ${frames.length}`;
      document.querySelector('#da3ReviewScene').textContent=`${this.data.sourceSession||this.data.session} / FRAME ${String((frame.index??target)+1).padStart(6,'0')}`;
      status.textContent=`${this.viewer.count.toLocaleString()} GAUSSIANS / CAMERA + WORLD LOCKED / FRAME READY`;
      document.querySelector('#da3ReviewEmpty').classList.add('hidden');
      for(let offset=1;offset<=10;offset++)this.viewer.prefetch(frames[target+offset]?.url);
      return true;
    }

    seekVideo(index){
      if(!this.data.previewVideoUrl)return;
      const fps=Math.max(1,Number(this.data.previewFps)||15);
      const target=Math.max(0,Math.min(Number(index)||0,this.data.frames.length-1));
      this.video.currentTime=target/fps;
    }

    updateVideoTimeline(){
      if(!this.playing||!this.data.previewVideoUrl)return;
      const fps=Math.max(1,Number(this.data.previewFps)||15);
      this.index=Math.max(0,Math.min(Math.floor(this.video.currentTime*fps+0.001),this.data.frames.length-1));
      const frame=this.data.frames[this.index];
      document.querySelector('#da3ReviewTimeline').value=this.index;
      document.querySelector('#da3ReviewTime').textContent=this.time(frame?.index??this.index);
      document.querySelector('#da3ReviewFrame').textContent=`${this.index+1} / ${this.data.frames.length}`;
      document.querySelector('#da3ReviewScene').textContent=`${this.data.sourceSession||this.data.session} / VIDEO FRAME ${String((frame?.index??this.index)+1).padStart(6,'0')}`;
      document.querySelector('#da3ReviewStatus').textContent='FIXED-CAMERA VIDEO / PAUSE FOR DA3 SPLAT FREE-VIEW';
      this.videoTick=requestAnimationFrame(()=>this.updateVideoTimeline());
    }

    async playVideo(){
      if(this.index>=this.data.frames.length-1)this.index=0;
      this.viewer.clearPrefetch();
      await this.viewer.release();
      this.viewer.setVisible(false);
      this.video.style.display='block';
      this.applyColorAdjustments();
      this.seekVideo(this.index);
      const requested=Math.max(1,Number(document.querySelector('#da3ReviewRate').value)||15);
      this.video.playbackRate=requested/Math.max(1,Number(this.data.previewFps)||15);
      try{await this.video.play();this.updateVideoTimeline();}
      catch(error){this.pause(false);document.querySelector('#da3ReviewStatus').textContent=`VIDEO PLAYBACK FAILED: ${error.message}`;}
    }

    async playLoop(serial){
      while(this.playing&&serial===this.playSerial){
        if(this.index>=this.data.frames.length-1){this.pause();break;}
        const started=performance.now();
        await this.show(this.index+1);
        if(!this.playing||serial!==this.playSerial)break;
        const interval=1000/Math.max(1,Number(document.querySelector('#da3ReviewRate').value)||4);
        const delay=Math.max(0,interval-(performance.now()-started));
        if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
      }
    }

    toggle(){
      if(this.playing){this.pause();return;}
      if(!this.data.frames.length)return;
      this.playing=true;
      document.querySelector('#da3ReviewPlay').textContent='PAUSE';
      if(this.data.previewVideoUrl){this.playVideo();return;}
      if(this.index>=this.data.frames.length-1)this.index=-1;
      this.playLoop(++this.playSerial);
    }

    pause(loadFreeView=true){
      const wasVideo=this.playing&&Boolean(this.data.previewVideoUrl);
      this.playing=false;
      this.playSerial++;
      cancelAnimationFrame(this.videoTick);
      this.video?.pause();
      const button=document.querySelector('#da3ReviewPlay');
      if(button)button.textContent='PLAY';
      if(wasVideo&&loadFreeView&&this.active)this.show(this.index);
    }

    time(index){
      const seconds=Number(index||0)/this.sourceFps;
      return `${String(Math.floor(seconds/60)).padStart(2,'0')}:${(seconds%60).toFixed(3).padStart(6,'0')}`;
    }
    buildColorControls(){
      const namespace='http://www.w3.org/2000/svg';
      const svg=document.createElementNS(namespace,'svg');
      Object.assign(svg.style,{position:'absolute',width:'0',height:'0',pointerEvents:'none'});
      const filter=document.createElementNS(namespace,'filter');
      filter.id='da3ColorFilter';
      filter.setAttribute('color-interpolation-filters','sRGB');
      const temperature=document.createElementNS(namespace,'feColorMatrix');
      temperature.id='da3ColorTemperature';
      temperature.setAttribute('type','matrix');
      const saturation=document.createElementNS(namespace,'feColorMatrix');
      saturation.id='da3ColorSaturation';
      saturation.setAttribute('type','saturate');
      const levels=document.createElementNS(namespace,'feComponentTransfer');
      levels.id='da3ColorLevels';
      for(const channel of ['R','G','B','A']){
        const fn=document.createElementNS(namespace,`feFunc${channel}`);
        fn.id=`da3Color${channel}`;fn.setAttribute('type','linear');levels.appendChild(fn);
      }
      filter.append(temperature,saturation,levels);svg.appendChild(filter);document.body.appendChild(svg);
      const panel=document.createElement('div');
      Object.assign(panel.style,{display:'grid',gridTemplateColumns:'repeat(7,minmax(105px,1fr)) auto',gap:'10px',alignItems:'end',padding:'10px 12px',background:'rgba(5,8,11,.92)',border:'1px solid rgba(255,255,255,.12)'});
      const controls=[
        ['temperature','TEMPERATURE',-1,1,.01],['saturation','SATURATION',0,2,.01],
        ['brightness','BRIGHTNESS',.25,2,.01],['black','BLACK POINT',0,.5,.005],
        ['white','WHITE POINT',.5,1.5,.005],['opacity','TRANSPARENCY',.05,1,.01],
        ['solidity','SPLAT SOLIDITY',1,4,.05]
      ];
      for(const [key,label,min,max,step] of controls){
        const wrapper=document.createElement('label');wrapper.style.cssText='display:grid;gap:4px;font-size:10px;letter-spacing:.08em;color:#aeb8c2';
        const title=document.createElement('span');
        const value=document.createElement('b');value.style.color='#fff';
        title.textContent=`${label} `;title.appendChild(value);
        const input=document.createElement('input');input.type='range';input.min=min;input.max=max;input.step=step;input.value=this.color[key];
        input.dataset.da3Color=key;input.setAttribute('aria-label',label);
        input.oninput=()=>{this.color[key]=Number(input.value);value.textContent=Number(input.value).toFixed(2);this.applyColorAdjustments();};
        value.textContent=Number(input.value).toFixed(2);wrapper.append(title,input);panel.appendChild(wrapper);
      }
      const reset=document.createElement('button');reset.textContent='RESET COLOR';reset.onclick=()=>{
        this.color={temperature:0,saturation:1,brightness:1,black:0,white:1,opacity:1,solidity:2.4};
        panel.querySelectorAll('input').forEach((input,index)=>{const key=controls[index][0];input.value=this.color[key];input.dispatchEvent(new Event('input'));});
      };panel.appendChild(reset);
      document.querySelector('.da3-review-timeline').before(panel);
      this.applyColorAdjustments();
    }
    applyColorAdjustments(){
      const c=this.color;
      const warm=Math.max(-1,Math.min(1,c.temperature));
      document.querySelector('#da3ColorTemperature')?.setAttribute('values',`${1+Math.max(0,warm)*.25} 0 0 0 ${Math.max(0,-warm)*.04}  0 1 0 0 0  0 0 ${1+Math.max(0,-warm)*.25} 0 ${Math.max(0,warm)*.02}  0 0 0 1 0`);
      document.querySelector('#da3ColorSaturation')?.setAttribute('values',String(c.saturation));
      const white=Math.max(c.black+.01,c.white);
      const slope=c.brightness/(white-c.black),offset=-c.black*slope;
      for(const channel of ['R','G','B']){const fn=document.querySelector(`#da3Color${channel}`);fn?.setAttribute('slope',String(slope));fn?.setAttribute('intercept',String(offset));}
      document.querySelector('#da3ColorA')?.setAttribute('slope',String(c.opacity));
      const css='url(#da3ColorFilter)';
      if(this.video)this.video.style.filter=css;
      if(this.viewer?.viewer?.renderer?.domElement)this.viewer.viewer.renderer.domElement.style.filter=css;
      this.viewer?.setOpacityBoost(c.solidity);
    }
    resize(){this.viewer?.resize();}
    syncVisibility(){
      const active=!document.hidden&&document.querySelector('#splat')?.classList.contains('active')
        &&document.querySelector('#da3Review')?.classList.contains('active');
      if(active===this.active)return;
      this.active=active;
      if(!active){
        this.pause(false);
        if(this.video){this.video.pause();this.video.removeAttribute('src');this.video.load();this.video.style.display='none';}
        this.viewer?.release();
        const status=document.querySelector('#da3ReviewStatus');
        if(status)status.textContent='BUFFER RELEASED / VIEWER INACTIVE';
      }else if(this.data.frames.length&&!this.viewer.count){
        if(this.data.previewVideoUrl&&!this.video.src){this.video.src=this.data.previewVideoUrl;this.video.load();}
        this.show(this.index);
      }
    }
    escape(value){return String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));}
  }
  window.Da3ReviewController=Da3ReviewController;
})();
