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
      this.viewer.setUpAxis(document.querySelector('#da3ReviewUp').value);
      this.viewer.setDensity(1.35);
      document.querySelector('#da3ReviewSession').onchange=event=>this.loadSession(event.target.value);
      document.querySelector('#refreshDa3Review').onclick=()=>this.refresh();
      document.querySelector('#da3ReviewPlay').onclick=()=>this.toggle();
      document.querySelector('#da3ReviewPrev').onclick=()=>{this.pause();this.show(this.index-1);};
      document.querySelector('#da3ReviewNext').onclick=()=>{this.pause();this.show(this.index+1);};
      document.querySelector('#da3ReviewReset').onclick=()=>this.viewer.reset();
      document.querySelector('#da3ReviewTimeline').oninput=event=>{this.pause();this.show(Number(event.target.value));};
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
      if(this.index>=this.data.frames.length-1)this.index=-1;
      this.playing=true;
      document.querySelector('#da3ReviewPlay').textContent='PAUSE';
      this.playLoop(++this.playSerial);
    }

    pause(){
      this.playing=false;
      this.playSerial++;
      const button=document.querySelector('#da3ReviewPlay');
      if(button)button.textContent='PLAY';
    }

    time(index){
      const seconds=Number(index||0)/this.sourceFps;
      return `${String(Math.floor(seconds/60)).padStart(2,'0')}:${(seconds%60).toFixed(3).padStart(6,'0')}`;
    }
    resize(){this.viewer?.resize();}
    syncVisibility(){
      const active=!document.hidden&&document.querySelector('#splat')?.classList.contains('active')
        &&document.querySelector('#da3Review')?.classList.contains('active');
      if(active===this.active)return;
      this.active=active;
      if(!active){
        this.pause();
        this.viewer?.release();
        const status=document.querySelector('#da3ReviewStatus');
        if(status)status.textContent='BUFFER RELEASED / VIEWER INACTIVE';
      }else if(this.data.frames.length&&!this.viewer.count){
        this.show(this.index);
      }
    }
    escape(value){return String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));}
  }
  window.Da3ReviewController=Da3ReviewController;
})();
