"use strict";

(() => {
 function start() {
  const canvas = document.querySelector("#cosmos");
  const scene = document.querySelector("#scene");
  const shell = document.querySelector("#control-shell");
  const toggle = shell.querySelector("summary");
  const panel = document.querySelector("#controls");
  const panelHeader = document.getElementById("control-header");
  const status = document.querySelector("#status");
  const physics = globalThis.BlackHolePhysics;
  const astrophysics = globalThis.BlackHoleAstrophysics;
  const navigation = globalThis.BlackHoleNavigation;
  const flightStatus = document.querySelector("#flight-status");
  const loadProgress = document.querySelector("#load-progress");
  const loadBar = document.querySelector("#load-bar");
  const loadAmount = document.querySelector("#load-amount");
  const cancelLoad = document.querySelector("#cancel-load");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const startupScene="afterglow";
  // First load and selecting the same scene use one camera and source model.
  const defaults={display:"intensity",galaxy:true,observer:"infall",look:"flight",exposure:1,speed:1,density:128000,zoom:1,yaw:0};
  const state={...defaults,...presetSettings(startupScene),paused:reducedMotion.matches,viewZoom:defaults.zoom,reducedMotion:reducedMotion.matches,drift:0,flightRadius:null,flightLens:null,flightStartRadius:null,waitingForData:false,nativeObservationStart:null};
  const fields=Object.fromEntries(["spin","charge","tilt","speed","density","zoom","exposure"].map(key=>[key,document.getElementById(key)]));
  // Exact-entry number fields sit beside their sliders. Density keeps a named
  // tier readout instead, because its useful choices are coarse.
  const valueInputs=Object.fromEntries(["spin","charge","tilt","zoom","exposure","speed"].map(key=>[key,document.getElementById(`${key}-value`)]));
  const entryDigits={spin:3,charge:2,tilt:0,zoom:2,exposure:2,speed:1};
  const galaxy=document.getElementById("galaxy");
  const modelMeta=document.getElementById("model-meta");
  const cameraMeta=document.getElementById("camera-meta");
  let editingValue=null;
  let adjusting=null;
  // The scene selector has its own ID; #scene is the existing canvas container.
  const choices=Object.fromEntries(["scene","band","display","observer","look"].map(key=>[key,document.getElementById(key==="scene"?"scene-choice":key)]));
  const shortcuts=document.getElementById("shortcuts");
  // The zoom slider is logarithmic in magnification, matching wheel and pinch
  // zoom; state, validation and the number field stay in real magnification.
  const zoomSpan=Math.log(navigation.limits.max/navigation.limits.min);
  const zoomToPosition=zoom=>Math.log(zoom/navigation.limits.min)/zoomSpan;
  const positionToZoom=position=>navigation.clampZoom(Math.round(navigation.limits.min*Math.exp(position*zoomSpan)*100)/100);
  const compactViewport=()=>(window.innerWidth||scene.getBoundingClientRect().width)<=600;
  const AMBIENT_FRAME_MS=10.5;
  let renderer;
  let frame = 0;
  let lastTime = 0;
  let drawnAt = -Infinity;
  let prompt = false;
  let contextLost = false;
  let linkTimer = 0;
  let imageRequested = false;
  let volumeReturn = null;
  let size = { width: 1, height: 1, dpr: 1, scale: 1 };
  // Start at full idle speed unless the system requests no automatic camera motion.
  let driftAngle = 0, driftRate = reducedMotion.matches?0:1, driftUntil = null;
  const markDriftInteraction = () => { driftUntil = performance.now(); };
  // Native physical/camera range drags share interaction quality with canvas
  // gestures. Display exposure never changes the physical sampling target.
  const rangePointers=new Set();

  const CANVAS_PARTICLES=5000;
  // Fixed seeds keep the Canvas trails stable when the particle count changes.
  function randomGenerator(seed) {
    return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  }

  // Only the particle fallback needs a CPU sky. It shares the galactic
  // orientation with the physical renderer, but applies no light deflection.
  function createCanvasSky(context) {
    const random=randomGenerator(90417),stars=[];
    const normal=[.72,.18,.67],length=Math.hypot(...normal),n=normal.map(x=>x/length);
    const xy=Math.hypot(n[0],n[1]),u=[-n[1]/xy,n[0]/xy,0],v=[-n[2]*u[1],n[2]*u[0],xy];
    // Periodic longitude keeps the same dust lanes across a full turn.
    const field=Float32Array.from({length:128*128},random);
    function noise(x,y){
      const i=Math.floor(x),j=Math.floor(y),a=i&127,b=(i+1)&127,c=(j&127)*128,d=((j+1)&127)*128;
      const fx=x-i,fy=y-j;
      return (field[c+a]*(1-fx)+field[c+b]*fx)*(1-fy)+(field[d+a]*(1-fx)+field[d+b]*fx)*fy;
    }
    function transmission(lon,lat){
      const knots=noise(lon*4,lat*115+47);
      const lane=lat+.06*(noise(lon,lat*20)-.5)+.018*(knots-.5);
      return 1-(.58+.39*knots)*Math.exp(-lane*lane*2300);
    }
    // Draw nearby stars across the sphere and a fainter population behind
    // the dust. Uniform sin(latitude) samples equal solid angles.
    for(let i=0;i<15500;i++){
      const foreground=i<2600;
      // Concentrate a second, fainter population around the galactic core.
      const faint=i>=10000;
      const lon=faint?128+(random()+random()-1)*25:random()*128;
      const spread=faint ? .1 : .22;
      const lat=(2*random()-1)*(foreground?1:spread*random());
      const angle=lon*Math.PI/64,cosLat=Math.sqrt(1-lat*lat);
      const a=Math.cos(angle)*cosLat,b=Math.sin(angle)*cosLat;
      const power=random()**4,alpha=foreground ? .3+.65*power : (.13+.42*power)*transmission(lon,lat);
      const rgb=random()<.4?"255,224,189":"198,218,255";
      stars.push({x:a*u[0]+b*v[0]+lat*n[0],y:a*u[1]+b*v[1]+lat*n[1],z:b*v[2]+lat*n[2],
        radius:foreground ? .46+.85*power : .31+.42*power,color:`rgba(${rgb},${faint ? .7*alpha : alpha})`});
    }
    const layer=document.createElement("canvas"),sky=layer.getContext("2d");
    let image,lastYaw,lastTilt,lastFocal;
    return (yaw,tilt,focal)=>{
      const w=size.width,h=size.height,cx=w/2,cy=h/2;
      const c=Math.cos(yaw),s=Math.sin(yaw),ct=Math.cos(tilt),st=Math.sin(tilt);
      // The diffuse band needs only a small directional map. Keep it across
      // playback frames until drift moves it by a fraction of a texel.
      const ratio=Math.min(1,(state.interacting?240:448)/Math.max(w,h));
      const width=Math.max(1,Math.round(w*ratio)),height=Math.max(1,Math.round(h*ratio));
      if(!image||width!==layer.width||height!==layer.height){
        layer.width=width;layer.height=height;image=sky.createImageData(width,height);
        lastFocal=null;
      }
      if(lastFocal!==focal||lastTilt!==tilt||Math.abs(lastYaw-yaw)*focal*ratio>.35){
        const pixels=image.data;
        for(let row=0;row<height;row++){
          const up=(cy-(row+.5)*h/height)/focal,forward=ct+up*st,z=up*ct-st;
          for(let col=0;col<width;col++){
            const right=((col+.5)*w/width-cx)/focal,x=right*c-forward*s,y=right*s+forward*c;
            const norm=1/Math.sqrt(1+up*up+right*right),lat=(x*n[0]+y*n[1]+z*n[2])*norm;
            // Outside this latitude the band contributes less than half an
            // 8-bit code step even at peak brightness.
            const k=4*(row*width+col);
            if(Math.abs(lat)>.25){
              pixels[k]=8;pixels[k+1]=9;pixels[k+2]=13;pixels[k+3]=255;
              continue;
            }
            const lon=Math.atan2(x*v[0]+y*v[1]+z*v[2],x*u[0]+y*u[1])*64/Math.PI;
            const core=Math.max(0,(-.35*x+.92*y+.15*z)*norm)**12;
            const clouds=.55*noise(lon,lat*32+13)+.3*noise(lon*4,lat*90)+.15*noise(lon*16,lat*280);
            const light=.32*Math.exp(-lat*lat*92)*(.22+3*clouds*clouds)*transmission(lon,lat);
            pixels[k]=8+light*(14+30*core);pixels[k+1]=9+light*(20+14*core);
            pixels[k+2]=13+light*(34-6*core);pixels[k+3]=255;
          }
        }
        sky.putImageData(image,0,0);lastYaw=yaw;lastTilt=tilt;lastFocal=focal;
      }
      context.drawImage(layer,0,0,w,h);
      context.globalCompositeOperation="lighter";
      for(const star of stars){
        const rx=star.x*c+star.y*s,ry=star.y*c-star.x*s,depth=ry*ct-star.z*st;
        if(depth<=0)continue;
        const px=cx+rx/depth*focal,py=cy-(ry*st+star.z*ct)/depth*focal,r=star.radius*size.dpr;
        if(px<-r||px>w+r||py<-r||py>h+r)continue;
        context.fillStyle=star.color;
        context.beginPath();context.arc(px,py,r,0,Math.PI*2);context.fill();
      }
      context.globalCompositeOperation="source-over";
    };
  }

  // The physical path integrates evolving fluid emission along the entire ray.
  function createWebGLRenderer() {
    const engine=globalThis.BlackHolePhysicalRenderer.create({canvas,state,onNeedsFrame:scheduleFrame,onStatus:message=>{status.textContent=message;},onDataProgress:updateLoadProgress,onDatasetReady(dataset,metadata){
      if(dataset==="grmhd3d"&&astrophysics.model(state).dataset===dataset)state.nativeObservationStart=metadata.observationStart;
    }});
    return engine && {...engine,draw:seconds=>engine.draw(size,seconds)};
  }

  // A WebGL canvas cannot change context type; preserve its accessible name on the replacement.
  function createCanvasRenderer() {
    const replacement=canvas.cloneNode(false);replacement.setAttribute("aria-label","兼容黑洞粒子投影，不含引力透镜或视界内计算；拖动调视角、滚轮缩放、空格暂停。");canvas.replaceWith(replacement);
    const output=replacement.getContext("2d",{alpha:false});if(!output)throw new Error("Canvas unavailable");
    const backdrop=document.createElement("canvas"),background=backdrop.getContext("2d",{alpha:false});
    const rim=document.createElement("canvas"),rimContext=rim.getContext("2d");
    const drawSky=createCanvasSky(background),roll=-astrophysics.scenes.afterglow.roll*Math.PI/180;
    let backdropKey="",backdropYaw=0;
    const trails=document.createElement("canvas"),raster=trails.getContext("2d");
    // Screen blending multiplies the unlit fraction. Accumulate its negative
    // logarithm, then convert it back to 8-bit light once per pixel.
    const response=Uint8ClampedArray.from({length:4096},(_,i)=>255*(1-Math.exp(-i/512)));
    let image,energy,heat;
    const from=[0,0],mid=[0,0],to=[0,0];
    // Only the fallback uses particle seeds. Keep stable views for each
    // orbit so playback doesn't allocate thousands of subarrays per frame.
    const random=randomGenerator(81732),seeds=new Float32Array(CANVAS_PARTICLES*4);
    const particles=Array.from({length:CANVAS_PARTICLES},(_,i)=>{
      const seed=seeds.subarray(i*4,i*4+4);
      seed[0]=Math.pow(random(),1.65);
      seed[1]=random()*Math.PI*2;
      seed[2]=Math.max(-2.8,Math.min(2.8,Math.sqrt(-2*Math.log(Math.max(random(),1e-6)))*Math.cos(random()*Math.PI*2)));
      seed[3]=random();
      return seed;
    });
    function paintRim(context,x,y,radius,side,lift){
      context.save();
      context.translate(x,y);
      context.rotate(roll);
      context.scale(radius,radius);
      // Keep the gold rim at least one output pixel wide. The Canvas
      // projection is illustrative and does not solve for the critical curve.
      const halo=context.createRadialGradient(0,0,.8,0,0,1.31);
      halo.addColorStop(0,"#020204");halo.addColorStop(.32,"#201612");
      halo.addColorStop(.39,"#81532c");halo.addColorStop(.49,"#2c1914");
      halo.addColorStop(1,"#140c0700");
      context.fillStyle=halo;context.fillRect(-1.31,-1.31,2.62,2.62);
      const gold=context.createLinearGradient(0,-1,0,1);
      gold.addColorStop(0,`rgba(255,230,182,${.7+.3*side})`);
      gold.addColorStop(1,`rgba(255,225,175,${.7-.3*side})`);
      context.lineWidth=Math.max(.01,1/radius);
      context.strokeStyle=gold;context.beginPath();context.arc(0,0,1,0,Math.PI*2);context.stroke();
      // A faint returning arc behind the foreground. Both halves come into
      // view edge-on, and recede together as the observer moves overhead.
      const echo=context.createLinearGradient(0,-1.2,0,1.2);
      echo.addColorStop(0,`rgba(255,210,146,${1-Math.max(0,side)})`);
      echo.addColorStop(.5,`rgba(226,158,96,${.45*(1-Math.abs(side))})`);
      echo.addColorStop(1,`rgba(255,198,135,${1+Math.min(0,side)})`);
      context.strokeStyle=echo;context.globalCompositeOperation="lighter";
      context.lineWidth=.014;
      for(let i=0;i<68;i++){
        const offset=i/68,r=1.125+.39*offset;
        const opacity=lift*(1-offset)**3*(.16+.56*particles[i][0]);
        if(opacity<.008)continue;
        context.globalAlpha=opacity;
        context.beginPath();context.arc(0,0,r,0,2*Math.PI);context.stroke();
      }
      context.restore();
    }

    // Same quadratic through the start, midpoint and end of each projected
    // orbit. Sample by RMS projected speed and distribute each sample over
    // four texels; subpixel motion then changes brightness continuously.
    function addTrail(width,alpha,hot){
      const dx=to[0]-from[0],dy=to[1]-from[1];
      const bx=4*(mid[0]-from[0])-2*dx,by=4*(mid[1]-from[1])-2*dy;
      // At close range most orbits are off screen. The quadratic stays
      // inside the hull of its endpoints and control point, even when
      // both endpoints miss a corner the curve passes through.
      const stride=image.width,rows=image.height;
      const controlX=from[0]+.5*(dx+bx),controlY=from[1]+.5*(dy+by);
      if(Math.max(from[0],controlX,to[0])<0||Math.min(from[0],controlX,to[0])>=stride-1||
         Math.max(from[1],controlY,to[1])<0||Math.min(from[1],controlY,to[1])>=rows-1)return;
      const extent=Math.sqrt(dx*dx+dy*dy+(bx*bx+by*by)/3);
      const steps=Math.max(1,Math.ceil(extent*1.3));
      const weight=-Math.log1p(-alpha)*512*width/steps;
      for(let j=0;j<steps;j++){
        const t=(j+.5)/steps,u=t*(1-t);
        const x=from[0]+t*dx+u*bx,y=from[1]+t*dy+u*by;
        if(x<0||y<0||x>=stride-1||y>=rows-1)continue;
        const ix=Math.floor(x),iy=Math.floor(y),k=iy*stride+ix,fx=x-ix,fy=y-iy;
        const amount=weight*Math.sqrt((dx+(1-2*t)*bx)**2+(dy+(1-2*t)*by)**2);
        const left=amount*(1-fx),right=amount*fx;
        const a=left*(1-fy),b=right*(1-fy),c=left*fy,d=right*fy;
        energy[k]+=a;energy[k+1]+=b;energy[k+stride]+=c;energy[k+stride+1]+=d;
        heat[k]+=a*hot;heat[k+1]+=b*hot;heat[k+stride]+=c*hot;heat[k+stride+1]+=d*hot;
      }
    }

    let profile=null;
    return {
      kind:"canvas",canvas:replacement,count:()=>Math.min(state.density,CANVAS_PARTICLES),
      draw() {
        const {width:w,height:h,scale}=size,model=physics.model(state);
        if(!w||!h)return;
        const radius=model.shadow*scale*1.37;
        if(!profile||profile.spin!==model.spin)profile={...physics.emissionProfile(model.spin,model.outer),plunge:physics.plungeProfile(model.spin)};
        const flight=navigation.view(state.viewZoom,state.reducedMotion),viewYaw=state.yaw+flight.orbit+state.drift;
        const tilt=state.tilt*Math.PI/180,inclination=Math.sin(tilt);
        const lift=Math.cos(tilt)**3,side=Math.tanh(18*inclination),count=this.count();
        const cx=w*.5+model.offset*scale,cy=h*.5;
        const focal=flight.distance*scale,key=[w,h,size.dpr,model.spin,tilt,radius,state.galaxy,state.interacting].join(":");
        if(key!==backdropKey||state.galaxy&&Math.abs(backdropYaw-viewYaw)*focal>.5){
          if(backdrop.width!==w)backdrop.width=w;
          if(backdrop.height!==h)backdrop.height=h;
          if(state.galaxy)drawSky(viewYaw,tilt,focal);
          else {background.fillStyle="#08090d";background.fillRect(0,0,w,h);}
          // A turn moves the stars but leaves the rim and its returning
          // arcs fixed. Cache their native pixels on integer boundaries
          // up to 4 MiB. At high zoom paint directly into the viewport.
          const half=Math.ceil(1.53*radius)+1;
          if(half>512)paintRim(background,cx,cy,radius,side,lift);
          else{
            const x=Math.floor(cx)-half,y=Math.floor(cy)-half;
            if(key!==backdropKey){
              if(rim.width!==2*half||rim.height!==2*half)rim.width=rim.height=2*half;
              else rimContext.clearRect(0,0,rim.width,rim.height);
              paintRim(rimContext,cx-x,cy-y,radius,side,lift);
            }
            background.drawImage(rim,x,y);
          }
          backdropKey=key;backdropYaw=viewYaw;
        }
        output.drawImage(backdrop,0,0);

        // One texel spans the narrowest stroke (.009 radii). At high
        // zoom keep at least one sample per two CSS pixels within the
        // memory budget. Pad each edge for bilinear interpolation.
        const fit=Math.min(1,Math.sqrt(700000/(w*h)));
        const ratio=Math.min(fit,Math.max(112/radius,.5/size.dpr));
        const width=Math.ceil(w*fit)+2,height=Math.ceil(h*fit)+2;
        if(!image||width!==trails.width||height!==trails.height){
          trails.width=width;trails.height=height;image=raster.createImageData(width,height);
          energy=new Float32Array(width*height);heat=new Float32Array(width*height);
        }else{energy.fill(0);heat.fill(0);}
        const x0=cx*ratio+.5,y0=cy*ratio+.5;
        const co=Math.cos(roll)*radius*ratio,si=Math.sin(roll)*radius*ratio;
        function project(point,angle,span,z){
          const x=Math.cos(angle)*span,y=Math.sin(angle);
          const arch=lift*(.95+.145*span)*Math.exp(-((x/(1.28+.16*span))**2));
          const v=-(inclination*span*y+Math.sign(side)*arch*Math.max(0,y)+z);
          point[0]=x0+x*co-v*si;
          point[1]=y0+x*si+v*co;
        }
        for(let i=0;i<count;i++) {
          const seed=particles[i],orbit=physics.particleOrbit(seed,i,state.time,profile,profile.plunge),r=orbit.r,a=orbit.phi-viewYaw;
          const distance=Math.max(0,(r-model.isco)/(model.outer-model.isco));
          const span=orbit.plunging?1.08+.26*r/model.isco:1.34+5.4*distance,z=.012*seed[2]*span;
          const thermal=Math.pow(physics.sampleProfile(profile,r),.25);
          const shift=physics.compatibilityShift(r,a,tilt,model.spin,profile.constants);
          const hot=Math.min(1,thermal*shift);
          // Fade out the rear trails as the disk passes edge-on. This keeps
          // them from sweeping across the shadow when the bright arc flips.
          const visibility=Math.sin(a)>0?Math.abs(side):1;
          const flux=(.12+.17*inclination**2)*thermal*(.3+shift**1.4)*(1-distance)**1.35;
          const alpha=Math.min(.45,flux)*visibility*(orbit.plunging?.12:1);
          if(alpha<.002)continue;
          const length=(.22+.36*seed[3])/Math.sqrt(span);
          project(from,a-length,span,z);project(mid,a,span,z);project(to,a+length,span,z);
          const stroke=Math.max((.009+.021*seed[3])*radius,1)*ratio;
          addTrail(stroke,alpha,hot);
        }
        // Red is always the brightest channel in this copper palette.
        // Use it as opacity and unpremultiply the other channels. This
        // preserves the light on black and lets bright trails obscure
        // stars without a full-resolution screen blend on every frame.
        const cols=Math.ceil(w*ratio)+2,rows=Math.ceil(h*ratio)+2,pixels=image.data;
        for(let y=0;y<rows;y++)for(let i=y*width,end=i+cols;i<end;i++){
          const k=4*i,e=energy[i],alpha=response[Math.min(4095,Math.floor(e))];
          pixels[k+3]=alpha;
          if(!alpha)continue;
          const t=heat[i],gain=255/alpha;
          pixels[k]=255;
          pixels[k+1]=gain*response[Math.min(4095,Math.floor((67*e+118*t)/255))];
          pixels[k+2]=gain*response[Math.min(4095,Math.floor((27*e+103*t)/255))];
        }
        raster.putImageData(image,0,0,0,0,cols,rows);
        output.drawImage(trails,1,1,w*ratio,h*ratio,0,0,w,h);
        // The compatibility projection does not fabricate a black crossing.
      }
    };
  }

  function activeCanvas(){return renderer?.canvas || canvas;}
  function resize() {
    // Preserve native 2x Retina detail instead of asking the browser to enlarge a 1.5x canvas.
    const bounds=scene.getBoundingClientRect(),dpr=Math.min(window.devicePixelRatio||1,2);
    size={width:Math.round(bounds.width*dpr),height:Math.round(bounds.height*dpr),dpr,scale:Math.min(bounds.width,bounds.height)*dpr*.028*state.viewZoom};
    // Changing the drawing buffer clears it. Keep the last image on screen
    // until the frame that can actually present the new dimensions.
    requestRender();
    syncAccordion();syncPanelLayout();
  }
  function syncAccordion() {
    // Phones keep one group open through native exclusive details, so an open
    // group never pushes the next one out of the short sheet. Desktop panels
    // keep any combination open. Adding the name closes all but the first open group.
    const compact=compactViewport();
    document.querySelectorAll(".control-group").forEach(group=>{
      if(compact&&group.getAttribute("name")!=="control-groups")group.setAttribute("name","control-groups");
      else if(!compact&&group.hasAttribute("name"))group.removeAttribute("name");
    });
  }
  function syncPanelLayout() {
    if(!shell.open){
      scene.style.setProperty("--panel-shift-x","0px");scene.style.setProperty("--panel-shift-y","0px");scene.style.setProperty("--panel-height","0px");scene.style.setProperty("--panel-header-height","0px");
      return;
    }
    // Keep the canvas clearance tied to the rendered panel, including wrapped
    // feedback and safe-area changes, instead of duplicating CSS height guesses.
    const panelBounds=panel.getBoundingClientRect(),sceneBounds=scene.getBoundingClientRect(),compact=(window.innerWidth||sceneBounds.width)<=600;
    scene.style.setProperty("--panel-height",`${Math.max(0,panelBounds.height)}px`);
    // Short phone sheets retain the header while their body scrolls. Its actual
    // height, including preset feedback, defines safe focus/scroll clearance.
    scene.style.setProperty("--panel-header-height",`${Math.max(0,panelHeader?.getBoundingClientRect().height||0)}px`);
    scene.style.setProperty("--panel-shift-x",compact?"0px":`${-Math.min(panelBounds.width,sceneBounds.width)/2}px`);
    // Center the phone image in the actual strip above the sheet, including its
    // bottom safe-area gap. Rect fallbacks also support non-layout test hosts.
    const sceneTop=sceneBounds.top||0,panelTop=Number.isFinite(panelBounds.top)?panelBounds.top:sceneTop+sceneBounds.height-panelBounds.height;
    const freeHeight=Math.max(0,Math.min(sceneBounds.height,panelTop-sceneTop));
    scene.style.setProperty("--panel-shift-y",compact?`${(freeHeight-sceneBounds.height)/2}px`:"0px");
  }
  function animate(now) {
    frame=0;
    // Ambient playback gains nothing above 60 Hz. Skipping every other refresh
    // of a 120 Hz display halves its GPU load with even spacing. Input, eased
    // zoom, journeys and paused refinement always take the next refresh.
    if(!prompt&&!state.paused&&!state.falling&&!state.interacting&&state.viewZoom===state.zoom&&now-drawnAt<AMBIENT_FRAME_MS){
      if(!document.hidden&&!contextLost)frame=requestAnimationFrame(animate);
      return;
    }
    prompt=false;drawnAt=now;
    // Hidden-page suspension and bounded elapsed time avoid jumps after returning to the page.
    const elapsed=Math.max(0,Math.min((now-lastTime)/1000,.05));
    const observationModel=astrophysics.model(state),movie=observationModel.recorded,ready=!movie||renderer.metrics?.dataStatus==="ready",availableTime=renderer.metrics?.latestSimulationTime??renderer.metrics?.historyEndTime??800,continuationStatus=renderer.metrics?.continuationStatus,terminalFallback=movie&&["unavailable","failed","finite-3d"].includes(continuationStatus);
    let terminalMessage="持续求解已停止，已暂停在最后有效画面。";
    if(continuationStatus==="unavailable")terminalMessage="持续求解不可用，已暂停在有限片段末时刻。";
    else if(continuationStatus==="finite-3d")terminalMessage="已到三维计算历史末时刻；请继续运行独立求解器并更新快照。";
    if(!state.paused&&!document.hidden&&ready){
      if(state.falling){
        const previousZoom=state.zoom;
        const m=observationModel,candidateRadius=astrophysics.advanceFall(state.flightRadius,m,state.tilt,elapsed*state.speed*8);
        if(movie&&astrophysics.observationTime({...state,flightRadius:candidateRadius},m)>availableTime+1e-6){
          const budget=Math.max(0,availableTime-astrophysics.observationStart(state,m)-state.time*8);let lo=astrophysics.minimumRadius(m,"infall"),hi=m.initialObserverDistance;
          for(let i=0;i<28;i++){const radius=(lo+hi)/2,camera=astrophysics.camera({...state,flightRadius:radius},m);if(camera.coordinateTime>budget)lo=radius;else hi=radius;}
          state.flightRadius=(lo+hi)/2;state.zoom=state.viewZoom=astrophysics.zoomForRadius(state.flightRadius,m);state.waitingForData=!terminalFallback;
          // A failed continuation has no future snapshot to wait for. Stop the
          // journey at the last valid event instead of pinning free fall forever.
          if(terminalFallback){state.falling=false;state.paused=true;updateUI(terminalMessage);}
        } else {
          state.flightRadius=candidateRadius;state.zoom=state.viewZoom=astrophysics.zoomForRadius(state.flightRadius,m);state.waitingForData=false;
          if(state.flightRadius<=astrophysics.minimumRadius(m,"infall")+1e-9){state.falling=false;state.paused=true;updateUI("旅程已跨越外视界；暂停在当前观察位置，Esc 返回。");}
        }
        if(state.falling&&state.zoom!==previousZoom)updateZoomControls();
      } else if(movie){
        // Only recorded scenes have a history boundary to check before
        // advancing the clock. Use the current lens until easing runs below.
        const m=observationModel,flight=astrophysics.camera(state,m);
        const nextTime=state.time+elapsed*state.speed,candidateTime=astrophysics.observationTime({...state,time:nextTime},m,flight);
        if(candidateTime>availableTime+1e-6){state.time=Math.max(state.time,(availableTime-astrophysics.observationStart(state,m)-flight.coordinateTime)/8);state.waitingForData=!terminalFallback;if(terminalFallback){state.falling=false;state.paused=true;updateUI(terminalMessage);}}
        else {state.time=nextTime;state.waitingForData=false;}
      } else state.time+=elapsed*state.speed;
    }
    const movingBefore=state.viewZoom!==state.zoom;
    state.viewZoom=navigation.smoothZoom(state.viewZoom,state.zoom,elapsed,state.reducedMotion);
    size.scale=Math.min(size.width,size.height)*.028*state.viewZoom;
    const moving=state.viewZoom!==state.zoom,wasInteracting=state.interacting;
    state.interacting=gestures.active||rangePointers.size>0||moving||(state.falling&&!state.paused);
    // Finishing a drag, journey or eased zoom must refine even if the final
    // camera values are unchanged from the last coarse frame.
    if((movingBefore&&!moving)||(wasInteracting&&!state.interacting))renderer.refine?.();
    const flight=renderer.physical?astrophysics.camera(state,observationModel):navigation.view(state.viewZoom,state.reducedMotion);
    // Idle drift runs only for the full-view framing: the zoom journey owns the orbit
    // beyond 1.4x, the open panel keeps the stage, and a recent interaction holds it off.
    // Reduced motion freezes the camera immediately, even when disk playback is enabled.
    if(state.reducedMotion)driftRate=0;
    else if(!state.paused&&!document.hidden){
      const suppressed=state.falling||gestures.active||rangePointers.size>0||shell.open||flight.stage!=="observe"||(driftUntil!==null&&now-driftUntil<navigation.drift.waitSeconds*1000);
      const advanced=navigation.driftStep(driftAngle,driftRate,elapsed,suppressed);
      driftAngle=advanced.angle;driftRate=advanced.rate;state.drift=driftAngle;
    }
    lastTime=now;
    try {
      // The GPU renderer resizes its own buffer with the frame that fills it.
      if(!renderer.physical){
        const surface=activeCanvas();
        if(surface.width!==size.width)surface.width=size.width;
        if(surface.height!==size.height)surface.height=size.height;
      }
      if(imageRequested)renderer.recomposite?.();
      const composites=renderer.metrics?.composites;
      renderer.draw(elapsed);
      // The drawing buffer is only readable in the task that filled it. A
      // trace split over several frames keeps the request until it lands.
      if(imageRequested&&(!renderer.physical||renderer.metrics.composites!==composites))saveImage(observationModel);
    }
    catch(error){
      // WebGL can lose the context during an allocation, before dispatching
      // webglcontextlost. The recovery handler owns that frame and its retry.
      if(renderer.physical&&canvas.getContext("webgl2").isContextLost())return;
      throw error;
    }
    updateTimingReadout();
    const message=observationMessage(observationModel,flight);
    // The overlay is also a live region. A stationary explanation only needs
    // one announcement, even while the sky or simulation keeps animating.
    if(flightStatus.textContent!==message){
      flightStatus.textContent=message;
      flightStatus.hidden=!message;
    }
    updateLoadProgress();
    updateSampleReadout();
    updateSolverReadout(movie,renderer.metrics);
    if(movie&&renderer.metrics?.movieEnded&&!state.paused){
      // Keep the terminal fallback finite: no future continuation means no
      // reason to schedule another animation frame at the same observation.
      state.paused=true;state.falling=false;state.waitingForData=false;updateUI(terminalMessage);
    }
    // Interior observers still receive light. No cinematic opacity parks them.
    if((moving||!state.paused)&&!document.hidden&&!contextLost&&!frame)frame=requestAnimationFrame(animate);
  }
  // Kept out of the live region: a long download would otherwise be read aloud
  // at every step. The native progress element still reports its value.
  function updateLoadProgress() {
    const metrics=renderer.metrics,loading=Boolean(renderer.physical&&astrophysics.scenes[state.scene].flow==="grmhd3d"&&metrics.dataStatus==="loading");
    if(!loading&&!loadProgress.hidden&&document.activeElement===cancelLoad)canvas.focus();
    loadProgress.hidden=!loading;
    if(!loading)return;
    const {loaded,total}=metrics.dataProgress||{loaded:0,total:0},mebibytes=bytes=>(bytes/2**20).toFixed(0);
    loadBar.value=total?loaded/total:0;
    loadAmount.textContent=loaded<total||!total?(total?`${mebibytes(loaded)} / ${mebibytes(total)} MiB`:"正在连接"):"正在准备画面";
  }
  function saveImage(model) {
    imageRequested=false;
    const time=model.recorded?renderer.metrics.observationTime:state.time*8;
    const name=`interstellar-${state.scene}-t${Math.round(time??0)}.png`;
    activeCanvas().toBlob(blob=>{
      if(!blob){status.textContent="未能生成图片，请重试。";return;}
      const link=document.createElement("a"),url=URL.createObjectURL(blob);
      link.href=url;link.download=name;link.click();
      // Safari reads the object URL after the click has returned.
      setTimeout(()=>URL.revokeObjectURL(url),60000);
      status.textContent=`已保存当前画面：${name}`;
    },"image/png");
  }
  function observationMessage(model,flight) {
    if(model.diskTemperature&&renderer.metrics?.turbulenceStatus==="error")return "湍流数据未能加载，已改用平滑薄盘模型。刷新可重试。";
    if(model.recorded){
      const metrics=renderer.metrics,dataLabel=model.flow==="grmhd3d"?"三维 GRMHD":"热流";
      if(metrics.dataStatus==="error")return metrics.dataError||`${dataLabel}历史未能载入 · 展开控制选择热盘或刷新重试`;
      if(metrics.dataStatus!=="ready")return `正在载入${dataLabel}历史…`;
      if(metrics.continuationStatus==="unavailable")return "持续求解不可用 · 已回退到有限片段播放";
      if(metrics.continuationStatus==="failed")return "持续求解已停止 · 保留最后有效画面";
      if(state.waitingForData)return `等待热流数据 · 最新完整状态 t=${(metrics.latestSimulationTime??metrics.historyEndTime).toFixed(0)}`;
    }
    if(flight.stage==="inside"||flight.stage==="approach"){
      if(!renderer.physical)return "兼容粒子投影 · 未计算视界内观察";
      if(flight.stage==="inside")return "已跨越外视界 · 外界光仍可抵达 · Esc 返回";
      return state.observer==="static"?"接近静止观察极限 · 可切换自由落体":"沿自由落体轨迹接近视界 · Esc 返回";
    }
    if(renderer.physical&&model.flow==="thermal"&&!model.diskOuterRadius&&flight.r===model.initialObserverDistance&&state.tilt===0&&state.band==="visible"&&state.display==="intensity"){
      return "正侧视时，前景盘气体遮挡内盘。上下拖动画面可改变盘面仰角。";
    }
    return "";
  }
  // Work requested by the user must not wait for the ambient cadence.
  function requestRender() {
    prompt=true;scheduleFrame();
  }
  function scheduleFrame() {
    if(frame||document.hidden||!renderer||contextLost)return;
    lastTime=performance.now();frame=requestAnimationFrame(animate);
  }
  try {renderer=createWebGLRenderer()||createCanvasRenderer();}
  catch(error) {
    console.warn("Graphics capability unavailable; enabling compatibility renderer.",error);
    try {renderer=createCanvasRenderer();}
    catch {status.textContent="此浏览器无法显示粒子画面，请使用支持图形加速的浏览器重试。";shell.open=true;return;}
  }
  if(renderer.kind==="canvas") {
    defaults.density=CANVAS_PARTICLES;state.density=CANVAS_PARTICLES;fields.density.min="1000";fields.density.max=String(CANVAS_PARTICLES);fields.density.step="500";
    Object.values(choices).forEach(element=>element.disabled=true);fields.charge.disabled=true;fields.exposure.disabled=true;
    // The particle projection cannot model a lensed residual disc.
    defaults.observer="static";Object.assign(state,presetSettings("quasar"));document.querySelector('label[for="density"]').textContent="粒子数量";
    document.querySelectorAll('[data-model="reissner"],[data-model="kerr-newman"]').forEach(button=>button.disabled=true);
    status.textContent="兼容粒子投影；热流、偏振和视界内观察需要 WebGL2。";
  }
  // Compare effective spin/charge, not dormant slider values in metrics that
  // suppress them. Framing, playback, display and exposure are independent.
  // The header names what changed, so the reason no longer needs its own paragraph.
  function presetDeviations(model) {
    const preset=astrophysics.scenes[state.scene],same=(a,b)=>Math.abs(a-b)<=1e-9,changed=[];
    if(state.model!==preset.model)changed.push("时空");
    if(!same(model.spin,preset.spin))changed.push("自旋");
    if(!same(model.charge||0,preset.charge))changed.push("电荷");
    if(state.band!==preset.band)changed.push("波段");
    return changed;
  }
  function isPresetCustomized(model) {return presetDeviations(model).length>0;}
  // Double-clicking a parameter name restores the value the current scene starts with.
  function presetValue(key) {
    const preset=astrophysics.scenes[state.scene];
    return {spin:preset.spin,charge:preset.charge,tilt:preset.tilt,zoom:defaults.zoom,exposure:defaults.exposure,speed:defaults.speed,density:defaults.density}[key];
  }
  // Only the volume slider uses tier indices. The public density limits
  // and the user's exact budget remain independent of this presentation.
  const densityRange={min:fields.density.min,max:fields.density.max,step:fields.density.step};
  const volumeRange={min:"0",max:String(astrophysics.samplingTiers.length-1),step:"1"};
  function updateDensityControl(volume) {
    const slider=fields.density,range=volume?volumeRange:densityRange;
    if(slider.step!==range.step)Object.assign(slider,range);
    const tier=astrophysics.samplingTier(state.density);
    const position=volume?astrophysics.samplingTiers.indexOf(tier):state.density;
    let label=state.density.toLocaleString("zh-CN");
    if(volume)label=`${tier.name} · ${tier.volumeActive.toLocaleString("zh-CN")} / ${tier.volumePaused.toLocaleString("zh-CN")}`;
    else if(renderer.physical)label=`${tier.name} · ${label}`;
    syncRange(slider,position,label);
    document.getElementById("density-value").textContent=label;
    document.getElementById("density-help").textContent=volume
      ?"两项分别为播放或交互时、暂停精绘时的单次光线上限。实际数量随 GPU 负载和画面尺寸调整，边缘补采样另计。"
      :"档位越高，画面越细，也越耗 GPU。读数显示主网格光线数，边缘补采样另计。";
  }
  function formatEntry(key,value) {
    const fixed=value.toFixed(entryDigits[key]);
    // Keep extra entered digits and the exact joint spin/charge boundary. The
    // zoom derived from a journey radius is a live readout to two decimals.
    if(Number(fixed)===value||(key==="zoom"&&Number.isFinite(state.flightRadius)))return fixed;
    return String(value);
  }
  function syncRange(element,position,text) {
    element.value=String(position);
    // Native ranges snap assigned values to their step grid. An exact entry
    // can lie between ticks, especially at a joint spin/charge limit.
    if(element!==fields.zoom&&element!==fields.density&&element.step!=="any"&&Number(element.value)!==position){
      element.step="any";
      element.value=String(position);
    }
    const min=Number(element.min),span=Number(element.max)-min;
    element.style.setProperty("--progress",`${span>0?(position-min)/span*100:0}%`);
    if(element.getAttribute("aria-valuetext")!==text)element.setAttribute("aria-valuetext",text);
  }
  function syncEntry(box,text) {
    if(editingValue===box)return;
    if(box.value!==text)box.value=text;
    if(box.validity.stepMismatch)box.step="any";
  }
  function updateZoomControls() {
    const text=formatEntry("zoom",state.zoom);
    syncRange(fields.zoom,zoomToPosition(state.zoom),`${text} ×`);
    syncEntry(valueInputs.zoom,text);
    const summary=`${state.falling?"旅程中":state.observer==="static"?"静止观察":"自由落体"} · ${state.tilt}° · ${state.zoom.toFixed(1)}×`;
    if(cameraMeta.textContent!==summary)cameraMeta.textContent=summary;
  }
  // Updating textContent replaces its text node, even on a hidden panel.
  // Most values stay put across many animation frames.
  function setReadout(id,text) {
    const element=document.getElementById(id);
    if(element.textContent!==text)element.textContent=text;
  }
  function updateTimingReadout() {
    const metrics=renderer.metrics,source=metrics?.timingSource;
    const label={"gpu-query":"GPU 查询","gpu-query-pending":"等待 GPU 查询","cpu-submission":"CPU 提交耗时（GPU 计时不可用）","cpu-submission-disjoint":"CPU 提交耗时（GPU 查询失效）",mixed:"混合（GPU 查询与 CPU 提交）"}[source]||"等待首帧计时";
    // Throttled diagnostics retain their original version; stale counts must
    // not look like a completed health check for the current observation.
    const diagnostic=metrics?.diagnosticCurrent===false?" · 诊断待更新":"";
    setReadout("timing-source",renderer.physical?`计时来源：${label}${diagnostic}`:"计时来源：Canvas 投影");
  }
  function updateSampleReadout() {
    const metrics=renderer.metrics,progress=renderer.physical&&metrics?.progressiveTarget>1?` · ${metrics.progressiveSamples}/${metrics.progressiveTarget} 次细化`:"";
    // Count stays the actual per-pass ray pixels. Separate progress reports the
    // finite display sampling work without inflating the configured ray budget.
    setReadout("particle-count",`${renderer.count().toLocaleString("zh-CN")} ${renderer.physical?"光线":"PT"}${progress}`);
  }
  function updateSolverReadout(recorded,metrics={}) {
    // This is a local simulation projected onto the optical disk, independent
    // of the global radio simulation and its solver diagnostics.
    if(state.scene==="afterglow"){
      const label={ready:"三维磁流体湍流",error:"平滑薄盘"}[metrics.turbulenceStatus]||"正在载入湍流";
      if(modelMeta.textContent!==label)modelMeta.textContent=label;
    }else if(modelMeta.textContent!=="当前场景说明")modelMeta.textContent="当前场景说明";
    if(!recorded)return;
    const stateLabel={loading:"初始化",ready:"持续求解",computing:"计算中",backpressure:"等待缓存消费",paused:"求解暂停",unavailable:"有限片段回退",failed:"求解失败","finite-3d":"全局三维 GRMHD 历史"}[metrics.continuationStatus]||"持续求解准备中";
    const solverState=metrics.dataStatus==="error"?"历史未能载入":stateLabel;
    setReadout("solver-status",solverState);
    setReadout("solver-meta",solverState);
    const ready=metrics.dataStatus==="ready";
    setReadout("solver-grid",ready?`${metrics.grmhdResolution.join(" × ")} · ${metrics.grmhdFrames} 个计算快照`:"网格与历史待校验");
    setReadout("solver-latest",ready?`最新 t=${metrics.latestSimulationTime.toFixed(0)}`:"等待计算数据");
    setReadout("solver-observation",ready?`观测 t=${(metrics.observationTime??metrics.simulationTime??350).toFixed(0)}`:"观测时刻待选定");
    setReadout("solver-rate",metrics.continuationStatus==="finite-3d"?"独立原生求解器":`${(metrics.solverStepRate??0).toFixed(1)} GM/c³/s`);
    let history=metrics.historyMissing?"光路历史缺失 · 仅使用缓存窗口":"历史完整";
    if(!ready)history=metrics.dataStatus==="error"?"无可用计算历史":"历史待校验";
    else if(metrics.continuationStatus==="unavailable")history="有限片段回退 · 不宣称持续求解";
    else if(metrics.continuationStatus==="finite-3d")history="有限三维快照 · 不外推未计算时刻";
    setReadout("solver-history",history);
    const diagnostics=metrics.solverDiagnostics;
    if(metrics.nativeDiagnostics)setReadout("solver-diagnostics",`原生 divB ${metrics.nativeDiagnostics.maxDivB.toExponential(1)} · 四速度误差 ${metrics.nativeDiagnostics.maxVelocityNormError.toExponential(1)}`);
    else setReadout("solver-diagnostics",diagnostics?.length>=8?`质量 ${(diagnostics[4]*100).toFixed(3)}% · 内能 ${(diagnostics[5]*100).toFixed(3)}% · 坐标 divB~${diagnostics[6].toExponential(1)} · u漂移 ${diagnostics[7].toExponential(1)}`:"守恒与约束诊断等待中");
    setReadout("render-state",state.paused?"画面已暂停":state.waitingForData?"等待热流数据":metrics.continuationStatus==="computing"?"持续求解中":"相对论辐射成像");
  }
  function snapshot() {
    const model=renderer.physical?astrophysics.model(state):physics.model(state);
    return {scene:state.scene,model:state.model,spin:model.spin,charge:model.charge||0,isco:model.isco,mass:model.mass,accretionRate:model.mdot,band:state.band,display:state.display,galaxy:state.galaxy,observer:state.observer,look:state.look,falling:state.falling,waitingForData:state.waitingForData,exposure:state.exposure,tilt:state.tilt,speed:state.speed,density:state.density,samples:{budget:state.density,actual:renderer.count(),passes:renderer.metrics?.progressiveSamples??1,targetPasses:renderer.metrics?.progressiveTarget??1,total:renderer.metrics?.progressiveRaySamples??renderer.count()},zoom:state.zoom,flight:renderer.physical?astrophysics.camera(state,model):navigation.view(state.viewZoom,state.reducedMotion),paused:state.paused,controlsExpanded:shell.open,presetCustomized:isPresetCustomized(model),computationalRadius:renderer.physical?model.computationalRadius:null,initialObserverDistance:renderer.physical?model.initialObserverDistance:null,latestSimulationTime:renderer.metrics?.latestSimulationTime??null,observationTime:renderer.metrics?.observationTime??null,solverStepRate:renderer.metrics?.solverStepRate??0,solverDiagnostics:renderer.metrics?.solverDiagnostics??null,historyMissing:Boolean(renderer.metrics?.historyMissing),timingSource:renderer.metrics?.timingSource||(renderer.physical?"pending":"canvas-projection"),render:renderer.metrics?{...renderer.metrics}:{mode:"canvas-projection"}};
  }
  function updatePresetStatus(model) {
    const volume=model.flow==="grmhd3d",deviations=presetDeviations(model),customized=deviations.length>0;
    const customizedLabel=document.querySelector("#preset-customized");
    customizedLabel.hidden=!customized;customizedLabel.textContent=customized?`已自定义：${deviations.join("、")}`:"已自定义";
    document.querySelector("#restore-preset").hidden=!customized&&!volume;
    document.querySelector("#restore-preset").textContent=volume?"重置三维场景":"恢复预设";
    document.querySelector("#preset-status").hidden=!customized&&!volume;
    // A referenced description is read even while hidden, so reference it only while it applies.
    choices.scene.setAttribute("aria-describedby",customized?"preset-customized preset-help":"preset-help");
  }
  function updateUI(message) {
    const model=renderer.physical?astrophysics.model(state):physics.model(state);
    const recorded=renderer.physical&&model.recorded,volume=recorded&&model.flow==="grmhd3d";
    // Solver visibility only changes with the preset, never with frame time.
    document.querySelector("#solver-readout").hidden=!recorded;
    document.querySelector("#solver-group").hidden=!recorded;
    const orbital=renderer.physical&&Boolean(model.orbit);
    // Recorded data and the orbital trajectory both fix the metric.
    const locked=recorded||orbital;
    // The header can grow by a full row on the first deviation. Keep its
    // geometry until pointer release, including the native track-press input.
    if(!adjusting)updatePresetStatus(model);
    let metricHelp="调整当前场景预设的物理参数。";
    if(volume)metricHelp="三维数据固定为史瓦西时空，a=0、Q=0；选择其它热盘预设可调整时空。";
    else if(recorded)metricHelp="模拟数据固定为克尔时空，a=0.9375、Q=0；请先选择热盘预设再调整时空。";
    else if(orbital)metricHelp="绕行坠落轨迹采用无自旋、无电荷的史瓦西时空；选择其它热盘预设可切换时空。";
    // A locked metric shows one notice in place of disabled spacetime controls.
    const physicsHelp=document.querySelector("#physics-help");physicsHelp.textContent=metricHelp;physicsHelp.hidden=!locked;
    // The generic description stays available to assistive technology. Only
    // the two scenes with extra playback constraints need visible guidance.
    const presetHelp=document.querySelector("#preset-help");presetHelp.classList.toggle("generic",!volume&&!orbital);
    presetHelp.textContent=volume?"原生求解器计算全局三维状态；网页实时追踪光线，计算历史不循环。":orbital?"实时计算轨迹、弯曲光路与转动发光结构；点击下方“旅程”开始。":"载入一组物理参数、波段与初始视角。";
    const observerHelp=orbital?"E=1、L=3.995 · 轨道倾角决定飞行平面；回放速度缩放固有时间。":"按固有时间沿自由落体轨迹移动，计算运动像差与频移。";
    document.querySelector("#observer-help").textContent=state.observer==="static"?"静止观察仅限能层以外；启动旅程会切换到自由落体。":observerHelp;
    document.querySelector("#look-control").hidden=!orbital||state.observer!=="infall";
    document.querySelector('label[for="tilt"]').textContent=orbital&&state.observer==="infall"?"轨道倾角":"盘面仰角";
    // Use the signed setting for both disc elevation and orbital inclination.
    // Camera gestures, presets and exact values all pass through this update.
    toggle.style.setProperty("--tilt",`${state.tilt}deg`);
    // Spin and charge rows appear only for the metrics that use them.
    const spinActive=["kerr","kerr-newman"].includes(state.model),chargeActive=["reissner","kerr-newman"].includes(state.model);
    document.querySelector("#model-control").hidden=locked;
    document.querySelector("#spin-row").hidden=locked||!spinActive;
    document.querySelector("#charge-row").hidden=locked||!chargeActive||!renderer.physical;
    const spinBound=Math.sqrt(Math.max(0,.998**2-(model.charge||0)**2));
    fields.spin.min=String(-spinBound);fields.spin.max=String(spinBound);
    fields.charge.max=String(Math.min(.95,Math.sqrt(Math.max(0,.998**2-model.spin**2))));
    updateDensityControl(volume);
    updateZoomControls();
    // Native sliders expose the joint subextremal constraint before input.
    fields.spin.disabled=!spinActive||recorded;
    fields.charge.disabled=!chargeActive||recorded||!renderer.physical;
    // Only uncommitted typing owns a number field. Focus alone still allows
    // a wheel gesture, journey or external configuration to update the readout.
    for(const [key,box] of Object.entries(valueInputs)){
      if(key==="zoom")continue;
      const value=key==="spin"?model.spin:key==="charge"?(model.charge||0):state[key];
      const text=formatEntry(key,value);
      const unit=key==="tilt"?"°":key==="speed"||key==="exposure"?" ×":"";
      syncRange(fields[key],value,text+unit);
      box.disabled=fields[key].disabled;
      if(key==="spin"||key==="charge"){box.min=fields[key].min;box.max=fields[key].max;}
      syncEntry(box,text);
    }
    Object.entries(choices).forEach(([key,element])=>element.value=state[key]);
    // The current hot-plasma solver is monochromatic at 230 GHz. Disabling
    // other bands is preferable to presenting a single-frequency value as a
    // visible/X-ray band integral; those bands remain available for thermal disks.
    for(const option of choices.band.options||[])option.disabled=recorded&&option.value!=="radio";
    document.querySelector("#mass-value").textContent=model.mass?`${model.mass.toLocaleString("zh-CN")} M☉`:"投影示意";
    document.querySelector("#accretion-value").textContent=!renderer.physical?"未标定":model.mdot?model.mdot.toExponential(1):"无吸积";
    galaxy.disabled=state.display==="accuracy"||state.display==="circular";
    galaxy.setAttribute("aria-pressed",String(state.galaxy&&!galaxy.disabled));
    const galaxyHelp=document.getElementById("galaxy-help");
    if(galaxy.disabled)galaxyHelp.textContent="当前显色只显示偏振或诊断数据。";
    else if(state.band==="radio"||state.band==="xray")galaxyHelp.textContent="光学衬景，独立于当前波段的辐射读数。";
    else if(model.flow==="thermal"&&!model.diskOuterRadius)galaxyHelp.textContent="远观时，暗淡的外盘区域会叠加宽视场银河衬景。";
    else galaxyHelp.textContent="显示模拟星带、尘埃暗带和恒星。";
    const bandHelp={visible:"380–780 nm · 光谱积分",xray:"0.5–10 keV · 强度显色",radio:"230 GHz · 强度显色",bolometric:"总辐射 · 强度显色"};
    if(model.diskTemperature)bandHelp.xray+="。低温盘的 X 射线极弱，切回可见光可观察盘面。";
    document.querySelector("#band-help").textContent=bandHelp[state.band];
    let intensityHelp="颜色由波段与辐射强度决定。";
    if(state.band===model.band){
      if(recorded)intensityHelp="远观时增强射电暗部和流动纹理，显示热流的层次。";
      else if(model.flow==="vacuum")intensityHelp="点亮偏折的星光，观察无盘黑洞的透镜环。";
      else intensityHelp="远观时采用电影化调色，突出盘面细丝和光环。";
    }
    document.querySelector("#display-help").textContent={intensity:intensityHelp,linear:"短线方向为线偏振方向，长度对应偏振比例。",circular:"橙色为正 V，蓝色为负 V；比例显示增益 20。",accuracy:"粉色为未收敛，红色为无效；绿色显示局部积分误差。"}[state.display];
    document.querySelector("#isco-value").textContent=`${model.isco.toFixed(2)} r_g`;
    document.querySelectorAll("[data-model]").forEach(button=>{
      button.setAttribute("aria-pressed",String(button.dataset.model===state.model));
      const incompatible=recorded&&button.dataset.model!==astrophysics.scenes[state.scene].model||orbital&&button.dataset.model!=="schwarzschild";
      button.disabled=incompatible||!renderer.physical&&["reissner","kerr-newman"].includes(button.dataset.model);
      button.title=incompatible?metricHelp:"";
    });
    // Collapsed group headers summarize their current values.
    const metricName={schwarzschild:"史瓦西",kerr:"克尔",reissner:"带电静止","kerr-newman":"带电旋转"}[state.model];
    const trim=value=>String(Number(value.toFixed(4)));
    document.querySelector("#physics-meta").textContent=[metricName,spinActive?`a ${trim(model.spin)}`:"",chargeActive?`Q ${trim(model.charge||0)}`:"",locked?"已锁定":""].filter(Boolean).join(" · ");
    document.querySelector("#imaging-meta").textContent=`${{visible:"可见光",xray:"X 射线",radio:"230 GHz",bolometric:"总辐射"}[state.band]} · ${{intensity:"强度",linear:"线偏振",circular:"圆偏振",accuracy:"精度诊断"}[state.display]} · ${state.exposure.toFixed(2)}×`;
    // Model notes show the paragraphs that describe the current scene; general notes always show.
    const sceneInfo=astrophysics.scenes[state.scene],notes=new Set(["all"]);
    if(sceneInfo.diskTemperature)notes.add("afterglow");
    else if(sceneInfo.flow==="thermal")notes.add("thermal");
    if(sceneInfo.flow==="grmhd")notes.add("grmhd");
    if(sceneInfo.flow==="grmhd3d")notes.add("grmhd3d");
    if(state.scene==="plunge")notes.add("plunge");
    if(state.scene==="hotspot")notes.add("hotspot");
    if(chargeActive)notes.add("charged");
    document.querySelectorAll("[data-note]").forEach(note=>{note.hidden=!notes.has(note.dataset.note);});
    document.querySelector("#computational-radius-value").textContent=renderer.physical?`${model.computationalRadius} r_g`:"投影示意";
    document.querySelector("#observer-distance-value").textContent=renderer.physical?`${model.initialObserverDistance} r_g`:"投影示意";
    updateTimingReadout();
    document.querySelectorAll("[data-preset]").forEach(button=>{
      const chosen=button.dataset.preset==="top"?state.tilt===78&&state.zoom===.9:state.tilt===18&&state.zoom===1;
      button.setAttribute("aria-pressed",String(chosen));
    });
    document.querySelector("#pause").setAttribute("aria-pressed",String(state.paused));
    document.querySelector("#pause-label").textContent=state.paused?"播放":"暂停";
    document.querySelector("#pause-icon").setAttribute("d",state.paused?"M6 4l9 6-9 6Z":"M7 4v12M13 4v12");
    updateSampleReadout();
    document.querySelector("#render-state").textContent=renderer.kind==="canvas"?"兼容示意":state.paused?"画面已暂停":"相对论辐射成像";
    // The journey lives in the fixed action row: a short visible label inside a full accessible name.
    const fallButton=document.querySelector("#fall"),completed=orbital&&Number.isFinite(state.flightRadius)&&state.flightRadius<=astrophysics.minimumRadius(model,"infall")+1e-9;
    fallButton.disabled=!renderer.physical||state.reducedMotion;fallButton.setAttribute("aria-pressed",String(state.falling));
    const journey=orbital?"绕行坠落旅程":"自由落体旅程",start=completed?"重播":"开始",fallName=state.falling?`停止${journey}`:`${start}${journey}`;
    fallButton.setAttribute("aria-label",fallName);fallButton.title=fallName;
    document.querySelector("#fall-label").textContent=state.falling?"停止":completed?"重播":"旅程";
    updateSolverReadout(recorded,renderer.metrics);if(message)status.textContent=message;
    if(renderer.physical){clearTimeout(linkTimer);linkTimer=setTimeout(updateLink,300);}
  }
  // The address records what differs from the scene's initial observation, so
  // the startup view keeps a clean URL. The ray budget belongs to the device.
  const sharedKeys=["model","spin","charge","band","display","observer","look","tilt","yaw","zoom","exposure","galaxy"];
  const initialSettings=sceneId=>({...defaults,...presetSettings(sceneId)});
  function updateLink() {
    clearTimeout(linkTimer);
    const initial=initialSettings(state.scene),query=new URLSearchParams();
    if(state.scene!==startupScene)query.set("scene",state.scene);
    for(const key of sharedKeys){
      // Gestures leave long fractions. Spin and charge stay exact, because
      // rounding could push a joint limit past the subextremal bound.
      const value=key==="yaw"||key==="zoom"?Number(state[key].toFixed(3)):state[key];
      if(value!==initial[key])query.set(key,value);
    }
    const hash=query.toString();
    if(location.hash.slice(1)===hash)return;
    try{history.replaceState(history.state,"",hash?`#${hash}`:location.pathname+location.search);}
    catch{/* A sandboxed frame may refuse; the view itself is unaffected. */}
  }
  function openLink(restore=false) {
    const initial=initialSettings(startupScene),entries=[];
    for(const [key,text] of new URLSearchParams(location.hash.slice(1))){
      if(key!=="scene"&&!sharedKeys.includes(key))continue;
      let value=text;
      if(typeof initial[key]==="number")value=text.trim()?Number(text):NaN;
      if(typeof initial[key]==="boolean"&&(text==="true"||text==="false"))value=text==="true";
      entries.push([key,value]);
    }
    if(!entries.length&&!restore)return;
    const {scene:requestedScene=startupScene,...linked}=Object.fromEntries(entries);
    const known=Object.hasOwn(astrophysics.scenes,requestedScene),linkedScene=known?requestedScene:startupScene;
    // A scene change alone keeps display, exposure and similar choices, so the
    // link also states the initial value of everything it leaves out.
    const start=initialSettings(linkedScene),base={scene:linkedScene,...Object.fromEntries(sharedKeys.map(key=>[key,start[key]]))};
    if(known)try{applySettings({...base,...linked},"已打开链接中的视角。");return;}catch{/* Keep the valid parameters below. */}
    for(const patch of [base,...Object.entries(linked).map(([key,value])=>({[key]:value}))]){
      try{applySettings(patch,"链接中的部分参数无效，已忽略。");}catch{/* Ignore only this parameter. */}
    }
  }
  // Selection and restoration use exactly the same initial physics/camera
  // patch; only an explicit configure call can override those preset values.
  function presetSettings(sceneId) {
    const preset=astrophysics.scenes[sceneId];
    return {scene:sceneId,model:preset.model,spin:preset.spin,charge:preset.charge,band:preset.band,tilt:preset.tilt,observer:preset.observer||defaults.observer,look:defaults.look,zoom:defaults.zoom,yaw:defaults.yaw,falling:false,time:0};
  }
  function applySettings(settings,message,{resetCamera=false}={}) {
    // Check the entire update before changing state so failed agent input is atomic.
    const limits={spin:[-.998,.998],charge:[0,.95],tilt:[-89,89],speed:[.1,3],density:[Number(densityRange.min),Number(densityRange.max)],zoom:[navigation.limits.min,navigation.limits.max],exposure:[.05,5]};
    for(const [key,value] of Object.entries(settings)) {
      if(Object.hasOwn(limits,key)) {
        const [min,max]=limits[key];
        if(typeof value!=="number"||!Number.isFinite(value)||value<min||value>max)throw new Error(`${key} must be between ${min} and ${max}`);
        if(key==="density"&&!Number.isInteger(value))throw new Error(`${key} must be an integer`);
      } else if(key==="model") {if(!["schwarzschild","kerr","reissner","kerr-newman"].includes(value))throw new Error("Unsupported model");}
      else if(key==="scene") {if(!Object.hasOwn(astrophysics.scenes,value))throw new Error("Unsupported scene");}
      else if(key==="band") {if(!["visible","xray","radio","bolometric"].includes(value))throw new Error("Unsupported band");}
      else if(key==="display") {if(!["intensity","linear","circular","accuracy"].includes(value))throw new Error("Unsupported display");}
      else if(key==="observer") {if(!["static","infall"].includes(value))throw new Error("Unsupported observer");}
      else if(key==="look") {if(!["flight","center","outward"].includes(value))throw new Error("Unsupported viewing direction");}
      else if(key==="galaxy") {if(typeof value!=="boolean")throw new Error("galaxy must be a boolean");}
      else if(key==="paused") {if(typeof value!=="boolean")throw new Error("paused must be a boolean");}
      else if(key==="falling") {if(typeof value!=="boolean")throw new Error("falling must be a boolean");}
      else if(key==="yaw") {if(typeof value!=="number"||!Number.isFinite(value))throw new Error("yaw must be finite");}
      else throw new Error(`Unknown parameter: ${key}`);
    }
    let patch={...settings};
    const presetApplied=Object.hasOwn(patch,"scene");
    if(presetApplied)patch={...presetSettings(patch.scene),...patch,time:0};
    if(patch.falling===true)patch.observer="infall";
    const next={...state,...patch},candidate=astrophysics.model(next);
    if(candidate.spin**2+candidate.charge**2>.998**2+1e-12)throw new Error("Spin and charge must describe a subextremal black hole");
    // Reject incompatible metrics before touching any state, including time,
    // camera and playback. Changing datasets always requires an explicit scene.
    const source=astrophysics.scenes[next.scene];
    if(candidate.recorded&&(next.model!==source.model||next.spin!==source.spin||next.charge!==source.charge))throw new Error("模拟数据的时空、自旋和电荷固定；请主动选择热盘预设后再修改。");
    if(candidate.recorded&&next.band!=="radio")throw new Error("The recorded hot-flow model currently supports the 230 GHz band");
    if(!candidate.recorded&&candidate.orbit&&(next.model!=="schwarzschild"||next.spin!==0||next.charge!==0))throw new Error("绕行坠落轨迹固定为史瓦西时空，a=0、Q=0；请先选择其它热盘预设再调整时空。");
    if(patch.falling&&(!renderer.physical||state.reducedMotion))throw new Error("Automatic free fall requires WebGL2 and motion enabled");
    if(!renderer.physical&&(["reissner","kerr-newman"].includes(next.model)||["scene","band","display","observer","charge"].some(key=>Object.hasOwn(settings,key)&&next[key]!==state[key])))throw new Error("Physical observation modes require WebGL2");
    // Only an actual change of a camera field resets the journey. Key presence is
    // not enough: requesting free fall always re-states observer=infall, and that
    // repeated value must not discard an already calibrated lens.
    const cameraChange=["scene","model","observer","spin","charge","zoom","yaw","tilt"].some(key=>Object.hasOwn(patch,key)&&patch[key]!==state[key]);
    if(candidate.flow==="grmhd3d"&&state.scene===next.scene&&renderer.metrics?.continuationStatus==="finite-3d"&&cameraChange){
      const selected={...next,viewZoom:next.zoom,flightRadius:null};
      if(astrophysics.observationTime(selected,candidate)>renderer.metrics.latestSimulationTime+1e-6)throw new Error("所选观察事件超出三维计算历史；请先重置三维场景。");
    }
    const restartCamera=cameraChange||resetCamera||presetApplied;
    const resuming=patch.falling===true&&!restartCamera&&Number.isFinite(state.flightRadius)&&Number.isFinite(state.flightLens);
    if(restartCamera){state.falling=false;state.flightRadius=null;state.flightLens=null;state.flightStartRadius=null;}
    const becamePaused=!state.paused&&next.paused;
    // Cancelling the large volume download returns to the view it replaced.
    if(candidate.flow==="grmhd3d"&&astrophysics.scenes[state.scene].flow!=="grmhd3d")volumeReturn=Object.fromEntries(["scene",...sharedKeys].map(key=>[key,state[key]]));
    Object.assign(state,patch);
    // Yaw and accumulated drift both rotate the camera. Reset them together
    // after validation, and snap the eased lens back to its initial framing.
    if(presetApplied||resetCamera){state.viewZoom=state.zoom;driftAngle=state.drift=0;driftRate=0;markDriftInteraction();}
    if(presetApplied){state.waitingForData=false;renderer.resetSimulation?.();}
    // Resuming keeps the lens that fixed the journey's field of view; animate has
    // replaced viewZoom with the journey's own zoom, so re-deriving the lens from
    // it would change the framing mid-fall.
    if(patch.falling===true&&!resuming){
      const camera=astrophysics.camera(state,candidate);
      state.flightRadius=state.flightStartRadius=camera.r;
      state.flightLens=state.viewZoom*camera.r;
    }
    if(state.paused&&frame){cancelAnimationFrame(frame);frame=0;}
    if(becamePaused)renderer.refine?.();
    updateUI(message);requestRender();return snapshot();
  }
  // On phones the sheet steps aside while a slider is dragged: everything but
  // the active row turns invisible so the image stays in view. A tap without
  // movement never triggers it, so a plain click does not flash the panel.
  const endAdjusting=()=>{
    if(!adjusting)return;
    adjusting.row.classList.remove("is-adjusting");panel.classList.remove("adjusting");adjusting=null;
    updatePresetStatus(renderer.physical?astrophysics.model(state):physics.model(state));
  };
  Object.entries(fields).forEach(([key,element])=>{
    const step=element.step;
    // Off-grid values are valid exact entries. Native stepping still uses
    // the original increment for each control (zoom has two different scales).
    for(const control of [element,valueInputs[key]].filter(Boolean)){
      const increment=control.step;
      const stepKeys=control===element?["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","PageUp","PageDown","Home","End"]:["ArrowUp","ArrowDown"];
      control.addEventListener("keydown",event=>{
        if(key==="density"||control.step===increment||!stepKeys.includes(event.key))return;
        control.step=increment;
        // At an endpoint the native key action may emit no input event.
        requestAnimationFrame(()=>updateUI());
      });
    }
    element.addEventListener("input",()=>{
      if(key!=="density"&&element.step!==step)element.step=step;
      const position=Number(element.value);
      let value=position;
      if(key==="zoom")value=positionToZoom(position);
      if(key==="density"&&state.scene==="grmhd3d")value=astrophysics.samplingTiers[position].density;
      try{applySettings({[key]:value});}catch(error){updateUI(error.message);}
    });
    element.addEventListener("pointerdown",event=>{
      if(event.button!==0)return;if(key!=="exposure")rangePointers.add(event.pointerId);
      const row=element.closest?.(".parameter");
      if(row&&compactViewport()){endAdjusting();adjusting={id:event.pointerId,row,x:event.clientX,y:event.clientY,active:false};}
      markDriftInteraction();requestRender();
    });
  });
  document.addEventListener("pointermove",event=>{
    if(!adjusting||adjusting.active||adjusting.id!==event.pointerId||Math.hypot(event.clientX-adjusting.x,event.clientY-adjusting.y)<4)return;
    adjusting.active=true;adjusting.row.classList.add("is-adjusting");panel.classList.add("adjusting");
  });
  const finishRange=event=>{
    if(adjusting?.id===event.pointerId)endAdjusting();
    if(!rangePointers.delete(event.pointerId))return;
    markDriftInteraction();renderer.refine?.();requestRender();
  };
  document.addEventListener("pointerup",finishRange);document.addEventListener("pointercancel",finishRange);
  // Exact entry commits on Enter or blur. Out-of-range input is clamped to the
  // slider's current bounds, which already include the joint spin/charge limit.
  Object.entries(valueInputs).forEach(([key,box])=>{
    box.addEventListener("input",()=>{editingValue=box;});
    box.addEventListener("change",()=>{
      editingValue=null;
      const raw=Number(box.value);
      if(box.value.trim()===""||!Number.isFinite(raw)){updateUI("请输入有效数值。");return;}
      const [min,max]=key==="zoom"?[navigation.limits.min,navigation.limits.max]:[Number(fields[key].min),Number(fields[key].max)];
      const value=Math.min(max,Math.max(min,raw));
      try{applySettings({[key]:value},value===raw?undefined:`已限制为 ${value}。`);}
      catch(error){updateUI(error.message);}
    });
    // A reverted draft can blur without a native change event.
    box.addEventListener("blur",()=>{if(editingValue===box){editingValue=null;updateUI();}});
  });
  Object.keys(fields).forEach(key=>{
    const label=document.getElementById(`${key}-label`);
    label.addEventListener("dblclick",event=>{
      event.preventDefault();if(fields[key].disabled)return;
      try{applySettings({[key]:presetValue(key)},`已恢复“${label.textContent}”的预设值。`);}catch(error){updateUI(error.message);}
    });
  });
  Object.entries(choices).forEach(([key,element])=>element.addEventListener("change",()=>{try{applySettings({[key]:element.value});}catch(error){updateUI(error.message);}}));
  document.querySelectorAll("[data-model]").forEach(button=>button.addEventListener("click",()=>{try{
    const model=button.dataset.model,patch={model};
    if(["reissner","kerr-newman"].includes(model)){patch.charge=state.charge||.6;if(model==="kerr-newman")patch.spin=Math.sign(state.spin||1)*Math.min(Math.abs(state.spin),Math.sqrt(.998**2-patch.charge**2)*.99);}
    applySettings(patch,"黑洞时空模型已切换。");
  }catch(error){updateUI(error.message);}}));
  document.querySelectorAll("[data-preset]").forEach(button=>button.addEventListener("click",()=>{
    const top=button.dataset.preset==="top";applySettings({tilt:top?78:18,zoom:top ? .9 : 1,yaw:0},top?"已切换至俯瞰视角。":"已切换至电影视角。");
  }));
  galaxy.addEventListener("click",()=>applySettings({galaxy:!state.galaxy}));
  cancelLoad.addEventListener("click",()=>applySettings(volumeReturn||{scene:startupScene},"已取消三维数据下载，回到之前的场景。"));
  document.getElementById("save-image").addEventListener("click",()=>{imageRequested=true;requestRender();});
  const copyButton=document.getElementById("copy-link");
  copyButton.disabled=!renderer.physical;
  copyButton.addEventListener("click",async()=>{
    updateLink();
    try{await navigator.clipboard.writeText(location.href);status.textContent="已复制当前视角的链接。";}
    catch{status.textContent="未能写入剪贴板，请从地址栏复制链接。";}
  });
  document.querySelector("#pause").addEventListener("click",()=>applySettings({paused:!state.paused},state.paused?"模拟继续播放。":"画面已暂停。"));
  document.querySelector("#fall").addEventListener("click",()=>{
    const model=astrophysics.model(state),replay=model.orbit&&Number.isFinite(state.flightRadius)&&state.flightRadius<=astrophysics.minimumRadius(model,"infall")+1e-9;
    // Re-select through the canonical preset path so replay also resets the
    // observation clock and lens, while keeping the chosen orbital plane.
    const patch=replay?{scene:state.scene,tilt:state.tilt,yaw:state.yaw,band:state.band,look:state.look}:{};
    const description=model.orbit?"沿带角动量的自由落体轨迹绕行并坠入，操作镜头可停止旅程。":"沿当前自由落体轨迹接近，操作镜头可停止旅程。";
    applySettings({...patch,falling:!state.falling,paused:state.falling},state.falling?"旅程已停止，暂停在当前观察位置。":description);
  });
  document.querySelector("#restore-preset").addEventListener("click",()=>{gestures.cancel();applySettings({scene:state.scene},"已恢复场景预设的物理参数、波段与初始视角。");});
  // Reset returns only the current scene's initial camera. Scene, physics, band,
  // display and playback intent stay as chosen; "恢复预设" restores physics.
  document.querySelector("#reset").addEventListener("click",()=>{
    gestures.cancel();const preset=astrophysics.scenes[state.scene];
    try{applySettings({tilt:preset.tilt,zoom:defaults.zoom,yaw:defaults.yaw,observer:preset.observer||defaults.observer,look:defaults.look,falling:false},"视角已复位到当前场景的初始镜头。",{resetCamera:true});}
    catch(error){updateUI(error.message);}
  });

  shell.addEventListener("toggle",event=>{
    // Native details events are currently non-bubbling, but keep the target
    // guard explicit so future nested disclosures cannot move the canvas.
    if(event.target&&event.target!==shell)return;
    toggle.title=shell.open?"收起观测控制":"展开观测控制";
    toggle.setAttribute("aria-label",shell.open?"收起观测控制":"展开观测控制");
    if(!shell.open)endAdjusting();
    // The view pans away from the open panel so the hole never sits behind it.
    scene.classList.toggle("controls-open",shell.open);
    syncPanelLayout();
    requestAnimationFrame(syncPanelLayout);
    markDriftInteraction();
  });
  // The disclosure works natively while shaders compile; catch up if it was used.
  if(shell.open)shell.dispatchEvent(new Event("toggle"));
  // The shortcut sheet is a native modal dialog; browsers without it keep the canvas help text.
  const shortcutsButton=document.getElementById("shortcuts-open");
  shortcutsButton.hidden=typeof shortcuts.showModal!=="function";
  const openShortcuts=()=>{if(!shortcuts.open&&typeof shortcuts.showModal==="function")shortcuts.showModal();};
  shortcutsButton.addEventListener("click",openShortcuts);
  // A click on the backdrop closes the dialog; its own padding belongs to the form.
  shortcuts.addEventListener("click",event=>{if(event.target===shortcuts)shortcuts.close();});
  const editing=target=>typeof target?.matches==="function"&&target.matches('input:not([type="range"]),select,textarea,[contenteditable]:not([contenteditable="false"])');
  document.addEventListener("keydown",event=>{
    // The open modal owns Esc and focus.
    if(shortcuts.open||event.isComposing)return;
    if(event.key==="Escape"){
      if(shell.open){shell.open=false;toggle.focus();}
      else if(state.zoom>navigation.limits.orbitStart){event.preventDefault();gestures.cancel();markDriftInteraction();applySettings({zoom:1},"已返回远观视角。");}
      return;
    }
    if(event.ctrlKey||event.metaKey||event.altKey||editing(event.target))return;
    if(event.key==="c"||event.key==="C"){
      event.preventDefault();const closing=shell.open;shell.open=!closing;
      // Focus inside a closing panel would be lost; hand it to the entry button.
      if(closing&&shell.contains(document.activeElement))toggle.focus();
    } else if(event.key==="?"){event.preventDefault();openShortcuts();}
  });
  // Only a tap outside the panel closes it. Drags, pinches and wheel zoom on
  // the image keep it open, so a setting can be compared from any angle.
  let outsidePress=null;
  document.addEventListener("pointerdown",event=>{
    const outside=shell.open&&!shell.contains(event.target)&&!shortcuts.contains(event.target);
    outsidePress=outside&&event.button===0&&event.isPrimary!==false?{id:event.pointerId,x:event.clientX,y:event.clientY}:null;
  });
  // Returning to the origin cannot turn a completed drag back into a tap.
  document.addEventListener("pointermove",event=>{
    if(outsidePress?.id===event.pointerId&&Math.hypot(event.clientX-outsidePress.x,event.clientY-outsidePress.y)>6)outsidePress=null;
  });
  document.addEventListener("pointerup",event=>{
    const press=outsidePress;outsidePress=null;
    if(press&&press.id===event.pointerId&&shell.open&&Math.hypot(event.clientX-press.x,event.clientY-press.y)<=6)shell.open=false;
  });
  document.addEventListener("pointercancel",()=>{outsidePress=null;});
  const fullButton=document.querySelector("#fullscreen");
  // Only expose full screen when the browser can perform the action. The
  // remaining native buttons fill the shared action row on unsupported phones.
  fullButton.hidden=typeof scene.requestFullscreen!=="function"||document.fullscreenEnabled===false;
  fullButton.addEventListener("click",async()=>{
    try {
      if(document.fullscreenElement)await document.exitFullscreen();
      else if(scene.requestFullscreen)await scene.requestFullscreen();
      else status.textContent="此浏览器暂不支持全屏，请尝试横屏观测。";
    } catch {status.textContent="未能进入全屏，请允许全屏后重试。";}
  });
  // Four actions share the row, so the visible label stays two characters.
  document.addEventListener("fullscreenchange",()=>{const active=Boolean(document.fullscreenElement);document.querySelector("#fullscreen-label").textContent=active?"退出":"全屏";fullButton.setAttribute("aria-label",active?"退出全屏":"进入全屏");fullButton.setAttribute("aria-pressed",String(active));resize();});
  document.addEventListener("visibilitychange",()=>{if(document.hidden){renderer.setSolverActive?.(false);if(frame)cancelAnimationFrame(frame);frame=0;}else requestRender();});
  reducedMotion.addEventListener("change",event=>{state.reducedMotion=event.matches;if(event.matches)applySettings({paused:true,falling:false},"已按减少动态效果偏好暂停；可播放物质演化，镜头保持静止。");else {updateUI();requestRender();}});

  const surface=activeCanvas();
  // The gesture owner holds idle drift for captured pointers and native trackpad
  // gestures alike; ignored buttons never latch a hold, and wheel uses the idle window.
  const gestures=navigation.bind(surface,{read:()=>state,change:settings=>{markDriftInteraction();applySettings(settings);},finish:()=>{markDriftInteraction();renderer.refine?.();requestRender();}});
  window.addEventListener("blur",()=>{gestures.cancel();endAdjusting();if(rangePointers.size){rangePointers.clear();renderer.refine?.();requestRender();}});
  window.addEventListener("pagehide",event=>{if(!event.persisted)gestures.dispose();});
  surface.addEventListener("keydown",event=>{
    if(event.ctrlKey||event.metaKey)return;
    const edits={ArrowLeft:{yaw:state.yaw-.12},ArrowRight:{yaw:state.yaw+.12},ArrowUp:{tilt:Math.min(89,state.tilt+2)},ArrowDown:{tilt:Math.max(-89,state.tilt-2)},"+":{zoom:navigation.clampZoom(state.zoom*1.15)},"=":{zoom:navigation.clampZoom(state.zoom*1.15)},"-":{zoom:navigation.clampZoom(state.zoom/1.15)}," ":{paused:!state.paused}};
    if(!Object.hasOwn(edits,event.key))return;event.preventDefault();markDriftInteraction();applySettings(edits[event.key]);
  });
  if(renderer.kind==="webgl") {
    surface.addEventListener("webglcontextlost",event=>{
      event.preventDefault();contextLost=true;gestures.cancel();if(frame)cancelAnimationFrame(frame);frame=0;state.paused=true;
      // The restored context cannot delete handles from the lost generation.
      // Stop its worker and pending GPU polling before building the replacement.
      renderer.dispose();updateUI("图形画面暂时中断，正在等待恢复。");
    });
    surface.addEventListener("webglcontextrestored",()=>{
      try {const restored=createWebGLRenderer();if(!restored)throw new Error("Renderer restoration unavailable");renderer=restored;contextLost=false;updateUI("画面已恢复，点击播放继续观测。");requestRender();}
      catch {status.textContent="画面未能恢复，请刷新页面重试。";shell.open=true;}
    });
  }

  // Agent tools reuse visible observation state and never expand the controls implicitly.
  const modelContext=document.modelContext;
  if(modelContext?.registerTool) {
    const lifecycle=new AbortController();
    const register=tool=>{try{Promise.resolve(modelContext.registerTool(tool,{signal:lifecycle.signal})).catch(()=>{});}catch{/* Experimental registry support is optional. */}};
    register({name:"get_observation",title:"读取观测参数",description:"Read physical scene, spacetime, observer, band, actual ray samples and renderer convergence.",inputSchema:{type:"object",properties:{},additionalProperties:false},annotations:{readOnlyHint:true,untrustedContentHint:false},execute(input){if(input&&Object.keys(input).length)throw new Error("No arguments accepted");return snapshot();}});
    register({name:"configure_observation",title:"调整黑洞观测",description:"Configure spacetime, physical scene, observing band and timelike observer. Density is the target ray-sampling budget, not gas density. Falling starts/stops a proper-time geodesic journey; look changes orbital camera attitude without changing its motion. Controls stay collapsed.",inputSchema:{type:"object",properties:{scene:{type:"string",enum:Object.keys(astrophysics.scenes)},model:{type:"string",enum:["schwarzschild","kerr","reissner","kerr-newman"]},spin:{type:"number",minimum:-.998,maximum:.998},charge:{type:"number",minimum:0,maximum:.95},band:{type:"string",enum:["visible","xray","radio","bolometric"]},display:{type:"string",enum:["intensity","linear","circular","accuracy"]},observer:{type:"string",enum:["static","infall"]},look:{type:"string",enum:["flight","center","outward"]},falling:{type:"boolean"},galaxy:{type:"boolean"},exposure:{type:"number",minimum:.05,maximum:5},tilt:{type:"number",minimum:-89,maximum:89},speed:{type:"number",minimum:.1,maximum:3},density:{type:"integer",minimum:Number(fields.density.min),maximum:Number(fields.density.max)},zoom:{type:"number",minimum:navigation.limits.min,maximum:navigation.limits.max},paused:{type:"boolean"}},additionalProperties:false},annotations:{readOnlyHint:false,untrustedContentHint:false},execute(input){if(!input||typeof input!=="object"||Array.isArray(input))throw new Error("Expected an observation object");return applySettings(input,"观测参数已更新。");}});
    window.addEventListener("pagehide",event=>{if(!event.persisted)lifecycle.abort();});
  }
  const observer=new ResizeObserver(resize);observer.observe(scene);
  // Details groups and live messages can change the panel height after the
  // outer toggle; update only the clearance variables when that happens.
  const panelObserver=new ResizeObserver(syncPanelLayout);panelObserver.observe(panel);
  // Header feedback may grow without changing the already capped sheet height.
  // Observe that row as well, keeping sticky-header scroll padding up to date.
  if(panelHeader)panelObserver.observe(panelHeader);
  updateUI(reducedMotion.matches?"已按减少动态效果偏好暂停，可点击播放继续观测。":undefined);
  if(renderer.physical){
    openLink();
    window.addEventListener("hashchange",()=>{gestures.cancel();openLink(true);});
  }
  resize();
 }
 // Shader compilation is the longest startup step. Let the driver finish it
 // while the page stays responsive, then build the renderer from its result.
 // Timers, unlike animation frames, also advance in a background tab.
 let compiled=null;
 try{compiled=globalThis.BlackHolePhysicalRenderer?.precompile?.(document.querySelector("#cosmos"));}
 catch(error){console.warn("Parallel shader compilation unavailable.",error);}
 const wait=()=>{if(compiled())start();else setTimeout(wait,8);};
 if(compiled)wait();else start();
})();
